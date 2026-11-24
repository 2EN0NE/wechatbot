import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSeenStore,
  parseSeenLines,
  SEEN_CAPACITY,
} from "../src/seen-store.js";

describe("parseSeenLines", () => {
  it("跳过空行与损坏行", () => {
    const lines = [
      '{"clientId":"a"}',
      "",
      "garbage",
      '{"clientId":42}',
      '{"clientId":"b"}',
    ];
    expect(parseSeenLines(lines)).toEqual(["a", "b"]);
  });

  it("重复身份只保留最后一次（最近使用）", () => {
    const lines = ['{"clientId":"a"}', '{"clientId":"b"}', '{"clientId":"a"}'];
    expect(parseSeenLines(lines)).toEqual(["b", "a"]);
  });

  it("只保留最后 capacity 条", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `{"clientId":"m${i}"}`);
    expect(parseSeenLines(lines, 3)).toEqual(["m7", "m8", "m9"]);
  });
});

describe("createSeenStore", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wechat-seen-"));
    path = join(dir, "wechat-seen.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("remember 后 has 命中，且重复记账不涨 size", () => {
    const store = createSeenStore(path);
    store.remember("a");
    store.remember("a");
    expect(store.has("a")).toBe(true);
    expect(store.size()).toBe(1);
  });

  it("forget 撤销未落盘的内存记录：平台重投不会再被判成重复", () => {
    const store = createSeenStore(path);
    store.remember("a");
    store.remember("b");
    store.forget("a");
    expect(store.has("a")).toBe(false);
    expect(store.has("b")).toBe(true);
    expect(store.size()).toBe(1);
    // 幂等：撤销不存在的键不抛
    expect(() => store.forget("nope")).not.toThrow();
  });

  it("forget 不动已落盘的记录（重启后仍是「已处理」）", async () => {
    const store = createSeenStore(path);
    store.remember("a");
    store.persist("a");
    await store.flush();
    store.forget("a");

    const reloaded = createSeenStore(path);
    await reloaded.load();
    expect(reloaded.has("a")).toBe(true);
  });

  it("flush 等排队写落盘（shutdown 边界）", async () => {
    const store = createSeenStore(path);
    store.persist("a");
    store.persist("b");
    await store.flush();

    const raw = await readFile(path, "utf-8");
    expect(parseSeenLines(raw.split("\n")).sort()).toEqual(["a", "b"]);
  });

  it("写入失败不标成已持久化，随后可重试同一个键", async () => {
    const errors: unknown[] = [];
    await mkdir(path);
    const store = createSeenStore(path, (error) => errors.push(error));
    store.persist("retry");
    await store.flush();
    expect(errors).toHaveLength(1);
    expect(store.has("retry")).toBe(false);
    await rm(path, { recursive: true });
    store.persist("retry");
    await store.flush();
    expect(store.isPersisted("retry")).toBe(true);
  });

  it("损坏行留痕，压缩后保留合法记录", async () => {
    await writeFile(path, '{"clientId":"ok"}\n{"clientId":');
    const errors: unknown[] = [];
    const store = createSeenStore(path, (error) => errors.push(error));
    await store.load();
    expect(errors).toHaveLength(1);
    expect(await readFile(path, "utf-8")).toBe('{"clientId":"ok"}\n');
  });

  it("persist 落盘后新实例能载入（跨进程重启仍有效）", async () => {
    const first = createSeenStore(path);
    first.persist("a");
    first.persist("b");
    // 落盘是发后不管的，用 flush 等它，别用墙钟——setTimeout(20) 在并发跑测试时会假红
    await first.flush();

    const second = createSeenStore(path);
    await second.load();
    expect(second.has("a")).toBe(true);
    expect(second.has("b")).toBe(true);
    expect(second.has("c")).toBe(false);
  });

  it("remember 只记内存不落盘：派发前崩溃的报文，重启后仍会被再处理一次（adr/0015）", async () => {
    const first = createSeenStore(path);
    first.remember("only-in-memory");
    // remember 不进写队列：flush 立即返回，正好证明「没有落盘」
    await first.flush();

    // 模拟崩溃重启：新 store 从磁盘载入，不该认这个身份
    const afterRestart = createSeenStore(path);
    await afterRestart.load();
    expect(afterRestart.has("only-in-memory")).toBe(false);

    // 处理完之后才 persist，这时才算「见过」
    first.persist("only-in-memory");
    await first.flush();
    const afterSettle = createSeenStore(path);
    await afterSettle.load();
    expect(afterSettle.has("only-in-memory")).toBe(true);
  });

  it("persist 幂等：同一身份只落一行", async () => {
    const store = createSeenStore(path);
    store.persist("dup");
    store.persist("dup");
    await store.flush();
    const raw = await readFile(path, "utf-8");
    expect(raw.trim().split("\n")).toEqual(['{"clientId":"dup"}']);
  });

  it("文件缺失时 load 不抛出，退化为纯内存去重", async () => {
    const store = createSeenStore(path, () => {
      throw new Error("onError 不该被 ENOENT 触发");
    });
    await store.load();
    expect(store.size()).toBe(0);
  });

  it("容量只淘汰已结算键；压缩不会把预占键写盘", async () => {
    const store = createSeenStore(path, undefined, { capacity: 2, compactThreshold: 3 });
    store.remember("pending");
    for (const id of ["a", "b", "c", "d"]) store.persist(id);
    await store.flush();
    expect(store.has("pending")).toBe(true);
    expect(store.has("a")).toBe(false);
    const restarted = createSeenStore(path);
    await restarted.load();
    expect(restarted.has("pending")).toBe(false);
    expect(restarted.has("d")).toBe(true);
  });

  it("行数超过压缩阈值时载入会重写文件", async () => {
    const lines = Array.from({ length: 2100 }, (_, i) => `{"clientId":"m${i}"}`).join(
      "\n",
    );
    await writeFile(path, `${lines}\n`, "utf-8");
    const store = createSeenStore(path);
    await store.load();
    const raw = await readFile(path, "utf-8");
    expect(raw.trim().split("\n")).toHaveLength(SEEN_CAPACITY);
    expect(store.size()).toBe(SEEN_CAPACITY);
  });

  it("长跑进程也会自压缩：写入路径同样按阈值重写，不只 load 时", async () => {
    // 用可注入的小阈值，避免为了触发一次压缩写两千行。
    const store = createSeenStore(path, undefined, {
      capacity: 3,
      compactThreshold: 5,
    });
    for (let i = 0; i < 20; i++) {
      store.remember(`m${i}`);
      store.persist(`m${i}`);
    }

    // 落盘是异步的：等写队列排空（flush）再断言。不要用「连续两次读到相同行数」
    // 判稳定——整套用例并行跑时事件循环会被拉长，可能连续两次读到「已 append 6 行、
    // compact 还没执行」的中间态，造成偶发失败。
    await store.flush();
    const raw = await readFile(path, "utf-8");
    const lines = raw.split("\n").filter((line) => line.trim() !== "");

    // 不压缩的话这里会是 20 行；阈值生效后文件被压回内存窗口附近。
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines.join("\n")).toContain("m19");
    expect(store.size()).toBe(3);
  });

  it("压缩阈值可注入：load 用同一阈值判断，超限即重写", async () => {
    const lines = Array.from({ length: 6 }, (_, i) => `{"clientId":"m${i}"}`).join("\n");
    await writeFile(path, `${lines}\n`, "utf-8");
    const store = createSeenStore(path, undefined, {
      capacity: 2,
      compactThreshold: 4,
    });
    await store.load();
    const raw = await readFile(path, "utf-8");
    expect(raw.trim().split("\n")).toEqual([
      '{"clientId":"m4"}',
      '{"clientId":"m5"}',
    ]);
  });
  it("并发 persist 走串行队列：append 与压缩不交错，一行都不丢", async () => {
    // 一次结算会并发 persist 多个报文身份（拆包批次），而此时压缩也可能被阈值触发。
    // 串行前：截断重写与 append 交错会丢行或写坏行 → 重启后重复回复。
    const store = createSeenStore(path, undefined, {
      capacity: 50,
      compactThreshold: 4,
    });
    const ids = ["c1", "c2", "c3", "c4", "c5", "c6"];
    for (const id of ids) {
      store.remember(id);
      store.persist(id);
    }
    await store.flush();

    const raw = await readFile(path, "utf-8");
    const lines = raw.split("\n").filter((line) => line.trim() !== "");
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(lines).toHaveLength(ids.length);
    expect(parseSeenLines(lines).sort()).toEqual(ids);
  });
});
