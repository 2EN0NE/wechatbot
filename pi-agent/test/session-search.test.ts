import { describe, it, expect } from "vitest";
import {
  HISTORY_RESULT_LIMIT,
  SNIPPET_WIDTH,
  rankSessions,
  snippetAround,
  tokenizeQuery,
  type SearchCandidate,
} from "../src/session-search.js";

function candidate(path: string, text: string, over: Partial<SearchCandidate> = {}): SearchCandidate {
  return {
    path,
    label: over.label ?? path,
    text,
    modifiedAt: over.modifiedAt ?? 0,
  };
}

describe("tokenizeQuery（中文二元组 + 英文词）", () => {
  it("中文按相邻二字组切", () => {
    expect(tokenizeQuery("信用卡额度")).toEqual(["信用", "用卡", "卡额", "额度"]);
  });

  it("单字查询保留单字，不产生空词条", () => {
    expect(tokenizeQuery("卡")).toEqual(["卡"]);
  });

  it("英文按词、去重、转小写；长度 1 的词不长眼", () => {
    expect(tokenizeQuery("Obsidian obsidian a vault")).toEqual(["obsidian", "vault"]);
  });

  it("中英混排各取各的", () => {
    expect(tokenizeQuery("obsidian 笔记")).toEqual(["obsidian", "笔记"]);
  });

  it("纯标点/空白切不出词条", () => {
    expect(tokenizeQuery("，。！  ")).toEqual([]);
  });
});

describe("rankSessions（IDF 加权排序）", () => {
  const sessions: SearchCandidate[] = [
    candidate("/a", "我们聊了信用卡额度调整和分期手续费", { label: "信用卡额度", modifiedAt: 100 }),
    candidate("/b", "今天修了 pi 的桥接日志", { label: "修复桥接", modifiedAt: 300 }),
    candidate("/c", "信用卡账单日和还款日的区别", { label: "账单日", modifiedAt: 200 }),
  ];

  it("命中多的排前面，没命中的不出现", () => {
    const hits = rankSessions("信用卡额度", sessions);
    expect(hits.map((h) => h.candidate.path)).toEqual(["/a", "/c"]);
    expect(hits.every((h) => h.score > 0)).toBe(true);
  });

  it("稀有词比常见词的权重高", () => {
    const corpus = [
      candidate("/common", "信用卡 信用卡 信用卡 信用卡"),
      candidate("/rare", "信用卡 分期手续费"),
    ];
    // 「分期」只出现在 /rare 里 → IDF 更高，应排前。
    const hits = rankSessions("信用卡 分期", corpus);
    expect(hits[0]!.candidate.path).toBe("/rare");
  });

  it("展示名里命中算加强信号", () => {
    const named = [
      candidate("/with-name", "无关正文", { label: "信用卡额度" }),
      candidate("/in-body", "正文里提到信用卡额度一次"),
    ];
    const hits = rankSessions("信用卡额度", named);
    expect(hits[0]!.candidate.path).toBe("/with-name");
  });

  it("同分时最近活跃的在前，再同则按路径稳定", () => {
    const same = [
      candidate("/z", "同一个词 额度", { modifiedAt: 10 }),
      candidate("/a", "同一个词 额度", { modifiedAt: 20 }),
    ];
    expect(rankSessions("额度", same).map((h) => h.candidate.path)).toEqual(["/a", "/z"]);
  });

  it("最多给 5 条（HISTORY_RESULT_LIMIT），空查询/空库返回空", () => {
    const many = Array.from({ length: 8 }, (_, i) => candidate(`/s${i}`, "共同词 额度"));
    expect(rankSessions("额度", many)).toHaveLength(HISTORY_RESULT_LIMIT);
    expect(rankSessions("", many)).toEqual([]);
    expect(rankSessions("额度", [])).toEqual([]);
  });

  it("一条都不命中时返回空数组（不凑数）", () => {
    expect(rankSessions("完全不相关的话题", sessions)).toEqual([]);
  });

  it("长会话不会因为『什么词都有』而通吃", () => {
    const long = candidate("/long", `额度${"无关内容".repeat(4000)}`);
    const short = candidate("/short", "额度");
    const hits = rankSessions("额度", [long, short]);
    expect(hits[0]!.candidate.path).toBe("/short");
  });
});

describe("snippetAround（命中片段）", () => {
  it("取首个命中处附近的窗口，并标出被截断的一侧", () => {
    const text = `前面还有很多内容${"啊".repeat(50)}信用卡额度可以调高${"呀".repeat(50)}后面还有`;
    const snippet = snippetAround(text, ["信用", "额度"]);
    expect(snippet).toContain("信用卡额度");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(SNIPPET_WIDTH + 2);
  });

  it("头尾紧贴时不加省略号，多行收成单行", () => {
    expect(snippetAround("信用卡额度", ["信用"])).toBe("信用卡额度");
    expect(snippetAround("第一行\n额度\n第二行", ["额度"])).toContain("额度");
  });

  it("没命中就没有片段（不编造上下文）", () => {
    expect(snippetAround("无关内容", ["额度"])).toBe("");
    expect(snippetAround("", ["额度"])).toBe("");
  });
});
