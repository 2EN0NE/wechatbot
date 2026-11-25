/**
 * 切入会话时的上下文回执（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 微信切入另一个会话后，用户已经看不到那条会话聊到哪了。分隔提示（ADR-0021）之后补一行
 * 「最近一问 + 最近一答」，只作提示，不进 pi 历史。取不到就返回 undefined——不编造内容。
 *
 * 输入是会话文件的行（pi 的 JSONL：每行一条 entry，`type: "message"` 的 `message` 带
 * role / content）。这里只做只读解析，不校验版本、不迁移。
 */

export interface SessionRecap {
  question: string;
  answer: string;
}

/** 微信是聊天窗口，不是阅读器：两段各自截断。 */
export const RECAP_QUESTION_LIMIT = 120;
export const RECAP_ANSWER_LIMIT = 400;

/** 桥注入的标记：`[wechat]` 前缀与会话节流的时间行（见 bridge-state / time-injection）。 */
const INJECTED_MARKER = /^\[(?:wechat|\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2})\]\s*/;

/**
 * 插件追加在用户消息尾部的块：空行 + `[tag]` 开头（org 简报等扩展用 `input` 钩子改写成
 * `${text}\n\n[org] …`，存进会话的就是这个改写后的全文）。
 *
 * 只按空行边界认：同行内 / 用户自己写的段落不会被误判（中文方括号、无 tag 的散文也不匹配）。
 */
const APPENDED_BLOCK = /(?:^|\n\n)\[[A-Za-z][^\]\n]{0,60}\]/;

/** 从消息 content（字符串或内容块数组）里取纯文本；图片 / 工具调用块不算文本。 */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

/** 去掉桥注入的前缀：回执给用户看的是他自己说的话，不是桥打的标记。 */
export function stripInjectedMarkers(text: string): string {
  let result = text;
  for (;;) {
    const next = result.replace(INJECTED_MARKER, "");
    if (next === result) return result;
    result = next;
  }
}

/** 去掉插件追加在尾部的块（org 简报等）：回执给用户看的是他自己打的那段。 */
export function stripAppendedBlocks(text: string): string {
  let result = text;
  for (;;) {
    const match = APPENDED_BLOCK.exec(result);
    // 从头就是插件块（整条消息都是注入）时停手：不能把回执变成空白。
    if (!match || match.index === 0) return result;
    result = result.slice(0, match.index);
  }
}

/** 收成单行（回执是提示，不是正文排版）并按上限截断。 */
export function clipLine(text: string, limit: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

/**
 * 会话文件的最近一问一答：分别取文件里最后一条用户文本与最后一条助手文本（互不强绑定——
 * 上一轮被中止 / 刚问了还没答时，仍然各取各的最新那条）。两段都取不到时返回 undefined。
 */
export function recapFromSessionLines(
  lines: ReadonlyArray<string>,
): SessionRecap | undefined {
  let question: string | undefined;
  let answer: string | undefined;
  // 从文件尾部往前扫：切换一次只需几条消息，不为整份历史付 JSON.parse 的代价。
  for (let i = lines.length - 1; i >= 0; i--) {
    if (question !== undefined && answer !== undefined) break;
    const line = lines[i].trim();
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // 半行 / 损坏行：跳过，不猜
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; message?: unknown };
    if (record.type !== "message") continue;
    const message = record.message;
    if (!message || typeof message !== "object") continue;
    const role = (message as { role?: unknown }).role;
    if (role !== "user" && role !== "assistant") continue;
    if (role === "assistant" && answer !== undefined) continue;
    if (role === "user" && question !== undefined) continue;
    const text = stripInjectedMarkers(
      messageText((message as { content?: unknown }).content),
    );
    if (role === "user") {
      const clipped = clipLine(stripAppendedBlocks(text), RECAP_QUESTION_LIMIT);
      if (clipped) question = clipped;
    } else {
      const clipped = clipLine(text, RECAP_ANSWER_LIMIT);
      if (clipped) answer = clipped;
    }
  }
  if (question === undefined && answer === undefined) return undefined;
  return { question: question ?? "", answer: answer ?? "" };
}
