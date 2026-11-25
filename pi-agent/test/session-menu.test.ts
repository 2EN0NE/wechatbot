import { describe, it, expect } from "vitest";
import { stripMarkdown } from "@wechatbot/wechatbot";
import {
  SWITCH_SEPARATOR,
  buildArchiveConfirm,
  buildDestinationMenu,
  buildResumeMenu,
  buildSwitchSeparator,
  formatVisitedAt,
} from "../src/session-menu.js";

describe("会话菜单文案（ADR-0018 / 0021）", () => {
  it("恢复列表带编号、最近访问与记录条数", () => {
    const text = buildResumeMenu([
      { number: 1, label: "修登录", lastVisitedAt: Date.UTC(2026, 0, 2, 3, 4), messageCount: 12, current: true },
      { number: 2, label: "(首句) 今天天气", lastVisitedAt: 0, messageCount: 3, current: false },
    ]);
    expect(text.split("\n")[1]).toContain("1. 修登录（当前）");
    expect(text.split("\n")[1]).toContain("12 条记录");
    expect(text.split("\n")[2]).toContain("未知时间");
    // 口径是「条记录」不是「轮对话」。
    expect(text).not.toContain("轮对话");
  });

  it("恢复列表的序号不会被 markdown 清洗吃掉", () => {
    // 回归：桥曾把菜单交给 SDK 的 stripMarkdown，`1. ` 被当成 markdown 有序列表删掉，
    // 列表变成「（当前） · 11-25 18:02 · 28 条记录」，用户没法回数字选。
    const text = buildResumeMenu([
      { number: 1, label: "（当前）", lastVisitedAt: 1, messageCount: 28, current: true },
      { number: 2, label: "美股行情查询与解读", lastVisitedAt: 2, messageCount: 42, current: false },
    ]);
    expect(text.split("\n")[1].startsWith("1. ")).toBe(true);
    expect(text.split("\n")[2].startsWith("2. ")).toBe(true);
    expect(stripMarkdown(text).split("\n")[1].startsWith("1. ")).toBe(false);
  });

  it("归档确认给 0/1 并说明不可从微信选回", () => {
    const text = buildArchiveConfirm("修登录");
    expect(text).toContain("0. 取消");
    expect(text).toContain("1. 确认归档");
    expect(text).toContain("不能再从微信选回");
  });

  it("去向菜单的新建固定是 5，不占会话编号", () => {
    const text = buildDestinationMenu([
      { number: 1, label: "A", lastVisitedAt: 1, messageCount: 1, current: false },
      { number: 2, label: "B", lastVisitedAt: 2, messageCount: 2, current: false },
    ]);
    expect(text).toContain("1. A");
    expect(text).toContain("2. B");
    expect(text).toContain("5. 新建会话");
  });

  it("分隔提示首行固定，正文从下一行开始", () => {
    const text = buildSwitchSeparator("修登录");
    expect(text.split("\n")[0]).toBe(SWITCH_SEPARATOR);
    expect(text.split("\n")[1]).toContain("修登录");
  });

  it("分隔提示带目标会话最近一问一答（Q / 空行 / FINAL A）", () => {
    const text = buildSwitchSeparator("美股行情查询与解读", {
      question: "现在适合加仓吗",
      answer: "先看仓位和估值",
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe(SWITCH_SEPARATOR);
    expect(lines[1]).toBe("已切换到：美股行情查询与解读");
    expect(lines[2]).toBe("Q: 现在适合加仓吗");
    // 问与答之间空一行：两段都是被收成的长句，贴在一起分不清。
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("FINAL A: 先看仓位和估值");
  });

  it("回执缺一段就不编造：只给拿得到的那行", () => {
    expect(buildSwitchSeparator("A", { question: "问", answer: "" })).toBe(
      `${SWITCH_SEPARATOR}\n已切换到：A\nQ: 问`,
    );
    expect(buildSwitchSeparator("A")).toBe(`${SWITCH_SEPARATOR}\n已切换到：A`);
  });

  it("时间格式可读且零值不伪造时间", () => {
    expect(formatVisitedAt(0)).toBe("未知时间");
    expect(formatVisitedAt(Number.NaN)).toBe("未知时间");
    expect(formatVisitedAt(Date.UTC(2026, 0, 2, 3, 4))).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});
