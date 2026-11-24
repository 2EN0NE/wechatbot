import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireBridgeLock,
  decideLockAction,
  parseLockHolder,
  releaseBridgeLock,
  type BridgeLockHolder,
} from "../src/bridge-lock.js";

const SELF = { pid: 4242, birthId: "4242:start:999" };

function holder(over: Partial<BridgeLockHolder> = {}): BridgeLockHolder {
  return {
    version: 1,
    pid: 1111,
    birthId: "1111:start:111",
    startedAt: "2026-08-24T00:00:00.000Z",
    ...over,
  };
}

describe("decideLockAction（纯决策）", () => {
  it("没有锁 → 取锁", () => {
    expect(decideLockAction(null, SELF, () => "alive")).toEqual({
      action: "take",
      tookOver: false,
    });
  });

  it("持有者已死 → 抢占（stale 锁不能锁死桥）", () => {
    expect(decideLockAction(holder(), SELF, () => "dead")).toEqual({
      action: "take",
      tookOver: true,
    });
  });

  it("持有者活着 → 拒绝", () => {
    expect(decideLockAction(holder(), SELF, () => "alive")).toEqual({
      action: "refuse",
      reason: "held",
    });
  });

  it("无法证明 → 保守拒绝（锁死可手动恢复，双 poll 静默丢消息）", () => {
    expect(decideLockAction(holder(), SELF, () => "unverifiable")).toEqual({
      action: "refuse",
      reason: "unverifiable",
    });
  });

  it("同进程接管：/new 重建实例不能被自己的残锁挡住", () => {
    expect(decideLockAction(holder({ ...SELF }), SELF, () => "alive")).toEqual({
      action: "take",
      tookOver: true,
    });
  });

  it("pid 相同但出生证明不同（pid 被复用）→ 不当自己人", () => {
    expect(
      decideLockAction(
        holder({ pid: SELF.pid, birthId: "4242:start:000" }),
        SELF,
        () => "dead",
      ),
    ).toEqual({ action: "take", tookOver: true });
  });
});

describe("parseLockHolder", () => {
  it("解析合法内容", () => {
    expect(parseLockHolder(JSON.stringify(holder()))).toEqual(holder());
  });

  it("缺 pid 或损坏 JSON 返回 null", () => {
    expect(parseLockHolder("{}")).toBeNull();
    expect(parseLockHolder("not json")).toBeNull();
  });

  it("birthId 缺失归 null（不支持的平台）", () => {
    const parsed = parseLockHolder(
      JSON.stringify({ pid: 7, startedAt: "2026-01-01T00:00:00.000Z" }),
    );
    expect(parsed?.birthId).toBeNull();
  });
});

describe("acquireBridgeLock / releaseBridgeLock（真实文件）", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wechat-lock-"));
    path = join(dir, "wechat-bridge.lock");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("首次取锁成功并落盘", async () => {
    const result = await acquireBridgeLock(path, SELF);
    expect(result.kind).toBe("acquired");
    const raw = JSON.parse(await readFile(path, "utf-8")) as BridgeLockHolder;
    expect(raw.pid).toBe(SELF.pid);
    expect(raw.birthId).toBe(SELF.birthId);
  });

  it("两个竞争者同时接管旧锁，恰有一个取得", async () => {
    await writeFile(path, JSON.stringify(holder()));
    const results = await Promise.all([
      acquireBridgeLock(path, { ...SELF, isAlive: (pid) => pid !== 1111 }),
      acquireBridgeLock(path, { pid: 4243, birthId: "4243:start:1", isAlive: (pid) => pid !== 1111 }),
    ]);
    expect(results.filter((result) => result.kind === "acquired")).toHaveLength(1);
  });

  it("释放不会删除无法验证归属的锁", async () => {
    await writeFile(path, "{");
    expect(await releaseBridgeLock(path, SELF)).toBe(false);
    expect(await readFile(path, "utf-8")).toBe("{");
  });

  it("同进程可以接管，但旧租约不能删除新锁", async () => {
    const first = await acquireBridgeLock(path, SELF);
    const again = await acquireBridgeLock(path, SELF);
    if (first.kind !== "acquired" || again.kind !== "acquired") throw new Error("expected acquisition");
    expect(again.tookOver).toBe(true);
    expect(await releaseBridgeLock(path, first.holder)).toBe(false);
    expect(await releaseBridgeLock(path, again.holder)).toBe(true);
  });

  it("别的进程活着 → 拒绝并带出持有者信息", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify(holder()), "utf-8");
    // 注入 linux stat：指纹必须与持有者记录一致，否则会被判成 pid 复用 → dead → 抢占。
    const result = await acquireBridgeLock(path, {
      ...SELF,
      platform: "linux",
      readProcStat: () => `1111 (node) S ${"0 ".repeat(18)}111`,
      isAlive: () => true,
    });
    expect(result.kind).toBe("held");
    expect(result.kind === "held" && result.holder.pid).toBe(1111);
  });

  it("持有者已死 → 抢占", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify(holder()), "utf-8");
    const result = await acquireBridgeLock(path, { ...SELF, isAlive: () => false });
    expect(result.kind).toBe("acquired");
  });

  it("无法证明持有者身份 → 保守拒绝", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(
      path,
      JSON.stringify(holder({ birthId: null })),
      "utf-8",
    );
    const result = await acquireBridgeLock(path, {
      ...SELF,
      platform: "linux",
      readProcStat: () => `1111 (node) S ${"0 ".repeat(18)}111`,
      isAlive: () => true,
    });
    expect(result.kind).toBe("unverifiable");
  });

  it("损坏的锁文件 → 保守拒绝（无法证明持有者是否存活，adr/0017）", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, "garbage", "utf-8");
    const result = await acquireBridgeLock(path, SELF);
    expect(result.kind).toBe("corrupt");
    // 锁文件必须原样留着，交给人工判断，绝不覆盖（覆盖 = 可能双 poll）。
    expect(await readFile(path, "utf-8")).toBe("garbage");
  });

  it("锁文件缺 pid（半截内容）同样判 corrupt", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify({ startedAt: "x" }), "utf-8");
    const result = await acquireBridgeLock(path, SELF);
    expect(result.kind).toBe("corrupt");
  });

  it("释放只删自己的锁，不动别人的", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify(holder()), "utf-8");
    expect(await releaseBridgeLock(path, SELF)).toBe(false);
    // 别人的锁还在
    expect(JSON.parse(await readFile(path, "utf-8")).pid).toBe(1111);

    await acquireBridgeLock(path, { ...SELF, isAlive: () => false });
    expect(await releaseBridgeLock(path, SELF)).toBe(true);
    await expect(readFile(path, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("锁文件已不存在时释放算成功（不误报释放失败）", async () => {
    await mkdir(dir, { recursive: true });
    expect(await releaseBridgeLock(path, SELF)).toBe(true);
  });
});
