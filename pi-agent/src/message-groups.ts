/**
 * 入站报文归组状态机（见 docs/adr/0015-reply-count-equals-logical-messages.md）。
 *
 * 不变量：回复数 = 逻辑消息数。这里只做「把报文归组成逻辑消息」，不做合并语义上的妥协：
 *  - Split batch（拆包批次）：平台按长度上限把一条消息切成 N 条报文，合并成 1 个 turn。
 *  - Backlog（离线积压）：N 条独立消息，逐条成 turn；超过上限则整批转存（不逐条回复）。
 *
 * 层次：先归组（拆包层），再按消息年龄判定积压/实时（积压层）。两者是不同维度、可组合。
 *
 * 纯逻辑、无 IO、无定时器：窗口边界由调用方按 nextDeadlineMs() 驱动。
 *
 * 时间判据一律用**平台时间**（报文创建时间），不用墙钟间隔——桥自己的 journal 落盘与
 * typing 请求会把报文进入 handler 的墙钟间隔拉长到秒级。
 */

/** 判定拆包首条的文本长度门槛：抄 SDK 出站切块尺寸，对 6000 字符上限留 2000 余量。 */
export const SPLIT_MIN_LENGTH = 4000;
/** 同一推送批次的两条报文，平台时间差不会超过这个值（人无法 300ms 内粘贴发送两次）。 */
export const SPLIT_MAX_PLATFORM_GAP_MS = 300;
/** 空闲窗口：这么久没有新报文就认为当前组收束。 */
export const GROUP_IDLE_WINDOW_MS = 300;
/** 超过这个年龄的报文算离线积压。 */
export const BACKLOG_MIN_AGE_MS = 60_000;
/** 积压超过这个条数不逐条回复，改为整批转存。 */
export const MAX_BACKLOG_TURNS = 20;

export interface InboundFacts {
    /** 平台时间（报文创建时间）。 */
    platformTimeMs: number;
    /** 报文文本长度，用于判断是否可能是被平台切开的片段。 */
    textLength: number;
    /** 命令永不缓冲：命令必须独立成 turn。 */
    isCommand: boolean;
}

export type AdmissionDecision = { kind: "immediate" } | { kind: "held" };

export interface GroupedMessage<T> {
    /** 同一条逻辑消息的报文，按到达顺序。拆包批次有多个，普通消息恒为 1 个。 */
    messages: T[];
    platformTimeMs: number;
}

export interface FlushResult<T> {
    /** 可以逐条派发的逻辑消息（顺序：积压在前）。 */
    dispatch: GroupedMessage<T>[];
    /** 超过积压上限、应整批转存而不是逐条回复的报文。 */
    overflow: GroupedMessage<T>[];
}

export interface InboundGroups<T> {
    admit(message: T, facts: InboundFacts, nowMs: number): AdmissionDecision;
    /** 收束到期窗口，返回可派发/需转存的内容。 */
    flush(nowMs: number): FlushResult<T>;
    nextDeadlineMs(): number | undefined;
    reset(): void;
    /** 当前生效的积压上限（**逻辑消息**条数）：通知文案必须与判据同源，别再抄常量。 */
    readonly maxBacklogTurns: number;
    snapshot(): { splitChunks: number; backlog: number; ready: number };
    /**
     * 取出并清空缓冲里的全部逻辑消息（丢弃前的收尾，等价于 reset + 交出内容）。
     *
     * 调用方**必须**把它们当作「未派发」处理：撤销去重键并留丢弃日志（adr/0015）。
     * 没有这个出口时，缓冲里的报文只能被静默 reset，去重键却仍留在内存里——
     * 平台重投会被判成重复丢掉，报文就真的没了。
     */
    drainPending(): GroupedMessage<T>[];
}

export interface InboundGroupOptions {
    minSplitLength?: number;
    maxSplitPlatformGapMs?: number;
    idleWindowMs?: number;
    backlogMinAgeMs?: number;
    maxBacklogTurns?: number;
}

interface SplitState<T> {
    chunks: T[];
    lastPlatformMs: number;
    lastTextLength: number;
    deadlineMs: number;
}

export function createInboundGroups<T>(
    options: InboundGroupOptions = {},
): InboundGroups<T> {
    const minSplitLength = options.minSplitLength ?? SPLIT_MIN_LENGTH;
    const maxGap = options.maxSplitPlatformGapMs ?? SPLIT_MAX_PLATFORM_GAP_MS;
    const idleWindow = options.idleWindowMs ?? GROUP_IDLE_WINDOW_MS;
    const backlogMinAge = options.backlogMinAgeMs ?? BACKLOG_MIN_AGE_MS;
    const maxBacklogTurns = options.maxBacklogTurns ?? MAX_BACKLOG_TURNS;

    let split: SplitState<T> | null = null;
    let backlog: { items: GroupedMessage<T>[]; deadlineMs: number } | null = null;
    let ready: GroupedMessage<T>[] = [];
    let readyDeadlineMs: number | null = null;

    function pushReady(grouped: GroupedMessage<T>, nowMs: number): void {
        ready.push(grouped);
        readyDeadlineMs =
            readyDeadlineMs === null ? nowMs : Math.min(readyDeadlineMs, nowMs);
    }

    /**
     * 一条逻辑消息的落点：旧的进积压缓冲（等窗口数清条数），新的进 ready。
     * 有待派发内容时返回 held 以保持顺序；否则 immediate 让调用方立刻处理（不加延迟）。
     */
    function enqueueLogical(
        messages: T[],
        platformTimeMs: number,
        nowMs: number,
    ): AdmissionDecision {
        const grouped: GroupedMessage<T> = { messages, platformTimeMs };
        if (nowMs - platformTimeMs > backlogMinAge) {
            if (!backlog) backlog = { items: [], deadlineMs: nowMs + idleWindow };
            backlog.items.push(grouped);
            backlog.deadlineMs = nowMs + idleWindow;
            return { kind: "held" };
        }
        if (ready.length === 0 && !backlog) return { kind: "immediate" };
        pushReady(grouped, nowMs);
        return { kind: "held" };
    }

    /**
     * 拆包组收束：结果**必须**进缓冲（不能返回 immediate）——调用方正处在 admit 里，
     * 已经决定本次返回 held，若这里把内容丢掉就静默丢消息。
     */
    function closeSplit(nowMs: number): void {
        const group = split;
        split = null;
        if (!group) return;
        if (nowMs - group.lastPlatformMs > backlogMinAge) {
            if (!backlog) backlog = { items: [], deadlineMs: group.deadlineMs };
            backlog.items.push({
                messages: group.chunks,
                platformTimeMs: group.lastPlatformMs,
            });
            backlog.deadlineMs = Math.max(backlog.deadlineMs, group.deadlineMs);
            return;
        }
        pushReady(
            { messages: group.chunks, platformTimeMs: group.lastPlatformMs },
            nowMs,
        );
    }

    /**
     * 清空全部缓冲并把内容交出去（顺序：拆包组、积压、ready）。
     * 缓冲里的逻辑消息尚未派发，调用方据此撤销去重键（见 drainPending）。
     */
    function takePending(): GroupedMessage<T>[] {
        const pending: GroupedMessage<T>[] = [];
        if (split) {
            pending.push({
                messages: split.chunks,
                platformTimeMs: split.lastPlatformMs,
            });
            split = null;
        }
        if (backlog) {
            pending.push(...backlog.items);
            backlog = null;
        }
        pending.push(...ready);
        ready = [];
        readyDeadlineMs = null;
        return pending;
    }

    function hasBacklogSplit(nowMs: number): boolean {
        return split !== null && nowMs - split.lastPlatformMs > backlogMinAge;
    }

    return {
        admit(message, facts, nowMs) {
            if (facts.isCommand) {
                // 控制命令不参与拆包，也不关闭正在接收的拆包组。
                return { kind: "immediate" };
            }

            if (split) {
                const gap = facts.platformTimeMs - split.lastPlatformMs;
                // 双重证据之外再加「不得倒序」，防止平台时间乱序时把两条真消息串成一条。
                if (split.lastTextLength >= minSplitLength && gap >= 0 && gap <= maxGap && facts.textLength > 0) {
                    split.chunks.push(message);
                    split.lastPlatformMs = facts.platformTimeMs;
                    split.lastTextLength = facts.textLength;
                    split.deadlineMs = nowMs + idleWindow;
                    return { kind: "held" };
                }
                closeSplit(nowMs);
            }

            if (facts.textLength >= minSplitLength) {
                split = {
                    chunks: [message],
                    lastPlatformMs: facts.platformTimeMs,
                    lastTextLength: facts.textLength,
                    deadlineMs: nowMs + idleWindow,
                };
                return { kind: "held" };
            }

            return enqueueLogical([message], facts.platformTimeMs, nowMs);
        },

        flush(nowMs) {
            const result: FlushResult<T> = { dispatch: [], overflow: [] };

            if (split && nowMs >= split.deadlineMs) closeSplit(nowMs);

            if (backlog && nowMs >= backlog.deadlineMs && !hasBacklogSplit(nowMs)) {
                const items = backlog.items;
                backlog = null;
                if (items.length > maxBacklogTurns) {
                    // 超限：整批转存，不逐条回复（adr/0015 的显式例外）。
                    result.overflow.push(...items);
                } else {
                    ready = [...items, ...ready]; // 积压在前，保持对话顺序
                }
            }

            if (ready.length > 0 && !backlog) {
                result.dispatch.push(...ready);
                ready = [];
                readyDeadlineMs = null;
            }
            return result;
        },

        nextDeadlineMs() {
            const candidates: number[] = [];
            if (split) candidates.push(split.deadlineMs);
            if (backlog && !hasBacklogSplit(backlog.deadlineMs)) {
                candidates.push(backlog.deadlineMs);
            }
            // ready 只有在没有更早的积压待派发时才构成截止点，否则会被 flush 空转。
            if (ready.length > 0 && !backlog) {
                candidates.push(readyDeadlineMs ?? 0);
            }
            if (candidates.length === 0) return undefined;
            return Math.min(...candidates);
        },

        drainPending: takePending,

        reset() {
            takePending();
        },

        maxBacklogTurns,

        snapshot: () => ({
            splitChunks: split?.chunks.length ?? 0,
            backlog: backlog?.items.length ?? 0,
            ready: ready.length,
        }),
    };
}
