/**
 * 会话菜单文案（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 微信端 /resume、/archive 与归档后去向的选项文本，以及切换分隔提示（ADR-0018 / 0020 / 0021）。
 * 选项编号与动作的绑定由调用方建立：这里只负责把「这次展示的目标」写成稳定文本。
 */

import type { SessionRecap } from "./session-recap.js";

/** 切换成功的分隔提示首行（ADR-0021）：正式正文从它下面开始。 */
export const SWITCH_SEPARATOR = "=== 会话已切换 ===";

export interface SessionMenuEntry {
  number: number;
  label: string;
  /** 最近访问时间戳（毫秒）；0 表示未知。 */
  lastVisitedAt: number;
  /** pi 原生选择器的消息条目数。 */
  messageCount: number;
  current: boolean;
}

/**
 * 会话展示名用的「干净首句」：剥掉我们（以及 skill 注入）加在首条用户消息前面的前缀。
 *
 * 真机踩到过：会话首条消息是 `[wechat] [2026-12-03 00:38:30 +08:00] hi`——
 * `[wechat]` 是转发前缀、方括号时间戳是时间注入，于是名单里那条会话的名字永远是
 * `[wechat] [2026-12-03 00:`（24 字截断），用户根本认不出是哪个会话。
 * skill 注入的 `<skill …>…</skill>` 同理：名字变成 `<skill name="grill-me" I`。
 *
 * 只剥**前缀**，正文一字不动；剥完若是空串，调用方退到文件名。
 */
export function cleanSessionLabel(first: string): string {
  let text = first.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = text
      .replace(/^<skill\b[^>]*>[\s\S]*?<\/skill>\s*/i, "")
      .replace(/^\[wechat\]\s*/i, "")
      .replace(/^\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*[+-]\d{2}:\d{2})?\]\s*/, "")
      .trim();
    if (next === text) break;
    text = next;
    if (!text) break;
  }
  return text;
}

export function formatVisitedAt(at: number): string {
  if (!at) return "未知时间";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "未知时间";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 菜单条目行：「编号. 名称（当前）· 最近访问 · N 条记录」。列表与归档后去向共用。 */
function entryLine(entry: SessionMenuEntry): string {
  const current = entry.current ? "（当前）" : "";
  return `${entry.number}. ${entry.label}${current} · ${formatVisitedAt(entry.lastVisitedAt)} · ${entry.messageCount} 条记录`;
}

/**
 * `/resume` 菜单。`expired` > 0 时在底部补一行过期淘汰脚注（ADR-0025 D6）：
 * 措辞必须点明「可用 /history 找回」，否则用户会以为会话被删了。
 * 脚注只在该进程内确实移出过会话后出现一次，由调用方清零。
 */
export function buildResumeMenu(
  entries: ReadonlyArray<SessionMenuEntry>,
  expired: number = 0,
): string {
  const lines = ["可恢复的会话（回复数字选择，其它回复按普通对话处理）："];
  for (const entry of entries) lines.push(entryLine(entry));
  if (entries.length === 0) lines.push("（名单为空）");
  if (expired > 0) {
    lines.push(`已清理 ${expired} 条长期未用会话（可用 /history 找回）。`);
  }
  return lines.join("\n");
}

export function buildArchiveConfirm(label: string): string {
  return [
    `归档当前会话「${label}」？`,
    "0. 取消",
    "1. 确认归档",
    "归档后不能再从微信选回；pi 里的原始会话和历史仍保留。",
  ].join("\n");
}

export function buildDestinationMenu(entries: ReadonlyArray<SessionMenuEntry>): string {
  const lines = ["已归档。接下来去哪？（这一步必须选，回复数字）"];
  for (const entry of entries) lines.push(entryLine(entry));
  lines.push("5. 新建会话");
  return lines.join("\n");
}

/**
 * 切换分隔提示。带上目标会话最近的一问一答（Q / 空行 / FINAL A），用户才有上下文接着聊；
 * 取不到就只给前两行，不编造内容。
 */
export function buildSwitchSeparator(
  label: string,
  recap?: SessionRecap,
  /** /history 检索切入时被挤位顶掉的会话名（ADR-0022）：要明说，不能悄悄丢。 */
  evictedLabel?: string,
): string {
  const lines = [SWITCH_SEPARATOR, `已切换到：${label}`];
  if (evictedLabel) lines.push(`名单已挤掉：${evictedLabel}（pi 原始会话与历史仍在）`);
  if (recap?.question) lines.push(`Q: ${recap.question}`);
  // 问与答之间空一行：两段都是多行被收成的长句，贴在一起分不清哪段是哪段。
  if (recap?.question && recap?.answer) lines.push("");
  if (recap?.answer) lines.push(`FINAL A: ${recap.answer}`);
  return lines.join("\n");
}

export function buildSwitchWaiting(): string {
  return "正在处理，空闲后自动切换 —— 等待期间可发送 stop。";
}

export function buildSwitchCancelled(): string {
  return "会话切换已取消，未切换。等待期间收到的消息没有发送，请重发。";
}

/**
 * 取消发生在没人按过确认框的情况下（ADR-0024 观测事件没出现）：只可能是 pi 里的扩展
 * 在 `session_before_switch` 直接返回 `{cancel:true}` 拦下的。典型成因是工作区有未提交
 * 改动（`dirty-repo-guard`），或守卫的依赖没跟上（旧版 selector 把收口返回的 undefined 当取消）。
 */
export function buildSilentCancelNote(): string {
  return "（没有弹出确认框：是 pi 里的扩展守卫直接拦下了这次会话变更，常见原因是当前工作区有未提交改动。处理好后再试一次。）";
}

export function buildSwitchFailed(error: string): string {
  return `会话切换失败：${error}\n等待期间收到的消息没有发送，请重发。`;
}

export function buildSeparatorUndelivered(): string {
  return "会话其实已经切换，但切换提示没能送达，等待期间的消息没有发送，请重发。";
}

export function buildAlreadyHere(): string {
  return "已经在当前会话。";
}

/** `/history` 的候选行：与 /resume 共用 `entryLine` 的格式，有命中片段就另起一行。 */
function historyLine(entry: HistoryMenuEntry): string[] {
  const lines = [entryLine(entry)];
  if (entry.snippet) lines.push(`   ${entry.snippet}`);
  return lines;
}

export interface HistoryMenuEntry extends SessionMenuEntry {
  /** 命中片段（不带上时省略整行）：「为什么它被搜出来」比条数更有用。 */
  snippet?: string;
}

/** 检索结果菜单（ADR-0022）。 */
export function buildHistoryMenu(
  query: string,
  entries: ReadonlyArray<HistoryMenuEntry>,
): string {
  const lines = [`历史会话检索「${query}」（回数字切入，其它回复按普通对话处理）：`];
  for (const entry of entries) lines.push(...historyLine(entry));
  return lines.join("\n");
}

/** 不带参数的「最近」视图：按会话文件修改时间（最近活跃）排。与 /resume 的 `lastVisitedAt`
 * 不是同一个口径：这里要盖住「在 TUI 用过、但没走过微信」的会话。
 */
export function buildHistoryRecent(entries: ReadonlyArray<HistoryMenuEntry>): string {
  const lines = ["最近的会话（回数字切入，其它回复按普通对话处理）："];
  for (const entry of entries) lines.push(...historyLine(entry));
  if (entries.length === 0) lines.push("（这个目录还没有历史会话）");
  return lines.join("\n");
}

/** 一条都没命中：不凑数，直接说清楚下一步能做什么。 */
export function buildHistoryNoMatch(query: string): string {
  return `没搜到和「${query}」相关的历史会话。换个说法再试，或发 /resume 看最近会话。`;
}

/**
 * 取不到会话列表：必须与「没命中」分开说。把读不到会话目录说成「没搜到」，
 * 用户会以为旧对话丢了（ADR-0022）。
 */
export function buildHistoryUnavailable(): string {
  return "取不到会话列表，这次检索没做成（不是「没搜到」）。稍后重发 /history，或发 /resume 看可恢复名单。";
}

/** `/reload` 已派发：本次连接随后会被旧实例关闭，回执必须在此之前发出。 */
export function buildReloadStarting(): string {
  return "正在重载扩展（技能 / 命令 / 主题 / 上下文文件）。微信会短暂离线，随后用本地凭证自动连回，无需扫码。";
}

/** reload 不能在使用中的 agent 上执行（pi 侧硬限制）。 */
export function buildReloadBusy(): string {
  return "pi 正在处理这个轮次，重载需要空闲后再做。发送 stop 中止后再试。";
}

/** 会话切换或新建还没交接完成时重载，会把待发通知与暂存正文一起丢掉（ADR-0021）。 */
export function buildReloadSwitchPending(): string {
  return "会话切换或新建还没完成，等它结束后再 /reload。";
}

export function buildReloadDispatchFailed(error: string): string {
  return `重载没能启动：${error}`;
}

export function buildOptionCancelled(): string {
  return "已取消。";
}

export function buildArchiveNothingToRelease(): string {
  return "当前会话不在微信可恢复名单里，没有名额可释放。";
}

export function buildNewSessionAck(): string {
  return "New session started. Previous conversation stays in the WeChat roster; use /resume to switch back.";
}

export function buildNewSessionCancelled(): string {
  return "New session cancelled. Current session is unchanged.";
}

export function buildReplaceBusy(): string {
  return "A session change is already in progress — wait a few seconds and retry.";
}

export function buildReplaceFailed(error: string): string {
  return `Failed to change session: ${error}`;
}

export function buildReplaceAbandoned(): string {
  return "Pi stayed busy, so the session change was not started. Try again after it is idle.";
}

export function buildReplaceRefused(gateMode: string, reason: string): string {
  return `Cannot replace the session: a TUI confirmation prompt would block it.\nReason: exemption=${gateMode}. ${reason}`;
}

/**
 * ADR-0024：本机没有闸门接口时，会话替换直接派发，改用 `ui_prompt_*` 事后观测。
 * 这个回执是「真的出现了确认框、停在那里等人按」的唯一可见信号。
 */
export function buildTuiPromptWaiting(kind: string, title?: string): string {
  const what = title ? `"${title}"` : `a ${kind} prompt`;
  return `Session change is waiting on a TUI prompt: ${what} appeared in the pi terminal. Answer it there to continue; choosing Cancel leaves the current session unchanged.`;
}

export function buildInternalCommandMissing(command: string): string {
  return `Cannot change session: the bridge's internal command /${command} is not registered (another extension may have taken the name). Restart pi and check for extension conflicts.`;
}

export function buildRosterFull(currentListed: boolean): string {
  return currentListed
    ? "可恢复名单已满（5 个）。发送 /archive 归档当前会话后就能新建。"
    : "可恢复名单已满（5 个），而当前会话不在名单里。先 /resume 切入名单内会话，再 /archive 归档释放名额。";
}

export function buildOutsideRoster(): string {
  return "当前 pi 会话不在微信可恢复名单里，微信消息不会写进它。发送 /resume 选择要切换的会话，或 /new 新建。";
}

/** 已展示的编号在执行时目标已不算在名单里（ADR-0020）：提示后重发最新列表。 */
export function buildTargetExpired(): string {
  return "那个会话已不在可恢复名单里（可能刚被归档）。已为你刷新列表。";
}

/** 名单写盘失败时的回执：不谎报「已归档」（ADR-0018 要求写入成功后才回执）。 */
export function buildArchiveNotPersisted(): string {
  return "归档没能写入磁盘，名单保持原样，请稍后重试。";
}

/**
 * 会话替换已在 pi 侧完成，但名单记账没写成功：不宣告交接完成、不放行等待正文（ADR-0018）。
 */
export function buildHandoffNotCredited(): string {
  return "会话已在 pi 里切换，但微信可恢复名单没能写入磁盘，交接未完成记账。等待期间收到的消息没有发送，请重发（可能需要先 /resume 重新选定会话）。";
}
