/**
 * Pure, testable logic for the WeChat bridge.
 * No pi / SDK runtime imports — only types — so this is unit-testable in isolation.
 */
import type { IncomingMessage } from "@wechatbot/wechatbot";
import { BRIDGE_NOTICE_PREFIX, CHANNEL_INPUT_PREFIX } from "./origin.js";

export type PiContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    >;

/** One inbound WeChat message that maps to one pi agent run. */
export interface WechatTurn {
  /** The message to reply to (carries userId + context token). */
  reply: IncomingMessage;
  /** What gets sent to pi as the user prompt. */
  content: PiContent;
  /** Local file paths queued via wechat_attach to send with the reply. */
  queuedAttachments: string[];
  /** 插件命令穿透：以 expandPromptTemplates 发送（skill/prompt 展开成 turn）。 */
  expandPromptTemplates?: boolean;
  /** journal 准入的 turnId（仅文本 turn 有，用于崩溃回放结算，adr/0011）。 */
  turnId?: string;
  /**
   * 组成这个 turn 的报文的 `client_id`（重投去重键，adr/0015）。
   * 只在 turn 生命周期终结时落盘，所以崩溃/关闭丢弃的报文重投后仍会被处理一次。
   */
  clientIds?: string[];
}

/** 渠道输入的呈现前缀（唯一来源在 origin.ts，这里保留旧名以兼容既有调用点）。 */
export const WECHAT_PREFIX = CHANNEL_INPUT_PREFIX;
export const MAX_ATTACHMENTS_PER_TURN = 10;

// ── assistant text / stop reason extraction ────────────────────────────

export interface AssistantSummary {
  text?: string;
  stopReason?: string;
  errorMessage?: string;
}

export interface MessageLike {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: string | Array<{ type?: string; text?: string }>;
}

/** Scan from the end for the last assistant message; return its text, stopReason, errorMessage. */
export function extractAssistantText(
  messages: MessageLike[],
): AssistantSummary {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const stopReason =
      typeof message.stopReason === "string" ? message.stopReason : undefined;
    const errorMessage =
      typeof message.errorMessage === "string"
        ? message.errorMessage
        : undefined;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const text = blocks
      .filter(
        (block) => block.type === "text" && typeof block.text === "string",
      )
      .map((block) => block.text as string)
      .join("")
      .trim();
    return { text: text || undefined, stopReason, errorMessage };
  }
  return {};
}

/**
 * 这次 run 有没有产出过 assistant 正文（任意一条，不要求是最后一条）。
 *
 * 未认领 run 的未送达判定要用它（ADR-0026 D1）：run 只跑了工具调用、或直接报错退出时
 * 一条正文都没有，此时去「会话里最后一条 assistant 正文」会拿到**上一次**已经回过的内容，
 * 再推一次就是平白多打扰一条。
 */
export function hasAssistantText(messages: MessageLike[]): boolean {
  return messages.some((message) => {
    if (message.role !== "assistant") return false;
    if (typeof message.content === "string") return message.content.trim() !== "";
    const blocks = Array.isArray(message.content) ? message.content : [];
    return blocks.some(
      (block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "",
    );
  });
}

// ── reply action (stopReason → what to send back) ──────────────────────

export type ReplyAction =
  | { kind: "aborted" }
  | { kind: "silent" }
  | { kind: "error"; text: string }
  | { kind: "reply"; text: string };

export const ERROR_FALLBACK = "pi failed while processing the request.";

export function replyActionFor(summary: AssistantSummary): ReplyAction {
  if (summary.stopReason === "aborted") return { kind: "aborted" };
  if (summary.stopReason === "error")
    return { kind: "error", text: summary.errorMessage || ERROR_FALLBACK };
  if (!summary.text) return { kind: "silent" };
  return { kind: "reply", text: summary.text };
}

// ── status derivation ──────────────────────────────────────────────────

export type BridgeStatus =
  | { kind: "disconnected" }
  | { kind: "connecting" }
  | { kind: "connected" }
  | { kind: "processing"; queued: number }
  | { kind: "error"; message: string };

export interface StatusInput {
  connected: boolean;
  connecting: boolean;
  active: boolean;
  queuedCount: number;
  error?: string;
}

export function deriveStatus(input: StatusInput): BridgeStatus {
  if (input.error) return { kind: "error", message: input.error };
  if (input.connecting) return { kind: "connecting" };
  if (!input.connected) return { kind: "disconnected" };
  if (input.active || input.queuedCount > 0)
    return { kind: "processing", queued: input.queuedCount };
  return { kind: "connected" };
}

// ── wechat prompt prefix / detection ───────────────────────────────────

// 注：来源判定不在这里——见 adr/0016，presentation 前缀永不用于判定。
export function withWechatPrefix(content: PiContent): PiContent {
  if (typeof content === "string") return `${WECHAT_PREFIX} ${content}`;
  const [first, ...rest] = content;
  if (first && first.type === "text") {
    return [{ type: "text", text: `${WECHAT_PREFIX} ${first.text}` }, ...rest];
  }
  return [{ type: "text", text: WECHAT_PREFIX }, ...content];
}

/**
 * 在前缀之后插入标记：`[wechat] X` → `[wechat] [标记] X`。
 * 也兼容只有裸前缀、没有尾空格的情况（withWechatPrefix 的「首块非 text」分支会产出裸前缀）。
 */
function insertAfterPrefix(text: string, marker: string): string {
  const prefixed = `${WECHAT_PREFIX} `;
  if (text.startsWith(prefixed)) {
    return `${WECHAT_PREFIX} ${marker} ${text.slice(prefixed.length)}`;
  }
  if (text === WECHAT_PREFIX) return `${WECHAT_PREFIX} ${marker}`;
  return `${marker} ${text}`;
}

/**
 * 在渠道前缀之后插入时间行（见 src/time-injection.ts）。
 * 形如 `[wechat] [2026-08-24 21:10:03 +08:00] 你好`——标记紧随前缀，保持单行。
 */
export function withTimeLine(
  content: PiContent,
  timeLine: string | null,
): PiContent {
  if (!timeLine) return content;
  const marker = `[${timeLine}]`;
  if (typeof content === "string") {
    return insertAfterPrefix(content, marker);
  }
  const [first, ...rest] = content;
  if (first && first.type === "text") {
    const text = insertAfterPrefix(first.text, marker);
    return [{ type: "text", text }, ...rest];
  }
  return [{ type: "text", text: marker }, ...content];
}

/**
 * 合并拆包批次的各段内容为一条逻辑消息（adr/0015 的 Split batch）。
 * 纯文本段落**无分隔符**拼接：拆包是平台按长度上限把同一条消息连续切开的，
 * 中途插入换行会在切割点凭空多一个字符（断掉 URL / JSON / 代码块）。含非文本块时展平成块数组。
 */
export function mergeSplitContents(contents: PiContent[]): PiContent {
  if (contents.length === 0) return "";
  if (contents.length === 1) return contents[0];
  if (contents.every((c): c is string => typeof c === "string")) {
    return contents.join("");
  }
  const blocks: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [];
  for (const content of contents) {
    if (typeof content === "string") {
      blocks.push({ type: "text", text: content });
    } else {
      blocks.push(...content);
    }
  }
  return blocks;
}

/** Extract the plain text of a PiContent, dropping non-text blocks. */
export function piContentToText(content: PiContent): string {
  if (typeof content === "string") return content;
  return content
    .filter(
      (block): block is { type: "text"; text: string } => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

/**
 * Fold aborted-queue history into the next inbound message's prompt. When the
 * user sends "stop" while turns are queued, those turns are folded here (instead
 * of being processed one-by-one) so the agent sees them as prior context.
 * `history` entries already carry the `[wechat]` prefix; `current` does not.
 */
export function foldQueuedTurns(
  current: PiContent,
  history: PiContent[],
): PiContent {
  const texts: string[] = [];
  for (const content of history) {
    const text = piContentToText(content).trim();
    const stripped = text.startsWith(WECHAT_PREFIX)
      ? text.slice(WECHAT_PREFIX.length).trim()
      : text;
    if (stripped) texts.push(stripped);
  }
  if (texts.length === 0) return current;

  let block =
    "\n\nEarlier WeChat messages arrived after an aborted turn. Treat them as prior user messages, in order:";
  texts.forEach((text, i) => {
    block += `\n\n${i + 1}. ${text}`;
  });
  block += "\n\nCurrent WeChat message:";

  if (typeof current === "string") {
    return `${block} ${current}`;
  }
  const [first, ...rest] = current;
  if (first && first.type === "text") {
    return [{ type: "text", text: `${block} ${first.text}` }, ...rest];
  }
  return [{ type: "text", text: block }, ...current];
}

// ── system prompt suffix ───────────────────────────────────────────────

export const SYSTEM_PROMPT_SUFFIX = `

WeChat bridge extension is active.
- Messages forwarded from WeChat are prefixed with "${WECHAT_PREFIX}".
- A bracketed timestamp right after that prefix is when the user sent the message from their phone — not the current time.
- Text prefixed with "${BRIDGE_NOTICE_PREFIX}" is produced by the bridge extension itself (delivery failures, offline backlog notices), not by the user and not by you.
- WeChat does not render markdown — write plain text, use line breaks for structure.
- If a ${WECHAT_PREFIX} user asked for a file or generated artifact, use the wechat_attach tool with the local file path so the extension can send it with your next final reply.
- Do not assume mentioning a local file path in plain text will send it to WeChat. Use wechat_attach.`;

export function systemPromptSuffix(fromWechat: boolean): string {
  return fromWechat
    ? `${SYSTEM_PROMPT_SUFFIX}\n- The current user message came from WeChat.`
    : SYSTEM_PROMPT_SUFFIX;
}

/** One-line, length-capped preview of an inbound message, for logs (never logs full sensitive text). */
export function textPreviewFor(msg: {
  text?: string | null;
  type: string;
}): string {
  const text = msg.text?.trim();
  if (!text) return `[${msg.type}]`;
  const oneLine = text.replace(/\s+/g, " ");
  return oneLine.length > 80 ? `${oneLine.slice(0, 80)}…` : oneLine;
}

// ── graceful shutdown ──────────────────────────────────────────────────

/** Minimal bot surface needed for graceful shutdown. */
export interface Stoppable {
  stop(): void;
}

/**
 * Stop the bot, then await the promise returned by bot.start() (which only resolves after
 * the poll loop stops and notifyStop completes — see docs/adr/0002-shutdown-stays-in-extension.md).
 */
export async function gracefulStop(
  bot: Stoppable | null,
  startPromise: Promise<void> | null,
): Promise<void> {
  if (!bot) return;
  bot.stop();
  if (startPromise) {
    try {
      await startPromise;
    } catch {
      /* swallow — the poll loop's own error handling already reported it */
    }
  }
}

// ── token formatting (for /status) ─────────────────────────────────────

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}
