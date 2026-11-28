import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthError } from '../core/errors.js';
import { DEFAULT_BASE_URL } from '../protocol/types.js';
import { STORAGE_KEYS } from '../storage/interface.js';
const QR_POLL_INTERVAL_MS = 2_000;
/** Maximum number of times to refresh the QR code before giving up. */
const MAX_QR_REFRESH_COUNT = 3;
/** Fixed API base URL for QR code requests (matches npm package). */
const FIXED_QR_BASE_URL = 'https://ilinkai.weixin.qq.com';
/**
 * Handles the entire QR login flow with credential persistence.
 * Separated from the main client so it can be tested / replaced independently.
 */
export class Authenticator {
    api;
    storage;
    logger;
    constructor(api, storage, logger) {
        this.api = api;
        this.storage = storage;
        this.logger = logger.child('auth');
    }
    /**
     * Attempt to load stored credentials. Returns undefined if none exist.
     */
    async loadCredentials() {
        return this.storage.get(STORAGE_KEYS.CREDENTIALS);
    }
    /**
     * Full login: try stored credentials first, fall back to QR flow.
     */
    async login(options = {}) {
        options.signal?.throwIfAborted();
        const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
        if (!options.force) {
            const stored = await this.loadCredentials();
            if (stored) {
                this.logger.info('Loaded stored credentials', { userId: stored.userId });
                return stored;
            }
        }
        return this.qrLogin(baseUrl, options.callbacks, options.signal);
    }
    /**
     * Clear stored credentials and related state.
     */
    async clearAll() {
        const results = await Promise.allSettled([
            this.storage.delete(STORAGE_KEYS.CREDENTIALS),
            this.storage.delete(STORAGE_KEYS.CURSOR),
            this.storage.delete(STORAGE_KEYS.CONTEXT_TOKENS),
            this.storage.delete(STORAGE_KEYS.TYPING_TICKETS),
        ]);
        const failed = results.find((result) => result.status === 'rejected');
        if (failed)
            throw failed.reason;
        this.logger.info('Cleared all stored credentials and state');
    }
    /**
     * Execute the QR code scanning login flow.
     * - Uses fixed base URL for QR requests (consistent with npm package)
     * - Handles `scaned_but_redirect` for IDC redirect
     * - Limits QR refreshes to MAX_QR_REFRESH_COUNT
     */
    async qrLogin(baseUrl, callbacks, signal) {
        let qrRefreshCount = 0;
        // Send known local tokens so the server can answer `binded_redirect`
        // instead of issuing a duplicate session for an already-bound bot.
        const stored = await this.loadCredentials();
        const localTokenList = stored?.token ? [stored.token] : [];
        for (;;) {
            qrRefreshCount++;
            if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
                throw new AuthError(`QR code expired ${MAX_QR_REFRESH_COUNT} times — login aborted`);
            }
            this.logger.info(`Requesting QR code... (${qrRefreshCount}/${MAX_QR_REFRESH_COUNT})`);
            signal?.throwIfAborted();
            const qr = await this.api.getQrCode(FIXED_QR_BASE_URL, localTokenList, signal);
            signal?.throwIfAborted();
            // Pass QR URL to developer's callback — display is their responsibility
            if (callbacks?.onQrUrl) {
                callbacks.onQrUrl(qr.qrcode_img_content);
            }
            else {
                this.logger.info(`Scan this QR code in WeChat: ${qr.qrcode_img_content}`);
            }
            let lastStatus;
            // Current polling URL; may be updated on IDC redirect
            let currentPollBaseUrl = FIXED_QR_BASE_URL;
            // Pairing code awaiting server verification (pair-code login flow)
            let pendingVerifyCode;
            for (;;) {
                signal?.throwIfAborted();
                const status = await this.api.pollQrStatus(currentPollBaseUrl, qr.qrcode, pendingVerifyCode, signal);
                signal?.throwIfAborted();
                if (status.status !== lastStatus) {
                    lastStatus = status.status;
                    if (status.status === 'scaned') {
                        // A pending pairing code that leads back to `scaned` was accepted
                        if (pendingVerifyCode) {
                            this.logger.info('Pairing code accepted');
                            pendingVerifyCode = undefined;
                        }
                        this.logger.info('QR scanned — confirm in WeChat');
                        callbacks?.onScanned?.();
                    }
                    else if (status.status === 'expired') {
                        this.logger.warn('QR expired — requesting new one');
                        callbacks?.onExpired?.();
                    }
                    else if (status.status === 'confirmed') {
                        this.logger.info('Login confirmed');
                    }
                }
                if (status.status === 'confirmed') {
                    if (!status.bot_token || !status.ilink_bot_id || !status.ilink_user_id) {
                        throw new AuthError('Login confirmed but server did not return credentials');
                    }
                    const credentials = {
                        token: status.bot_token,
                        baseUrl: status.baseurl ?? baseUrl,
                        accountId: status.ilink_bot_id,
                        userId: status.ilink_user_id,
                        savedAt: new Date().toISOString(),
                    };
                    await this.storage.set(STORAGE_KEYS.CREDENTIALS, credentials);
                    this.logger.info('Credentials saved', {
                        accountId: credentials.accountId,
                        userId: credentials.userId,
                    });
                    return credentials;
                }
                // Pair-code challenge: ask the user for the digits shown in WeChat
                if (status.status === 'need_verifycode') {
                    const isRetry = pendingVerifyCode !== undefined;
                    pendingVerifyCode = await this.promptVerifyCode(isRetry, callbacks, signal);
                    continue; // Re-poll immediately with the code attached
                }
                // Too many wrong pairing codes: server blocked this QR — request a new one
                if (status.status === 'verify_code_blocked') {
                    this.logger.warn('Pairing code blocked after repeated mismatches — requesting new QR');
                    pendingVerifyCode = undefined;
                    break; // Outer loop will request a new QR (counts toward the refresh limit)
                }
                // Already bound to this client: reuse existing local credentials
                if (status.status === 'binded_redirect') {
                    if (stored) {
                        this.logger.info('Bot already bound to this client — reusing stored credentials');
                        return stored;
                    }
                    throw new AuthError('Server reports this bot is already bound to this client (binded_redirect), ' +
                        'but no local credentials were found');
                }
                // IDC redirect: switch polling host
                if (status.status === 'scaned_but_redirect') {
                    if (status.redirect_host) {
                        currentPollBaseUrl = `https://${status.redirect_host}`;
                        this.logger.info(`IDC redirect, switching polling host to ${status.redirect_host}`);
                    }
                    else {
                        this.logger.warn('Received scaned_but_redirect but redirect_host is missing');
                    }
                    await delay(QR_POLL_INTERVAL_MS, undefined, { signal });
                    continue;
                }
                if (status.status === 'expired') {
                    break; // Outer loop will request a new QR
                }
                await delay(QR_POLL_INTERVAL_MS, undefined, { signal });
            }
        }
    }
    /**
     * Obtain a pairing code from the developer callback, or fall back to a
     * stdin prompt.
     */
    async promptVerifyCode(isRetry, callbacks, signal) {
        if (callbacks?.onVerifyCode) {
            return callbacks.onVerifyCode(isRetry);
        }
        const prompt = isRetry
            ? 'Code mismatch — enter the pairing code shown in WeChat again: '
            : 'Enter the pairing code shown in WeChat on your phone: ';
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
            return (await rl.question(prompt, { signal })).trim();
        }
        finally {
            rl.close();
        }
    }
}
//# sourceMappingURL=authenticator.js.map