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

export function buildResumeMenu(entries: ReadonlyArray<SessionMenuEntry>): string {
  const lines = ["可恢复的会话（回复数字选择，其它回复按普通对话处理）："];
  for (const entry of entries) lines.push(entryLine(entry));
  if (entries.length === 0) lines.push("（名单为空）");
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
export function buildSwitchSeparator(label: string, recap?: SessionRecap): string {
  const lines = [SWITCH_SEPARATOR, `已切换到：${label}`];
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

export function buildSwitchFailed(error: string): string {
  return `会话切换失败：${error}\n等待期间收到的消息没有发送，请重发。`;
}

export function buildSeparatorUndelivered(): string {
  return "会话其实已经切换，但切换提示没能送达，等待期间的消息没有发送，请重发。";
}

export function buildAlreadyHere(): string {
  return "已经在当前会话。";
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
