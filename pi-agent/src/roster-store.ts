/**
 * 微信可恢复名单的持久化（IO 层，ADR-0018 / ADR-0019）。
 *
 * 单文件 `~/.pi/agent/wechat-roster.json`，按 pi 工作目录分区：名单、归档记录、
 * 待定去向与「该目录是否启用微信」都在这里，跨进程重启保留。
 * 写盘串行化 + 临时文件原子替换：半截文件会让整份名单与被记住的启用状态一起丢失。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { emptyRoster, sanitizeRoster, type WorkspaceRoster } from "./roster.js";

export interface RosterStore {
  /** 载入落盘状态；缺失或损坏时退回空名单并上报（不阻断桥启动）。 */
  load(): Promise<void>;
  workspace(cwd: string): WorkspaceRoster;
  /** 读改写：`fn` 返回同一对象表示无变化，此时不写盘。 */
  update(cwd: string, fn: (roster: WorkspaceRoster) => WorkspaceRoster): WorkspaceRoster;
  flush(): Promise<void>;
}

interface RosterFile {
  version: 1;
  workspaces: Record<string, unknown>;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "ENOENT"
  );
}

export function createRosterStore(
  path: string,
  onError?: (error: unknown) => void,
): RosterStore {
  const workspaces = new Map<string, WorkspaceRoster>();
  let writeChain: Promise<void> = Promise.resolve();

  function enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = writeChain.then(task).catch((error) => onError?.(error));
    writeChain = next;
    return next;
  }

  function serialize(): string {
    const file: RosterFile = { version: 1, workspaces: {} };
    for (const [cwd, roster] of workspaces) file.workspaces[cwd] = roster;
    return `${JSON.stringify(file, null, 2)}\n`;
  }

  async function writeAll(): Promise<void> {
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(tmp, serialize(), { mode: 0o600, flush: true });
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch((cleanup) => {
        if (!isMissingFile(cleanup)) throw new AggregateError([error, cleanup]);
      });
      throw error;
    }
  }

  return {
    async load() {
      try {
        const raw = await readFile(path, "utf-8");
        const parsed = JSON.parse(raw) as { workspaces?: unknown };
        const source =
          typeof parsed === "object" && parsed !== null && typeof parsed.workspaces === "object" && parsed.workspaces !== null
            ? (parsed.workspaces as Record<string, unknown>)
            : {};
        for (const [cwd, value] of Object.entries(source)) {
          workspaces.set(cwd, sanitizeRoster(value));
        }
      } catch (error) {
        if (!isMissingFile(error)) onError?.(error);
      }
    },
    workspace(cwd) {
      return workspaces.get(cwd) ?? emptyRoster();
    },
    update(cwd, fn) {
      const before = workspaces.get(cwd) ?? emptyRoster();
      const after = fn(before);
      if (after === before) return before;
      workspaces.set(cwd, after);
      void enqueueWrite(writeAll);
      return after;
    },
    flush: () => writeChain,
  };
}
