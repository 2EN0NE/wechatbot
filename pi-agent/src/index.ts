/**
 * Pi Extension: WeChat Bridge
 *
 * Type /wechat or /weixin in pi → QR code appears → scan with WeChat →
 * WeChat messages become pi prompts → pi responses sent back to WeChat.
 *
 * Supports:
 *   - Text messages (bidirectional)
 *   - Image messages (receive → send to pi as vision, reply back)
 *   - File messages (text files → include content, others → describe)
 *   - Video messages (download → save to temp → tell pi the path)
 *   - Voice messages (transcribed text or SILK→WAV download)
 *   - Media auto-routing (image/video/file by MIME type)
 *   - Turn queue (no message lost while pi is busy), graceful abort, /status /compact /help
 *   - Inactivity timeout (notify WeChat once when a turn stalls — adr/0006)
 *   - Configurable command passthrough via /wechat-setting (adr/0007)
 *
 * Uses @wechatbot/wechatbot SDK for iLink protocol.
 * Uses qrcode-terminal for QR display.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import {
  WeChatBot,
  createLogger,
  stripMarkdown,
  type IncomingMessage,
  type LogEntry,
  type LogTransport,
} from "@wechatbot/wechatbot";
import { Type } from "typebox";
import qrTerminal from "qrcode-terminal";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import {
  extractAssistantText,
  hasAssistantText,
  replyActionFor,
  deriveStatus,
  withWechatPrefix,
  foldQueuedTurns,
  mergeSplitContents,
  systemPromptSuffix,
  withTimeLine,
  formatTokens,
  textPreviewFor,
  gracefulStop,
  MAX_ATTACHMENTS_PER_TURN,
  type AssistantSummary,
  type WechatTurn,
} from "./bridge-state.js";
import { buildPiContent } from "./inbound.js";
import { recordTurnSettlement } from "./intake.js";
import {
  acquireBridgeLock,
  releaseBridgeLock,
  type BridgeLockHolder,
  type BridgeLockResult,
} from "./bridge-lock.js";
import {
  createInboundGroups,
  GROUP_IDLE_WINDOW_MS,
  type GroupedMessage,
} from "./message-groups.js";
import {
  originLabel,
  withBridgeNoticePrefix,
  bridgeNotices,
  type MessageOrigin,
} from "./origin.js";
import { createSeenStore } from "./seen-store.js";
import {
  createTimeInjector,
  formatTimeInjectionLine,
} from "./time-injection.js";
import { authorizationState } from "./authorize.js";
import { createJournal } from "./journal.js";
import {
  armConfirmGate,
  confirmGateAbsent,
  confirmGateLastError,
  confirmGateMode,
} from "./confirm-gate.js";
import {
  createBridgeMetrics,
  createQueueDepthMonitor,
  formatBridgeCounters,
} from "./metrics.js";
import {
  classifyCommand,
  nativeCommandById,
  NATIVE_COMMANDS,
  type CommandIntent,
  type NativeCommandId,
  type PluginSource,
} from "./commands.js";
import {
  isCommandEnabled,
  effectiveTimeoutSeconds,
  effectiveRosterTtlDays,
  defaultUserConfig,
  type UserConfig,
  type ProjectConfig,
} from "./settings.js";
import { loadConfigs, saveUser, saveProject } from "./config-store.js";
import {
  addSession,
  admitCurrent,
  admitSearchedSession,
  archiveSession,
  expireSessions,
  isListed,
  markEnabled,
  newSessionBlocker,
  orderedSessions,
  ROSTER_LIMIT,
  setPendingDestination,
  touchSession,
  type RosterSession,
  type WorkspaceRoster,
} from "./roster.js";
import { createRosterStore } from "./roster-store.js";
import {
  buildAlreadyHere,
  buildArchiveConfirm,
  buildArchiveNotPersisted,
  buildArchiveNothingToRelease,
  buildDestinationMenu,
  buildHandoffNotCredited,
  buildHistoryMenu,
  buildHistoryNoMatch,
  buildHistoryRecent,
  buildHistoryUnavailable,
  buildInternalCommandMissing,
  buildNewSessionAck,
  buildNewSessionCancelled,
  buildOptionCancelled,
  buildReloadBusy,
  buildReloadDispatchFailed,
  buildReloadStarting,
  buildReloadSwitchPending,
  buildOutsideRoster,
  buildResumeMenu,
  buildReplaceAbandoned,
  buildReplaceBusy,
  buildReplaceFailed,
  buildReplaceRefused,
  buildRosterFull,
  buildSeparatorUndelivered,
  buildSwitchCancelled,
  buildSwitchFailed,
  buildSwitchSeparator,
  buildSwitchWaiting,
  buildTargetExpired,
  buildTuiPromptWaiting,
  cleanSessionLabel,
  type SessionMenuEntry,
} from "./session-menu.js";
import { recapFromSessionLines, type SessionRecap } from "./session-recap.js";
import { HISTORY_RESULT_LIMIT, rankSessions, tokenizeQuery } from "./session-search.js";
import { createWechatOptionSet, type WechatOptionSet } from "./wechat-options.js";
import { InactivityTimer } from "./timeout.js";
import { buildHelpText, type HelpCommandEntry } from "./help.js";
import {
  WechatSettingsPanel,
  type PanelCommandItem,
  ROSTER_TTL_ITEM_ID,
  TIMEOUT_ITEM_ID,
  rosterTtlSettingSpec,
  timeoutSettingSpec,
} from "./panel.js";
import {
  lastAssistantEntry,
  pendingCount,
  planCatchUp,
  readUndeliveredState,
  REFRESHED_CUSTOM_TYPE,
  UNDELIVERED_CUSTOM_TYPE,
  type EntryLike,
} from "./undelivered.js";

// ── File logging transport ────────────────────────────────────────────
// pi does NOT redirect extension stderr to .pi/logs/ — stderr paints into the TUI.
// So we write log lines ourselves, matching pi-logger's `~/.pi/logs/<source>_<YYYYMMDD>.log` layout.

function todayCompact(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}${mm}${dd}`;
}

function formatLogLine(entry: LogEntry): string {
  const ts = entry.timestamp.toISOString();
  const ctx = entry.context ? ` [${entry.context}]` : "";
  const lvl = entry.level.toUpperCase().padEnd(5);
  const data = entry.data ? ` ${JSON.stringify(entry.data)}` : "";
  return `${ts} ${lvl}${ctx} ${entry.message}${data}`;
}

const fileTransport: LogTransport = {
  write(entry: LogEntry): void {
    const dir = join(homedir(), ".pi", "logs");
    const file = join(dir, `wechat_${todayCompact()}.log`);
    void (async () => {
      try {
        await mkdir(dir, { recursive: true });
        await appendFile(file, `${formatLogLine(entry)}\n`, "utf-8");
      } catch {
        /* silent — logging must never crash the bridge */
      }
    })();
  },
};

// ── Send retry (exponential backoff) ───────────────────────────────────
// pi.sendUserMessage can fail transiently (no model selected, compaction in
// progress). Retry up to 3 times with backoff; after the final attempt, drop
// the turn, notify the WeChat user, and leave the error visible in status.

const MAX_SEND_ATTEMPTS = 4; // 1 initial + 3 retries
const SEND_RETRY_BASE_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 模块级状态：会话替换（新建或切入）会重建扩展实例（旧实例 session_shutdown 停 bot、
// 新实例 session_start 接管）。这些请求与待发通知跨实例保留（ADR-0018 / 0021）。
type ReplaceAction =
  | { kind: "new" }
  /** `insertIfMissing`：/history 检索切入的专用意图——目标可能不在名单里，交接时纳入（ADR-0022）。 */
  | { kind: "switch"; sessionPath: string; label: string; insertIfMissing?: boolean };

interface ReplaceRequest {
  action: ReplaceAction;
  msg: IncomingMessage;
  at: number;
}

let pendingReplace: ReplaceRequest | null = null;

/** 重连成功后要补发的通知：/new 的回执，或切换分隔提示（ADR-0021 的闸门）。 */
let pendingAfterReconnect:
  | { kind: "new-ack"; reply: IncomingMessage }
  | { kind: "switch"; reply: IncomingMessage; label: string; insertIfMissing?: boolean }
  | null = null;

/** 切换受理后到达的正文：目标会话就绪且分隔提示送达前不派发（ADR-0021）。 */
const heldMessages: IncomingMessage[] = [];

/**
 * 正在等人按的 TUI 确认框（ADR-0024）。`ui_prompt_start/end` 是 pi 的通知型生命周期事件：
 * 没有闸门接口时不做事前猜测，只看框是否真的出现，并把它变成微信可见的回执。
 */
let waitingTuiPrompt: { kind: string } | null = null;
/** 同一个框只提醒一次（嵌套框会合并成一段 span，但重复 start 仍可能发生）。 */
let tuiPromptNotified = false;

// 远端豁免（adr/0014）：微信连接期间 arm，断开即 disarm。解除函数同样跨实例保留——
// 旧实例 session_shutdown 停 bot 时要用它释放占用。
let disarmConfirmGate: (() => void) | undefined;

// 会话控制方法（newSession / switchSession）只存在于**命令** ctx（pi 1.4 起）。事件 handler
// 拿不到命令 ctx，唯一官方通道是把这个内部命令经 sendUserMessage 派发：pi 会用
// runner.createCommandContext() 调它的 handler（agent-session.js `_tryExecuteExtensionCommand`），
// 拿到新鲜命令 ctx。请求体带动作类型，新建与切入共用同一条通道（ADR-0018）。
const INTERNAL_SESSION_COMMAND = "wechat-internal-session";
// reload() 同样只存在于命令 ctx（事件 ctx 没有）。微信端 /reload 也走一条内部命令通道，
// 好处是它由 pi 用新鲜命令 ctx 执行，且不在我们的入站工作链上——否则 reload 触发
// session_shutdown 时等 inbound work 排空会等自己，直接卡死。
const INTERNAL_RELOAD_COMMAND = "wechat-internal-reload";
/** 内部命令：对微信用户不可见，也不能当成插件命令穿透或出现在 /help 与面板里。 */
const INTERNAL_COMMANDS = new Set([INTERNAL_SESSION_COMMAND, INTERNAL_RELOAD_COMMAND]);
let localTransportOwner: symbol | null = null;
/** 微信端 /reload 的受理时间戳：内部命令只认「刚受理过」的调用，手敲无效（同 ADR-0014 的通道契约）。 */
let reloadRequestedAt = 0;

/**
 * 仅供测试：清空跨实例的模块级导航状态。
 * 真实运行时这些状态必须跨 session_shutdown / session_start 存活（替换交接就在那道缝里），
 * 所以不能放在 shutdownBot 里清；测试隔离只能显式调这个。
 */
export function __resetSessionNavigationStateForTests(): void {
  pendingReplace = null;
  pendingAfterReconnect = null;
  heldMessages.length = 0;
  reloadRequestedAt = 0;
  waitingTuiPrompt = null;
  tuiPromptNotified = false;
}

/**
 * 报文身份（adr/0015 的 Duplicate）：取 wire 上的 client_id。
 * 这是 required 字段（发送方生成的 UUID）；message_id 是可选字段，缺失时不得编造判据。
 */
function clientIdOf(msg: IncomingMessage): string {
  const raw = msg.raw as { client_id?: unknown } | undefined;
  const value = raw?.client_id;
  return typeof value === "string" ? value : "";
}

export default function wechatBridge(pi: ExtensionAPI) {
  let bot: WeChatBot | null = null;
  let connected = false;
  let connecting = false;
  const pendingTurns: WechatTurn[] = [];
  let activeTurn: WechatTurn | null = null;
  let queuedHistoryCount = 0;
  let lastEndSummary: AssistantSummary | null = null;
  /** 本次 run 有没有产出过正文：未认领 run 结算时用它把「没正文」与「有正文」分开（ADR-0026 D1）。 */
  let lastEndHadAssistantText = false;
  let currentAbort: (() => void) | undefined;
  let startPromise: Promise<void> | null = null;
  let bridgeError: string | undefined;
  /** 微信文字选项的当前一组编号（ADR-0020）：实例级，重连/替换即失效。 */
  let pendingOptions:
    | {
        stage: "resume" | "archive-confirm" | "archive-destination" | "history";
        options: WechatOptionSet<OptionAction>;
      }
    | null = null;
  /** 切换受理后的 2 秒等待提示（ADR-0021）：每轮至多一次。 */
  let switchWaitTimer: ReturnType<typeof setTimeout> | null = null;

  // 配置 + 命令穿透（adr/0007）
  let userConfig: UserConfig = defaultUserConfig();
  let projectConfig: ProjectConfig = {};
  let pluginSources = new Map<string, PluginSource>();
  let pluginDescriptions = new Map<string, string>();

  // 欢迎语：每次（重）连接后，某用户首条消息回发一次 /help（adr/0009）。
  const welcomedUsers = new Set<string>();

  // 不活跃超时（adr/0006）
  let timeoutTimer: InactivityTimer | null = null;
  let latestPartialText = "";

  // Bridge-side structured logging → ~/.pi/logs/wechat_<date>.log via fileTransport.
  const log = createLogger({ transport: fileTransport }).child("wechat");

  // 桥接层薄 journal（adr/0011）：文本轮次的持久准入与崩溃回放。
  const journal = createJournal(
    join(getAgentDir(), "wechat-journal.jsonl"),
    (e) => log.error("journal error", { error: String(e) }),
  );

  // 微信可恢复名单（ADR-0018 / 0019）：按工作目录持久化，名单引用原生 pi 会话文件。
  let rosterLoading: Promise<void> | null = null;
  const rosterStore = createRosterStore(
    join(getAgentDir(), "wechat-roster.json"),
    (e) => log.error("roster store error", { error: String(e) }),
  );

  // 桥侧进程内计数（adr/0013）：/status 展示用，随扩展实例重建归零。
  const metrics = createBridgeMetrics();

  // 重投去重（adr/0015）：键取报文身份 client_id，落盘以便崩溃/重登后仍然有效。
  // 落盘时机不在这里——见 persistClientIds：只有报文真正处理完才记「已见过」。
  const seen = createSeenStore(
    join(getAgentDir(), "wechat-seen.jsonl"),
    (e) => log.error("seen store error", { error: String(e) }),
  );

  // 入站归组（adr/0015）：拆包批次合并、离线积压计数。窗口由 scheduleGroupFlush 驱动。
  const groups = createInboundGroups<IncomingMessage>();
  let groupTimer: ReturnType<typeof setTimeout> | null = null;
  // Infinity 表示 SDK 正在交付；结束后从该边界重新计空闲窗口。
  let groupFlushNotBefore = 0;
  /**
   * 归组派发进行中暂存的实时消息（见 deliverDeferred）。
   *
   * flush 已经把本批条目移出状态机，若让这期间到达的消息走 immediate，就会插到尚未
   * 派发的积压 / 拆包条目之前，破坏 adr/0015 的「积压在前」。所以派发期间一律先暂存。
   */
  const deferredDispatches: Array<{
    msg: IncomingMessage;
    intent: CommandIntent;
    ctx: ExtensionContext;
  }> = [];
  /** 正在派发归组批次（含暂存补发）：新普通消息排队，控制命令不受阻。 */
  let deliveringGroups = false;
  let stopping: Promise<void> | null = null;
  let starting: Promise<void> | null = null;
  let loginAbort: AbortController | null = null;
  const inboundWork = new Set<Promise<void>>();
  const bufferedWrites = new Set<Promise<void>>();
  const bufferedIds = new WeakMap<IncomingMessage, string>();
  const bufferedByClientId = new Map<string, string>();
  let transportEpoch = 0;
  let recoveringSession = false;
  let finishRecovery: ((restored: boolean) => void) | null = null;

  function trackInbound(work: Promise<void>): Promise<void> {
    inboundWork.add(work);
    return work.finally(() => inboundWork.delete(work));
  }

  // 时间行注入（adr/0016 的呈现层延伸）：同一会话 60 秒内只注入一次。
  const timeInjector = createTimeInjector({
    // 时间行拿不到（无效时间戳 / 格式化抛错）不能无声：记一条 warn 再照常发消息。
    onError: (e) => log.warn("time line unavailable", { error: String(e) }),
  });

  // 来源判定（adr/0016）：claim 由 pumpTurn 在 sendUserMessage 前打入，
  // 由 input 关联派发，再由 before_agent_start 确认，不用 activeTurn 预占猜测来源。
  const CLAIM_TTL_MS = 5_000;
  let pendingClaim: { turn: WechatTurn; text: string } | null = null;
  let claimTimer: ReturnType<typeof setTimeout> | null = null;
  let claimCompactionSignal: AbortSignal | undefined;
  let pumpTimer: ReturnType<typeof setTimeout> | null = null;
  let sendingReply = false;
  let claimedTurn: WechatTurn | null = null;
  let inboundContext: ExtensionContext | null = null;
  let startedWechatTurn: WechatTurn | null = null;

  function clearClaim(): void {
    if (claimTimer) clearTimeout(claimTimer);
    claimTimer = null;
    pendingClaim = null;
    claimCompactionSignal = undefined;
  }
  let runOrigin: MessageOrigin = "unknown";

  // 单例锁（adr/0017）：一个 pi 进程最多持有一份微信传输。
  const storageDir = join(homedir(), ".wechatbot");
  const bridgeLockPath = join(storageDir, "wechat-bridge.lock");
  let heldLock: BridgeLockHolder | null = null;
  const transportOwner = Symbol("wechat transport");

  function releaseLocalTransport(): void {
    if (localTransportOwner === transportOwner) localTransportOwner = null;
  }

  /** 取一组报文的去重键（缺失 client_id 的报文不参与，绝不编造判据）。 */
  function clientIdsOf(messages: IncomingMessage[]): string[] {
    return messages.map(clientIdOf).filter((clientId) => clientId !== "");
  }

  /**
   * 撤销报文身份（幂等）：报文在派发前被丢弃时必须走这里。
   *
   * 去重键在 dispatchMessage 里就记进了内存（`remember`），撤销缺位会让「从未处理过、
   * 只是被丢弃」的报文在同进程重投时被判成重复而静默丢掉——至少一次悄悄降级成至多一次
   * （adr/0015 / adr/0011）。调用点 = 所有「取出了但没有派发成功」的路径。
   */
  function forgetClientIds(messages: ReadonlyArray<IncomingMessage>): void {
    forgetClientIdList(clientIdsOf([...messages]));
  }

  /**
   * 同上的 `client_id` 形态入口：turn 上带的就是这个形态（`WechatTurn.clientIds`），
   * 丢弃队列里的 turn 时用它撤销，不必再伪造 IncomingMessage。
   */
  function forgetClientIdList(clientIds: ReadonlyArray<string>): void {
    for (const clientId of clientIds) seen.forget(clientId);
  }

  /**
   * 把报文身份记成「已处理」（落盘，幂等）。调用点 = 报文生命周期真正终结的地方：
   * turn 走 settleTurn、命令走 dispatchAdmitted 收尾、积压转存走 transferBacklogToTui。
   *
   * 反过来（派发前就落盘）会把「崩溃在派发之前」的报文永久判成重复，
   * 平台重投本该救回它，却成了静默丢消息（adr/0015 / adr/0011）。
   */
  function persistClientIds(clientIds: ReadonlyArray<string>): void {
    for (const clientId of clientIds) seen.persist(clientId);
  }

  /**
   * 结算一个 turn：去重键落盘 + journal 落盘 + 计数 + 结构化日志（adr/0011 / 0013 / 0015）。
   *
   * 无 turnId 的 turn（媒体消息、skill / prompt 命令）只做第一件事就返回——它们不进
   * journal，但这不代表不需要结算：报文身份的落盘点只有这里。
   *
   * 只有真的写进 journal 才记 `journal settled` 与计数——落盘失败已由
   * journal 的 onError 记成 `journal error`，再补一条成功事件会让「这轮
   * 到底结算没有」自相矛盾（adr/0013 把这条日志当作回放验证的证据）。
   */
  async function settleTurn(turn: WechatTurn): Promise<void> {
    const journalWrite = recordTurnSettlement(turn, persistClientIds, journal);
    if (!journalWrite || !(await journalWrite)) return;
    metrics.settled();
    log.info("journal settled", {
      turnId: turn.turnId,
      depth: pendingTurns.length,
    });
  }

  // 队列深度只记跨越阈值事件，不做定时采样（adr/0013）。
  const queueDepth = createQueueDepthMonitor();

  /** 观测一次当前排队深度，跨越阈值时落日志。 */
  function noteQueueDepth(): void {
    for (const event of queueDepth.update(pendingTurns.length)) {
      if (event.kind === "rising") {
        log.warn("queued turns rising", {
          depth: event.depth,
          threshold: event.threshold,
        });
      } else {
        log.info("queued turns drained", { depth: event.depth });
      }
    }
  }

  // ── Config helpers ───────────────────────────────────────────────────

  function enabledFor(id: string, exempt: boolean): boolean {
    return isCommandEnabled(id, exempt, userConfig, projectConfig);
  }

  async function reloadConfig(ctx: ExtensionContext): Promise<void> {
    const loaded = await loadConfigs(ctx.cwd);
    userConfig = loaded.user;
    projectConfig = loaded.project;
    pluginSources = new Map<string, PluginSource>();
    pluginDescriptions = new Map<string, string>();
    for (const c of pi.getCommands()) {
      if (c.name === "wechat" || c.name === "wechat-setting") continue;
      if (INTERNAL_COMMANDS.has(c.name)) continue;
      if (!(await isPassthroughEligible(c))) continue;
      pluginSources.set(c.name.toLowerCase(), c.source);
      pluginDescriptions.set(c.name.toLowerCase(), c.description ?? "");
    }
  }

  /** 启发式判定扩展命令是否 TUI 交互型（读源码 grep ctx.ui / select / confirm 等）。 */
  async function isInteractiveExtension(path?: string): Promise<boolean> {
    if (!path) return false;
    try {
      const src = await readFile(path, "utf-8");
      return /ctx\.ui\.|\.select\(|\.confirm\(|\.custom\(|\.input\(|\.editor\(/.test(
        src,
      );
    } catch {
      return false;
    }
  }

  /** 交互型扩展命令既不参与穿透判定也不入面板，保证展示与判定同源（adr/0007）。 */
  async function isPassthroughEligible(c: SlashCommandInfo): Promise<boolean> {
    if (c.source !== "extension") return true;
    return !(await isInteractiveExtension(c.sourceInfo.path));
  }

  async function buildPanelItems(): Promise<PanelCommandItem[]> {
    const items: PanelCommandItem[] = [
      {
        id: TIMEOUT_ITEM_ID,
        name: "不活跃超时（秒）",
        description: "无进展多久后微信提醒一次（Enter 切换）",
        exempt: true,
        source: "native",
        section: "setting",
        setting: timeoutSettingSpec,
      },
      {
        id: ROSTER_TTL_ITEM_ID,
        name: "名单过期淘汰（天）",
        description: "多久没活跃就移出名单（Enter 切换，关闭 = 不淘汰）",
        exempt: true,
        source: "native",
        section: "setting",
        setting: rosterTtlSettingSpec,
      },
    ];
    for (const c of NATIVE_COMMANDS) {
      items.push({
        id: c.id,
        name: c.tokens[0],
        description: c.description,
        exempt: c.exempt,
        source: "native",
        section: "native",
      });
    }
    for (const c of pi.getCommands()) {
      if (c.name === "wechat" || c.name === "wechat-setting") continue;
      if (INTERNAL_COMMANDS.has(c.name)) continue;
      if (!(await isPassthroughEligible(c))) continue;
      items.push({
        id: c.name.toLowerCase(),
        name: `/${c.name}`,
        description: c.description ?? "",
        exempt: false,
        source: c.source,
        section: "plugin",
      });
    }
    return items;
  }

  // ── WeChat session navigation（ADR-0018 / 0019 / 0020 / 0021） ────────

  type OptionAction =
    | { kind: "switch"; path: string; label: string; insertIfMissing?: boolean }
    | { kind: "archive-confirm" }
    | { kind: "new" };

  const PENDING_REPLACE_TTL_MS = 30_000;
  const SWITCH_WAIT_NOTICE_MS = 2_000;
  const REPLACE_IDLE_POLL_MS = 250;
  /** 等空闲的上限（250ms × 120 ≈ 30s）：超出就放弃并告知，不无限轮询。 */
  const REPLACE_IDLE_POLL_LIMIT = 120;
  const SWITCH_NOTICE_ATTEMPTS = 3;

  /**
   * 会话是否属于当前工作目录（ADR-0022 补充）。
   *
   * `SessionManager.list(cwd)` 只按**会话目录**列举，不校验每条会话头里的 cwd——同一个目录里
   * 可能躺着别的工作目录创建的会话（本仓就有：worktree-security.jsonl）。而 pi 的 resume 会
   * 在**会话自己的工作目录**里恢复它，切过去等于换掉本进程的 cwd，名单 / 配置 / 自动连接都
   * 按 cwd 分区的，所以这类会话不能进候选。
   *
   * 头里没有 cwd 的属于老会话（pi 口径：空串），无法证明是别处来的 → 视为同目录，不猜。
   */
  function sameWorkdir(sessionCwd: string | undefined, cwd: string): boolean {
    if (!sessionCwd) return true;
    const norm = (value: string) => value.replace(/\/+$/, "");
    return norm(sessionCwd) === norm(cwd);
  }

  /** 当前 pi 会话文件路径：名单里的身份。拿不到就不做归属判定（不编造）。 */
  function currentSessionPath(ctx: ExtensionContext): string | undefined {
    try {
      const path = ctx.sessionManager?.getSessionFile?.();
      return typeof path === "string" && path !== "" ? path : undefined;
    } catch {
      return undefined;
    }
  }

  async function ensureRosterLoaded(): Promise<void> {
    // 只载入一次：重入时返回同一个 promise，而不是先置标志再 await——否则后来的调用者
    // 会在载入完成前拿到空名单，并用它把整份文件（含其它工作目录）覆写成只剩本目录。
    rosterLoading ??= rosterStore.load();
    await rosterLoading;
  }

  /** 本进程是否已做过启动那次过期淘汰（只做一次）。 */
  let rosterSwept = false;
  /** 本进程内被过期淘汰移出的条数：`/resume` 脚注展示一次后清零（ADR-0025 D6）。 */
  let expiredFootnotes = 0;

  /**
   * 载入名单并做一次启动时的过期淘汰。
   *
   * 过期淘汰必须排在载入**之后**：`sanitizeRoster` 在载入时做 `initialized` 迁移，若先按 TTL 判死，
   * 旧文件里尚未迁移的条目会被误清成空名单（ADR-0025 D3）。
   */
  async function ensureRosterReady(ctx: ExtensionContext): Promise<void> {
    await ensureRosterLoaded();
    if (rosterSwept) return;
    rosterSwept = true;
    await expireRoster(ctx, "startup");
  }

  /** 会话路径 → 会话文件 mtime。读不到的不进表（调用方退回 lastVisitedAt，不判死）。 */
  async function sessionActiveTimes(
    paths: readonly string[],
  ): Promise<Map<string, number>> {
    const times = new Map<string, number>();
    await Promise.all(
      paths.map(async (path) => {
        try {
          const info = await stat(path);
          times.set(path, info.mtimeMs);
        } catch {
          /* 文件被移走 / 无权限：不进表 = 退回最近访问时间 */
        }
      }),
    );
    return times;
  }

  /**
   * 过期淘汰（ADR-0025 D3）：启动一次 + 渲染 `/resume`、`/history` 菜单前。
   *
   * 走 `update`（非 `updatePersisted`）：写盘失败只记日志、不回滚、不阻断菜单——
   * 下次触发点会再跑一遍，为过期淘汰失败而拒绝展示菜单是比原问题更糟的死路。
   */
  async function expireRoster(
    ctx: ExtensionContext,
    trigger: "startup" | "menu",
  ): Promise<void> {
    const ttlDays = effectiveRosterTtlDays(userConfig, projectConfig);
    if (!(ttlDays > 0)) return;
    const roster = rosterStore.workspace(ctx.cwd);
    if (roster.sessions.length === 0) return;
    const current = currentSessionPath(ctx);
    const lastActiveAt = await sessionActiveTimes(
      roster.sessions.map((session) => session.path),
    );
    let removed: RosterSession[] = [];
    rosterStore.update(ctx.cwd, (before) => {
      const result = expireSessions(before, {
        lastActiveAt,
        now: Date.now(),
        ttlDays,
        currentPath: current,
      });
      removed = result.removed;
      return result.roster;
    });
    if (removed.length === 0) return;
    expiredFootnotes += removed.length;
    log.info("roster expired", {
      trigger,
      count: removed.length,
      ttlDays,
      labels: removed.map((session) => session.label),
    });
  }

  /**
   * 会话文件的展示名与条数（pi 原生选择器口径），列表与入名单都用它。
   *
   * 读不到时返回 `undefined`，**不**退化成空表：`/history` 的候选集全部来自这里，
   * 空表会让「会话目录读不到」长得跟「没有匹配的会话」一模一样（ADR-0022）。
   * 只拿它兜底展示名的调用方自己用 `?.` / `?? new Map()` 退化。
   */
  async function sessionInfos(cwd: string): Promise<Map<string, SessionInfo> | undefined> {
    try {
      const infos = await SessionManager.list(cwd);
      return new Map(infos.map((info) => [info.path, info]));
    } catch (e) {
      log.warn("session list unavailable", { cwd, error: String(e) });
      return undefined;
    }
  }

  function labelFor(info: SessionInfo | undefined, fallbackPath: string): string {
    const name = info?.name?.trim();
    if (name) return name;
    // 首条消息前面常带我们自己的前缀（`[wechat]` 转发标记、方括号时间戳）或 skill 注入块，
    // 不剥掉的话名字永远是那串前缀（真机实测：`[wechat] [2026-12-03 00:`）。
    const first = cleanSessionLabel(info?.firstMessage ?? "");
    if (first && first !== "(no messages)") {
      return textPreviewFor({ text: first, type: "text" }).slice(0, 24);
    }
    return basename(fallbackPath, ".jsonl");
  }

  async function menuEntries(
    ctx: ExtensionContext,
    roster: WorkspaceRoster,
    current: string | undefined,
  ): Promise<Array<SessionMenuEntry & { path: string }>> {
    // 列表读不到只影响展示名（labelFor 退到文件名、条数退到 roster 里的值），不阻断列表本身。
    const infos = (await sessionInfos(ctx.cwd)) ?? new Map<string, SessionInfo>();
    return orderedSessions(roster).map((session, index) => {
      const info = infos.get(session.path);
      return {
        number: index + 1,
        path: session.path,
        label: labelFor(info, session.path),
        lastVisitedAt: session.lastVisitedAt,
        messageCount: info?.messageCount ?? session.messageCount,
        current: session.path === current,
      };
    });
  }

  /**
   * 目标会话最近一问一答（只读会话文件）。拿不到或都不存在时返回 undefined——不编造。
   *
   * 读整份文件是为了一次拿到尾部消息（会话文件可达数十 MB，但要找的总在最后几行；
   * 只解码、只 parse 从尾部往前的若干行，见 recapFromSessionLines）。
   */
  async function readSessionRecap(
    sessionPath: string | undefined,
  ): Promise<SessionRecap | undefined> {
    if (!sessionPath) return undefined;
    try {
      const raw = await readFile(sessionPath, "utf-8");
      const found = recapFromSessionLines(raw.split("\n"));
      if (!found) {
        log.info("switch recap read", { session: basename(sessionPath), question: 0, answer: 0 });
        return undefined;
      }
      // 回执内容是模型写的，和正文一样要清洗 markdown：微信不渲染，`**重点**` 会原样露出来。
      const recap: SessionRecap = {
        question: stripMarkdown(found.question),
        answer: stripMarkdown(found.answer),
      };
      log.info("switch recap read", {
        session: basename(sessionPath),
        question: recap.question.length,
        answer: recap.answer.length,
      });
      return recap;
    } catch (e) {
      // 会话文件读不到（新建还没有文件 / 权限）不该阻断切换：分隔提示照发。
      log.debug("switch recap unavailable", { error: String(e) });
      return undefined;
    }
  }

  /** 切换受理后的等待提示：超过 2 秒才发、每轮至多一次（ADR-0021）。 */
  function startSwitchWaitNotice(msg: IncomingMessage): void {
    if (switchWaitTimer) clearTimeout(switchWaitTimer);
    switchWaitTimer = setTimeout(() => {
      switchWaitTimer = null;
      const notice = replacePromptReply === msg && waitingTuiPrompt
        ? buildTuiPromptWaiting(waitingTuiPrompt.kind)
        : buildSwitchWaiting();
      void sendTextReply(msg, notice).catch((e) =>
        log.warn("switch wait notice failed", { error: String(e) }),
      );
    }, SWITCH_WAIT_NOTICE_MS);
  }

  function clearSwitchWaitNotice(): void {
    if (!switchWaitTimer) return;
    clearTimeout(switchWaitTimer);
    switchWaitTimer = null;
  }

  /** 切换还在路上（已受理未完成）：此间到达的正文既不派发也不归组。 */
  function isSwitchPending(): boolean {
    if (pendingAfterReconnect) return true;
    if (!pendingReplace) return false;
    // 派发是「发后不管」：handler 可能永远不执行（实例被 TUI 切换 / `/reload` 重建）。
    // 超过 TTL 的残留请求不得把后续正文无限期暂存。
    return Date.now() - pendingReplace.at <= PENDING_REPLACE_TTL_MS;
  }

  /** 撤掉内存去重键后暂存：目标会话就绪后重新走完整派发，平台重投也不会被误判重复。 */
  function holdMessage(msg: IncomingMessage): void {
    heldMessages.push(msg);
    forgetClientIds([msg]);
    log.info("message held until session switch completes", {
      held: heldMessages.length,
    });
  }

  async function dropHeldMessages(reason: string): Promise<void> {
    if (heldMessages.length === 0) return;
    const count = heldMessages.length;
    for (const msg of heldMessages.splice(0)) forgetClientIds([msg]);
    log.warn("held messages dropped", { reason, count });
  }

  /** 分隔提示最多试三次：未送达就不放行等待中的正文（ADR-0021）。 */
  async function sendSwitchSeparator(
    reply: IncomingMessage,
    label: string,
    recap?: SessionRecap,
    evictedLabel?: string,
  ): Promise<boolean> {
    for (let attempt = 1; attempt <= SWITCH_NOTICE_ATTEMPTS; attempt++) {
      try {
        await sendTextReply(reply, buildSwitchSeparator(label, recap, evictedLabel));
        return true;
      } catch (e) {
        log.warn("switch separator not delivered", {
          attempt,
          error: String(e),
        });
        await sleep(500 * attempt);
      }
    }
    return false;
  }

  async function drainHeldMessages(ctx: ExtensionContext): Promise<void> {
    if (heldMessages.length === 0) return;
    const pending = heldMessages.splice(0);
    log.info("releasing held messages after switch", { count: pending.length });
    for (const msg of pending) await trackInbound(dispatchMessage(msg, ctx));
  }

  /** 归档后必选去向：剩余会话占 1–4，新建固定 5（ADR-0018）。 */
  async function sendDestinationMenu(
    ctx: ExtensionContext,
    msg: IncomingMessage,
  ): Promise<void> {
    const entries = (await menuEntries(ctx, rosterStore.workspace(ctx.cwd), currentSessionPath(ctx))).slice(0, 4);
    // 先送达再认编号：发不出去就不该让下一个数字触发动作（ADR-0020）。
    await sendTextReply(msg, buildDestinationMenu(entries));
    pendingOptions = {
      stage: "archive-destination",
      options: createWechatOptionSet<OptionAction>([
        ...entries.map((entry) => ({
          number: entry.number,
          value: { kind: "switch" as const, path: entry.path, label: entry.label },
        })),
        { number: 5, value: { kind: "new" as const } },
      ]),
    };
  }

  function internalCommandReady(name: string = INTERNAL_SESSION_COMMAND): boolean {
    return pi
      .getCommands()
      .some((c) => c.name === name && c.source === "extension");
  }

  /** 会话替换前置自检（ADR-0014 D3 / ADR-0024）：未 armed 就明确拒绝，不让用户干等。 */
  function replaceRefusal(): string | null {
    const gateMode = confirmGateMode();
    if (gateMode === "armed") return null;
    // 只在确认接口缺失时放行；坏接口不能证明守卫没加载（ADR-0024）。
    if (confirmGateAbsent()) {
      log.info("session replace allowed — no confirm gate in this process", {
        mode: gateMode,
      });
      return null;
    }
    const probeError = confirmGateLastError();
    const reason = probeError !== undefined
      ? `the confirm-gate API raised: ${probeError}`
      : gateMode === "off"
        ? "Start pi with --unattended-confirm (and make sure the selector extension is installed)."
        : "The bridge has not armed the exemption yet; check `/unattended status` in the pi terminal.";
    log.warn("session replace refused — unattended exemption not armed", {
      mode: gateMode,
      probeError,
    });
    return buildReplaceRefused(gateMode, reason);
  }

  /**
   * 把一次会话替换交给内部命令执行（ADR-0014 补充 2）：事件 ctx 没有会话控制方法，
   * 只能经 sendUserMessage 派发，由 pi 用新鲜命令 ctx 执行 handler。
   */
  async function requestReplace(
    action: ReplaceAction,
    msg: IncomingMessage,
  ): Promise<void> {
    const refusal = replaceRefusal();
    if (refusal) {
      await sendTextReply(msg, refusal);
      return;
    }
    if (!internalCommandReady()) {
      log.error("internal command unavailable — refusing session replace", {
        command: INTERNAL_SESSION_COMMAND,
      });
      await sendTextReply(msg, buildInternalCommandMissing(INTERNAL_SESSION_COMMAND));
      return;
    }
    if (
      pendingAfterReconnect ||
      (pendingReplace && Date.now() - pendingReplace.at <= PENDING_REPLACE_TTL_MS)
    ) {
      await sendTextReply(msg, buildReplaceBusy());
      return;
    }
    pendingReplace = { action, msg, at: Date.now() };
    // 「已受理」回执放在派发点：handler 可能永远不执行（命令缺失、实例被替换）。
    // 切换不发即时回执——ADR-0021 只允许超过 2 秒时发一次等待提示。
    if (action.kind === "new") {
      try {
        await sendTextReply(msg, bridgeNotices.newSessionStarting());
      } catch (error) {
        pendingReplace = null;
        await dropHeldMessages("new-start-notice-undelivered");
        throw new Error("New session request was not dispatched: acknowledgement failed", { cause: error });
      }
    } else {
      startSwitchWaitNotice(msg);
    }
    // 旧会话的在途轮次先跑完再换（ADR-0021）：派发放到空闲后再做，不在派发链上等。
    void dispatchReplaceWhenIdle();
  }

  /** 等 pi 空闲后再把会话替换交给内部命令；等待期间到达的正文由 isSwitchPending 暂存。 */
  async function dispatchReplaceWhenIdle(): Promise<void> {
    let polls = 0;
    for (;;) {
      const request = pendingReplace;
      if (!request) return;
      if (!connected) {
        pendingReplace = null;
        clearSwitchWaitNotice();
        log.warn("session replace abandoned — bridge not connected", {
          kind: request.action.kind,
        });
        // 受理后暂存的正文既不属于旧会话也不得改投任何会话（ADR-0021）。
        await dropHeldMessages("replace-abandoned-disconnected");
        return;
      }
      const busy =
        activeTurn !== null ||
        pendingTurns.length > 0 ||
        (inboundContext ? !inboundContext.isIdle() : false);
      if (!busy) break;
      if (++polls > REPLACE_IDLE_POLL_LIMIT) {
        pendingReplace = null;
        clearSwitchWaitNotice();
        log.warn("session replace abandoned — pi stayed busy", {
          kind: request.action.kind,
        });
        await sendTextReply(request.msg, buildReplaceAbandoned()).catch((e) =>
          log.warn("replace abandon notice failed", { error: String(e) }),
        );
        await dropHeldMessages("replace-abandoned-busy");
        return;
      }
      await sleep(REPLACE_IDLE_POLL_MS);
    }
    const request = pendingReplace;
    if (!request) return;
    // 等空闲可能胜过 TTL：派发前刷新时间戳，否则 handler 会把合法请求当残留丢弃。
    request.at = Date.now();
    log.debug("session replace dispatched", {
      command: INTERNAL_SESSION_COMMAND,
      kind: request.action.kind,
    });
    try {
      pi.sendUserMessage(`/${INTERNAL_SESSION_COMMAND}`, {
        expandPromptTemplates: true,
      });
    } catch (e) {
      pendingReplace = null;
      clearSwitchWaitNotice();
      await sendTextReply(
        request.msg,
        buildReplaceFailed(e instanceof Error ? e.message : String(e)),
      );
      await dropHeldMessages("replace-dispatch-failed");
    }
  }

  /**
   * `/history` 的候选菜单（ADR-0022）：不带参数给「最近 5 个」，带参数做本地检索。
   *
   * 候选可以来自名单之外——切换时由交接记账把目标纳入名单（满额挤掉最久未访问的一条，
   * 排除当前会话）。已归档的会话不进候选：否则等于绕过 /archive 的语义。
   */
  async function sendHistoryMenu(
    ctx: ExtensionContext,
    msg: IncomingMessage,
    query: string | undefined,
  ): Promise<void> {
    // 与 /resume 同一时机（ADR-0025 D3）：名额吃紧时不该逼用户先重启桥。
    await expireRoster(ctx, "menu");
    const current = currentSessionPath(ctx);
    const roster = rosterStore.workspace(ctx.cwd);
    const infos = await sessionInfos(ctx.cwd);
    // 读不到会话列表 ≠ 没有匹配：两者给用户的结论完全不同（ADR-0022），不合并。
    if (!infos) {
      log.warn("history menu skipped", { reason: "session list unavailable" });
      await sendTextReply(msg, buildHistoryUnavailable());
      return;
    }
    const archived = new Set(roster.archived);
    const all = [...infos.entries()];
    const kept = all.filter(([path, info]) => !archived.has(path) && sameWorkdir(info.cwd, ctx.cwd));
    const candidates = kept.map(([path, info]) => ({
        path,
        info,
        label: labelFor(info, path),
        modifiedAt: info.modified instanceof Date ? info.modified.getTime() : 0,
        text: info.allMessagesText ?? "",
      }));

    let picked: Array<{
      path: string;
      label: string;
      lastVisitedAt: number;
      messageCount: number;
      snippet?: string;
    }>;
    if (query) {
      const hits = rankSessions(
        query,
        candidates.map((c) => ({
          path: c.path,
          label: c.label,
          text: c.text,
          modifiedAt: c.modifiedAt,
        })),
        HISTORY_RESULT_LIMIT,
      );
      picked = hits.map((hit) => ({
        path: hit.candidate.path,
        label: hit.candidate.label,
        lastVisitedAt: hit.candidate.modifiedAt,
        messageCount: infos.get(hit.candidate.path)?.messageCount ?? 0,
        ...(hit.snippet ? { snippet: hit.snippet } : {}),
      }));
      log.info("history search", {
        preview: textPreviewFor({ text: query, type: "text" }),
        candidates: candidates.length,
        archivedSkipped: all.length - all.filter(([path]) => !archived.has(path)).length,
        cwdSkipped: all.length - kept.length - (all.length - all.filter(([path]) => !archived.has(path)).length),
        hits: picked.length,
        terms: tokenizeQuery(query).length,
      });
    } else {
      picked = [...candidates]
        .sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
        .slice(0, HISTORY_RESULT_LIMIT)
        .map((c) => ({
          path: c.path,
          label: c.label,
          lastVisitedAt: c.modifiedAt,
          messageCount: c.info.messageCount,
        }));
      log.info("history recent list", {
        candidates: candidates.length,
        listed: picked.length,
      });
    }

    const entries = picked.map((entry, index) => ({
      number: index + 1,
      label: entry.label,
      lastVisitedAt: entry.lastVisitedAt,
      messageCount: entry.messageCount,
      current: entry.path === current,
      ...(entry.snippet ? { snippet: entry.snippet } : {}),
    }));

    if (query && entries.length === 0) {
      await sendTextReply(msg, buildHistoryNoMatch(query));
      return;
    }

    await sendTextReply(
      msg,
      query ? buildHistoryMenu(query, entries) : buildHistoryRecent(entries),
    );
    pendingOptions = {
      stage: "history",
      options: createWechatOptionSet<OptionAction>(
        picked.map((entry, index) => ({
          number: index + 1,
          value: { kind: "switch" as const, path: entry.path, label: entry.label, insertIfMissing: true },
        })),
      ),
    };
  }

  /** `/resume` 列表：先送达再认编号（ADR-0020）。首次展示与目标失效后刷新共用同一份。 */
  async function sendResumeMenu(ctx: ExtensionContext, msg: IncomingMessage): Promise<void> {
    // 名额吃紧的痛点就在这个入口：先做过期淘汰（ADR-0025 D3 的第 2 个时机）。
    await expireRoster(ctx, "menu");
    const current = currentSessionPath(ctx);
    const roster = rosterStore.workspace(ctx.cwd);
    const entries = await menuEntries(ctx, roster, current);
    const expired = expiredFootnotes;
    expiredFootnotes = 0; // 脚注只出现一次（ADR-0025 D6）
    await sendTextReply(msg, buildResumeMenu(entries, expired));
    pendingOptions = {
      stage: "resume",
      options: createWechatOptionSet<OptionAction>(
        entries.map((entry) => ({
          number: entry.number,
          value: { kind: "switch" as const, path: entry.path, label: entry.label },
        })),
      ),
    };
    log.info("resume menu sent", { listed: entries.length, busy: !ctx.isIdle() });
  }

  /** 选项命中后的动作：会话操作都在这里收口，不进 Turn。 */
  async function runOptionAction(
    action: OptionAction,
    msg: IncomingMessage,
    ctx: ExtensionContext,
    stage: "resume" | "archive-confirm" | "archive-destination" | "history",
  ): Promise<void> {
    switch (action.kind) {
      case "switch": {
        if (action.path === currentSessionPath(ctx)) {
          await sendTextReply(msg, buildAlreadyHere());
          return;
        }
        const roster = rosterStore.workspace(ctx.cwd);
        if (!action.insertIfMissing && !isListed(roster, action.path)) {
          log.warn("session option target no longer listed", { stage });
          if (stage === "archive-destination") {
            // 必选步骤保留待定状态，只重发选项。
            await sendDestinationMenu(ctx, msg);
            return;
          }
          await sendTextReply(msg, buildTargetExpired());
          await sendResumeMenu(ctx, msg);
          return;
        }
        await requestReplace(
          {
            kind: "switch",
            sessionPath: action.path,
            label: action.label,
            ...(action.insertIfMissing ? { insertIfMissing: true } : {}),
          },
          msg,
        );
        return;
      }
      case "new": {
        await requestReplace({ kind: "new" }, msg);
        return;
      }
      case "archive-confirm": {
        const current = currentSessionPath(ctx);
        const listed = rosterStore.workspace(ctx.cwd).sessions.length;
        let released = false;
        let archived: WorkspaceRoster;
        // ADR-0018：归档与「进入去向选择」要在一次持久化更新里生效，写入成功后才回执。
        try {
          archived = await rosterStore.updatePersisted(ctx.cwd, (before) => {
            const result = archiveSession(before, current);
            released = result.released;
            return result.roster;
          });
        } catch (e) {
          log.error("session archive not persisted", { error: String(e) });
          await sendTextReply(msg, buildArchiveNotPersisted());
          return;
        }
        if (!released) {
          // 展示确认提示后当前会话已变（如 TUI 切走）：没有名额可释放，不得谎报已归档、
          // 也不得进入去向选择（ADR-0018）。
          log.warn("session archive had nothing to release", { listedBefore: listed });
          await sendTextReply(msg, buildArchiveNothingToRelease());
          return;
        }
        log.info("session archived", {
          listedBefore: listed,
          archived: archived.archived.length,
          listed: archived.sessions.length,
        });
        await sendDestinationMenu(ctx, msg);
        return;
      }
    }
  }

  /**
   * 微信会话操作的入口（ADR-0020）：数字选项与「必选去向」在这里拦下，
   * 不进归组、不产生 Turn。返回 `true` = 这条消息已被消费。
   */
  async function handleSessionInteraction(
    msg: IncomingMessage,
    intent: CommandIntent,
    ctx: ExtensionContext,
  ): Promise<boolean> {
    if (pendingOptions) {
      const stage = pendingOptions.stage;
      const options = pendingOptions.options;
      const resolution = options.resolve(msg.text);
      if (resolution.kind === "miss") {
        const isNewCommand = intent.kind === "native" && intent.id === "new";
        // 必选去向：正文与 /new 都改为重发选项（不送去 pi）。其它原生命令照常执行——
        // 否则去向阶段连 stop / status 都被堵住（ADR-0021 要求 stop 始终可用）。
        if (stage === "archive-destination" && (intent.kind !== "native" || isNewCommand)) {
          await sendDestinationMenu(ctx, msg);
          return true;
        }
        // 普通选择：结束这次选择，按正常输入路由。
        pendingOptions = null;
        return false;
      }
      pendingOptions = null;
      if (resolution.kind === "cancel") {
        log.info("session option cancelled", { stage });
        await sendTextReply(msg, buildOptionCancelled());
        return true;
      }
      await runOptionAction(resolution.value, msg, ctx, stage);
      return true;
    }

    // 归档后尚未选定去向（例如重连后）：下一条普通正文或 /new 先发最新选项，
    // 旧编号不生效（ADR-0018 的重连规则）。
    const roster = rosterStore.workspace(ctx.cwd);
    if (
      roster.pendingDestination &&
      (intent.kind === "message" || (intent.kind === "native" && intent.id === "new"))
    ) {
      await sendDestinationMenu(ctx, msg);
      return true;
    }
    return false;
  }

  // ── Inactivity timeout ───────────────────────────────────────────────

  const onInactivityTimeout = () => {
    const turn = startedWechatTurn;
    if (!turn || !connected || recoveringSession) return;
    const secs = effectiveTimeoutSeconds(userConfig, projectConfig);
    // 通知文案集中在 origin.ts（adr/0016）：调用点只传结构化参数。
    void sendTextReply(
      turn.reply,
      bridgeNotices.inactivityTimeout(secs, latestPartialText || null),
    );
    log.info("inactivity timeout notified", {
      userId: turn.reply.userId,
      seconds: secs,
    });
    metrics.stalled();
  };

  // ── Status rendering ─────────────────────────────────────────────────

  function updateStatus(ctx: ExtensionContext): void {
    const theme = ctx.ui.theme;
    const label = theme.fg("accent", "wechat");
    if (stopping) {
      ctx.ui.setStatus("wechat", `${label} ${theme.fg("warning", "stopping")}`);
      return;
    }
    const status = deriveStatus({
      connected,
      connecting,
      active: activeTurn !== null,
      queuedCount: pendingTurns.length,
      error: bridgeError,
    });
    // 待补发条数（ADR-0026 D5）：只算「推送没成功、还没补发」的，让用户不必记得敲 /refresh。
    const pendingSuffix =
      pendingUndelivered > 0
        ? theme.fg("muted", ` +${pendingUndelivered} pending`)
        : "";
    switch (status.kind) {
      case "disconnected":
        ctx.ui.setStatus(
          "wechat",
          `${label} ${theme.fg("muted", "disconnected")}`,
        );
        break;
      case "connecting":
        ctx.ui.setStatus(
          "wechat",
          `${label} ${theme.fg("warning", "connecting")}`,
        );
        break;
      case "connected":
        ctx.ui.setStatus(
          "wechat",
          `${label} ${theme.fg("success", "connected")}${pendingSuffix}`,
        );
        break;
      case "processing": {
        const queued =
          status.queued > 0
            ? theme.fg("muted", ` +${status.queued} queued`)
            : "";
        ctx.ui.setStatus(
          "wechat",
          `${label} ${theme.fg("accent", "processing")}${queued}${pendingSuffix}`,
        );
        break;
      }
      case "error":
        ctx.ui.setStatus(
          "wechat",
          `${label} ${theme.fg("error", "error")} ${theme.fg("muted", status.message)}`,
        );
        break;
    }
  }

  // ── Reply helpers ────────────────────────────────────────────────────

  async function sendTextReply(
    reply: IncomingMessage,
    text: string,
  ): Promise<void> {
    if (!bot) return;
    // 桥自写的纯文本（菜单、回执）**不清洗**：stripMarkdown 会把 `1. 选项` 的编号吃掉
    // （SDK 的 ordered-list 规则），菜单就失去可回复的序号。模型正文走 sendAssistantText。
    await bot.reply(reply, text);
  }

  /** 模型正文：微信不渲染 markdown，发送前清洗标记（与 SDK 的 stripMarkdown 一致）。 */
  async function sendAssistantText(
    reply: IncomingMessage,
    text: string,
  ): Promise<void> {
    if (!bot) return;
    await bot.reply(reply, stripMarkdown(text));
  }

  async function notifySendFailure(
    turn: WechatTurn,
    error: string,
  ): Promise<void> {
    if (!bot) return;
    try {
      await sendTextReply(turn.reply, bridgeNotices.sendFailure(error));
    } catch (cause) {
      log.warn("wechat failure notice not delivered", {
        userId: turn.reply.userId,
        error: String(cause),
      });
    }
  }

  async function failUnconfirmedTurn(turn: WechatTurn, reason: "timeout" | "local-input" | "settled"): Promise<void> {
    clearClaim();
    activeTurn = null;
    claimedTurn = null;
    if (!turn.turnId) forgetClientIdList(turn.clientIds ?? []);
    const error = "Pi did not start the WeChat turn";
    if (connected && !recoveringSession) bridgeError = error;
    metrics.dropped();
    log.warn("wechat turn start not confirmed", { userId: turn.reply.userId, reason });
    if (connected && !recoveringSession) await notifySendFailure(turn, error);
  }

  async function sendAttachments(turn: WechatTurn): Promise<void> {
    if (!bot) return;
    for (const filePath of turn.queuedAttachments) {
      try {
        const data = await readFile(filePath);
        const fileName = basename(filePath);
        await bot.reply(turn.reply, { file: data, fileName });
      } catch {
        await bot.reply(
          turn.reply,
          bridgeNotices.attachmentFailed(basename(filePath)),
        );
      }
    }
  }

  async function buildStatusText(ctx: ExtensionContext): Promise<string> {
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalCost = 0;

    for (const entry of ctx.sessionManager.getEntries()) {
      const message = (
        entry as {
          type?: string;
          message?: { role?: string; usage?: UsageLike };
        }
      ).message;
      if (
        (entry as { type?: string }).type !== "message" ||
        message?.role !== "assistant"
      )
        continue;
      const usage = message.usage;
      if (!usage) continue;
      totalInput += usage.input ?? 0;
      totalOutput += usage.output ?? 0;
      totalCacheRead += usage.cacheRead ?? 0;
      totalCacheWrite += usage.cacheWrite ?? 0;
      totalCost += usage.cost?.total ?? 0;
    }

    const usage = ctx.getContextUsage();
    const lines: string[] = [];
    if (ctx.model) {
      lines.push(`Model: ${ctx.model.provider}/${ctx.model.id}`);
    }
    const tokenParts: string[] = [];
    if (totalInput) tokenParts.push(`↑${formatTokens(totalInput)}`);
    if (totalOutput) tokenParts.push(`↓${formatTokens(totalOutput)}`);
    if (totalCacheRead) tokenParts.push(`R${formatTokens(totalCacheRead)}`);
    if (totalCacheWrite) tokenParts.push(`W${formatTokens(totalCacheWrite)}`);
    if (tokenParts.length > 0) lines.push(`Usage: ${tokenParts.join(" ")}`);
    const usingSubscription = ctx.model
      ? ctx.modelRegistry.isUsingOAuth(ctx.model)
      : false;
    if (totalCost || usingSubscription) {
      lines.push(
        `Cost: $${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`,
      );
    }
    if (usage) {
      const contextWindow =
        usage.contextWindow ?? ctx.model?.contextWindow ?? 0;
      const percent =
        usage.percent === null ? "?" : `${usage.percent.toFixed(1)}%`;
      lines.push(`Context: ${percent}/${formatTokens(contextWindow)}`);
    } else {
      lines.push("Context: unknown");
    }
    if (lines.length === 0) lines.push("No usage data yet.");
    // 远端豁免状态（adr/0014），并区分「没装闸门」与「装了没授权」（ADR-0024）：
    // 两者都读到 off，但处置完全不同——后者要改启动命令，前者本就无需授权。
    const gateMode = confirmGateMode();
    if (gateMode === "armed") {
      lines.push("Exemption: armed — TUI confirmations auto-answer");
    } else if (gateMode === "licensed-idle") {
      lines.push("Exemption: licensed-idle — WeChat bridge not connected");
    } else if (confirmGateAbsent()) {
      lines.push(
        "Exemption: not-gated — no confirm-gate extension; session replace relies on ui_prompt alerts",
      );
    } else if (confirmGateLastError() !== undefined) {
      lines.push("Exemption: off — confirm-gate API probe failed; check the pi extension");
    } else {
      lines.push("Exemption: off — start pi with --unattended-confirm");
    }
    if (waitingTuiPrompt) {
      lines.push(`TUI prompt: waiting (${waitingTuiPrompt.kind})`);
    }
    // 当前 run 归属（adr/0016）：来源靠 claim 判定，不靠 prompt 文本。
    lines.push(`Origin: ${originLabel(runOrigin)}`);
    // 可恢复名单占用（ADR-0018 的 P1 验收）：当前会话在不在名单里一目了然。
    const roster = rosterStore.workspace(ctx.cwd);
    const currentPath = currentSessionPath(ctx);
    lines.push(
      `Sessions: ${roster.sessions.length}/${ROSTER_LIMIT}${isListed(roster, currentPath) ? " (current listed)" : " (current not listed)"}`,
    );
    // 待补发条数（ADR-0026 D5）：手机上唯一能自查「有没有没送到的东西」的地方。
    // 状态栏在 pi 侧，用户看手机时看不到；这一行与它的口径一致（推送没成功、待补发）。
    lines.push(
      pendingUndelivered > 0
        ? `Undelivered: ${pendingUndelivered} pending — /refresh, or any WeChat message, catches up`
        : "Undelivered: none",
    );
    const bridge = formatBridgeCounters(metrics.snapshot());
    if (bridge) lines.push(bridge);
    return lines.join("\n");
  }

  function helpText(): string {
    const native: HelpCommandEntry[] = [];
    for (const c of NATIVE_COMMANDS) {
      if (!enabledFor(c.id, c.exempt)) continue;
      native.push({
        trigger: c.id === "stop" ? "/stop（esc）" : c.tokens[0],
        description: c.description,
      });
    }
    const plugin: HelpCommandEntry[] = [...pluginSources.keys()]
      .filter((name) => enabledFor(name, false))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        trigger: `/${name}`,
        description: pluginDescriptions.get(name) ?? "",
      }));
    return buildHelpText({
      timeoutSeconds: effectiveTimeoutSeconds(userConfig, projectConfig),
      native,
      plugin,
    });
  }

  // ── Turn construction ────────────────────────────────────────────────

  async function buildWechatTurn(
    messages: IncomingMessage[],
    historyTurns: WechatTurn[] = [],
  ): Promise<WechatTurn> {
    const contents = await Promise.all(
      messages.map((m) => buildPiContent(m, bot!)),
    );
    const folded = foldQueuedTurns(
      mergeSplitContents(contents),
      historyTurns.map((t) => t.content),
    );
    const prefixed = withWechatPrefix(folded);
    const reply = messages[messages.length - 1]!;
    // 时间行取报文自身的平台时间：积压消息因此显示「几小时前」而不是「现在」。
    const timeLine = timeInjector.resolveLine(
      reply.userId,
      new Date(reply.timestamp),
      new Date(),
    );
    return {
      reply,
      content: withTimeLine(prefixed, timeLine),
      queuedAttachments: [],
      // 拆包批次带多个：整批作为一条逻辑消息结算（adr/0015）。
      clientIds: clientIdsOf(messages),
    };
  }

  // ── Serialised turn pump ───────────────────────────────────────────
  // pi's agent run drains followUp messages into the SAME run, so a burst of
  // WeChat messages would collapse into one agent_settled (dropping replies).
  // Keep exactly one turn in flight; agent_settled advances the queue.

  async function pumpTurn(): Promise<void> {
    if (!connected || recoveringSession || activeTurn || sendingReply || queuedHistoryCount || !pendingTurns.length) return;
    if (!inboundContext?.isIdle()) {
      if (!pumpTimer) {
        pumpTimer = setTimeout(() => {
          pumpTimer = null;
          if (connected) void trackInbound(pumpTurn()).catch((error) => log.error("wechat queue dispatch failed", { error: String(error) }));
        }, 300);
      }
      return;
    }
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = null;
    const turn = pendingTurns.shift();
    if (!turn) return;
    noteQueueDepth();
    activeTurn = turn;

    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
      try {
        // 认领这次 run（adr/0016）：来源判定靠 claim，不靠 prompt 文本。
        pendingClaim = { turn, text: typeof turn.content === "string" ? turn.content : turn.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") };
        const checkStart = () => {
          if (activeTurn !== turn || startedWechatTurn === turn) return;
          // pi 已发出匹配 input 且正在启动（例如启动前压缩）：不能把正在执行的工作当成丢失。
          const compacting = claimCompactionSignal && !claimCompactionSignal.aborted;
          if (claimedTurn === turn && (compacting || (inboundContext && !inboundContext.isIdle()))) {
            claimTimer = setTimeout(checkStart, CLAIM_TTL_MS);
            return;
          }
          void trackInbound(failUnconfirmedTurn(turn, "timeout").then(() => pumpTurn()))
            .catch((error) => log.error("wechat queue dispatch failed", { error: String(error) }));
          if (connected && inboundContext) updateStatus(inboundContext);
        };
        claimTimer = setTimeout(checkStart, CLAIM_TTL_MS);
        await pi.sendUserMessage(turn.content, {
          deliverAs: "followUp",
          ...(turn.expandPromptTemplates
            ? { expandPromptTemplates: true }
            : {}),
        });
        log.debug("sent turn to pi", { userId: turn.reply.userId });
        return;
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        if (attempt < MAX_SEND_ATTEMPTS) {
          const delayMs = SEND_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
          log.warn("sendUserMessage failed — retrying", {
            userId: turn.reply.userId,
            attempt,
            delayMs,
            error,
          });
          // 这次 attempt 没走通（多半连 input 事件都没发出来）：claim 立刻撤掉再重试。
          // 留到重试 sleep 之后，这段窗口里的一次本地输入会消费掉它、被误判成
          // channel-input（adr/0016）。
          clearClaim();
          await sleep(delayMs);
          if (!connected || recoveringSession || activeTurn !== turn) return;
          continue;
        }
        // 最终失败：丢弃该 turn（不再 unshift 否则会无限重试同一条），
        // 通知微信用户并置错误状态。写 settled 标记生命周期终结（adr/0011）。
        activeTurn = null;
        // 这次 sendUserMessage 没有走通（多半连 input 事件都没发出来）：claim 必须撤掉，
        // 否则残留到 TTL 之后会把随后的本地输入误判成 channel-input（adr/0016）。
        clearClaim();
        bridgeError = error;
        await settleTurn(turn);
        metrics.dropped();
        log.error("failed to send turn to pi after retries", {
          userId: turn.reply.userId,
          attempts: MAX_SEND_ATTEMPTS,
          error,
        });
        await notifySendFailure(turn, error);
        return;
      }
    }
  }

  /**
   * 回放的归属闸门（ADR-0021）：工作目录与目标 pi 会话都必须与当前一致。
   * 旧记录没有这两个字段，视为无法证明归属——不提交给当前会话。
   */
  function replayOwnedByCurrent(entry: { cwd?: string; sessionPath?: string }, ctx: ExtensionContext): boolean {
    const current = currentSessionPath(ctx);
    if (!entry.cwd || !entry.sessionPath || !current) return false;
    return entry.cwd === ctx.cwd && entry.sessionPath === current;
  }

  // 崩溃回放（adr/0011）：重放 journal 中「有 admitted 无 settled」的文本 turn。
  // 回放的 turn 已 admitted（即已授权），绕过鉴权与欢迎语，直接入队处理。
  async function replayJournalTurns(): Promise<void> {
    const entries = await journal.replayUnsettled();
    const ctx = inboundContext;
    if (!ctx) return;
    let skipped = 0;
    for (const entry of entries) {
      if (!replayOwnedByCurrent(entry, ctx)) {
        // 归属不符或无法证明：不交给当前会话（ADR-0021）。
        skipped++;
        log.warn("journal entry skipped — session ownership not proven", {
          turnId: entry.turnId,
          cwd: entry.cwd,
          hasSessionPath: Boolean(entry.sessionPath),
        });
        continue;
      }
      for (const clientId of entry.clientIds) seen.remember(clientId);
    }
    for (const entry of entries) {
      if (!connected) break;
      if (!replayOwnedByCurrent(entry, ctx)) continue;
      if (entry.buffered && entry.clientIds.length && entry.clientIds.every((id) => seen.isPersisted(id))) {
        await journal.settle(entry.turnId);
        continue;
      }
      const msg: IncomingMessage = {
        userId: entry.userId,
        text: entry.text,
        type: "text",
        timestamp: new Date(entry.timestamp || Date.now()),
        images: [],
        voices: [],
        files: [],
        videos: [],
        // SAFETY: 文本回放不访问 raw——buildPiContent 对 type === "text" 直接返回 msg.text。
        raw: {} as unknown as IncomingMessage["raw"],
        _contextToken: entry.contextToken,
      };
      if (entry.buffered) {
        const clientId = entry.clientIds[0];
        if (clientId) msg.raw = { client_id: clientId } as IncomingMessage["raw"];
        bufferedIds.set(msg, entry.turnId);
        if (clientId) bufferedByClientId.set(clientId, entry.turnId);
        const now = Date.now();
        const result = groups.admit(msg, {
          platformTimeMs: msg.timestamp.getTime(), textLength: msg.text.length, isCommand: false,
        }, now);
        if (result.kind === "immediate") await admitMessageTurn([msg], inboundContext!);
        continue;
      }
      const turn = await buildWechatTurn([msg]);
      turn.turnId = entry.turnId;
      turn.clientIds = entry.clientIds;
      pendingTurns.push(turn);
      noteQueueDepth();
      metrics.replayed();
      log.info("replayed turn from journal", {
        turnId: entry.turnId,
        userId: entry.userId,
      });
    }
    if (inboundContext) scheduleGroupFlush(inboundContext);
    await journal.compact();
  }

  // ── Native command handlers ──────────────────────────────────────────

  let replacePromptReply: IncomingMessage | null = null;

  /**
   * 真正的会话替换（新建或切入）：由内部命令 handler 调用，拿到的是**命令级** ctx。
   *
   * 为什么绕一圈：pi 1.4 起，`newSession`/`switchSession`/`fork` 只挂在 `ExtensionCommandContext` 上，
   * 而桥日常持有的是事件 ctx（session_start / bot 回调）——会话替换后重连的实例里
   * `ctx.newSession` 根本不存在。详见 adr/0014。
   */
  async function performReplace(cmdCtx: ExtensionCommandContext): Promise<void> {
    const request = pendingReplace;
    pendingReplace = null;
    // 防误触：TUI 里手敲内部命令不产生任何副作用；过期请求同样丢弃（派发是发后不管，
    // handler 未被派发时请求会残留，见 adr/0014）。
    const ageMs = request ? Date.now() - request.at : 0;
    if (!request || ageMs > PENDING_REPLACE_TTL_MS) {
      cmdCtx.ui.notify(`${INTERNAL_SESSION_COMMAND} 仅由微信桥调用，已忽略`, "warning");
      log.warn("internal session command invoked without a live WeChat request", { ageMs });
      return;
    }

    const { action, msg } = request;
    // 「已受理」回执已在派发点发出（见 adr/0014 补充 4）；切换的分隔提示留到重连后。
    pendingAfterReconnect =
      action.kind === "new"
        ? { kind: "new-ack", reply: msg }
        : {
            kind: "switch",
            reply: msg,
            label: action.label,
            ...(action.insertIfMissing ? { insertIfMissing: true } : {}),
          };

    try {
      if (action.kind === "switch") {
        // Pi 宿主的失效目录选择器不发 ui_prompt_*；在调用切换前按 Pi 的口径读取目标目录。
        const targetCwd = SessionManager.open(action.sessionPath).getCwd();
        if (!(await stat(targetCwd)).isDirectory()) {
          throw new Error(`Session working directory is not a directory: ${targetCwd}`);
        }
      }
      replacePromptReply = msg;
      const result =
        action.kind === "new"
          ? await cmdCtx.newSession()
          : await cmdCtx.switchSession(action.sessionPath);
      replacePromptReply = null;
      if (result && result.cancelled) {
        // pi 侧取消了替换：会话未变，必须回滚待发通知，否则下一次真实 session_start
        // 会误触发重连并补发过期回执（adr/0014 D4）。
        pendingAfterReconnect = null;
        clearSwitchWaitNotice();
        log.info("session replace cancelled by extension", { kind: action.kind });
        const resend = heldMessages.length ? " Messages sent while waiting were not delivered; please resend them." : "";
        await dropHeldMessages("replace-cancelled");
        await sendTextReply(
          msg,
          (action.kind === "new" ? buildNewSessionCancelled() : buildSwitchCancelled()) + resend,
        );
        return;
      }
      log.info("session replaced", {
        kind: action.kind,
        via: INTERNAL_SESSION_COMMAND,
      });
    } catch (e) {
      replacePromptReply = null;
      pendingAfterReconnect = null;
      clearSwitchWaitNotice();
      const error = e instanceof Error ? e.message : String(e);
      log.error("session replace failed", { kind: action.kind, error });
      await dropHeldMessages("replace-failed");
      await sendTextReply(
        msg,
        action.kind === "new"
          ? `Failed to start new session: ${error}`
          : buildSwitchFailed(error),
      );
    }
  }

  /**
   * 执行微信端原生命令。
   * @returns `true` = ctx 已不可再用（`/new` 已派发，会话替换随时发生，调用方必须立即停止访问 ctx）。
   */
  async function handleNativeCommand(
    id: NativeCommandId,
    msg: IncomingMessage,
    ctx: ExtensionContext,
    args?: string,
  ): Promise<boolean> {
    const cmd = nativeCommandById(id);
    if (!enabledFor(id, cmd.exempt)) {
      await sendTextReply(
        msg,
        `命令 /${id} 未在微信端启用（用 /wechat-setting 配置）。`,
      );
      return false;
    }

    switch (id) {
      case "stop": {
        if (currentAbort) {
          // 只标记此刻已入队的 Turn；归组中的报文和尚未到达的 Turn 不属于历史。
          queuedHistoryCount = pendingTurns.length;
          currentAbort();
          updateStatus(ctx);
          await sendTextReply(msg, "Aborted current turn.");
        } else {
          await sendTextReply(msg, "No active turn.");
        }
        return false;
      }
      case "reload": {
        // pi 侧硬限制：agent 在跑时不能 reload。
        if (!ctx.isIdle()) {
          await sendTextReply(msg, buildReloadBusy());
          return false;
        }
        // 会话替换（切换 / 新建）的交接是进程内的：reload 会把它和待发通知、暂存正文一起丢掉
        // （pendingReplace 也会在 session_shutdown 里被清），所以等它结束再重载。
        const replaceInFlight =
          pendingAfterReconnect !== null ||
          (pendingReplace !== null &&
            Date.now() - pendingReplace.at <= PENDING_REPLACE_TTL_MS);
        if (replaceInFlight) {
          await sendTextReply(msg, buildReloadSwitchPending());
          return false;
        }
        if (!internalCommandReady(INTERNAL_RELOAD_COMMAND)) {
          log.error("internal command unavailable — refusing reload", {
            command: INTERNAL_RELOAD_COMMAND,
          });
          await sendTextReply(msg, buildInternalCommandMissing(INTERNAL_RELOAD_COMMAND));
          return false;
        }
        // 回执必须在 reload 之前送达：一旦开始，本次连接就被旧实例收掉，再发就来不及了。
        await sendTextReply(msg, buildReloadStarting());
        // 去重键先落盘：重载后平台若重投这条 /reload，不能再重载一次（ADR-0015）。
        persistClientIds(clientIdsOf([msg]));
        reloadRequestedAt = Date.now();
        log.info("reload requested", { userId: msg.userId, via: INTERNAL_RELOAD_COMMAND });
        try {
          pi.sendUserMessage(`/${INTERNAL_RELOAD_COMMAND}`, {
            expandPromptTemplates: true,
          });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          log.error("reload dispatch failed", { error });
          await sendTextReply(msg, buildReloadDispatchFailed(error));
          return false;
        }
        // 派发已出：本实例随后会被 reload 收掉，调用方不得再用这个 ctx（同 /new 的契约）。
        return true;
      }
      case "compact": {
        if (!ctx.isIdle()) {
          await sendTextReply(
            msg,
            'Cannot compact while pi is busy. Send "stop" first.',
          );
          return false;
        }
        ctx.compact({
          onComplete: () => {
            void sendTextReply(msg, "Compaction completed.");
          },
          onError: (error) => {
            void sendTextReply(
              msg,
              `Compaction failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        });
        await sendTextReply(msg, "Compaction started.");
        return false;
      }
      case "status": {
        await sendTextReply(msg, await buildStatusText(ctx));
        return false;
      }
      case "refresh": {
        // 补发（ADR-0026 D3/D6）：把推送失败的未送达回复按顺序发来。
        // 不产生 Turn、不写 pi 对话历史——与会话操作同一性质。
        const catchUp = await flushUndelivered(msg, ctx, "refresh");
        if (!ctx.isIdle()) {
          // 有活动轮次：补完再附一行进度，不打断 run。
          await sendTextReply(
            msg,
            bridgeNotices.undeliveredProgress(
              catchUp.sent,
              latestPartialText ? textPreviewFor({ text: latestPartialText, type: "text" }) : null,
            ),
          );
        } else if (catchUp.sent === 0 && !catchUp.failed && catchUp.missing === 0) {
          // 只有「本来就没有待补发的」才回这句。补发失败时已经发过「补发失败，仍保留待下次补发」，
          // 正文已被裁剪时也已经发过「无法补发」——任一情况下再补一句「没有未送达的回复。」
          // 都是自相矛盾（用户会以为东西还在）。
          await sendTextReply(msg, bridgeNotices.undeliveredNone());
        }
        updateStatus(ctx);
        return false;
      }
      case "new": {
        if (!ctx.isIdle()) {
          await sendTextReply(
            msg,
            'Cannot start a new session while pi is busy. Send "stop" first.',
          );
          return false;
        }
        // 拒绝之前先做过期淘汰（ADR-0025 D3 的第 3 个入口）：满额的痛点在这里最直接——
        // 用一句「先 /archive」逼用户删掉一个会话，而其中几条可能只是长期没用过。
        // 淘汰不改变「满额不自动淘汰」的语义（ADR-0018）：它只处理窗口外的那几条。
        await expireRoster(ctx, "menu");
        // 名单满额就不新建（ADR-0018）：不自动淘汰，也不把旧会话当成已归档。
        const current = currentSessionPath(ctx);
        const blocker = newSessionBlocker(rosterStore.workspace(ctx.cwd), current);
        if (blocker !== "ok") {
          log.info("new session refused — roster full", { blocker, currentListed: blocker === "full-current-listed" });
          await sendTextReply(msg, buildRosterFull(blocker === "full-current-listed"));
          return false;
        }
        await requestReplace({ kind: "new" }, msg);
        return false;
      }
      case "resume": {
        await sendResumeMenu(ctx, msg);
        return false;
      }
      case "history": {
        await sendHistoryMenu(ctx, msg, args?.trim() || undefined);
        return false;
      }
      case "archive": {
        const current = currentSessionPath(ctx);
        const roster = rosterStore.workspace(ctx.cwd);
        if (roster.pendingDestination) {
          // 归档已生效但去向未定：只重发去向，不回滚归档。
          await sendDestinationMenu(ctx, msg);
          return false;
        }
        if (!isListed(roster, current)) {
          await sendTextReply(msg, buildArchiveNothingToRelease());
          return false;
        }
        // 列表读不到只影响展示名（labelFor 退到文件名），不阻断归档确认。
        const infos = await sessionInfos(ctx.cwd);
        // 先送达再认编号（ADR-0020）：确认提示没发出去，就不该受理 1 / 0。
        await sendTextReply(
          msg,
          buildArchiveConfirm(labelFor(infos?.get(current!), current!)),
        );
        pendingOptions = {
          stage: "archive-confirm",
          options: createWechatOptionSet<OptionAction>(
            [{ number: 1, value: { kind: "archive-confirm" } }],
            [0],
          ),
        };
        return false;
      }
      case "help": {
        await sendTextReply(msg, helpText());
        return false;
      }
    }
  }

  // ── Plugin command passthrough ───────────────────────────────────────

  /**
   * 命令穿透（adr/0007）。返回值说明这条消息的生命周期是否已经终结：
   *  - `"done"`：已当场处理完（回执已发），调用方可以落去重标记；
   *  - `"submitted"`：仅提交给 pi，保留内存去重，不能落盘；
   *  - `"turn-queued"`：已展开成 turn 压进队列，报文身份交给 settleTurn 收尾
   *    （adr/0015：派发前落盘会把崩溃后本该重投救回的消息判成重复）。
   */
  async function handlePluginCommand(
    intent: Extract<CommandIntent, { kind: "plugin" }>,
    msg: IncomingMessage,
    ctx: ExtensionContext,
  ): Promise<"done" | "submitted" | "turn-queued"> {
    if (!enabledFor(intent.name, false)) {
      await sendTextReply(
        msg,
        `命令 /${intent.name} 未在微信端启用（用 /wechat-setting 配置）。`,
      );
      return "done";
    }

    if (intent.source === "extension") {
      // 扩展命令：执行其 handler，输出走 ctx.ui / pi.sendMessage，回不到微信。
      // pi 只接收提交，不提供执行结果。同步拒绝允许重投；提交后即使回执失败，也不能再执行一次。
      try {
        pi.sendUserMessage(intent.raw, { expandPromptTemplates: true });
      } catch (e) {
        forgetClientIds([msg]);
        await sendTextReply(
          msg,
          `扩展命令提交失败：${e instanceof Error ? e.message : String(e)}`,
        );
        return "submitted";
      }
      log.info("extension command submitted — completion unconfirmed", { command: intent.name, userId: msg.userId });
      try {
        await sendTextReply(
          msg,
          `已提交扩展命令 /${intent.name}，未确认执行结果。请在 pi 终端查看输出。`,
        );
      } catch (e) {
        log.warn("extension command submission notice failed", { command: intent.name, error: String(e) });
      }
      return "submitted";
    }

    // skill / prompt：展开成普通 turn，回复自然回微信。入队与普通消息一致。
    // 不纳入 journal（adr/0011 仅覆盖对话型文本）：命令可重发，且回放需恢复
    // expandPromptTemplates 语义、复杂度不值。
    const turn: WechatTurn = {
      reply: msg,
      content: intent.raw,
      queuedAttachments: [],
      expandPromptTemplates: true,
      // 报文身份随 turn 走、由 settleTurn 落盘（adr/0015）：命令本身虽然"处理完"了，
      // 但这条消息真正变成回复还在后面，此刻落盘会丢掉崩溃后本该被重投救回的那条。
      clientIds: clientIdsOf([msg]),
    };
    pendingTurns.push(turn);
    noteQueueDepth();
    try {
      await bot!.sendTyping(msg.userId);
    } catch {
      /* non-fatal */
    }
    if (activeTurn) {
      log.debug("queued plugin command", { queued: pendingTurns.length });
    } else {
      await pumpTurn();
    }
    updateStatus(ctx);
    return "turn-queued";
  }

  // ── Message dispatch (command interception + queue) ──────────────────

  async function dispatchMessage(
    msg: IncomingMessage,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (!bot || !connected || recoveringSession) {
      log.warn("message dropped — bridge not connected", {
        userId: msg.userId,
        type: msg.type,
      });
      return;
    }

    // 发送者白名单鉴权（adr/0010）：未授权静默丢弃，只记脱敏日志、不回任何内容；
    // 首用户配对则持久化 allowedUserId，此后白名单锁定、不再自动配对。
    const auth = authorizationState(msg.userId, userConfig.allowedUserId);
    if (auth.kind === "deny") {
      log.warn("message dropped — sender not authorized", {
        userId: msg.userId,
        preview: textPreviewFor({ text: msg.text, type: msg.type }),
      });
      return;
    }
    if (auth.kind === "pair") {
      userConfig = { ...userConfig, allowedUserId: auth.userId };
      void saveUser(userConfig).catch((e) =>
        log.error("persist allowedUserId failed", { error: String(e) }),
      );
      log.info("paired first sender as authorized user", {
        userId: auth.userId,
      });
    }

    lastInboundUserId = msg.userId;
    const intent = classifyCommand(msg.text ?? "", pluginSources);

    // 补发（ADR-0026 D3 的第二层）：入站是最可靠的补发时机——此刻 context_token 刚刚刷新。
    // 先补上一轮没送出去的模型正文，再处理本条（补发不是本条消息的回复，见 ADR-0015）。
    //
    // 两类报文必须豁免，否则它们会被一整轮补发挡在后面：
    //  - `/refresh`（且**确实处于启用状态**）：它自己就会补发，先补一次会让同一条命令补两遍
    //    （第二遍空手而归，还会多回一句「没有未送达」）。关掉 `/refresh` 时不豁免——那条报文
    //    只会回「未在微信端启用」，若也不补发，待补的正文就一条都送不出去。
    //  - stop / esc：ADR-0021 要求「stop 始终可用」，而它的使用场景恰恰是「桥看着像卡住了」，
    //    不能让中止动作排在 20 条补发之后（单条超时 15s，最坏到分钟级）。
    const defersCatchUp =
      intent.kind === "native" &&
      (intent.id === "stop" || (intent.id === "refresh" && enabledFor("refresh", false)));
    if (pendingUndelivered > 0 && !defersCatchUp) {
      await flushUndelivered(msg, ctx, "inbound");
    }

    // 重投去重（adr/0015）：键取报文身份 client_id。放在归组之前——重投的报文既不该
    // 进拆包缓冲，也不该进积压计数。
    const clientId = clientIdOf(msg);
    if (clientId) {
      if (seen.has(clientId)) {
        log.warn("message dropped — duplicate", {
          userId: msg.userId,
          clientId,
          preview: textPreviewFor({ text: msg.text, type: msg.type }),
        });
        return;
      }
      // 只记内存：同进程内的重投立刻被拦，落盘留到报文真正处理完（persistClientIds）。
      // 提前落盘会让「崩溃/关闭丢弃在派发前」的报文被重投当成重复丢掉（adr/0015）。
      seen.remember(clientId);
    }

    // 微信会话操作（ADR-0020）：数字选项与必选去向在这里拦下——不归组、不进 Turn、
    // 不写 pi 历史。命中就当场终结这条报文。
    if (await handleSessionInteraction(msg, intent, ctx)) {
      persistClientIds(clientIdsOf([msg]));
      return;
    }

    // 切换还没完成（ADR-0021）：正文先等着，不落给旧会话；目标就绪且分隔提示送达后再派发。
    if (isSwitchPending() && intent.kind === "message") {
      holdMessage(msg);
      return;
    }

    // 当前 pi 会话不在微信名单时，正文不写进去（ADR-0018）。
    // 名单为空（从未启用）或拿不到会话路径时不判定，不编造限制。
    if (intent.kind === "message") {
      const current = currentSessionPath(ctx);
      const roster = rosterStore.workspace(ctx.cwd);
      if (current && roster.sessions.length > 0 && !isListed(roster, current)) {
        log.warn("message dropped — current session not in WeChat roster", {
          userId: msg.userId,
        });
        await sendTextReply(msg, buildOutsideRoster());
        persistClientIds(clientIdsOf([msg]));
        return;
      }
    }

    // 入站归组（adr/0015）：控制命令不受缓冲阻塞；拆包/积压由 flushGroups 统一派发。
    const decision = groups.admit(
      msg,
      {
        platformTimeMs: msg.timestamp.getTime(),
        textLength: msg.type === "text" ? (msg.text ?? "").length : 0,
        isCommand: intent.kind !== "message",
      },
      Date.now(),
    );
    if (decision.kind === "held") {
      await persistBufferedText(msg);
      if (!connected || recoveringSession) return;
      log.info("inbound message buffered", {
        userId: msg.userId,
        ...groups.snapshot(),
      });
      scheduleGroupFlush(ctx);
      return;
    }

    // 归组派发进行中：本批尚未派发的条目已经移出状态机，此刻立即派发会插到它们前面。
    // 先按到达顺序暂存，等本批收尾后由 deliverDeferred 补发（adr/0015 的保序要求）。
    if (deliveringGroups && intent.kind === "message") {
      deferredDispatches.push({ msg, intent, ctx });
      await persistBufferedText(msg);
      log.debug("dispatch deferred — group batch in flight", {
        userId: msg.userId,
        pending: deferredDispatches.length,
      });
      return;
    }

    try {
      await dispatchAdmitted(msg, intent, ctx);
    } catch (e) {
      // 报文已从派发入口取出但没走通（媒体下载抛错、回复失败等）：撤销去重键，
      // 让平台重投还能救回；否则它会被判成重复而彻底消失（adr/0015）。
      forgetClientIds([msg]);
      log.error("dispatch failed — message lost", {
        userId: msg.userId,
        error: String(e),
      });
    }
  }

  /**
   * 已准入消息的派发：欢迎语 + 命令路由 + 普通 turn 入队。
   * 与 dispatchMessage 分开，是因为归组收束后的积压/拆包批次要绕过鉴权、去重与归组，
   * 直接落到「入队」这一步。
   */
  async function dispatchAdmitted(
    msg: IncomingMessage,
    intent: CommandIntent,
    ctx: ExtensionContext,
  ): Promise<void> {
    await sendWelcomeIfNeeded(msg, intent);

    log.info(
      intent.kind === "message"
        ? "message received"
        : `command: ${intent.kind === "native" ? intent.id : `plugin:${intent.name}`}`,
      {
        userId: msg.userId,
        type: msg.type,
        preview: textPreviewFor({ text: msg.text, type: msg.type }),
      },
    );

    if (intent.kind === "native") {
      // /new 派发后会话随时会被替换、旧 ctx 随即 invalidate（pi 1.4 起 dispose →
      // runner.invalidate），而替换完成时机不可观测（sendUserMessage 是发后不管）。
      // 因此由返回值告知「ctx 已不可再用」，直接退出，别再用 stale ctx 刷状态。
      const handled = await handleNativeCommand(intent.id, msg, ctx, intent.args);
      // 命令不进 journal，所以它的报文身份在这里收尾（turn 由 settleTurn 收尾）。
      persistClientIds(clientIdsOf([msg]));
      if (handled) return;
      updateStatus(ctx);
      return;
    }
    if (intent.kind === "plugin") {
      const outcome = await handlePluginCommand(intent, msg, ctx);
      // skill / prompt 已展开成 turn：报文身份随 turn 走，由 settleTurn 落盘（adr/0015）。
      if (outcome === "done") persistClientIds(clientIdsOf([msg]));
      return;
    }

    await admitMessageTurn([msg], ctx);
  }

  /** 每次（重）连接后该用户首条消息回发一次 /help；首条本身就是 /help 时不重复（adr/0009）。 */
  async function sendWelcomeIfNeeded(
    msg: IncomingMessage,
    intent: CommandIntent,
  ): Promise<void> {
    if (welcomedUsers.has(msg.userId)) return;
    welcomedUsers.add(msg.userId);
    if (intent.kind === "native" && intent.id === "help") return;
    try {
      // 欢迎语是「用户没问就来的」→ 带 [bridge] 前缀（adr/0016）。
      await sendTextReply(msg, withBridgeNoticePrefix(helpText()));
    } catch (e) {
      log.warn("welcome message failed", {
        userId: msg.userId,
        error: String(e),
      });
    }
  }

  /** 游标可能已经推进；先记录还没归组的正文，成功准入后在同一条记录里替换。 */
  async function persistBufferedText(msg: IncomingMessage): Promise<void> {
    if (msg.type !== "text") return;
    const clientId = clientIdOf(msg);
    const existing = bufferedByClientId.get(clientId);
    if (existing) {
      bufferedIds.set(msg, existing);
      return;
    }
    const turnId = randomUUID();
    const owner = inboundContext
      ? { cwd: inboundContext.cwd, sessionPath: currentSessionPath(inboundContext) }
      : {};
    const work = journal.admit({
      turnId, userId: msg.userId, text: msg.text ?? "", type: "text",
      contextToken: msg._contextToken,
      timestamp: Number.isFinite(msg.timestamp.getTime()) ? msg.timestamp.toISOString() : "",
      clientIds: clientIdsOf([msg]), buffered: true,
      ...owner,
    }).then((saved) => {
      if (saved) {
        bufferedIds.set(msg, turnId);
        if (clientId) bufferedByClientId.set(clientId, turnId);
      }
    });
    bufferedWrites.add(work);
    try {
      await work;
    } finally {
      bufferedWrites.delete(work);
    }
  }

  function bufferedRecords(messages: IncomingMessage[]): string[] {
    return messages.flatMap((msg) => {
      const id = bufferedIds.get(msg) ?? bufferedByClientId.get(clientIdOf(msg));
      return id ? [id] : [];
    });
  }

  /** 把一条或多条报文作为**一个** turn 入队（拆包批次的 messages 长度 > 1）。 */
  async function admitMessageTurn(
    messages: IncomingMessage[],
    ctx: ExtensionContext,
  ): Promise<void> {
    const reply = messages[messages.length - 1]!;

    // Fold any backlog left by a "stop" into this message, then enqueue and
    // send immediately if nothing is in flight.
    // 文本消息先持久准入（admitted）再入队；journal 写失败不阻断（尽力而为）。
    // 拆包批次整批作为**一条** journal 记录：回放时它必须还原成同一个 turn。
    const epoch = transportEpoch;
    const checkConnection = () => {
      if (!connected || recoveringSession || epoch !== transportEpoch) throw new Error("WeChat connection changed");
    };
    checkConnection();
    const historyTurns = pendingTurns.splice(0, queuedHistoryCount);
    queuedHistoryCount = 0;
    noteQueueDepth();
    let turn: WechatTurn;
    try {
      turn = await buildWechatTurn(messages, historyTurns);
      checkConnection();
    } catch (error) {
      pendingTurns.unshift(...historyTurns);
      queuedHistoryCount += historyTurns.length;
      noteQueueDepth();
      throw error;
    }
    const replaces = bufferedRecords(messages);
    if (messages.every((m) => m.type === "text")) {
      const turnId = randomUUID();
      const persisted = await journal.admit({
        turnId,
        userId: reply.userId,
        // 拆包片段是同一条消息被按长度连续切开的，拼回去不该插入分隔符（adr/0015）。
        text: messages.map((m) => m.text ?? "").join(""),
        type: "text",
        contextToken: reply._contextToken,
        timestamp: Number.isFinite(reply.timestamp.getTime()) ? reply.timestamp.toISOString() : "",
        ...(replaces.length ? { replaces } : {}),
        // 回放要靠它还原去重键，否则平台重投与回放撞车时会重复回复（adr/0015）。
        clientIds: clientIdsOf(messages),
        // 归属（ADR-0021）：回放只交给同一个工作目录下的同一个 pi 会话。
        cwd: ctx.cwd,
        ...(currentSessionPath(ctx) ? { sessionPath: currentSessionPath(ctx)! } : {}),
      });
      // 未落盘就不打成功事件、不计数：失败由 onError 的 `journal error` 上报。
      if (!persisted && replaces.length) {
        pendingTurns.unshift(...historyTurns);
        queuedHistoryCount += historyTurns.length;
        noteQueueDepth();
        throw new Error("Could not promote buffered WeChat packets");
      }
      if (persisted) {
        turn.turnId = turnId;
        for (const id of turn.clientIds ?? []) bufferedByClientId.delete(id);
        metrics.admitted();
        log.info("journal admitted", {
          turnId: turn.turnId,
          userId: reply.userId,
          depth: pendingTurns.length,
        });
      }
    }
    try {
      checkConnection();
    } catch (error) {
      // historyTurns 已从队列摘出，关停不会再替它们撤销内存预占。
      for (const folded of historyTurns) forgetClientIdList(folded.clientIds ?? []);
      throw error;
    }
    // 确认新 turn 可以入队后才结束被折叠的历史，避免构造失败时提前去重。
    pendingTurns.push(turn);
    for (const folded of historyTurns) await settleTurn(folded);
    noteQueueDepth();
    // 名单的「最近访问」只算正式对话与成功切入（ADR-0018）。
    rosterStore.update(ctx.cwd, (roster) =>
      touchSession(roster, currentSessionPath(ctx), Date.now()),
    );

    try {
      await bot!.sendTyping(reply.userId);
    } catch {
      /* non-fatal */
    }

    if (activeTurn) {
      log.debug("queued turn for pi", { queued: pendingTurns.length });
    } else {
      await pumpTurn();
    }
    updateStatus(ctx);
  }

  // ── 归组窗口驱动（adr/0015） ──────────────────────────────────────────

  /** 按状态机给出的最近截止点重新布一个定时器；没有待收束内容就撤掉。 */
  function scheduleGroupFlush(ctx: ExtensionContext): void {
    const deadline = groups.nextDeadlineMs();
    if (groupTimer !== null) {
      clearTimeout(groupTimer);
      groupTimer = null;
    }
    if (deadline === undefined || groupFlushNotBefore === Infinity) return;
    groupTimer = setTimeout(() => {
      groupTimer = null;
      // 定时器回调没有 await 它的地方：吞掉 rejection 并记日志，别让它变成未处理拒绝。
      void trackInbound(flushGroups(ctx)).catch((e) =>
        log.error("group flush failed", { error: String(e) }),
      );
    }, Math.max(0, Math.max(deadline, groupFlushNotBefore) - Date.now()));
  }

  /**
   * 桥已断开时丢弃归组缓冲并留痕（adr/0015）。
   *
   * 归组窗口可能在断开边界之后才到期：shutdownBot 能清掉尚未触发的定时器，但取消不了
   * 已经在 await 中的这一轮 flush（转存要写盘 + 发微信通知）。而派发路径依赖 bot 非空
   * （见 admitMessageTurn 里的 bot!），所以宁可在这里明确丢弃
   * 并留痕，也不要半路以 TypeError 的形式丢——那会变成「消息消失」且日志不说人话。
   */
  function dropBufferedIfDisconnected(
    reason: string,
    pendingPackets = 0,
  ): boolean {
    if (bot && connected && !recoveringSession) return false;
    const buffered = groups.snapshot();
    // 缓冲里的报文尚未派发：连同去重键一起丢弃，否则平台重投会被判成重复（adr/0015）。
    forgetClientIds(groups.drainPending().flatMap((group) => group.messages));
    log.warn("inbound buffer dropped — bridge not connected", {
      reason,
      pendingPackets,
      ...buffered,
    });
    return true;
  }

  async function flushGroups(ctx: ExtensionContext): Promise<void> {
    // 重入保护：上一轮还在派发（含暂存补发）时，这一轮只可能是刚布下的定时器到期
    // （派发期间新报文进了缓冲，又调了一次 scheduleGroupFlush）。此刻如果再 flush 一次，
    // 就会把第二批插进上一批半途，顺序照样乱；交给上一轮的收尾统一调度即可。
    if (deliveringGroups || groupFlushNotBefore === Infinity || recoveringSession) return;
    if (dropBufferedIfDisconnected("flush")) return;
    // 从这里开始到 deliverDeferred 结束，新到的消息一律暂存（见 dispatchMessage）：
    // 本批条目已经移出状态机，插队就会破坏「积压在前」的顺序（adr/0015）。
    deliveringGroups = true;
    try {
      await Promise.all(bufferedWrites);
      if (dropBufferedIfDisconnected("flush-before-dispatch")) return;
      if (Date.now() < groupFlushNotBefore) return;
      const { dispatch, overflow } = groups.flush(Date.now());
      if (overflow.length > 0) {
        // 转存本身失败（归档写盘或微信通知）不该牵连下面的 dispatch。
        try {
          await transferBacklogToTui(overflow);
        } catch (e) {
          log.error("backlog transfer failed", { error: String(e) });
        }
      }
      // 转存期间可能已经断开（写盘 + 微信通知都要时间）：这批已从 groups 取出的逻辑消息
      // 同样不能再派发，丢弃必须留痕。
      const pendingPackets = dispatch.reduce((n, g) => n + g.messages.length, 0);
      if (dropBufferedIfDisconnected("flush-after-transfer", pendingPackets)) {
        // dropBufferedIfDisconnected 只撤得掉仍在状态机里的缓冲；这批已被 flush 取出，
        // 去重键必须在这里一并撤销，否则同进程重连后平台重投会被判成重复而静默丢掉
        // （adr/0015：撤销去重键是「报文未处理」的唯一补偿手段）。
        forgetClientIds(dispatch.flatMap((group) => group.messages));
        return;
      }
      // 逐条隔离：一条失败（例如某个媒体下载抛错）不能让同批剩余的逻辑消息一起消失
      // ——它们已经被 groups.flush() 取出，失败即无处可回。
      for (const grouped of dispatch) {
        if (!connected || recoveringSession) {
          forgetClientIds(grouped.messages);
          continue;
        }
        try {
          await deliverGrouped(grouped, ctx);
        } catch (e) {
          // 派发失败 = 这条逻辑消息无处可去（已从 groups 取出、未进 journal）：撤销去重键，
          // 让平台重投还能救回（adr/0015）。
          forgetClientIds(grouped.messages);
          log.error("grouped dispatch failed — message lost", {
            userId: grouped.messages[0]?.userId,
            packets: grouped.messages.length,
            error: String(e),
          });
        }
      }
    } finally {
      // 补发期间 deliveringGroups 仍为 true：这期间新到的消息继续进同一队列，
      // 顺序不会被打成两截。
      try {
        await deliverDeferred();
      } finally {
        deliveringGroups = false;
        if (connected && !recoveringSession) scheduleGroupFlush(ctx);
      }
    }
  }

  /**
   * 补发「归组派发进行中」暂存的实时消息（dispatchMessage 的暂存分支）。
   *
   * 逐条隔离 + 失败撤销去重键：与批次派发同样的理由——这些报文已经被取走，
   * 失败即无处可回，撤销去重键是平台重投唯一能救回它们的前提（adr/0015）。
   */
  async function deliverDeferred(): Promise<void> {
    while (deferredDispatches.length > 0) {
      if (!bot || !connected || recoveringSession) {
        // 派发期间断开：暂存队列里的报文同样不能再派发，撤销去重键 + 留痕。
        const dropped = deferredDispatches.splice(0).map((d) => d.msg);
        forgetClientIds(dropped);
        log.warn("deferred dispatches dropped — bridge not connected", {
          pendingPackets: dropped.length,
        });
        return;
      }
      await Promise.all(bufferedWrites);
      if (!connected || recoveringSession) continue;
      const next = deferredDispatches.shift()!;
      try {
        await dispatchAdmitted(next.msg, next.intent, next.ctx);
      } catch (e) {
        forgetClientIds([next.msg]);
        log.error("deferred dispatch failed — message lost", {
          userId: next.msg.userId,
          error: String(e),
        });
      }
    }
  }

  /** 一条逻辑消息的派发：单条走原路，拆包批次合并成一个 turn、一次回复。 */
  async function deliverGrouped(
    grouped: GroupedMessage<IncomingMessage>,
    ctx: ExtensionContext,
  ): Promise<void> {
    const messages = grouped.messages;
    const last = messages[messages.length - 1];
    if (!last) return;
    const intent = classifyCommand(last.text ?? "", pluginSources);
    if (messages.length > 1) {
      // 拆包批次：一条逻辑消息 = 一个 turn = 一次回复（adr/0015 的不变量）。
      log.info("split batch merged", {
        userId: last.userId,
        chunks: messages.length,
        chars: messages.reduce((n, m) => n + (m.text?.length ?? 0), 0),
      });
      await sendWelcomeIfNeeded(last, intent);
      await admitMessageTurn(messages, ctx);
      return;
    }
    await dispatchAdmitted(last, intent, ctx);
  }

  /**
   * 积压超过上限：整批转存到 pi TUI，微信侧只推一条通知，不逐条回复。
   *
   * 这是「回复数 = 逻辑消息数」的例外（adr/0015）。归档成功才结算暂存报文。
   */
  async function transferBacklogToTui(
    items: GroupedMessage<IncomingMessage>[],
  ): Promise<void> {
    const messages = items.flatMap((g) => g.messages);
    const last = messages[messages.length - 1];
    if (!last) return;
    const oldestAgeSeconds = Math.max(
      0,
      ...items.map((g) => (Date.now() - g.platformTimeMs) / 1000),
    );
    // 上限判据是**逻辑消息**数，所以文案也用同一个口径；报文条数单独说明
    // （一条被拆包的长文会占多个报文，混用会让「25 条超过 20 条上限」自相矛盾）。
    const logicalCount = items.length;
    const packetCount = messages.length;

    // 文字内容落盘、TUI 只放摘要：既守住「不丢消息」，也不让 25×6000 字塞爆上下文。
    // 媒体（图片 / 语音 / 文件 / 视频）不下载、不入档——归档里只有占位文本，文案必须说清楚。
    // 文案本身只在 origin.ts 里有一份（adr/0016），这里只准备结构化参数。
    const archivePath = join(getAgentDir(), `wechat-backlog-${Date.now()}-${randomUUID()}.json`);
    try {
      await mkdir(getAgentDir(), { recursive: true });
      await writeFile(
        archivePath,
        `${JSON.stringify(
          {
            count: logicalCount,
            packetCount,
            oldestAgeSeconds: Math.round(oldestAgeSeconds),
            transferredAt: new Date().toISOString(),
            messages: messages.map((m) => ({
              userId: m.userId,
              type: m.type,
              timestamp: m.timestamp.toJSON(),
              text: m.text,
            })),
          },
          null,
          2,
        )}\n`,
        { encoding: "utf-8", mode: 0o600, flag: "wx", flush: true },
      );
    } catch (e) {
      forgetClientIds(messages);
      bridgeError = "WeChat backlog archive failed";
      log.error("backlog archive write failed", { error: String(e), count: logicalCount, packets: packetCount });
      if (connected && !recoveringSession) await sendTextReply(last, bridgeNotices.backlogArchiveFailed(logicalCount));
      return;
    }
    const records = bufferedRecords(messages);
    if (records.length && !(await journal.settle(randomUUID(), records))) {
      bridgeError = "WeChat backlog archive settlement failed";
      log.error("backlog archive settlement failed", { archivePath, count: logicalCount });
    } else {
      for (const id of clientIdsOf(messages)) bufferedByClientId.delete(id);
    }
    persistClientIds(clientIdsOf(messages));
    log.warn("backlog overflow — archived", { count: logicalCount, packets: packetCount, archivePath });
    if (!connected || recoveringSession) return;

    const digest = messages
      .map(
        (m, i) =>
          `${i + 1}. [${formatTimeInjectionLine(m.timestamp)}] ${textPreviewFor(
            { text: m.text, type: m.type },
          )}`,
      )
      .join("\n");

    try {
      pi.sendMessage({
        customType: "wechat-backlog",
        display: true,
        content: bridgeNotices.backlogTransferredToTui({
          count: logicalCount,
          packetCount,
          limit: groups.maxBacklogTurns,
          oldestAgeSeconds,
          archivePath,
          digest,
        }),
        details: {
          count: logicalCount,
          packets: packetCount,
          oldestAgeSeconds: Math.round(oldestAgeSeconds),
        },
      }, { triggerTurn: false });
    } catch (e) {
      log.error("backlog TUI dispatch rejected", { error: String(e), archivePath });
    }

    await sendTextReply(
      last,
      bridgeNotices.backlogOverflow(
        logicalCount,
        oldestAgeSeconds,
        groups.maxBacklogTurns,
        packetCount,
      ),
    );

  }

  // ── 未送达回复：先推、推不动再补（ADR-0026）───────────────────────────

  /** 最后一条入站报文的发送者：推送目标在 allowedUserId 缺失时的兜底。 */
  let lastInboundUserId: string | undefined;

  /** 待补发条数：状态栏 `+N pending` 的口径 = 推送没成功、等补发的条数。 */
  let pendingUndelivered = 0;

  /**
   * 正在推送中的条目 id（推送是异步的，标记一落盘就可能被入站补发看到）。
   *
   * 少了这个集合会出现**重复发送**：某个 run 刚把标记落盘、`bot.send` 还在飞，此时用户发一句
   * 微信消息 → 入站补发读到同一条标记 → 同一段正文被送两次。补发侧跳过「正在推送」的条目即可，
   * 推送那条自己会记账。
   */
  const pushingNow = new Set<string>();

  /**
   * 当前**分支**的条目（ADR-0026 D2 补充）。
   *
   * 必须用 `getBranch()` 而不是 `getEntries()`：后者是整份会话文件，包含被 fork / rewind 放弃的
   * 分支。读整份文件有两个真实后果：①放弃分支里的 `wechat-undelivered` 会永远算作待补发，
   * 状态栏挂一个清不掉的 `+N pending`；②那个分支里的 assistant 正文可能被当成「最后一条」推到
   * 手机上——把用户已经回退掉的内容发出去。`getBranch()` 从 leaf 回溯，正是当前历史。
   *
   * 因此**不退回 `getEntries()`**：拿不到分支就记一条 warn 并返回空表（这一次不显示 pending
   * 是可接受的降级，把放弃分支的正文推给用户不是）。`ctx.sessionManager` 的类型是
   * `ReadonlySessionManager`，`getBranch` 是必有成员——走到 warn 只可能是回归。
   */
  function entriesOf(ctx: ExtensionContext): EntryLike[] {
    try {
      const branch = ctx.sessionManager?.getBranch();
      if (Array.isArray(branch)) return branch as EntryLike[];
      log.warn("undelivered entries unavailable — getBranch returned no branch", {
        type: typeof branch,
      });
      return [];
    } catch (e) {
      log.warn("undelivered entries unavailable — getBranch failed", {
        error: e instanceof Error ? e.message : String(e),
      });
      return [];
    }
  }

  function refreshPendingUndelivered(ctx: ExtensionContext): void {
    pendingUndelivered = pendingCount(readUndeliveredState(entriesOf(ctx)));
  }

  /** 推给谁：授权发送者（ADR-0010 白名单），兜底用最后一条入站的 userId。 */
  function pushTargetUserId(): string | undefined {
    return userConfig.allowedUserId ?? lastInboundUserId;
  }

  /**
   * 未认领 run 结算：把「最后一条模型正文」记成未送达回复，然后立刻主动推一次。
   *
   * 结算时才有 `runOrigin`（之后正文就只是文本了），也才拿得到「这个 run 是不是我们派的」。
   * 排除 `local-input`：人就在 TUI 前面，那段字他已经看过，推到手机纯噪音（ADR-0026 D2）。
   */
  async function recordAndPushUndelivered(
    ctx: ExtensionContext,
    settledOrigin: string,
    runHadAssistantText: boolean,
    aborted: boolean,
  ): Promise<void> {
    // 先排除本地输入：他就在 TUI 前面、那段字已经看过（ADR-0026 D2）。这一条必须排在
    // 连接判定**之前**：反过来的话，只要桥没连上，TUI 里每一次本地 run 也会写一条
    // `undelivered skipped — bridge not connected`，而 README/ADR 把那行当作「断线期间
    // 有正文没记也没推」的排障判据——本地输入根本不属该情形，留着只会让人误判成丢了东西。
    if (settledOrigin === "local-input") return;
    if (!bot || !connected || recoveringSession) {
      // 断开 / 重登期间产出的正文既不推也不记（标记只有在连上期间才有补发机会）。
      // 这条必须留痕：真机排障要能把「根本没记」与「记了但没推」分开，
      // 否则「委派结果没收到」在日志里和「什么都没发生」长得一样。
      log.warn("undelivered skipped — bridge not connected", {
        origin: settledOrigin,
        connected,
        recoveringSession,
      });
      return;
    }
    // 这个 run 一条正文都没产出（只跑了工具调用 / 报错退出）：会话里「最后一条正文」是上一次
    // run 的，推它等于把已经回过的内容再发一遍。没有正文就没有未送达回复（ADR-0026 D1）。
    if (!runHadAssistantText) {
      // info 而不是 debug：README 的 UAT 步骤与 ADR-0026 的排障判据都要求这一行在
      // `~/.pi/logs/wechat_<日期>.log` 里查得到，而桥的 logger 阈值是 info。
      log.info("undelivered skipped — run produced no assistant text");
      return;
    }
    // 被取消的 run（TUI 里 esc / 中止）：正文多半是半截话，而「取消」是人的明确意思——
    // 别把半截话推到手机上，也别让它占着待补发名额（ADR-0026 D2 补充）。
    if (aborted) {
      log.info("undelivered skipped — run was aborted", { origin: settledOrigin });
      return;
    }
    const last = lastAssistantEntry(entriesOf(ctx));
    if (!last) return;
    // 标记先写：推送失败时它就是兜底层的凭据，不能等推完再写（中间崩就丢了）。
    //
    // 但**写盘失败不能把整条结算路径炸掉**：pi 的 `appendCustomEntry` 在持久化失败时会回滚内存
    // 并把异常抛出来（磁盘满、会话目录只读）。这里吞掉只记错误——正文还在，先尽力推；只是这条
    // 没有兜底凭据，推失败就真的丢了，所以日志要用 error 级别说清楚。
    try {
      pi.appendEntry(UNDELIVERED_CUSTOM_TYPE, {
        entryId: last.entryId,
        at: Date.now(),
      });
      log.info("undelivered recorded", {
        entryId: last.entryId,
        preview: textPreviewFor({ text: last.text, type: "text" }),
      });
    } catch (e) {
      log.error("undelivered mark not persisted — 这条没有兜底凭据", {
        entryId: last.entryId,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    const userId = pushTargetUserId();
    if (!userId) {
      refreshPendingUndelivered(ctx);
      return;
    }
    let pushed = false;
    pushingNow.add(last.entryId);
    try {
      await bot.send(userId, stripMarkdown(last.text));
      pushed = true;
    } catch (e) {
      // 推失败不是异常：能确认的来源是无缓存 token、网络/平台错误；平台是否因 token 陈旧拒收
      // 尚未测出来（见 ADR-0026 的阴性对照）。一律留作补发，不当错误处理掉。
      log.warn("undelivered push failed", {
        entryId: last.entryId,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      // 推完（成功或失败）都要放开：失败的那条本来就该由补发接手。
      pushingNow.delete(last.entryId);
    }
    if (pushed) {
      // 记账与推送分开处理：已经送到用户手上的东西不能因为记账失败就记成 push failed
      // （那是谎报，还会让日志分析得出「窗口很短」的错误结论）。代价是记账失败时下次会重发一次。
      try {
        pi.appendEntry(REFRESHED_CUSTOM_TYPE, { ids: [last.entryId], via: "push" });
      } catch (e) {
        log.error("undelivered push bookkeeping failed — 下次补发会重发这一条", {
          entryId: last.entryId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      // 送没送到只看推送这一步；记账成功与否都要记「pushed」，否则日志会把已送达算成失败。
      log.info("undelivered pushed", { entryId: last.entryId, userId });
    }
    refreshPendingUndelivered(ctx);
  }

  /**
   * 补发（ADR-0026 D3 第二层）：把推送失败的未送达回复按记录顺序送出。
   * 入站那一刻 `context_token` 必然新鲜，是成功率最高的时机；`/refresh` 是手动入口。
   */
  async function flushUndelivered(
    reply: IncomingMessage,
    ctx: ExtensionContext,
    trigger: "inbound" | "refresh",
  ): Promise<{ sent: number; failed: boolean; missing: number }> {
    if (!bot || !connected || recoveringSession) return { sent: 0, failed: false, missing: 0 };
    const entries = entriesOf(ctx);
    const plan = planCatchUp(entries, readUndeliveredState(entries));
    // 跳过「推送正在进行」的条目：它们马上会自己送到，补发再送一遍就是重复。
    const deliverable = plan.items.filter((item) => !pushingNow.has(item.entryId));
    if (deliverable.length === 0 && plan.missingIds.length === 0) {
      return { sent: 0, failed: false, missing: 0 };
    }

    const sent: string[] = [];
    let failure: string | undefined;
    for (const item of deliverable) {
      try {
        // 模型正文：不加 `[bridge] ` 前缀（作者是模型，见 ADR-0016 / ADR-0026 D4）。
        await sendAssistantText(reply, item.text);
        sent.push(item.entryId);
      } catch (e) {
        // 一条失败就停：后面的留到下次补，不半途打乱顺序。
        failure = e instanceof Error ? e.message : String(e);
        log.warn("undelivered flush failed", {
          trigger,
          entryId: item.entryId,
          error: failure,
        });
        break;
      }
    }
    // 历史被裁剪的条目按已处理记账，否则它会永远挂在 pending 上。
    const settledIds = [...sent, ...plan.missingIds];
    if (settledIds.length > 0) {
      // 记账失败不能让这次入站处理中断（用户那句话还没被处理），代价是下次会重发已送的条目。
      try {
        pi.appendEntry(REFRESHED_CUSTOM_TYPE, { ids: settledIds, via: "catchup" });
      } catch (e) {
        log.error("undelivered flush bookkeeping failed — 已送的会在下次重发", {
          ids: settledIds,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    if (plan.droppedIds.length > 0) {
      // 文案得按 `/refresh` 是否启用分支：关掉后它只会回「未启用」，不能再引导用户去敲。
      const overflow = bridgeNotices.undeliveredOverflow(
        plan.droppedIds.length,
        enabledFor("refresh", false),
      );
      await sendTextReply(reply, overflow).catch(
        (e) => log.warn("undelivered overflow notice not delivered", { error: String(e) }),
      );
    }
    if (failure !== undefined) {
      await sendTextReply(reply, bridgeNotices.undeliveredFlushFailed(failure)).catch(
        (e) => log.warn("undelivered failure notice not delivered", { error: String(e) }),
      );
    }
    // 正文已不在会话里（历史被裁剪）：这段永远送不出去，不能让它安静地消失，
    // 否则用户会以为「没东西可补」，实际是一条回复永久丢了（ADR-0026 D5 的告知口径）。
    if (plan.missingIds.length > 0) {
      await sendTextReply(reply, bridgeNotices.undeliveredMissing(plan.missingIds.length)).catch(
        (e) => log.warn("undelivered missing notice not delivered", { error: String(e) }),
      );
    }
    log.info("undelivered flushed", {
      trigger,
      count: sent.length,
      missing: plan.missingIds.length,
      dropped: plan.droppedIds.length,
      failed: failure !== undefined,
    });
    refreshPendingUndelivered(ctx);
    // `failed` / `missing` 单独回给调用方：这两类已经发过自己的通知，
    // 不该再补一句「没有未送达」——那句会让用户以为东西还在等着补。
    return {
      sent: sent.length,
      failed: failure !== undefined,
      missing: plan.missingIds.length,
    };
  }

  // ── Lifecycle events ─────────────────────────────────────────────────

  // 来源判定（adr/0016）：input 事件是唯一拿得到「谁在派发」的时机。source 恒为
  // "extension"（pi.sendUserMessage 硬编码），所以「是我们」必须靠 claim 认出来。
  pi.on("input", async (event) => {
    const claim = pendingClaim;
    const claimed = event.source === "extension" && claim?.text === event.text;
    if (claimed && claim) {
      claimedTurn = claim.turn;
      pendingClaim = null;
    } else if (event.source === "interactive" && activeTurn && !startedWechatTurn) {
      // 先撤销归属，但不让微信网络请求阻塞 TUI 输入。
      void trackInbound(failUnconfirmedTurn(activeTurn, "local-input"));
    }
    runOrigin = claimed
      ? "channel-input"
      : event.source === "interactive"
        ? "local-input"
        : "unknown";
  });

  // 部分 pi 版本的 isIdle 不含启动前压缩，不能只靠忙闲判断。
  pi.on("session_before_compact", (event) => {
    if (claimedTurn && !startedWechatTurn && event.reason !== "manual") claimCompactionSignal = event.signal;
  });
  pi.on("session_compact", () => { claimCompactionSignal = undefined; });

  pi.on("before_agent_start", async (event) => {
    // 只接受已核销的渠道 claim；预占 activeTurn 不等于 pi 已接受派发。
    // skill/prompt 会在 input 后展开；普通消息仍用 input 事件识别来源，不检查呈现前缀。
    const fromWechat = claimedTurn !== null && claimedTurn === activeTurn && runOrigin === "channel-input";
    if (fromWechat) {
      startedWechatTurn = activeTurn;
      claimedTurn = null;
      clearClaim();
    }
    if (!fromWechat) return;
    return {
      systemPrompt: event.systemPrompt + systemPromptSuffix(fromWechat),
    };
  });

  pi.on("agent_start", async (_event, ctx) => {
    currentAbort = () => ctx.abort();
    latestPartialText = "";
    // 前一轮的 agent_end 可能因 auto-retry/auto-compact 又触发一次 agent_start；
    // 覆盖前先 disarm 旧计时器，避免孤儿计时器在下一轮误报“无进展”。
    timeoutTimer?.disarm();
    const timeoutMs = effectiveTimeoutSeconds(userConfig, projectConfig) * 1000;
    timeoutTimer = new InactivityTimer(timeoutMs, onInactivityTimeout);
    timeoutTimer.arm();
    updateStatus(ctx);
  });

  pi.on("message_update", async (event) => {
    timeoutTimer?.touch();
    const text = extractAssistantText([event.message]).text;
    if (text) latestPartialText = text;
  });

  pi.on("tool_execution_start", async () => {
    timeoutTimer?.touch();
  });

  pi.on("tool_execution_update", async () => {
    timeoutTimer?.touch();
  });

  pi.on("tool_execution_end", async () => {
    timeoutTimer?.touch();
  });

  pi.on("agent_end", async (event, ctx) => {
    // agent_end may fire multiple times for one turn (auto-retry / auto-compact).
    // Record the latest summary; the reply is sent once on agent_settled.
    lastEndSummary = extractAssistantText(event.messages);
    lastEndHadAssistantText = hasAssistantText(event.messages);
    currentAbort = undefined;
    updateStatus(ctx);
  });

  pi.on("agent_settled", async (event, ctx) =>
    trackInbound(settleRun(ctx, { aborted: event?.aborted === true })),
  );

  async function settleRun(
    ctx: ExtensionContext,
    opts: { aborted?: boolean } = {},
  ): Promise<void> {
    // 一次 run 结束：来源归未知，等下一次 input 事件重新判定（adr/0016）。
    // 放在函数开头：下面「无 activeTurn」的提前 return 同样必须复位。
    // 先留存本次 run 的来源：未送达判定要用它（ADR-0026 D2）。
    const settledOrigin = runOrigin;
    runOrigin = "unknown";
    // claim 也在这里收口（adr/0016）：pi.sendUserMessage 是发后不管——prompt 内部失败
    // （compaction 进行中、无模型等）只走 runner.emitError，不会让派发侧的 await 抛，
    // 那两处清理因此覆盖不到「input 事件没发出来」的情形。留到 TTL 的话，这 5 秒内的
    // 一次本地输入会被判成渠道输入。run 已结束，未核销的 claim 不可能再被核销。
    clearClaim();
    claimedTurn = null;
    timeoutTimer?.disarm();
    timeoutTimer = null;
    const turn = activeTurn;
    const summary = lastEndSummary;
    const endHadAssistantText = lastEndHadAssistantText;
    const accepted = startedWechatTurn === turn;
    if (accepted) activeTurn = null;
    lastEndSummary = null;
    lastEndHadAssistantText = false;
    startedWechatTurn = null;
    if (!turn || !accepted) {
      if (turn) await failUnconfirmedTurn(turn, "settled");
      // 这个 run 不是我们派的（委派结果回流、其他扩展唤醒…），正文原本会在这里被丢掉。
      // **即使此刻挂着一个没核销的微信 turn 也照记**：那个 turn 已经按「未确认」失败了，
      // 不会有别的路径送这段正文；而「有 turn 在飞」恰恰是委派结果回流最常见的时机。
      // 兜一层：未送达记账再怎么出错，也不能挡住下面推进队列与刷新状态栏。
      await recordAndPushUndelivered(
        ctx,
        settledOrigin,
        endHadAssistantText,
        opts.aborted === true,
      ).catch((e) =>
        log.error("undelivered bookkeeping failed", {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
      if (connected && !queuedHistoryCount && pendingTurns.length) await pumpTurn();
      log.debug("agent settled without an active WeChat turn");
      updateStatus(ctx);
      return;
    }
    if (!bot || !connected || recoveringSession) {
      forgetClientIdList(turn.clientIds ?? []);
      log.warn("agent settled but bridge is disconnected — reply dropped");
      updateStatus(ctx);
      return;
    }

    const action = replyActionFor(summary ?? {});
    // 该动作是否承载「用户必须收到」的回发内容：reply / error 必然回发文字，
    // silent 仅当有待发附件时才回发提示。aborted 与纯 silent 无回发，stopTyping
    // 失败不影响结算。
    const hasReplyDeliverable =
      action.kind === "error" ||
      action.kind === "reply" ||
      (action.kind === "silent" && turn.queuedAttachments.length > 0);
    let replyDelivered = false;
    sendingReply = true;
    try {
      switch (action.kind) {
        case "aborted":
          await bot.stopTyping(turn.reply.userId);
          break;
        case "error":
          await sendAssistantText(turn.reply, action.text);
          break;
        case "reply":
          await sendAssistantText(turn.reply, action.text);
          await sendAttachments(turn);
          break;
        case "silent":
          if (turn.queuedAttachments.length > 0) {
            await sendTextReply(turn.reply, "Attached requested file(s).");
            await sendAttachments(turn);
          } else {
            await bot.stopTyping(turn.reply.userId);
          }
          break;
      }
      replyDelivered = true;
      // Reply round-trip succeeded — the bridge is healthy. Clear any transient
      // error left by bot.on("error") (poller/handler noise) so status self-heals.
      bridgeError = undefined;
      log.info("reply sent", {
        userId: turn.reply.userId,
        outcome: action.kind,
      });
    } catch (e) {
      bridgeError = e instanceof Error ? e.message : String(e);
      log.error("reply failed", {
        userId: turn.reply.userId,
        error: bridgeError,
      });
    } finally {
      sendingReply = false;
    }

    // turn 生命周期终结：回复成功 / 中止 / 静默 → settlement。唯一例外是「有回发
    // 内容但发送失败」——此时保留 unsettled，崩溃回放会重新处理，保证至少一次送达
    //（adr/0011）。
    // 不按 turn.turnId 过滤：无 turnId 的媒体 turn 也要走到 settleTurn，它在那里
    // 落去重键（adr/0015）——否则重启后平台重投的媒体消息会被再处理一遍。
    if (!hasReplyDeliverable || replyDelivered) {
      await settleTurn(turn);
    } else if (!turn.turnId) {
      forgetClientIdList(turn.clientIds ?? []);
    }

    // Advance the queue — unless a "stop" folded the backlog into the next
    // inbound message (queuedHistoryCount is nonzero), or a message that
    // arrived during the reply await above already claimed activeTurn via
    // pumpTurn. Without this guard, two turns could be in flight at once and
    // the followUp drain would drop one reply.
    if (
      !queuedHistoryCount &&
      activeTurn === null &&
      pendingTurns.length > 0
    ) {
      await pumpTurn();
    }
    updateStatus(ctx);
  }

  // ── wechat_attach tool ───────────────────────────────────────────────

  pi.registerTool({
    name: "wechat_attach",
    label: "WeChat Attach",
    description:
      "Queue one or more local files to be sent with the next WeChat reply.",
    promptSnippet: "Queue local files to be sent with the next WeChat reply.",
    promptGuidelines: [
      "When handling a [wechat] message and the user asked for a file or generated artifact, call wechat_attach with the local path instead of only mentioning the path in text.",
    ],
    parameters: Type.Object({
      paths: Type.Array(
        Type.String({ description: "Local file path to attach" }),
        {
          minItems: 1,
          maxItems: MAX_ATTACHMENTS_PER_TURN,
        },
      ),
    }),
    async execute(_toolCallId, params) {
      const turn = activeTurn;
      if (!turn) {
        throw new Error(
          "wechat_attach can only be used while replying to an active WeChat turn",
        );
      }
      const added: string[] = [];
      for (const inputPath of params.paths) {
        const stats = await stat(inputPath);
        if (!stats.isFile()) {
          throw new Error(`Not a file: ${inputPath}`);
        }
        if (turn.queuedAttachments.length >= MAX_ATTACHMENTS_PER_TURN) {
          throw new Error(
            `Attachment limit reached (${MAX_ATTACHMENTS_PER_TURN})`,
          );
        }
        turn.queuedAttachments.push(inputPath);
        added.push(inputPath);
      }
      return {
        content: [
          {
            type: "text",
            text: `Queued ${added.length} WeChat attachment(s).`,
          },
        ],
        details: { paths: added },
      };
    },
  });

  // ── /wechat-setting command ──────────────────────────────────────────

  const openSettings = async (
    _args: string | undefined,
    ctx: ExtensionCommandContext,
  ) => {
    await reloadConfig(ctx);
    const items = await buildPanelItems();
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      const panel = new WechatSettingsPanel({
        items,
        user: userConfig,
        project: projectConfig,
        theme,
        keys: keybindings,
        requestRender: () => tui.requestRender(),
        done: () => done(undefined),
        saveUser: (c) => {
          // 面板持有打开时的快照；配对（adr/0010）可能在面板打开期间把
          // allowedUserId 写入内存，合并最新值避免用陈旧快照覆盖白名单锁定。
          const merged: UserConfig = {
            ...c,
            allowedUserId: userConfig.allowedUserId,
          };
          void saveUser(merged).catch((e) =>
            log.error("save user config failed", { error: String(e) }),
          );
        },
        saveProject: (c) => {
          void saveProject(ctx.cwd, c).catch((e) =>
            log.error("save project config failed", { error: String(e) }),
          );
        },
      });
      return panel;
    });
    // 面板关闭后重载，让运行时立即用上新配置。
    await reloadConfig(ctx);
    log.info("wechat settings updated", { cwd: ctx.cwd });
  };

  pi.registerCommand("wechat-setting", {
    description: "配置微信端命令穿透、不活跃超时与名单过期淘汰",
    handler: openSettings,
  });

  // ── /wechat command ──────────────────────────────────────────────────

  // 连接意图（ADR-0019）：自动连接必须在进入扫码前停下，不能只隐藏二维码；
  // 手动 /wechat 才允许走完整登录流程（含扫码）。
  type LoginIntent = "manual" | "auto";

  const startWechat = async (
    _args: string | undefined,
    ctx: ExtensionContext,
    intent: LoginIntent = "manual",
  ) => {
    if (stopping) await stopping;
    if (connected && bot) {
      const action = await ctx.ui.select("WeChat is connected", [
        "Reconnect",
        "Disconnect",
        "Status",
        "Cancel",
      ]);
      if (action === "Reconnect") {
        const done = shutdownBot();
        updateStatus(ctx);
        await done;
        // fall through to login flow below
      } else if (action === "Disconnect") {
        const done = shutdownBot();
        updateStatus(ctx);
        await done;
        // ADR-0019：只有主动 Disconnect 撤销本目录的持久启用状态（不动凭证、名单与待定去向）。
        // 写盘失败要让用户看得见：否则下次 /reload 或重启仍会自动连回来。
        try {
          await rosterStore.updatePersisted(ctx.cwd, (roster) => markEnabled(roster, false));
          log.info("workspace disabled for WeChat", { cwd: ctx.cwd });
        } catch (e) {
          log.error("workspace disable not persisted", { error: String(e) });
          ctx.ui.notify(
            "微信已断开，但「此目录自动连接」的关闭状态没能写盘，重启后可能仍会自动连接。",
            "warning",
          );
        }
        ctx.ui.setStatus("wechat", undefined);
        ctx.ui.notify("WeChat disconnected", "info");
        log.info("disconnected");
        return;
      } else if (action === "Status") {
        const creds = bot.getCredentials();
        ctx.ui.notify(
          `Account: ${creds?.accountId}\nUser: ${creds?.userId}`,
          "info",
        );
        return;
      } else {
        return;
      }
    }

    // 连接流程重入保护（adr/0017）：QR 等待期间再执行一次 /wechat 不能起第二份传输。
    // 同进程的两个 poller 共享同一个游标文件、会互相推进游标——正是单例锁要防的静默丢
    // 消息；而锁对「同一个 pid + 同一份出生证明」必须放行（/new 接管自己的残锁，见
    // decideLockAction 规则 4），所以这道检查只能放在桥内。
    // connecting 在取锁前置位，否则连续两次 /wechat 会双双越过它。
    if (connecting) {
      log.info("connect ignored — already connecting");
      ctx.ui.notify(
        "微信桥正在连接中（可能正在等待扫码），请等当前连接流程结束。",
        "warning",
      );
      return;
    }
    if (localTransportOwner !== null) {
      ctx.ui.notify("本进程已有微信桥正在连接或运行。", "warning");
      return;
    }
    localTransportOwner = transportOwner;
    connecting = true;
    starting = connectTransport(ctx, intent);
    try {
      await starting;
    } finally {
      starting = null;
      connecting = false;
      if (!heldLock) releaseLocalTransport();
      // `connecting` 是状态渲染的优先级字段（登录未完成时压过 `connected`），所以必须在这里
      // 落下之后再刷一次：否则连成功后状态栏永远停在 `connecting`，`+N pending` 也一起看不见
      // （AGENTS.md 要求「桥现在什么状态、队列堆了几条」都能看出来）。
      if (connected && inboundContext) updateStatus(inboundContext);
    }
  };

  async function connectTransport(ctx: ExtensionContext, intent: LoginIntent): Promise<void> {
    // 配置先于过期淘汰：窗口来自配置，先跑会用默认 7 天覆盖用户的设置（ADR-0025 D5）。
    await reloadConfig(ctx);
    // 名单必须先载入：无包文件时写盘会覆盖已有名单（ADR-0018）。
    // 载入后立刻做过期淘汰（ADR-0025 D3 的第 1 个时机）。
    await ensureRosterReady(ctx);
    // 单例锁（adr/0017）：一个 pi 进程最多持有一份微信传输。SDK 的游标存在共享的
    // FileStorage 里，双 poll 会互相推进游标——不是抢，而是双向静默丢消息。
    let lock: BridgeLockResult;
    try {
      lock = await acquireBridgeLock(bridgeLockPath);
    } catch (e) {
      // 读锁文件的 IO 异常（权限、目录被占）必须让用户看见：这里还没建 bot，
      // 走不到下面 login 的 catch，静默失败会变成「执行了 /wechat 却什么也没发生」。
      bridgeError = `WeChat bridge lock unavailable: ${e instanceof Error ? e.message : String(e)}`;
      log.error("bridge lock acquire failed", {
        lockPath: bridgeLockPath,
        error: String(e),
      });
      connecting = false;
      updateStatus(ctx);
      ctx.ui.notify(
        `无法获取微信桥单例锁（${bridgeLockPath}）：${e instanceof Error ? e.message : String(e)}\n请检查该文件的读写权限后重试。`,
        "error",
      );
      return;
    }
    if (lock.kind !== "acquired") {
      const holder = "holder" in lock ? lock.holder : null;
      const reason =
        lock.kind === "held"
          ? `另一个 pi 进程正在使用微信桥（pid ${holder!.pid}，启动于 ${holder!.startedAt}）。`
          : lock.kind === "unverifiable"
            ? `无法确认锁持有者 pid ${holder!.pid} 是否存活（当前平台无法读取进程指纹）。`
            : lock.kind === "busy"
              ? "另一个连接正在更新微信桥单例锁，请稍后重试。"
              : "锁文件内容无法解析，无法确认是否还有进程在使用微信桥。";
      bridgeError = holder
        ? `WeChat bridge already in use (pid ${holder.pid})`
        : "WeChat bridge lock is unreadable";
      log.warn("bridge lock refused", {
        kind: lock.kind,
        holderPid: holder?.pid,
        holderStartedAt: holder?.startedAt,
        lockPath: bridgeLockPath,
      });
      connecting = false;
      updateStatus(ctx);
      ctx.ui.notify(
        lock.kind === "busy"
          ? `${reason}\n若持续出现，请确认没有其他进程在连接或释放微信桥后，再手动删除门闩：${bridgeLockPath}.gate`
          : `${reason}\n请先关闭那个 pi 进程。若确认它已退出，可手动删除锁文件：${bridgeLockPath}`,
        "error",
      );
      return;
    }
    heldLock = lock.holder;
    log.info("bridge lock acquired", {
      tookOver: lock.tookOver,
      lockPath: bridgeLockPath,
    });
    if (stopping) return;

    // 去重记录必须在任何消息到来之前载入（adr/0015）。放在取锁之后：只有持锁进程才该
    // 碰这个共享文件——load 在超阈值时会截断重写它（adr/0017）。
    await seen.load();
    if (stopping) return;

    try {
      bot = new WeChatBot({
        storage: "file",
        storageDir,
        logger: createLogger({ transport: fileTransport, level: "info" }),
      });
    } catch (e) {
      // 构造抛错也要复位 connecting：入口的重入保护靠它，卡在 true 会让后续 /wechat
      // 永远被拒（只能重启进程恢复）。
      connecting = false;
      // 锁同样要放掉：桥没建起来却占着锁，另一个 pi 进程会被告知「正在使用微信桥」，
      // 而事实是本进程连传输都没有（adr/0017 的释放时机里也要算这一条）。
      await releaseHeldLock();
      throw e;
    }
    // connecting 已在入口置位（重入保护），这里只刷状态。
    updateStatus(ctx);

    loginAbort = new AbortController();
    // 自动连接需要重新扫码时就地停下（ADR-0019）：下面的 onQrUrl 会置此标志并 abort。
    let abortedForReauth = false;
    try {
      const creds = await bot.login({
        force: false,
        signal: loginAbort.signal,
        callbacks: {
          onQrUrl: (url) => {
            if (stopping) return;
            if (intent === "auto") {
              // 「不能只隐藏二维码」：不打印、不等待，直接收手，把重新扫码留给用户手动 /wechat。
              abortedForReauth = true;
              log.info("auto-connect stopped before QR — re-authentication required", {
                cwd: ctx.cwd,
              });
              ctx.ui.notify(
                "微信自动连接已跳过：本地凭证需要重新扫码。请手动执行 /wechat。",
                "info",
              );
              loginAbort?.abort();
              return;
            }
            qrTerminal.generate(url, { small: true }, (qr: string) => {
              process.stderr.write("\n");
              process.stderr.write("  📱 Scan this QR code in WeChat:\n\n");
              for (const line of qr.split("\n")) {
                process.stderr.write(`  ${line}\n`);
              }
              process.stderr.write("\n");
            });
            ctx.ui.setStatus("wechat", `⏳ Scan QR in WeChat… (${url})`);
          },
          onScanned: () => {
            if (stopping) return;
            ctx.ui.setStatus("wechat", "📱 Scanned — confirm in WeChat…");
          },
          onExpired: () => {
            if (stopping) return;
            ctx.ui.setStatus("wechat", "⏳ QR expired — new one coming…");
          },
        },
      });

      if (stopping) return;
      connected = true;
      inboundContext = ctx;
      // 启用状态与首次纳入（ADR-0018 / 0019）：只记工作目录级事实，不复制凭证。
      // 首次启用把当前会话纳入名单；之后不再自动导入其它会话。
      const connectedSession = currentSessionPath(ctx);
      const connectedInfo = connectedSession
        ? (await sessionInfos(ctx.cwd))?.get(connectedSession)
        : undefined;
      const admission = rosterStore.update(ctx.cwd, (roster) => {
        // 「已初始化」是独立事实（ADR-0018）：主动 Disconnect 会撤销 enabled，
        // 但已初始化的空名单不该在重连时把当前会话重新纳入。
        const enabled = markEnabled(roster);
        // 拿不到会话路径时只记启用状态：空路径入名单会让后续正文全被「不在名单」拦下。
        if (!connectedSession || roster.initialized) return enabled;
        return admitCurrent(enabled, {
          path: connectedSession,
          label: labelFor(connectedInfo, connectedSession),
          lastVisitedAt: Date.now(),
          messageCount: connectedInfo?.messageCount ?? 0,
        });
      });
      if (connectedSession) {
        log.info("workspace enabled for WeChat", {
          enabled: admission.enabled,
          listed: admission.sessions.length,
        });
      }
      // 占用远端豁免（adr/0014）：连接期间没有真人在 TUI 前，selector 的确认框按调用点
      // 声明的默认值直接放行。解除函数由 shutdownBot / 登录失败路径释放（幂等）。
      // 先释放再占用：登录中重复执行 /wechat 时不能覆盖上一份解除函数（否则引用计数泄漏，
      // selector 侧永远保持 armed）。
      releaseConfirmGate();
      disarmConfirmGate = armConfirmGate("wechat");
      if (disarmConfirmGate) {
        log.info("confirm gate armed", { owner: "wechat" });
      } else {
        log.warn("confirm gate not armed — TUI confirmations may block /new", {
          mode: confirmGateMode(),
        });
      }
      bridgeError = undefined;
      welcomedUsers.clear();
      // 待补发条数在「切过会话」或「重连前有标记」时会变，连上时重算一次，
      // 好让收尾那次 updateStatus（见 startWechat 的 finally）画对 `+N pending`。
      refreshPendingUndelivered(ctx);
      ctx.ui.notify(
        `WeChat connected!\nAccount: ${creds.accountId}\n\n${helpText()}`,
        "info",
      );
      log.info("connected", { accountId: creds.accountId });

      const connection = bot;
      let expiryCleanup: Promise<void> = Promise.resolve();
      let recoveryReady: Promise<boolean> | null = null;
      bot.on("batch:start", () => {
        if (bot !== connection || !connected) return;
        groupFlushNotBefore = Infinity;
        scheduleGroupFlush(ctx);
      });
      bot.on("batch:end", () => {
        if (bot !== connection || !connected) return;
        groupFlushNotBefore = Date.now() + GROUP_IDLE_WINDOW_MS;
        scheduleGroupFlush(ctx);
      });
      bot.onMessage(async (msg: IncomingMessage) => {
        // 等的是重登和清理都完成的信号，而不只是清理。等待者不计入旧会话的在途工作。
        while (bot === connection && connected && recoveringSession && recoveryReady) {
          if (!(await recoveryReady)) break;
        }
        if (bot === connection && connected && !recoveringSession) {
          await trackInbound(dispatchMessage(msg, ctx));
        } else {
          log.warn("message dropped — bridge not connected", {
            userId: msg.userId,
            type: msg.type,
            reason: recoveringSession ? "session recovery interrupted" : "connection closed",
          });
        }
      });

      bot.on("error", (err) => {
        if (bot !== connection || !connected) return;
        bridgeError = err instanceof Error ? err.message : String(err);
        log.error("SDK error", { error: bridgeError });
        updateStatus(ctx);
      });
      bot.on("session:expired", () => {
        if (bot !== connection || !connected || recoveringSession) return;
        recoveringSession = true;
        recoveryReady = new Promise<boolean>((resolve) => { finishRecovery = resolve; });
        transportEpoch++;
        bridgeError = "Session expired — re-login…";
        log.warn("session expired — re-login required");
        // SDK 重登会重拉报文。先让旧连接的在途工作退出，再清失效 token 和预占。
        const oldWork = [...inboundWork];
        expiryCleanup = trackInbound(Promise.allSettled(oldWork).then(async () => {
          forgetClientIds(groups.drainPending().flatMap((group) => group.messages));
          forgetClientIds(deferredDispatches.splice(0).map(({ msg }) => msg));
          for (const turn of pendingTurns.splice(0)) forgetClientIdList(turn.clientIds ?? []);
          queuedHistoryCount = 0;
          forgetClientIdList(activeTurn?.clientIds ?? []);
          activeTurn = null;
          startedWechatTurn = null;
          claimedTurn = null;
          clearClaim();
          bufferedByClientId.clear();
          noteQueueDepth();
          await journal.discard();
        }));
        updateStatus(ctx);
      });
      bot.on("session:restored", () => {
        const finish = finishRecovery;
        if (bot !== connection || !connected || !finish) return;
        void expiryCleanup.then(() => {
          if (bot !== connection || !connected || finishRecovery !== finish) return;
          finishRecovery = null;
          recoveryReady = null;
          recoveringSession = false;
          bridgeError = undefined;
          finish(true);
          updateStatus(ctx);
        }).catch((error) => {
          finish(false);
          log.error("session restore cleanup failed", { error: String(error) });
        });
      });

      // 崩溃回放（adr/0011）的第一步：先把未结算记录的报文身份记进内存（adr/0015），
      // 再启动轮询。反过来的话，首轮 poll 投回的重投报文会在回放认领之前走正常派发，
      // 同一条消息被回答两次——「回放先占住键」只有在这个顺序下才真的成立。
      // 回放与预占均在轮询前完成，避免读取到刚由实时路径写入的记录。
      await trackInbound(replayJournalTurns());
      if (!connected) return;
      startPromise = connection.start();
      void startPromise.catch(async (error) => {
        if (bot !== connection || stopping) return;
        log.error("bridge poll start failed", { error: String(error) });
        await shutdownBot();
        bridgeError = error instanceof Error ? error.message : String(error);
        updateStatus(ctx);
      }).catch((error) => log.error("bridge poll cleanup failed", { error: String(error) }));
      await trackInbound(pumpTurn());
      updateStatus(ctx);
    } catch (e) {
      if (stopping) return;
      connecting = false;
      connected = false;
      finishRecovery?.(false);
      finishRecovery = null;
      releaseConfirmGate();
      await gracefulStop(bot, startPromise);
      await Promise.allSettled([...inboundWork]);
      await seen.flush();
      // 登录失败也要放掉单例锁，否则下次连接会看到自己的残锁（adr/0017）。
      await releaseHeldLock();
      bridgeError = abortedForReauth
        ? "WeChat auto-connect skipped — re-authentication required"
        : e instanceof Error
          ? e.message
          : String(e);
      updateStatus(ctx);
      if (!abortedForReauth) {
        // 自动停在扫码前不是失败：上面已经提示过手动 /wechat，不要报「Login failed」。
        ctx.ui.notify(
          `Login failed: ${e instanceof Error ? e.message : e}`,
          "error",
        );
      }
      bot = null;
    } finally {
      loginAbort = null;
    }
  }

  /** 释放远端豁免占用（幂等）。断开 / 登录失败 / 会话替换都会走到这里（adr/0014）。 */
  function releaseConfirmGate(): void {
    const disarm = disarmConfirmGate;
    if (!disarm) return;
    // 先摘引用再调用：解除函数可能抛错（selector 侧 stale ctx，见 adr/0014 补充 1），
    // 若在调用之后才清空，坏引用会被重放、引用计数永久不降（违背 D2）。
    disarmConfirmGate = undefined;
    try {
      disarm();
    } catch (e) {
      // 已处在断开边界（shutdown/登录失败），没有可返回的错误通道；占用的解除只是
      // 「恢复 TUI 人工确认」的优化，记录后继续清理，不能让 bot 停不下来。
      log.warn("confirm gate disarm failed", {
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    log.info("confirm gate disarmed", { owner: "wechat" });
  }

  /**
   * 释放单例锁并留痕（adr/0017）。释放失败不抛出（断开边界没有可返回的错误通道），
   * 但必须记下来——否则残锁只剩「下次启动靠出生证明判定 stale」这一条暗路，
   * 排障时看不到任何线索。
   */
  async function releaseHeldLock(): Promise<void> {
    const holder = heldLock;
    if (!holder) return;
    // 先清引用再释放：与 releaseConfirmGate 同理，失败后不留坏引用。
    heldLock = null;
    const released = await releaseBridgeLock(bridgeLockPath, {
      pid: holder.pid,
      birthId: holder.birthId,
      leaseId: holder.leaseId,
    });
    if (!released) {
      log.warn("bridge lock release failed", {
        lockPath: bridgeLockPath,
        holderPid: holder.pid,
      });
    }
  }

  function shutdownBot(): Promise<void> {
    if (!stopping) stopping = stopConnection().finally(() => { stopping = null; });
    return stopping;
  }

  async function stopConnection(): Promise<void> {
    connected = false;
    loginAbort?.abort();
    groupFlushNotBefore = 0;
    log.info("bridge stopping — waiting for SDK and inbound work");
    finishRecovery?.(false);
    finishRecovery = null;
    transportEpoch++;
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = null;
    clearClaim();
    claimedTurn = null;
    startedWechatTurn = null;
    runOrigin = "unknown";
    releaseConfirmGate();
    // 先停止新工作，再等待已有工作，最后释放共享存储的锁。
    if (groupTimer !== null) {
      clearTimeout(groupTimer);
      groupTimer = null;
    }
    if (starting) await Promise.allSettled([starting]);
    await gracefulStop(bot, startPromise);
    await Promise.allSettled([...inboundWork]);
    // 归组窗口里可能还压着已去重、尚未派发的报文：drainPending() 会交出并清空它们。
    // 文本保留在 journal；媒体仍依赖平台重投，因此断开时撤掉内存预占。
    const buffered = groups.snapshot();
    const discarded = groups.drainPending().flatMap((group) => group.messages);
    if (buffered.splitChunks + buffered.backlog + buffered.ready > 0) {
      log.warn("inbound buffer discarded on shutdown", {
        ...buffered,
        pendingPackets: discarded.length,
      });
    }
    forgetClientIds(discarded);
    bufferedByClientId.clear();
    // 已结算但还在写队列里的去重键：退出前落盘，否则重启后重投会再回一次（adr/0015）。
    await seen.flush();
    await releaseHeldLock();
    releaseLocalTransport();
    log.info("bridge stopped — SDK and inbound work drained");
    bot = null;
    inboundContext = null;
    recoveringSession = false;
    connected = false;
    connecting = false;
    // 队列里已去重、尚未派发的 turn 同样要撤销去重键：文本 turn 还有 journal 的未结算
    // 记录可回放，但**媒体 turn 与 skill / prompt turn 没有 turnId、从不进 journal**
    // （见 settleTurn 的无 turnId 分支），丢弃后只有平台重投能救回它们。留下键的话，
    // 同进程重连后平台重投的那条会被判成重复而静默丢掉（adr/0015）。
    for (const dropped of pendingTurns) forgetClientIdList(dropped.clientIds ?? []);
    pendingTurns.length = 0;
    // 选项不跨重连保留（ADR-0020）：重连后旧映射不得再被数字命中。
    if (pendingOptions) {
      log.info("session options cleared on disconnect", { stage: pendingOptions.stage });
      pendingOptions = null;
    }
    // 没有在飞的切换交接时，暂存正文不该跨连接存活（ADR-0021：不得改投任何会话）。
    // 在飞的交接（pendingAfterReconnect）则必须保住它们，由新实例的 session_start 放行。
    if (!pendingAfterReconnect) void dropHeldMessages("disconnect-without-handoff");
    noteQueueDepth();
    // in-flight 的 turn 也没结算（settleTurn 是唯一的落盘点），去重键同样要撤：
    // 不撤的话它既没送到用户、又会被判成「见过」，是双输。
    forgetClientIdList(activeTurn?.clientIds ?? []);
    activeTurn = null;
    queuedHistoryCount = 0;
    lastEndSummary = null;
    currentAbort = undefined;
    startPromise = null;
    bridgeError = undefined;
  }

  // 内部命令：微信端会话替换（新建 / 切入）的唯一执行入口。
  // 会话控制方法只存在于命令 ctx（见 adr/0014），事件 ctx 拿不到。
  pi.registerCommand(INTERNAL_SESSION_COMMAND, {
    description: "（内部）微信桥专用会话替换通道，请勿直接调用",
    handler: async (_args, cmdCtx) => {
      await performReplace(cmdCtx);
    },
  });

  // 内部命令：微信端 /reload 的唯一执行入口。reload 会重建扩展实例（本实例随即失效），
  // 所以 handler 里只做一件事：交给 pi 的 reload 流程，之后不再碰任何旧状态。
  pi.registerCommand(INTERNAL_RELOAD_COMMAND, {
    description: "（内部）微信桥专用重载通道，请勿直接调用",
    handler: async (_args, cmdCtx) => {
      if (Date.now() - reloadRequestedAt > PENDING_REPLACE_TTL_MS) {
        // 手敲 / 残留调用：不重载，也不假装成功。TUI 补全能看见这个名字，但只该由桥调用。
        cmdCtx.ui.notify(`${INTERNAL_RELOAD_COMMAND} 仅由微信桥调用，已忽略`, "warning");
        return;
      }
      reloadRequestedAt = 0;
      log.info("reload dispatched", { via: INTERNAL_RELOAD_COMMAND });
      await cmdCtx.reload();
    },
  });

  pi.registerCommand("wechat", {
    description: "Connect WeChat — scan QR to chat with Pi from your phone",
    handler: startWechat,
  });

  // TUI 确认框观测（ADR-0024）：没有闸门接口时不能靠事前授权判断，只能看框是否真的出现。
  // 通知型事件，不可取消——我们只能把「停在那里等人按」变成微信可见的回执。
  pi.on("ui_prompt_start", async (event) => {
    const kind = typeof event.kind === "string" ? event.kind : "prompt";
    const title =
      typeof event.title === "string" && event.title.trim()
        ? event.title.trim()
        : undefined;
    waitingTuiPrompt = { kind };
    const reply = replacePromptReply;
    log.warn("tui prompt waiting for a human", {
      kind,
      duringSessionReplace: reply !== null,
    });
    // 只在调用 pi 会话控制方法期间提醒，不把排队或重连阶段的提示框归给本次替换。
    if (!reply || tuiPromptNotified) return;
    tuiPromptNotified = true;
    const waitTimer = switchWaitTimer;
    try {
      await sendTextReply(reply, buildTuiPromptWaiting(kind, title));
      if (switchWaitTimer === waitTimer) clearSwitchWaitNotice();
    } catch (e) {
      log.warn("tui prompt notice failed", { error: String(e) });
    }
  });

  pi.on("ui_prompt_end", () => {
    if (!waitingTuiPrompt) return;
    log.info("tui prompt answered", { kind: waitingTuiPrompt.kind });
    waitingTuiPrompt = null;
    tuiPromptNotified = false;
  });

  pi.on("session_shutdown", async () => {
    timeoutTimer?.disarm();
    timeoutTimer = null;
    clearSwitchWaitNotice();
    // 框不可能活过实例替换：不清会让新实例 /status 一直报「在等人按」。
    replacePromptReply = null;
    waitingTuiPrompt = null;
    tuiPromptNotified = false;
    // 未执行的替换请求不跨实例存活（ADR-0021 只允许 pendingAfterReconnect 跨这道缝）：
    // 留着会让新实例的 isSwitchPending() 持续为真，把后续正文全部静默暂存。
    if (pendingReplace) {
      log.warn("session replace request dropped on shutdown", {
        kind: pendingReplace.action.kind,
      });
      pendingReplace = null;
    }
    await shutdownBot();
  });

  /**
   * 会话替换完成后记账（ADR-0018）：新建占名额、切入则前移最近访问，两种都清掉待定去向。
   *
   * 返回 `true` 仅当名单**已确实写入磁盘且目标在名单里**；否则调用方不得宣告交接完成、
   * 也不得放行等待中的正文。
   */
  async function creditSessionAfterReplace(
    ctx: ExtensionContext,
    kind: "new-ack" | "switch",
    /** /history 检索切入：目标可能不在名单里，纳入名额并在满额时挤掉最久未访问的一条（ADR-0022）。 */
    insertIfMissing = false,
  ): Promise<{ credited: boolean; evictedLabel?: string }> {
    const current = currentSessionPath(ctx);
    if (!current) {
      log.warn("session not credited to roster — current session path unavailable", { kind });
      return { credited: false };
    }
    const info = (await sessionInfos(ctx.cwd))?.get(current);
    const entry: RosterSession = {
      path: current,
      label: labelFor(info, current),
      lastVisitedAt: Date.now(),
      messageCount: info?.messageCount ?? 0,
    };
    let credited = true;
    let reason: string | undefined;
    let evictedLabel: string | undefined;
    let roster: WorkspaceRoster;
    try {
      roster = await rosterStore.updatePersisted(ctx.cwd, (before) => {
        if (kind === "new-ack") {
          const result = addSession(before, entry);
          credited = result.added;
          reason = result.reason;
          return setPendingDestination(result.roster, false);
        }
        // 切入也要确认目标确实在名单里（ADR-0018 / 0021）。/history 检索切入例外：
        // 目标可能本来不在名单里，这时把「纳入 + 挤位」放进**同一次**原子写盘——
        // 写失败即整份名单不变，pi 侧切换不回滚（ADR-0022）。
        if (insertIfMissing && !isListed(before, current)) {
          const admitted = admitSearchedSession(before, entry, current);
          credited = admitted.added;
          reason = admitted.reason ?? "admitted";
          if (admitted.evictedPath) {
            evictedLabel =
              before.sessions.find((item) => item.path === admitted.evictedPath)?.label ??
              basename(admitted.evictedPath, ".jsonl");
          }
          return setPendingDestination(admitted.roster, false);
        }
        const touched = touchSession(before, current, entry.lastVisitedAt, entry.messageCount);
        credited = isListed(touched, current);
        if (!credited) reason = "not-listed";
        return setPendingDestination(touched, false);
      });
    } catch (e) {
      log.error("session replace credit not persisted", { kind, error: String(e) });
      return { credited: false };
    }
    log.info("session replace credited", {
      kind,
      credited,
      reason,
      listed: roster.sessions.length,
      ...(evictedLabel ? { evicted: evictedLabel } : {}),
    });
    return { credited, ...(evictedLabel ? { evictedLabel } : {}) };
  }

  /** 已启用目录且拿得到凭证时才自动连接（ADR-0019）：缺凭证不主动弹扫码。 */
  async function hasStoredCredentials(): Promise<boolean> {
    try {
      const raw = await readFile(join(storageDir, "credentials.json"), "utf-8");
      return raw.trim() !== "";
    } catch (e) {
      // 只有「文件不存在」才算没凭证；权限 / IO 错误不能静默变成「用户没登录过」。
      if ((e as { code?: string }).code === "ENOENT") return false;
      log.warn("auto-connect credentials probe failed", { error: String(e) });
      return false;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    // 配置先于过期淘汰：窗口来自配置，先跑会用默认 7 天覆盖用户的设置（ADR-0025 D5）。
    await reloadConfig(ctx);
    await ensureRosterReady(ctx);
    // 未送达回复的待补发计数（ADR-0026）：跨进程重启后靠会话里的标记重建。
    refreshPendingUndelivered(ctx);
    const after = pendingAfterReconnect;
    if (after) {
      clearSwitchWaitNotice();
      try {
        if (await finishSessionHandoff(after, ctx)) {
          pendingAfterReconnect = null;
          await drainHeldMessages(ctx);
        }
      } finally {
        if (pendingAfterReconnect === after) pendingAfterReconnect = null;
      }
      return;
    }
    if (connected && bot) {
      updateStatus(ctx);
      return;
    }
    // 自动连接（ADR-0019）：只对启用过的目录，且必须已有可用凭证。
    if (rosterStore.workspace(ctx.cwd).enabled && !connecting) {
      if (await hasStoredCredentials()) {
        log.info("auto-connect enabled workspace");
        await startWechat(undefined, ctx, "auto");
      } else {
        log.info("auto-connect skipped — no usable stored credentials");
      }
    }
  });

  async function finishSessionHandoff(
    after: NonNullable<typeof pendingAfterReconnect>,
    ctx: ExtensionContext,
  ): Promise<boolean> {
    await startWechat(undefined, ctx);
    // 交接重连已有专用回执，不再重发欢迎说明（ADR-0009）。
    welcomedUsers.add(after.reply.userId);
    const credit = await creditSessionAfterReplace(
      ctx,
      after.kind,
      after.kind === "switch" && after.insertIfMissing === true,
    );
    // 换了会话就换了一份「会话里的未送达标记」：待补发计数按新会话重算，
    // 不能把上一个会话的 pending 挂在状态栏上（ADR-0026 D5）。
    refreshPendingUndelivered(ctx);
    if (!connected || !bot) {
      log.warn("session replace notification skipped — bridge not connected", { kind: after.kind });
      await dropHeldMessages("reconnect-failed");
      return false;
    }
    if (!credit.credited) {
      // 入列未落盘就不宣告交接完成（ADR-0018）。
      log.error("session replace not credited — handoff not announced", { kind: after.kind });
      await sendTextReply(after.reply, buildHandoffNotCredited()).catch((e) =>
        log.warn("handoff notice failed", { error: String(e) }),
      );
      await dropHeldMessages("roster-credit-failed");
      return false;
    }
    if (after.kind === "new-ack") {
      try {
        await sendTextReply(after.reply, buildNewSessionAck());
      } catch (error) {
        await dropHeldMessages("new-ack-undelivered");
        throw new Error("New session acknowledgement was not delivered", { cause: error });
      }
      return true;
    }
    // 先发分隔提示，送达后才放行等待正文（ADR-0021）。
    const recap = await readSessionRecap(currentSessionPath(ctx));
    if (await sendSwitchSeparator(after.reply, after.label, recap, credit.evictedLabel)) return true;
    log.error("switch separator undelivered — held messages kept back");
    // 补发分隔提示说明实际已切换，再请用户重发（ADR-0021）。
    await sendTextReply(
      after.reply,
      `${buildSwitchSeparator(after.label, recap, credit.evictedLabel)}\n\n${buildSeparatorUndelivered()}`,
    ).catch((e) => log.warn("separator fallback notice failed", { error: String(e) }));
    await dropHeldMessages("separator-undelivered");
    return false;
  }
}

// ── Usage aggregation type ─────────────────────────────────────────────

interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}
