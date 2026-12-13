// 未送达回复（ADR-0026）：纯逻辑单测。
import { describe, it, expect } from "vitest";
import {
  CATCHUP_LIMIT,
  lastAssistantEntry,
  messageText,
  pendingCount,
  pendingMarks,
  planCatchUp,
  readUndeliveredState,
  REFRESHED_CUSTOM_TYPE,
  UNDELIVERED_CUSTOM_TYPE,
  type EntryLike,
} from "../src/undelivered.js";

function assistant(id: string, text: string): EntryLike {
  return { type: "message", id, message: { role: "assistant", content: [{ type: "text", text }] } };
}

function user(id: string, text: string): EntryLike {
  return { type: "message", id, message: { role: "user", content: text } };
}

function mark(entryId: string, at: number): EntryLike {
  return { type: "custom", id: `c-${entryId}`, customType: UNDELIVERED_CUSTOM_TYPE, data: { entryId, at } };
}

function refreshed(ids: string[], via = "push"): EntryLike {
  return { type: "custom", id: `r-${ids.join("-")}`, customType: REFRESHED_CUSTOM_TYPE, data: { ids, via } };
}

describe("readUndeliveredState / pendingMarks", () => {
  it("同一 entryId 重复记录只保留最早那次", () => {
    const state = readUndeliveredState([mark("a", 20), mark("a", 10)]);
    expect(state.marks).toEqual([{ entryId: "a", at: 10 }]);
  });

  it("已 refreshed 的不再算未送达", () => {
    const state = readUndeliveredState([mark("a", 1), mark("b", 2), refreshed(["a"])]);
    expect(pendingMarks(state).map((m) => m.entryId)).toEqual(["b"]);
    expect(pendingCount(state)).toBe(1);
  });

  it("按记录时间升序，同刻按 entryId 稳定", () => {
    const state = readUndeliveredState([mark("b", 5), mark("a", 5), mark("c", 1)]);
    expect(pendingMarks(state).map((m) => m.entryId)).toEqual(["c", "a", "b"]);
  });

  it("读不懂的条目一律跳过，不编造", () => {
    const state = readUndeliveredState([
      { type: "custom", customType: UNDELIVERED_CUSTOM_TYPE, data: {} },
      { type: "custom", customType: REFRESHED_CUSTOM_TYPE, data: { ids: "nope" } },
      { type: "message", id: "m1" },
    ]);
    expect(state.marks).toEqual([]);
    expect(state.delivered.size).toBe(0);
  });

  it("标记带 entryId 但缺 / 非有限 at：当读不懂跳过（不拿 NaN 去排序）", () => {
    const state = readUndeliveredState([
      { type: "custom", customType: UNDELIVERED_CUSTOM_TYPE, data: { entryId: "a" } },
      {
        type: "custom",
        customType: UNDELIVERED_CUSTOM_TYPE,
        data: { entryId: "b", at: Number.NaN },
      },
      mark("c", 5),
    ]);
    expect(state.marks).toEqual([{ entryId: "c", at: 5 }]);
    expect(pendingCount(state)).toBe(1);
  });
});

describe("lastAssistantEntry", () => {
  it("取最后一条有正文的 assistant 条目（与已认领路径同一把尺子）", () => {
    const entries = [user("u1", "hi"), assistant("a1", "已委派"), assistant("a2", "结果如下")];
    expect(lastAssistantEntry(entries)).toEqual({ entryId: "a2", text: "结果如下" });
  });

  it("纯 tool call 的 assistant 条目跳过", () => {
    const entries = [
      assistant("a1", "有话说"),
      { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    ];
    expect(lastAssistantEntry(entries)).toEqual({ entryId: "a1", text: "有话说" });
  });

  it("没有 assistant 正文时返回 undefined", () => {
    expect(lastAssistantEntry([user("u1", "hi")])).toBeUndefined();
  });
});

describe("planCatchUp", () => {
  const entries = [
    assistant("a1", "第一条"),
    assistant("a2", "第二条"),
    assistant("a3", "第三条"),
  ];

  it("按会话条目的先后补未送达正文（同一毫秒的记录也不会错序）", () => {
    // 标记的 at 全部相同：排序必须落到「条目在会话里的位置」，而不是 entryId 的字典序。
    const state = readUndeliveredState([mark("a3", 7), mark("a1", 7), mark("a2", 7)]);
    const plan = planCatchUp(entries, state);
    expect(plan.items.map((i) => i.text)).toEqual(["第一条", "第二条", "第三条"]);
    expect(plan.droppedIds).toEqual([]);
    expect(plan.missingIds).toEqual([]);
  });

  it("字典序会错序的那种 id 也按会话顺序（a10 不能排到 a2 前面）", () => {
    const numbered = [
      assistant("a1", "一"),
      assistant("a2", "二"),
      assistant("a10", "十"),
    ];
    const state = readUndeliveredState([mark("a10", 1), mark("a2", 1), mark("a1", 1)]);
    expect(planCatchUp(numbered, state).items.map((i) => i.text)).toEqual(["一", "二", "十"]);
  });

  it("已 refreshed 的不再重发（推成功与补发共用同一份账单）", () => {
    const state = readUndeliveredState([mark("a1", 1), mark("a2", 2), refreshed(["a1"], "push")]);
    expect(planCatchUp(entries, state).items.map((i) => i.text)).toEqual(["第二条"]);
  });

  it("超过上限只补最近 20 条并报出被丢的条数", () => {
    const many: EntryLike[] = [];
    const marks: EntryLike[] = [];
    for (let i = 0; i < CATCHUP_LIMIT + 3; i++) {
      many.push(assistant(`e${i}`, `正文${i}`));
      marks.push(mark(`e${i}`, i));
    }
    const plan = planCatchUp(many, readUndeliveredState(marks));
    expect(plan.items).toHaveLength(CATCHUP_LIMIT);
    expect(plan.items[0]!.text).toBe("正文3"); // 最早的 3 条被挤掉
    expect(plan.droppedIds).toHaveLength(3);
  });

  it("会话里找不到的条目录进 missingIds（按已处理记账，不无限挂着）", () => {
    const state = readUndeliveredState([mark("gone", 1), mark("a1", 2)]);
    const plan = planCatchUp(entries, state);
    expect(plan.items.map((i) => i.entryId)).toEqual(["a1"]);
    expect(plan.missingIds).toEqual(["gone"]);
  });

  it("没有标记时返回空计划", () => {
    const plan = planCatchUp(entries, readUndeliveredState([]));
    expect(plan).toEqual({ items: [], droppedIds: [], missingIds: [] });
  });
});

describe("messageText", () => {
  it("只取 text 块，忽略图片与工具调用", () => {
    expect(
      messageText([
        { type: "text", text: "前半" },
        { type: "image", data: "x", mimeType: "image/png" },
        { type: "text", text: "后半" },
      ]),
    ).toBe("前半后半");
    expect(messageText("纯字符串")).toBe("纯字符串");
    expect(messageText(undefined)).toBe("");
  });
});

describe("随机输入下的不变量（property，种子固定可复现）", () => {
  /** 线性同余：不用 Math.random，失败时凭 seed 能原样重放。 */
  const lcg = (seed: number) => {
    let s = seed >>> 0;
    return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  };

  it("planCatchUp 的输出自洽：不重不漏、按会话先后、只挑未送达的 assistant 正文", () => {
    // 关键前提：pi 会话条目 id 全局唯一（`byId` 的「后来的覆盖前面的」只是防御性写法，
    // 不是语义）。生成器必须照这个前提造数据，否则测的是不可能出现的输入。
    for (let seed = 1; seed <= 300; seed++) {
      const rand = lcg(seed);
      const entries: EntryLike[] = [];
      const textIds: string[] = [];
      const count = Math.floor(rand() * 40);
      for (let i = 0; i < count; i += 1) {
        const r = rand();
        if (r < 0.55) {
          const id = `e${i}`;
          const role = rand() < 0.75 ? "assistant" : "user";
          const blank = rand() < 0.15;
          entries.push({
            type: "message",
            id,
            message: { role, content: [{ type: "text", text: blank ? "   " : `正文 ${i}` }] },
          });
          if (role === "assistant" && !blank) textIds.push(id);
        }
      }
      // 标记与已送达账都指向「会话里可能存在的 id」，也故意包含不存在的 id（裁剪场景）。
      const pick = () => {
        const source = textIds.length > 0 ? textIds : ["ghost"];
        return source[Math.floor(rand() * (source.length + 1))] ?? "ghost";
      };
      for (let i = 0; i < Math.floor(rand() * 12); i += 1) {
        entries.push({
          type: "custom",
          customType: "wechat-undelivered",
          data: { entryId: pick(), at: Math.floor(rand() * 4) },
        });
        if (rand() < 0.3) {
          entries.push({
            type: "custom",
            customType: "wechat-refreshed",
            data: { ids: [pick()] },
          });
        }
      }

      const state = readUndeliveredState(entries);
      const plan = planCatchUp(entries, state, 3);

      expect(plan.items.length).toBeLessThanOrEqual(3);
      const pendingIds = new Set(
        state.marks.filter((m) => !state.delivered.has(m.entryId)).map((m) => m.entryId),
      );
      const seen = new Set<string>();
      const all = [
        ...plan.items.map((i) => i.entryId),
        ...plan.droppedIds,
        ...plan.missingIds,
      ];
      for (const id of all) {
        expect(seen.has(id), `seed ${seed}: ${id} 出现两次`).toBe(false);
        seen.add(id);
        expect(pendingIds.has(id), `seed ${seed}: ${id} 不是待送项`).toBe(true);
      }
      // 每个待送项要么进 items/dropped（能找到正文），要么进 missing（找不到）
      expect(all.length).toBe(pendingIds.size);

      const indexOf = new Map<string, number>();
      entries.forEach((entry, index) => {
        if (entry.type === "message" && typeof entry.id === "string") indexOf.set(entry.id, index);
      });
      let lastIndex = -1;
      for (const item of plan.items) {
        const index = indexOf.get(item.entryId);
        expect(index, `seed ${seed}: ${item.entryId} 不在会话里`).toBeDefined();
        expect(index!).toBeGreaterThan(lastIndex);
        lastIndex = index!;
      }
      for (const dropped of plan.droppedIds) {
        expect(indexOf.get(dropped)!).toBeLessThan(indexOf.get(plan.items[0].entryId)!);
      }
    }
  });

  it("readUndeliveredState：同一 entryId 只留最早一次，已送达是并集", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const rand = lcg(seed);
      const entries: EntryLike[] = [];
      const count = Math.floor(rand() * 30);
      const marks = new Map<string, number>();
      const sent = new Set<string>();
      for (let i = 0; i < count; i += 1) {
        const entryId = `e${Math.floor(rand() * 6)}`;
        if (rand() < 0.65) {
          const at = Math.floor(rand() * 50);
          entries.push({ type: "custom", customType: "wechat-undelivered", data: { entryId, at } });
          marks.set(entryId, Math.min(marks.get(entryId) ?? Infinity, at));
        } else {
          entries.push({ type: "custom", customType: "wechat-refreshed", data: { ids: [entryId] } });
          sent.add(entryId);
        }
      }
      const state = readUndeliveredState(entries);
      expect(state.marks.length).toBe(marks.size);
      for (const mark of state.marks) expect(mark.at).toBe(marks.get(mark.entryId));
      expect([...state.delivered].sort()).toEqual([...sent].sort());
    }
  });
});
