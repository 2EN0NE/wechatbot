/**
 * 单例锁：一个 pi 进程最多持有一份微信桥传输（见 docs/adr/0017-bridge-singleton-lock.md）。
 *
 * 为什么需要：SDK 把长轮询游标 `get_updates_buf` 持久化在共享的 FileStorage key 里
 * （nodejs/src/messaging/poller.ts），两个进程各自 poll 会互相推进游标——不是「抢」，
 * 而是双向静默丢消息。而 SDK 的 FileStorage 默认目录是单账号全局状态，所以「一个进程
 * 持一份传输」等价于「一个账号一份传输」，认证之前就能加锁。
 *
 * 判定规则（纯函数 decideLockAction，IO 在外面）：
 *  - 无锁 / 持有者已死 / 持有者就是本进程 → 取锁
 *  - 持有者活着 → 拒绝
 *  - 无法证明（不支持指纹的平台 / 元数据不可读 / 锁文件内容损坏）→ 保守拒绝
 *    方向性选择：锁死是可看见、可手动恢复的；双 poll 是静默丢消息。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
    getProcessBirthId,
    getProcessLiveness,
    type ProcessIdentityOptions,
    type ProcessLiveness,
} from "./process-identity.js";

export interface BridgeLockHolder {
    version: 1;
    pid: number;
    /** 出生证明；不支持的平台为 null */
    birthId: string | null;
    startedAt: string;
    leaseId?: string;
}

export type LockDecision =
    | { action: "take"; tookOver: boolean }
    | { action: "refuse"; reason: "held" | "unverifiable" };

export type BridgeLockResult =
    | { kind: "acquired"; holder: BridgeLockHolder; tookOver: boolean }
    | { kind: "held"; holder: BridgeLockHolder }
    | { kind: "unverifiable"; holder: BridgeLockHolder }
    | { kind: "busy" }
    /**
     * 锁文件存在却解析不出持有者（写了一半、手工改坏、缺 pid）。
     * 无法证明持有者已死 → 保守拒抢（adr/0017），绝不当成「没有锁」覆盖。
     */
    | { kind: "corrupt" };

/** 纯决策：给定现有锁内容、本进程身份、持有者存活判定，决定取锁还是拒绝。 */
export function decideLockAction(
    existing: BridgeLockHolder | null,
    self: { pid: number; birthId: string | null },
    livenessOf: (holder: BridgeLockHolder) => ProcessLiveness,
): LockDecision {
    if (!existing) return { action: "take", tookOver: false };
    // 同进程接管：adr/0004 的 /new 会重建扩展实例，旧实例停 bot、新实例接管传输。
    // 不给同进程豁免，新实例会被自己的残锁挡住。
    if (existing.pid === self.pid && existing.birthId === self.birthId) {
        return { action: "take", tookOver: true };
    }
    const liveness = livenessOf(existing);
    if (liveness === "dead") return { action: "take", tookOver: true };
    return {
        action: "refuse",
        reason: liveness === "alive" ? "held" : "unverifiable",
    };
}

/**
 * 解析锁文件内容；返回 null 表示「内容不可识别」（损坏 / 缺 pid）。
 *
 * 注意调用方的处理方式：null **不等于**「没有锁」——文件存在却读不出持有者时，
 * 无法证明持有者已死，必须保守拒抢（adr/0017）。
 */
export function parseLockHolder(raw: string): BridgeLockHolder | null {
    try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        if (typeof obj.pid !== "number" || !Number.isSafeInteger(obj.pid) || obj.pid <= 0) return null;
        return {
            version: 1,
            pid: obj.pid,
            ...(typeof obj.leaseId === "string" ? { leaseId: obj.leaseId } : {}),
            birthId: typeof obj.birthId === "string" ? obj.birthId : null,
            startedAt:
                typeof obj.startedAt === "string"
                    ? obj.startedAt
                    : new Date(0).toISOString(),
        };
    } catch {
        return null;
    }
}

function isMissingFile(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "ENOENT"
    );
}

function isExistingFile(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

/** 原子创建短期门闩，串行化锁文件的读、接管和释放。进程若死在此区间，保守拒抢。 */
async function withLockGate<T>(path: string, busy: T, work: () => Promise<T>): Promise<T> {
    const gate = `${path}.gate`;
    try {
        await writeFile(gate, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
        if (isExistingFile(error)) return busy;
        throw error;
    }
    try {
        return await work();
    } finally {
        await unlink(gate);
    }
}

export interface AcquireBridgeLockOptions extends ProcessIdentityOptions {
    pid?: number;
    birthId?: string | null;
    now?: () => Date;
}

/**
 * 取锁。取到返回 acquired；被别的进程持有 / 无法证明 / 锁文件损坏时返回对应结果
 * （这三种情况不抛出；读锁文件的 IO 异常照常抛出，由调用方转成用户可见的提示）。
 *
 * 接管与释放共用原子门闩；锁元数据通过 rename 原子发布。
 */
export async function acquireBridgeLock(
    path: string,
    options: AcquireBridgeLockOptions = {},
): Promise<BridgeLockResult> {
    const pid = options.pid ?? process.pid;
    const birthId =
        options.birthId !== undefined
            ? options.birthId
            : (getProcessBirthId(pid, options) ?? null);
    const self: BridgeLockHolder = {
        version: 1,
        pid,
        birthId,
        startedAt: (options.now?.() ?? new Date()).toISOString(),
        leaseId: randomUUID(),
    };

    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    return withLockGate<BridgeLockResult>(path, { kind: "busy" }, async () => {
        let existing: BridgeLockHolder | null = null;
        try {
            existing = parseLockHolder(await readFile(path, "utf-8"));
            if (!existing) return { kind: "corrupt" };
        } catch (error) {
            if (!isMissingFile(error)) throw error;
        }
        const decision = decideLockAction(existing, self, (holder) =>
            getProcessLiveness(holder.pid, holder.birthId, options),
        );
        if (decision.action === "refuse") {
            return { kind: decision.reason === "held" ? "held" : "unverifiable", holder: existing! };
        }
        const tmp = `${path}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, `${JSON.stringify(self, null, 2)}\n`, { mode: 0o600, flag: "wx" });
            await rename(tmp, path);
        } catch (error) {
            await unlink(tmp).catch((cleanup) => {
                if (!isMissingFile(cleanup)) throw new AggregateError([error, cleanup]);
            });
            throw error;
        }
        return { kind: "acquired", holder: self, tookOver: decision.tookOver };
    });
}

/** 释放锁：只删除自己写的那份，绝不动别人的锁文件。不抛出。 */
export async function releaseBridgeLock(
    path: string,
    self: { pid?: number; birthId?: string | null; leaseId?: string } = {},
): Promise<boolean> {
    const pid = self.pid ?? process.pid;
    const birthId =
        self.birthId !== undefined
            ? self.birthId
            : (getProcessBirthId(pid) ?? null);
    try {
        return await withLockGate(path, false, async () => {
            const holder = parseLockHolder(await readFile(path, "utf-8"));
            if (!holder || holder.pid !== pid || holder.birthId !== birthId) return false;
            if (self.leaseId !== undefined && holder.leaseId !== self.leaseId) return false;
            await unlink(path);
            return true;
        });
    } catch (error) {
        // 文件已不在（自己刚释放过 / 被外部删掉）不算失败：锁确实没有了。
        return isMissingFile(error);
    }
}
