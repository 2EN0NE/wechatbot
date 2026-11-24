/**
 * 会话菜单文案（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 微信端 /resume、/archive 与归档后去向的选项文本，以及切换分隔提示（ADR-0018 / 0020 / 0021）。
 * 选项编号与动作的绑定由调用方建立：这里只负责把「这次展示的目标」写成稳定文本。
 */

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

export function buildResumeMenu(entries: ReadonlyArray<SessionMenuEntry>): string {
  const lines = ["可恢复的会话（回复数字选择，其它回复按普通对话处理）："];
  for (const entry of entries) {
    const current = entry.current ? "（当前）" : "";
    lines.push(
      `${entry.number}. ${entry.label}${current} · ${formatVisitedAt(entry.lastVisitedAt)} · ${entry.messageCount} 条记录`,
    );
  }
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
  for (const entry of entries) {
    lines.push(
      `${entry.number}. ${entry.label} · ${formatVisitedAt(entry.lastVisitedAt)} · ${entry.messageCount} 条记录`,
    );
  }
  lines.push("5. 新建会话");
  return lines.join("\n");
}

export function buildSwitchSeparator(label: string): string {
  return `${SWITCH_SEPARATOR}\n已切换到：${label}`;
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
