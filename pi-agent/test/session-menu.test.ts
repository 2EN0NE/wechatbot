import { describe, it, expect } from "vitest";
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

  it("时间格式可读且零值不伪造时间", () => {
    expect(formatVisitedAt(0)).toBe("未知时间");
    expect(formatVisitedAt(Number.NaN)).toBe("未知时间");
    expect(formatVisitedAt(Date.UTC(2026, 0, 2, 3, 4))).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});
