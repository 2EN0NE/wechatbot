import { describe, it, expect, vi } from "vitest";
import { mkdtemp, chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRosterStore } from "../src/roster-store.js";
import { addSession, archiveSession, markEnabled } from "../src/roster.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "roster-store-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const session = (path: string, at = 1) => ({
  path,
  label: path,
  lastVisitedAt: at,
  messageCount: 1,
});

describe("名单持久化（ADR-0018 / ADR-0019）", () => {
  it("按工作目录隔离，重启后仍然保留", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "wechat-roster.json");
      const store = createRosterStore(path);
      await store.load();
      store.update("/proj/a", (roster) => addSession(roster, session("/s/a")).roster);
      store.update("/proj/b", (roster) => markEnabled(roster));
      await store.flush();

      const reopened = createRosterStore(path);
      await reopened.load();
      expect(reopened.workspace("/proj/a").sessions.map((s) => s.path)).toEqual(["/s/a"]);
      expect(reopened.workspace("/proj/b").enabled).toBe(true);
      expect(reopened.workspace("/proj/c").enabled).toBe(false);
    });
  });

  it("重启后 `lastVisitedAt` / `messageCount` / `archived` / `pendingDestination` 一字不差", async () => {
    // 过期淘汰的判据就是 `lastVisitedAt`（ADR-0025 D2）：如果它在落盘时被降级成秒、
    // 丢了或被改名，重启后**每一条**会话都会被判死在很久以前——而且在内存里看不出来。
    await withTempDir(async (dir) => {
      const path = join(dir, "wechat-roster.json");
      const store = createRosterStore(path);
      await store.load();
      const at = Date.UTC(2026, 11, 12, 16, 39, 26, 961);
      store.update("/proj", (roster) => {
        let next = addSession(roster, { ...session("/s/a", at), messageCount: 7 }).roster;
        next = addSession(next, session("/s/b", at - 1000)).roster;
        next = { ...next, pendingDestination: true };
        return archiveSession(next, "/s/b").roster;
      });
      await store.flush();

      const reopened = createRosterStore(path);
      await reopened.load();
      const roster = reopened.workspace("/proj");
      expect(roster.sessions).toEqual([
        { path: "/s/a", label: "/s/a", lastVisitedAt: at, messageCount: 7 },
      ]);
      expect(roster.archived).toEqual(["/s/b"]);
      expect(roster.pendingDestination).toBe(true);
    });
  });

  it("没有变化时不写盘", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "wechat-roster.json");
      const onError = vi.fn();
      const store = createRosterStore(path, onError);
      await store.load();
      store.update("/proj", (roster) => roster);
      await store.flush();
      await expect(readFile(path, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it("损坏文件退回空名单并上报，不阻断启动", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "wechat-roster.json");
      await writeFile(path, "{not json", "utf-8");
      const onError = vi.fn();
      const store = createRosterStore(path, onError);
      await store.load();
      expect(store.workspace("/proj").sessions).toEqual([]);
      expect(onError).toHaveBeenCalled();
    });
  });

  it("读不动的名单文件留档而非被覆盖：下一次写盘不会静默丢掉其它工作目录", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "wechat-roster.json");
      await writeFile(path, "{not json", "utf-8");
      const store = createRosterStore(path, vi.fn());
      await store.load();

      // 损坏文件被改名留档；原路径待下一次写盘重建。
      const backups = (await readdir(dir)).filter((n) => n.startsWith("wechat-roster.json.corrupt-"));
      expect(backups).toHaveLength(1);
      expect(await readFile(join(dir, backups[0]!), "utf-8")).toBe("{not json");
      await expect(readFile(path, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("updatePersisted 写盘失败时抛错并回滚内存（回执类操作的前提）", async () => {
    await withTempDir(async (dir) => {
      // 只读目录：写盘必失败，且 load 看到的是 ENOENT（不会触发损坏留档）。
      const ro = join(dir, "ro");
      await mkdir(ro);
      await chmod(ro, 0o500);
      try {
        const store = createRosterStore(join(ro, "wechat-roster.json"));
        await store.load();
        await expect(
          store.updatePersisted("/proj/a", (roster) => addSession(roster, session("/s/a")).roster),
        ).rejects.toBeTruthy();
        // 回滚：内存不得留下「已写入」的假象。
        expect(store.workspace("/proj/a").sessions).toEqual([]);
      } finally {
        await chmod(ro, 0o700);
      }
    });
  });
});
