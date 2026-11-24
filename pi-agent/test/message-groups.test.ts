import { describe, it, expect } from "vitest";
import {
  createInboundGroups,
  type InboundFacts,
} from "../src/message-groups.js";

const T0 = 1_000_000;
const IDLE = 300;

function groups() {
  return createInboundGroups<string>({
    idleWindowMs: IDLE,
    backlogMinAgeMs: 60_000,
    minSplitLength: 4000,
    maxSplitPlatformGapMs: 300,
    maxBacklogTurns: 20,
  });
}

function facts(over: Partial<InboundFacts> = {}): InboundFacts {
  return { platformTimeMs: T0, textLength: 10, isCommand: false, ...over };
}

describe("拆包批次（Split batch）", () => {
  it("短消息不加延迟，立即返回 immediate", () => {
    const g = groups();
    expect(g.admit("a", facts(), T0)).toEqual({ kind: "immediate" });
    expect(g.nextDeadlineMs()).toBeUndefined();
  });

  it("够长的首条被扣住等窗口，两段合并成一条逻辑消息", () => {
    const g = groups();
    expect(g.admit("a", facts({ textLength: 4500 }), T0)).toEqual({ kind: "held" });
    expect(g.nextDeadlineMs()).toBe(T0 + IDLE);

    // 平台时间差 100ms（同一推送批次）→ 追加
    expect(
      g.admit("b", facts({ textLength: 4500, platformTimeMs: T0 + 100 }), T0 + 120),
    ).toEqual({ kind: "held" });

    const flushed = g.flush(T0 + IDLE + 200);
    expect(flushed.dispatch).toHaveLength(1);
    expect(flushed.dispatch[0]!.messages).toEqual(["a", "b"]);
    expect(flushed.overflow).toHaveLength(0);
  });

  it("平台时间差超过 300ms 不追加：两条独立消息", () => {
    const g = groups();
    g.admit("a", facts({ textLength: 4500 }), T0);
    g.admit("b", facts({ platformTimeMs: T0 + 1000 }), T0 + 1000);

    const flushed = g.flush(T0 + 2000);
    expect(flushed.dispatch.map((d) => d.messages)).toEqual([["a"], ["b"]]);
  });

  it("平台时间倒序不追加（防乱序把两条真消息串成一条）", () => {
    const g = groups();
    g.admit("a", facts({ textLength: 4500, platformTimeMs: T0 + 500 }), T0 + 500);
    g.admit("b", facts({ platformTimeMs: T0 }), T0 + 600);

    const flushed = g.flush(T0 + 2000);
    expect(flushed.dispatch.map((d) => d.messages)).toEqual([["a"], ["b"]]);
  });

  it("短尾片后不吸收独立消息", () => {
    const g = groups();
    g.admit("head", facts({ textLength: 4300 }), T0);
    g.admit("tail", facts({ platformTimeMs: T0 + 100 }), T0 + 100);
    g.admit("other", facts({ platformTimeMs: T0 + 350 }), T0 + 350);
    expect(g.flush(T0 + 700).dispatch.map((entry) => entry.messages)).toEqual([["head", "tail"], ["other"]]);
  });

  it("拆包组未收束前 flush 不派发", () => {
    const g = groups();
    g.admit("a", facts({ textLength: 4500 }), T0);
    const flushed = g.flush(T0 + 100);
    expect(flushed.dispatch).toEqual([]);
    expect(g.snapshot().splitChunks).toBe(1);
  });
});

describe("命令永不缓冲", () => {
  it("没有拆包组时命令立即返回", () => {
    const g = groups();
    expect(g.admit("/status", facts({ isCommand: true }), T0)).toEqual({
      kind: "immediate",
    });
  });

  it("命令立即返回，不截断已有拆包", () => {
    const g = groups();
    g.admit("a", facts({ textLength: 4500 }), T0);
    expect(g.admit("/stop", facts({ isCommand: true }), T0 + 10)).toEqual({ kind: "immediate" });
    g.admit("b", facts({ platformTimeMs: T0 + 100 }), T0 + 100);
    expect(g.flush(T0 + IDLE + 100).dispatch.map((d) => d.messages)).toEqual([["a", "b"]]);
  });

  it("命令不必等待积压窗口", () => {
    const g = groups();
    g.admit("old", facts({ platformTimeMs: T0 - 300_000 }), T0);
    expect(g.admit("/stop", facts({ isCommand: true }), T0)).toEqual({ kind: "immediate" });
    expect(g.flush(T0 + IDLE).dispatch.map((d) => d.messages)).toEqual([["old"]]);
  });
});

describe("离线积压（Backlog）", () => {
  it("超过 60 秒的报文进积压缓冲", () => {
    const g = groups();
    const decision = g.admit(
      "old",
      facts({ platformTimeMs: T0 - 120_000 }),
      T0,
    );
    expect(decision).toEqual({ kind: "held" });
    expect(g.flush(T0 + IDLE + 1).dispatch.map((d) => d.messages)).toEqual([["old"]]);
  });

  it("同批旧拆包必须计入积压上限", () => {
    const g = groups();
    const old = T0 - 100_000;
    for (let i = 0; i < 20; i++) g.admit(`m${i}`, facts({ platformTimeMs: old + i }), T0);
    g.admit("head", facts({ platformTimeMs: old + 1_000, textLength: 4500 }), T0 + 100);
    g.admit("tail", facts({ platformTimeMs: old + 1_100 }), T0 + 200);
    expect(g.flush(T0 + 300).dispatch).toEqual([]);
    const flushed = g.flush(T0 + 900);
    expect(flushed.dispatch).toEqual([]);
    expect(flushed.overflow).toHaveLength(21);
    expect(flushed.overflow.at(-1)?.messages).toEqual(["head", "tail"]);
  });

  it("20 条积压逐条派发", () => {
    const g = groups();
    for (let i = 0; i < 20; i++) {
      g.admit(`m${i}`, facts({ platformTimeMs: T0 - 300_000 }), T0);
    }
    const flushed = g.flush(T0 + IDLE + 1);
    expect(flushed.dispatch).toHaveLength(20);
    expect(flushed.overflow).toEqual([]);
  });

  it("21 条积压整批转存，一条都不派发", () => {
    const g = groups();
    for (let i = 0; i < 21; i++) {
      g.admit(`m${i}`, facts({ platformTimeMs: T0 - 300_000 }), T0);
    }
    const flushed = g.flush(T0 + IDLE + 1);
    expect(flushed.dispatch).toEqual([]);
    expect(flushed.overflow).toHaveLength(21);
  });

  it("积压待派发时新消息排在其后（保序）", () => {
    const g = groups();
    expect(g.admit("old", facts({ platformTimeMs: T0 - 300_000 }), T0)).toEqual({
      kind: "held",
    });
    expect(g.admit("fresh", facts(), T0)).toEqual({ kind: "held" });

    const flushed = g.flush(T0 + IDLE + 1);
    expect(flushed.dispatch.map((d) => d.messages)).toEqual([["old"], ["fresh"]]);
  });

  it("reset 清空所有缓冲", () => {
    const g = groups();
    g.admit("a", facts({ textLength: 4500 }), T0);
    g.admit("old", facts({ platformTimeMs: T0 - 300_000 }), T0);
    g.reset();
    expect(g.snapshot()).toEqual({ splitChunks: 0, backlog: 0, ready: 0 });
    expect(g.nextDeadlineMs()).toBeUndefined();
  });

  it("drainPending 交出缓冲内容并清空（丢弃路径要靠它撤销去重键）", () => {
    const g = groups();
    g.admit("old", facts({ platformTimeMs: T0 - 300_000 }), T0); // 离线积压
    g.admit("chunkA", facts({ textLength: 4500 }), T0); // 拆包组，窗口未到期
    expect(g.snapshot()).toEqual({ splitChunks: 1, backlog: 1, ready: 0 });

    const drained = g.drainPending();
    expect(drained.map((d) => d.messages)).toEqual([["chunkA"], ["old"]]);
    expect(g.snapshot()).toEqual({ splitChunks: 0, backlog: 0, ready: 0 });
    expect(g.nextDeadlineMs()).toBeUndefined();
    expect(g.drainPending()).toEqual([]);
  });

  it("生效的积压上限对外可见（通知文案必须与判据同源，不再另抄常量）", () => {
    expect(groups().maxBacklogTurns).toBe(20);
    expect(createInboundGroups({ maxBacklogTurns: 5 }).maxBacklogTurns).toBe(5);
  });
});
