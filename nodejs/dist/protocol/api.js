import { randomUUID } from 'node:crypto';
import { sanitizeBotAgent } from './bot-agent.js';
import { buildAuthHeaders, buildCommonHeaders } from './headers.js';
import { CHANNEL_VERSION, MessageItemType, MessageState, MessageType, } from './types.js';
/**
 * Low-level iLink API calls.
 * Each method maps 1:1 to an API endpoint.
 * No business logic — just wire protocol.
 */
export class ILinkApi {
    http;
    botAgent;
    constructor(http, botAgent) {
        this.http = http;
        this.botAgent = sanitizeBotAgent(botAgent);
    }
    baseInfo() {
        return { channel_version: CHANNEL_VERSION, bot_agent: this.botAgent };
    }
    // ── Auth ──────────────────────────────────────────────────────────────
    /**
     * Request a login QR code.
     * `localTokenList` carries up to 10 known local bot tokens (newest first) so
     * the server can answer `binded_redirect` for an already-bound bot instead
     * of issuing a duplicate session.
     */
    async getQrCode(baseUrl, localTokenList = [], signal) {
        return this.http.apiPost(baseUrl, '/ilink/bot/get_bot_qrcode?bot_type=3', { local_token_list: localTokenList }, buildCommonHeaders(), { signal });
    }
    /**
     * Poll the QR scan status.
     * `verifyCode` submits a pairing code after the server answered
     * `need_verifycode` (the digits shown in WeChat on the user's phone).
     */
    async pollQrStatus(baseUrl, qrcode, verifyCode, signal) {
        let path = `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
        if (verifyCode) {
            path += `&verify_code=${encodeURIComponent(verifyCode)}`;
        }
        return this.http.apiGet(baseUrl, path, buildCommonHeaders(), signal);
    }
    // ── Messages ──────────────────────────────────────────────────────────
    async getUpdates(baseUrl, token, cursor, signal) {
        return this.http.apiPost(baseUrl, '/ilink/bot/getupdates', { get_updates_buf: cursor, base_info: this.baseInfo() }, buildAuthHeaders(token), { timeoutMs: 40_000, signal });
    }
    async sendMessage(baseUrl, token, msg) {
        return this.http.apiPost(baseUrl, '/ilink/bot/sendmessage', { msg, base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    // ── Typing ────────────────────────────────────────────────────────────
    async getConfig(baseUrl, token, userId, contextToken) {
        return this.http.apiPost(baseUrl, '/ilink/bot/getconfig', { ilink_user_id: userId, context_token: contextToken, base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    async sendTyping(baseUrl, token, userId, ticket, status) {
        return this.http.apiPost(baseUrl, '/ilink/bot/sendtyping', { ilink_user_id: userId, typing_ticket: ticket, status, base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    // ── Lifecycle ─────────────────────────────────────────────────────────
    async notifyStart(baseUrl, token) {
        return this.http.apiPost(baseUrl, '/ilink/bot/msg/notifystart', { base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    async notifyStop(baseUrl, token) {
        return this.http.apiPost(baseUrl, '/ilink/bot/msg/notifystop', { base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    // ── Media ─────────────────────────────────────────────────────────────
    async getUploadUrl(baseUrl, token, params) {
        return this.http.apiPost(baseUrl, '/ilink/bot/getuploadurl', { ...params, base_info: this.baseInfo() }, buildAuthHeaders(token));
    }
    // ── Helpers ───────────────────────────────────────────────────────────
    buildTextMessagePayload(userId, contextToken, text) {
        return {
            from_user_id: '',
            to_user_id: userId,
            client_id: randomUUID(),
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            context_token: contextToken,
            item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
        };
    }
    buildMediaMessagePayload(userId, contextToken, items) {
        return {
            from_user_id: '',
            to_user_id: userId,
            client_id: randomUUID(),
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            context_token: contextToken,
            item_list: items,
        };
    }
}
//# sourceMappingURL=api.js.map