import { describe, it, expect } from "vitest";
import { stripMarkdown } from "@wechatbot/wechatbot";
import {
  SWITCH_SEPARATOR,
  buildArchiveConfirm,
  buildDestinationMenu,
  buildHistoryMenu,
  buildHistoryNoMatch,
  buildHistoryRecent,
  buildHistoryUnavailable,
  buildResumeMenu,
  buildSilentCancelNote,
  buildSwitchSeparator,
  cleanSessionLabel,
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

  it("过期淘汰脚注只在确实移出过会话时出现，并指路 /history（ADR-0025 D6）", () => {
    const entries = [{ number: 1, label: "修登录", lastVisitedAt: 0, messageCount: 1, current: true }];
    const none = buildResumeMenu(entries);
    expect(none).not.toContain("已清理");
    const footnote = buildResumeMenu(entries, 2);
    expect(footnote).toContain("已清理 2 条长期未用会话");
    expect(footnote).toContain("/history");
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

  it("静默取消的附注指向扩展守卫与未提交改动（ADR-0024 观测）", () => {
    const note = buildSilentCancelNote();
    expect(note).toContain("没有弹出确认框");
    expect(note).toContain("扩展守卫");
    expect(note).toContain("未提交改动");
  });
});

describe("/history 菜单文案（ADR-0022）", () => {
  const entries = [
    {
      number: 1,
      label: "信用卡额度",
      lastVisitedAt: Date.UTC(2026, 0, 2, 3, 4),
      messageCount: 7,
      current: true,
      snippet: "…额度怎么调高…",
    },
    { number: 2, label: "桥接修复", lastVisitedAt: 0, messageCount: 3, current: false },
  ];

  it("检索结果：标题带原查询，候选行与 /resume 同一格式，片段另起一行", () => {
    const lines = buildHistoryMenu("信用卡额度", entries).split("\n");
    expect(lines[0]).toContain("历史会话检索「信用卡额度」");
    // 行格式与 /resume 共用 entryLine：编号 · 名字（当前）· 时间 · 条记录。
    expect(lines[1]).toBe(buildResumeMenu([entries[0]!]).split("\n")[1]);
    expect(lines[1]).toContain("7 条记录");
    expect(lines[2]).toBe("   …额度怎么调高…");
    // 没有片段的条目不多出一行空行。
    expect(lines[3]).toContain("2. 桥接修复");
    expect(lines).toHaveLength(4);
  });

  it("最近视图：没有候选时说明目录没有历史会话，且不复用检索标题", () => {
    const text = buildHistoryRecent([]);
    expect(text).toContain("最近的会话");
    expect(text).toContain("这个目录还没有历史会话");
    expect(text).not.toContain("历史会话检索");
  });

  it("没命中与取不到列表是两句不同的话（不许把读失败说成没搜到）", () => {
    const noMatch = buildHistoryNoMatch("信用卡额度");
    const unavailable = buildHistoryUnavailable();
    expect(noMatch).toContain("没搜到和「信用卡额度」");
    expect(unavailable).toContain("取不到会话列表");
    expect(unavailable).toContain("不是「没搜到」");
    // 两句都给出可执行的下一步。
    expect(noMatch).toContain("/resume");
    expect(unavailable).toContain("/history");
  });

  it("分隔提示点名被挤位的会话，没挤位就不多这一行", () => {
    const withEviction = buildSwitchSeparator("信用卡额度", undefined, "甲");
    expect(withEviction.split("\n")[2]).toBe("名单已挤掉：甲（pi 原始会话与历史仍在）");
    expect(buildSwitchSeparator("信用卡额度")).toBe(
      `${SWITCH_SEPARATOR}\n已切换到：信用卡额度`,
    );
  });
});

describe("会话展示名剥前缀（真机踩坑：名单里全是 [wechat] [2026-…）", () => {
  it("剥掉转发前缀与方括号时间戳", () => {
    expect(cleanSessionLabel("[wechat] [2026-12-03 00:38:30 +08:00] hi")).toBe("hi");
  });

  it("两层前缀叠加也剥干净（顺序不定）", () => {
    expect(cleanSessionLabel("[2026-12-03 00:38] [wechat] 正文在最后")).toBe("正文在最后");
  });

  it("剥掉 skill 注入块，保留真正的正文", () => {
    const first = `<skill name="grill-me" location="/x/SKILL.md">\nReferences…\n</skill>\n\n我希望当前cwd作为微信主 Agent`;
    expect(cleanSessionLabel(first)).toBe("我希望当前cwd作为微信主 Agent");
  });

  it("只有前缀没有正文时返回空串（调用方退到文件名）", () => {
    expect(cleanSessionLabel("[wechat] [2026-12-03 00:38:30 +08:00]")).toBe("");
  });

  it("普通首条消息一字不动", () => {
    expect(cleanSessionLabel("  帮我修一下登录  ")).toBe("帮我修一下登录");
  });

  it("不碰正文里出现的同名标记（只剥前缀）", () => {
    expect(cleanSessionLabel("讨论 [wechat] 前缀该怎么剥")).toBe("讨论 [wechat] 前缀该怎么剥");
  });
});
