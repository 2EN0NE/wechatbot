/**
 * 消息来源（Origin）与呈现（Presentation）（见 docs/adr/0016-origin-vs-presentation.md）。
 *
 * Origin 是判定用的：谁 claim 了这次 run、谁产生了这段文本。绝不依据文本内容。
 * Presentation 是给人看的纯文本前缀，两侧同一套语法：`[wechat] ` / `[bridge] `。
 *
 * 纯逻辑，无 IO、无 pi 运行时依赖。
 */

export type MessageOrigin =
    | "local-input"
    | "channel-input"
    | "agent-reply"
    | "bridge-notice"
    | "unknown";

/** 渠道输入的呈现前缀（TUI 里可见）。也是 SYSTEM_PROMPT_SUFFIX 里声明的约定。 */
export const CHANNEL_INPUT_PREFIX = "[wechat]";

/** 桥通知的呈现前缀。两侧统一，见 adr/0016。 */
export const BRIDGE_NOTICE_PREFIX = "[bridge]";

/** `/status` 里展示来源用的短标签。 */
export function originLabel(origin: MessageOrigin): string {
    switch (origin) {
        case "channel-input":
            return "channel-input (wechat)";
        case "local-input":
            return "local-input (tui)";
        case "agent-reply":
            return "agent-reply";
        case "bridge-notice":
            return "bridge-notice";
        case "unknown":
            return "unknown";
    }
}

/**
 * 加桥通知前缀（幂等：已带前缀不再叠加）。
 *
 * 只用于「用户没问就主动来的」消息：超时提醒、积压转存、发送失败、附件失败、
 * /new 进度回执、欢迎语。用户主动请求的输出（/status、/help、/compact 回执）不加
 * ——标签的价值是提示意外，不是标注作者。
 */
export function withBridgeNoticePrefix(text: string): string {
    if (text.startsWith(`${BRIDGE_NOTICE_PREFIX} `)) return text;
    return `${BRIDGE_NOTICE_PREFIX} ${text}`;
}

function oneLine(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/**
 * 通知文案集中处：所有「桥主动推送」的话术都在这里，调用点只传结构化参数。
 * 这样以后新增同类中间信息时不会散落成第二十个内联模板字符串。
 */
export const bridgeNotices = {
    inactivityTimeout(seconds: number, progress: string | null): string {
        const tail = progress ? `\n\n最新进度：\n${progress}` : "\n\n（尚未产生输出）";
        return withBridgeNoticePrefix(
            `pi 处理超过 ${seconds} 秒无进展（长任务仍在跑属正常）。${tail}\n\n如需中止，发送 stop（或 esc）；不回复即继续等待。`,
        );
    },

    sendFailure(error: string): string {
        return withBridgeNoticePrefix(`消息处理失败：${oneLine(error)}`);
    },

    attachmentFailed(fileName: string): string {
        return withBridgeNoticePrefix(`文件发送失败：${fileName}`);
    },

    /**
     * `count` 是**逻辑消息**数（与上限同一口径），`packetCount` 是报文条数——
     * 一条被平台拆包的长文会占多个报文，混用会让「25 条超过 20 条上限」自相矛盾。
     */
    backlogOverflow(
        count: number,
        oldestAgeSeconds: number,
        limit: number,
        packetCount: number = count,
    ): string {
        const packets =
            packetCount === count ? "" : `（共 ${packetCount} 条报文）`;
        return withBridgeNoticePrefix(
            `离线期间收到 ${count} 条消息${packets}（最早 ${describeAge(oldestAgeSeconds)}），` +
                `超过 ${limit} 条上限，已转存到 pi 端归档，请在那里查看` +
                `（仅文字内容，图片 / 语音 / 文件未保留）。未逐条回复。`,
        );
    },

    /**
     * 积压转存到 pi 终端的那条 `wechat-backlog` 消息正文（adr/0015 的唯一例外 / adr/0016）。
     * 与 `backlogOverflow()` 是同一件事的两侧：那边是微信侧回执，这边是 TUI 侧的完整摘要。
     * 放在这里而不是内联在调用点，是为了让「超过 N 条上限」「仅文字内容」这两句话
     * 只有一处来源——否则改文案时两边会漂移。
     */
    backlogTransferredToTui(input: {
        count: number;
        packetCount: number;
        limit: number;
        oldestAgeSeconds: number;
        /** 归档文件路径；`null` 表示归档写盘失败，正文只有摘要。 */
        archivePath: string | null;
        /** 每条一行的编号摘要（调用方用 textPreviewFor 脱敏后拼好）。 */
        digest: string;
    }): string {
        const packets =
            input.packetCount === input.count
                ? ""
                : `共 ${input.packetCount} 条报文，`;
        const archive =
            input.archivePath !== null
                ? `\n完整文字内容（图片 / 语音 / 文件不含在内）：${input.archivePath}`
                : "\n（归档写入失败，以下仅为摘要）";
        return withBridgeNoticePrefix(
            `离线期间收到 ${input.count} 条消息（${packets}最早 ${describeAge(
                input.oldestAgeSeconds,
            )}），` +
                `超过 ${input.limit} 条上限，未逐条回复，已转存此处。${archive}\n\n${input.digest}`,
        );
    },

    backlogArchiveFailed(count: number): string {
        return withBridgeNoticePrefix(`离线积压 ${count} 条消息，归档失败，未转存。请检查 pi 端日志。`);
    },

    newSessionStarting(): string {
        return withBridgeNoticePrefix(
            "正在开启新会话 —— 桥会自动重连，请稍候…",
        );
    },
};

export function describeAge(seconds: number): string {
    if (seconds < 60) return `${Math.max(0, Math.round(seconds))} 秒前`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
    return `${Math.round(seconds / 3600)} 小时前`;
}
