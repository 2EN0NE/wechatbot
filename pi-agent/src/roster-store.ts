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
  /** 读改写：`fn` 返回同一对象表示无变化，此时不写盘。写盘失败只上报，不等也不回滚。 */
  update(cwd: string, fn: (roster: WorkspaceRoster) => WorkspaceRoster): WorkspaceRoster;
  /**
   * 读改写并在**写盘成功之后**返回；写失败抛错且回滚内存状态。
   *
   * 回执类操作（归档确认、会话入列后发切换通知）必须走这里：ADR-0018 要求
   * 「写入成功后才回执」「入列写入失败时不宣告交接完成」。
   */
  updatePersisted(
    cwd: string,
    fn: (roster: WorkspaceRoster) => WorkspaceRoster,
  ): Promise<WorkspaceRoster>;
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

  /**
   * 写盘串行化：返回的 promise 保留本次写的失败（交给需要感知失败的调用方），
   * 而 `writeChain` 自身吞掉拒绝——一次失败不该让后续合法写盘永远排队等待。
   */
  function enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = writeChain.then(task);
    writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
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

  /**
   * 把读不动的名单文件挪开留档（不删）：下一次 update 会整份重写，直接覆盖就顺带
   * 丢掉其它工作目录的名单与归档记录。挪不开也继续（ADR-0018 允许不阻断启动）。
   */
  async function quarantineCorruptFile(): Promise<void> {
    const backup = `${path}.corrupt-${Date.now()}`;
    try {
      await rename(path, backup);
      onError?.(new Error(`unreadable roster file kept as ${backup}`));
    } catch (e) {
      if (!isMissingFile(e)) onError?.(new AggregateError([e], "roster quarantine failed"));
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
        if (isMissingFile(error)) return;
        onError?.(error);
        await quarantineCorruptFile();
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
      void enqueueWrite(writeAll).catch((error) => onError?.(error));
      return after;
    },
    async updatePersisted(cwd, fn) {
      const hadEntry = workspaces.has(cwd);
      const before = workspaces.get(cwd) ?? emptyRoster();
      const after = fn(before);
      if (after === before) return before;
      workspaces.set(cwd, after);
      try {
        await enqueueWrite(writeAll);
      } catch (error) {
        // 回滚内存：调用方会按「这次更新没发生」回执，不能让内存和磁盘各说一套。
        if (hadEntry) workspaces.set(cwd, before);
        else workspaces.delete(cwd);
        throw error;
      }
      return after;
    },
    flush: () => writeChain,
  };
}
