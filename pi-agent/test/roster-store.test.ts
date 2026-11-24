import { describe, it, expect, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRosterStore } from "../src/roster-store.js";
import { addSession, markEnabled } from "../src/roster.js";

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
});
