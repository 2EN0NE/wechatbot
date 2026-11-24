/**
 * 进程身份与存活证明（复制自 pi-telegram 的 lib/process-identity.ts，去掉 Windows 分支）。
 *
 * 用途：单例锁需要判断「锁的持有者是不是还活着」。只用 pid 不够——进程退出后 pid
 * 会被复用，新进程会误以为锁仍被占用（锁死），或误以为持有者已死而抢占（双 poll）。
 * 所以要求「pid + 出生证明」双匹配。
 *
 * 平台策略（见 docs/adr/0017-bridge-singleton-lock.md）：
 *  - linux：读 /proc/<pid>/stat 的 starttime（第 22 个字段）
 *  - darwin：`ps -o lstart= -p <pid>`
 *  - 其它（含 win32）：无法证明，返回 unverifiable —— 调用方据此保守拒抢
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { platform as getPlatform } from "node:os";

/** 存活判定：只有 ESRCH（进程不存在）能证明死亡，权限错误等一律不算。 */
export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as { code?: string }).code !== "ESRCH";
    }
}

export type ProcessLiveness = "alive" | "dead" | "unverifiable";

export interface ProcessIdentityOptions {
    platform?: NodeJS.Platform;
    readProcStat?: (pid: number) => string;
    readDarwinProcessStart?: (pid: number) => string;
    isAlive?: (pid: number) => boolean;
}

function readDarwinProcessStart(pid: number): string {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
    }).trim();
}

/**
 * 返回进程的出生证明字符串；无法证明时返回 undefined。
 * 出生证明是「同一 pid 的同一进程」的稳定指纹——pid 被复用后指纹会变。
 */
export function getProcessBirthId(
    pid: number,
    options: ProcessIdentityOptions = {},
): string | undefined {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    const platform = options.platform ?? getPlatform();
    if (platform === "linux") {
        try {
            const stat = (
                options.readProcStat ??
                ((target) => readFileSync(`/proc/${target}/stat`, "utf8"))
            )(pid);
            const closeParen = stat.lastIndexOf(")");
            if (closeParen === -1) return undefined;
            const fields = stat.slice(closeParen + 2).trim().split(/\s+/u);
            const startTicks = fields[19];
            if (startTicks) return `${pid}:start:${startTicks}`;
        } catch {
            /* 进程元数据不可读 */
        }
        return undefined;
    }
    if (platform === "darwin") {
        try {
            const startedAt = (
                options.readDarwinProcessStart ?? readDarwinProcessStart
            )(pid);
            if (startedAt) {
                const fingerprint = createHash("sha256")
                    .update(startedAt)
                    .digest("hex")
                    .slice(0, 16);
                return `${pid}:start-utc:${fingerprint}`;
            }
        } catch {
            /* 进程元数据不可读 */
        }
        return undefined;
    }
    return undefined;
}

/**
 * 判定锁持有者状态。
 * @param birthId 持有者记录的出生证明；null 表示未记录（旧锁/不支持的平台）
 */
export function getProcessLiveness(
    pid: number,
    birthId: string | null,
    options: ProcessIdentityOptions = {},
): ProcessLiveness {
    const alive = (options.isAlive ?? isProcessAlive)(pid);
    if (!alive) return "dead";
    if (birthId === null) return "unverifiable";
    const current = getProcessBirthId(pid, options);
    if (current === undefined) return "unverifiable";
    // 旧版 macOS 指纹没有固定时区；格式不同不能证明 PID 被复用。
    if (current.includes(":start-utc:") && !birthId.startsWith(`${pid}:start-utc:`)) return "unverifiable";
    return current === birthId ? "alive" : "dead"; // 同格式指纹不符 = PID 被复用
}
