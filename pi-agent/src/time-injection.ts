/**
 * 入站时间行注入（复制自 pi-telegram 的 lib/time-injection.ts，改为系统时区 + 偏移）。
 *
 * 手机端最典型的痛点：用户上午发的消息、下午才回，模型不知道「现在几点」。
 * 这里给远端入站消息加一行 `[YYYY-MM-DD HH:mm:ss +08:00]`，并按会话节流——
 * 同一会话 intervalMs 内只注入一次，避免连发时每句前面都挂一个时间。
 *
 * 纯逻辑，无 IO：时间与时区都由调用方经 now 传入/由系统决定。
 */

export const TIME_INJECTION_INTERVAL_MS = 60_000;

function pad(value: number, width = 2): string {
    return String(value).padStart(width, "0");
}

/** 本地时间 + 本地偏移，形如 `2026-08-24 21:10:03 +08:00`。 */
export function formatTimeInjectionLine(now: Date): string {
    const offsetMinutes = -now.getTimezoneOffset();
    const sign = offsetMinutes < 0 ? "-" : "+";
    const abs = Math.abs(offsetMinutes);
    const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
    return (
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${offset}`
    );
}

export interface TimeInjector {
    /**
     * 返回本轮应注入的时间行；被节流或时间不可用时返回 null。
     *
     * `messageAt` 是报文**平台时间**（写进时间行、给模型看的那个时刻），`now` 是**墙钟**
     * （节流用）。两者必须分开：平台时间对同一会话并不单调——积压报文比刚处理过的实时
     * 消息更旧，拿平台时间当节流钟会让「最该知道是几小时前发的」那条恰好被节流掉。
     */
    resolveLine(chatKey: string, messageAt?: Date, now?: Date): string | null;
}

export interface TimeInjectorOptions {
    intervalMs?: number;
    format?: (now: Date) => string;
    /** 时间行不可用时的上报口（无效日期 / 格式化抛错）。默认什么都不做，纯逻辑模块不持有 logger。 */
    onError?: (error: unknown) => void;
}

export function createTimeInjector(
    options: TimeInjectorOptions = {},
): TimeInjector {
    const intervalMs = options.intervalMs ?? TIME_INJECTION_INTERVAL_MS;
    const format = options.format ?? formatTimeInjectionLine;
    const onError = options.onError;
    const lastInjectedAt = new Map<string, number>();
    return {
        resolveLine(chatKey, messageAt = new Date(), now = new Date()) {
            // 无效日期（损坏的 journal 时间戳等）不注入：否则会产出 "NaN-NaN-NaN" 这样的时间行
            // 塞进 prompt。宁可没有时间，也不给模型假时间。
            if (Number.isNaN(messageAt.getTime())) {
                onError?.(new Error(`invalid message time: ${String(messageAt)}`));
                return null;
            }
            let line: string;
            try {
                line = format(messageAt);
            } catch (error) {
                // 时间格式化失败绝不阻断消息，但不能无声：调用方接 onError 记日志。
                onError?.(error);
                return null;
            }
            const nowMs = now.getTime();
            const previous = lastInjectedAt.get(chatKey);
            if (previous !== undefined && nowMs - previous < intervalMs) {
                return null;
            }
            lastInjectedAt.set(chatKey, nowMs);
            return line;
        },
    };
}
