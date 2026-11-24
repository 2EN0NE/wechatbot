/**
 * 重投去重记录（Duplicate，见 docs/adr/0015-reply-count-equals-logical-messages.md）。
 *
 * 键取 `raw.client_id`（WireMessage 的 required 字段，发送方生成的 UUID）。
 * 为什么必须落盘：平台重投最典型的成因是「崩溃导致游标未推进」，那次崩溃同时会重启
 * 本进程——只存内存的去重表正好在最需要它的场景里失效。
 *
 * 形态：单文件 append-only JSONL（`~/.pi/agent/wechat-seen.jsonl`），每行一个 clientId。
 * 内存里保留最近 capacity 条；载入时若文件行数超过 compactThreshold 则重写为最近
 * capacity 条，防无限增长。
 *
 * 两阶段：`remember()` 只记内存（同一进程内的重投立即被拦），`persist()` 才落盘。
 * 落盘时机由调用方对齐「这条报文真的处理完了」——早于派发落盘会让「崩溃在派发前」
 * 的报文被重投当成重复丢掉，把至少一次悄悄降级成至多一次（adr/0015 / adr/0011）。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const SEEN_CAPACITY = 500;
export const SEEN_COMPACT_THRESHOLD = 2000;

export interface SeenStore {
    /** 载入历史记录（幂等；重复调用只增量补齐）。失败不抛出，本次退化为纯内存去重。 */
    load(): Promise<void>;
    has(clientId: string): boolean;
    isPersisted(clientId: string): boolean;
    /** 记入内存窗口（立即生效，进程内去重）。**不落盘**——报文还没处理完（adr/0015）。 */
    remember(clientId: string): void;
    /**
     * 撤销一条**未落盘**的内存记录（幂等）。
     *
     * 报文在派发前被丢弃（断连、归组缓冲清空、派发抛错）时必须调用它：否则同一条报文
     * 被平台重投时会被 `has()` 判成重复而静默丢掉，而它其实从未被处理过——
     * 至少一次就悄悄降级成至多一次（adr/0015 / adr/0011）。
     * 已落盘的记录不受影响（`persisted` 与磁盘内容都不动），所以撤销是安全的。
     */
    forget(clientId: string): void;
    /**
     * 把报文身份落盘（幂等）。只在报文生命周期真正终结后调用：
     * 派发前崩溃/关闭丢弃的报文若已被记为「见过」，平台重投就成了静默丢消息。
     */
    persist(clientId: string): void;
    /**
     * 等待排队的落盘写完（shutdown 边界用）。`persist` 是发后不管，不 await 它的话，
     * 退出前最后一批「已结算」的键可能没落到磁盘，重启后平台重投会再回一次。
     * 队列内部已吞掉写错误（走 onError），所以这里不会抛出。
     */
    flush(): Promise<void>;
    size(): number;
}

function isMissingFile(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "ENOENT"
    );
}

/** 解析行序列，保持顺序、去重；只保留最后 capacity 条。 */
export function parseSeenLines(lines: string[], capacity = SEEN_CAPACITY, onInvalid?: () => void): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let clientId: unknown;
        try {
            clientId = (JSON.parse(trimmed) as { clientId?: unknown }).clientId;
        } catch {
            onInvalid?.();
            continue;
        }
        if (typeof clientId !== "string" || clientId === "") {
            onInvalid?.();
            continue;
        }
        if (seen.has(clientId)) {
            // 重复行移到末尾，保持「最近使用」的语义
            const at = ordered.indexOf(clientId);
            if (at !== -1) ordered.splice(at, 1);
        }
        seen.add(clientId);
        ordered.push(clientId);
    }
    return ordered.slice(-capacity);
}

export interface SeenStoreOptions {
    /** 内存窗口与磁盘保留条数。 */
    capacity?: number;
    /** 磁盘行数超过它就重写为最近 capacity 条。 */
    compactThreshold?: number;
}

export function createSeenStore(
    path: string,
    onError?: (error: unknown) => void,
    options: SeenStoreOptions = {},
): SeenStore {
    const capacity = options.capacity ?? SEEN_CAPACITY;
    const compactThreshold = options.compactThreshold ?? SEEN_COMPACT_THRESHOLD;
    const reserved = new Set<string>();
    const writing = new Set<string>();
    const persisted = new Set<string>();
    /** 磁盘上大致有多少行（用于长跑进程的自压缩判断）。 */
    let appended = 0;

    /**
     * 写盘串行队列：`appendFile` 与 `compact()`（截断重写）交错会丢行或写坏行，
     * 而丢一行去重键的后果是重启后同一条报文被重复回复一次。全进程只有一个 store，
     * 单队列足够；失败只上报、不阻断后续任务，队列因此不会卡死。
     */
    let writeChain: Promise<void> = Promise.resolve();

    function enqueueWrite(task: () => Promise<void>): Promise<void> {
        const next = writeChain.then(task).catch((error) => onError?.(error));
        writeChain = next;
        return next;
    }

    function remember(clientId: string): void {
        if (clientId && !persisted.has(clientId)) reserved.add(clientId);
    }

    /** `persisted` 只用来判「这行写过没有」，超出内存窗口的部分不再需要。 */
    function trimPersisted(): void {
        while (persisted.size > capacity) {
            const oldest = persisted.values().next();
            if (oldest.done) return;
            persisted.delete(oldest.value);
        }
    }

    /** 只压缩已确认写入的记录，原子替换旧文件。 */
    async function compact(): Promise<void> {
        const tmp = `${path}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, serialize([...persisted]), { mode: 0o600, flag: "wx", flush: true });
            await rename(tmp, path);
            appended = persisted.size;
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
                const lines = raw.split("\n");
                let invalid = 0;
                const parsed = parseSeenLines(lines, capacity, () => { invalid++; });
                if (invalid) onError?.(new Error(`seen store skipped ${invalid} malformed records`));
                for (const clientId of parsed) {
                    persisted.delete(clientId);
                    persisted.add(clientId);
                    reserved.delete(clientId);
                }
                trimPersisted();
                appended = lines.length - Number(lines.at(-1) === "");
                if (appended > compactThreshold || invalid) await enqueueWrite(compact);
            } catch (error) {
                if (!isMissingFile(error)) onError?.(error);
            }
        },
        has: (clientId) => reserved.has(clientId) || writing.has(clientId) || persisted.has(clientId),
        isPersisted: (clientId) => persisted.has(clientId),
        remember,
        persist(clientId) {
            if (!clientId || persisted.has(clientId) || writing.has(clientId)) return;
            writing.add(clientId);
            void enqueueWrite(async () => {
                try {
                    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
                    await appendFile(path, serialize([clientId]), { mode: 0o600, flush: true });
                    persisted.add(clientId);
                    trimPersisted();
                    if (++appended > compactThreshold) await compact();
                } finally {
                    writing.delete(clientId);
                }
            });
            reserved.delete(clientId);
        },
        forget: (clientId) => { reserved.delete(clientId); },
        flush: () => writeChain,
        size: () => reserved.size + persisted.size,
    };
}

function serialize(clientIds: string[]): string {
    return clientIds.map((clientId) => `${JSON.stringify({ clientId })}\n`).join("");
}
