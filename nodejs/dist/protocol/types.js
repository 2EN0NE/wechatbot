// ═══════════════════════════════════════════════════════════════════════
// Wire-level types — mirror the iLink Bot API JSON structures exactly.
// These are internal; the public API exposes friendlier abstractions.
// ═══════════════════════════════════════════════════════════════════════
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
/**
 * 协议客户端自称（ADR-0001）：**不**从 `package.json` 推导。
 *
 * 这个值回答的是「我按哪一版 iLink 客户端行为在说话」，不是「本包是第几个发行」。
 * 历史上它读包版本，导致四个语言 SDK 对同一个网关自称四个不同版本，且任何包版本变动都会
 * 悄悄改变 `channel_version` / `iLink-App-ClientVersion` / `bot_agent`。
 * 要改协议自称就改这一行，并在真机验证后留证。
 */
export const ILINK_PROTOCOL_CLIENT_VERSION = '0.1.0';
/** 发给 iLink 网关的 `channel_version`（与包版本解耦，见 ADR-0001）。 */
export const CHANNEL_VERSION = ILINK_PROTOCOL_CLIENT_VERSION;
// ── Enums ──────────────────────────────────────────────────────────────
export var MessageType;
(function (MessageType) {
    MessageType[MessageType["USER"] = 1] = "USER";
    MessageType[MessageType["BOT"] = 2] = "BOT";
})(MessageType || (MessageType = {}));
export var MessageState;
(function (MessageState) {
    MessageState[MessageState["NEW"] = 0] = "NEW";
    MessageState[MessageState["GENERATING"] = 1] = "GENERATING";
    MessageState[MessageState["FINISH"] = 2] = "FINISH";
})(MessageState || (MessageState = {}));
export var MessageItemType;
(function (MessageItemType) {
    MessageItemType[MessageItemType["TEXT"] = 1] = "TEXT";
    MessageItemType[MessageItemType["IMAGE"] = 2] = "IMAGE";
    MessageItemType[MessageItemType["VOICE"] = 3] = "VOICE";
    MessageItemType[MessageItemType["FILE"] = 4] = "FILE";
    MessageItemType[MessageItemType["VIDEO"] = 5] = "VIDEO";
})(MessageItemType || (MessageItemType = {}));
export var MediaType;
(function (MediaType) {
    MediaType[MediaType["IMAGE"] = 1] = "IMAGE";
    MediaType[MediaType["VIDEO"] = 2] = "VIDEO";
    MediaType[MediaType["FILE"] = 3] = "FILE";
    MediaType[MediaType["VOICE"] = 4] = "VOICE";
})(MediaType || (MediaType = {}));
//# sourceMappingURL=types.js.map