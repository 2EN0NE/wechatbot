import { describe, it, expect } from "vitest";
import {
  RECAP_ANSWER_LIMIT,
  RECAP_QUESTION_LIMIT,
  clipLine,
  messageText,
  recapFromSessionLines,
  stripAppendedBlocks,
  stripInjectedMarkers,
} from "../src/session-recap.js";

/** 拼一行会话文件条目（pi 的 JSONL 形态：{ type: "message", message }）。 */
function line(role: string, text: string): string {
  return JSON.stringify({
    type: "message",
    id: `${role}-${text.length}`,
    message: { role, content: [{ type: "text", text }] },
  });
}

describe("切入会话的上下文回执（ADR-0021 补充）", () => {
  it("分别取最后一条用户文本与最后一条助手文本", () => {
    const recap = recapFromSessionLines([
      line("user", "第一个问题"),
      line("assistant", "第一个回答"),
      line("user", "最后的问题"),
      line("assistant", "最后的回答"),
    ]);
    expect(recap).toEqual({ question: "最后的问题", answer: "最后的回答" });
  });

  it("工具调用块不算回答，只有文本消息才算", () => {
    const toolCall = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: {} }],
      },
    });
    const recap = recapFromSessionLines([
      line("user", "跑一下"),
      line("assistant", "跑完了"),
      toolCall,
    ]);
    expect(recap).toEqual({ question: "跑一下", answer: "跑完了" });
  });

  it("刚问了还没答：只给 Q，不把旧答当成本轮回答", () => {
    const recap = recapFromSessionLines([
      line("user", "旧问题"),
      line("assistant", "旧回答"),
      line("user", "新问题"),
    ]);
    expect(recap).toEqual({ question: "新问题", answer: "旧回答" });
  });

  it("非消息条目、损坏行与空文件都不编造内容", () => {
    const header = JSON.stringify({ type: "session", version: 3, id: "x" });
    expect(recapFromSessionLines([header, "{坏了"])).toBeUndefined();
    expect(recapFromSessionLines([])).toBeUndefined();
  });

  it("去掉桥注入的 [wechat] 前缀与时间行", () => {
    expect(
      stripInjectedMarkers("[wechat] [2026-11-25 18:02:34 +08:00] 买入还是卖出"),
    ).toBe("买入还是卖出");
    expect(stripInjectedMarkers("没有前缀的句子")).toBe("没有前缀的句子");
  });

  it("问题里的插件追加块（org 简报）不算用户输入", () => {
    // 现场样本：org 扩展用 input 钩子把简报追加到用户消息尾部，整段也会存进会话文件。
    const stored =
      "[wechat] [2026-11-25 08:26:19 +08:00] 你能查到我 obsidian 里最近一次写的是什么内容吗\n\n" +
      "[org] wechat-team · 我：负责人 wechatbot\n在岗（2/3）：wechatbot 空闲（我） · obsidian 空闲\n" +
      "未结：我派 0 · 我接 0 · 待我验收 0 · inbox 0";
    expect(recapFromSessionLines([line("user", stored)] as any)!.question).toBe(
      "你能查到我 obsidian 里最近一次写的是什么内容吗",
    );
    // 多块追加也只砍尾部。
    expect(stripAppendedBlocks("问题\n\n[a] x\n\n[b] y")).toBe("问题");
    // 用户自己写的中文方括号段落不误删。
    expect(stripAppendedBlocks("问题\n\n【注意】这条要保留")).toBe("问题\n\n【注意】这条要保留");
    // 整条就是插件块时不能清成空白。
    expect(stripAppendedBlocks("[org] 只有简报")).toBe("[org] 只有简报");
  });

  it("多行与空白收成单行，超长按上限截断", () => {
    expect(clipLine("第一行\n\n第二行  ", 50)).toBe("第一行 第二行");
    expect(clipLine("x".repeat(RECAP_QUESTION_LIMIT + 10), RECAP_QUESTION_LIMIT)).toBe(
      `${"x".repeat(RECAP_QUESTION_LIMIT)}…`,
    );
    const long = recapFromSessionLines([line("user", "y".repeat(RECAP_ANSWER_LIMIT + 5))]);
    expect(long!.question).toBe(`${"y".repeat(RECAP_QUESTION_LIMIT)}…`);
  });

  it("content 为字符串时同样取文本", () => {
    expect(messageText("纯字符串")).toBe("纯字符串");
    expect(messageText([{ type: "image" }, { type: "text", text: "看图" }])).toBe("看图");
  });
});
