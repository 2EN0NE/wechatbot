import { setTimeout as delay } from 'node:timers/promises';
import { ApiError } from '../core/errors.js';
import { TypedEmitter } from '../core/events.js';
import { STORAGE_KEYS } from '../storage/interface.js';
import { isAbortError } from '../transport/http.js';
/**
 * Isolated long-poll loop.
 * 逐批交付报文，并等待该批收尾后再发起下一次轮询。
 * 管理游标、指数退避和会话过期后的凭证更新。
 */
export class MessagePoller extends TypedEmitter {
    api;
    storage;
    cursor = '';
    stopped = true;
    pollController = null;
    retryController = null;
    logger;
    constructor(api, storage, logger) {
        super();
        this.api = api;
        this.storage = storage;
        this.logger = logger.child('poller');
    }
    /** Load persisted cursor from storage. */
    async loadCursor() {
        const stored = await this.storage.get(STORAGE_KEYS.CURSOR);
        if (stored) {
            this.cursor = stored;
            this.logger.debug('Loaded cursor from storage');
        }
    }
    /** Reset cursor (e.g. on re-login). */
    async resetCursor() {
        this.cursor = '';
        await this.storage.delete(STORAGE_KEYS.CURSOR);
    }
    /** Start the long-poll loop. */
    async start(baseUrl, token, handlers) {
        if (!this.stopped)
            return;
        this.stopped = false;
        this.logger.info('Long-poll loop starting');
        const retryController = new AbortController();
        this.retryController = retryController;
        let retryDelayMs = 1_000;
        while (!this.stopped) {
            try {
                this.pollController = new AbortController();
                const updates = await this.api.getUpdates(baseUrl, token, this.cursor, this.pollController.signal);
                this.pollController = null;
                // Update cursor
                if (updates.get_updates_buf) {
                    this.cursor = updates.get_updates_buf;
                    // 写入游标也是本轮工作；关停或重登前不能留下异步写入。
                    try {
                        await this.storage.set(STORAGE_KEYS.CURSOR, this.cursor);
                    }
                    catch (error) {
                        this.logger.warn('Could not persist cursor', { error: String(error) });
                    }
                }
                retryDelayMs = 1_000;
                if (!this.stopped && updates.msgs?.length > 0) {
                    await handlers.messages(updates.msgs);
                }
            }
            catch (error) {
                this.pollController = null;
                if (this.stopped)
                    break;
                if (error instanceof ApiError && error.isSessionExpired) {
                    const creds = await handlers.recover();
                    if (this.stopped)
                        break;
                    if (creds) {
                        baseUrl = creds.baseUrl;
                        token = creds.token;
                        retryDelayMs = 1_000;
                        continue;
                    }
                }
                else if (!isAbortError(error)) {
                    this.logger.error(`Poll error: ${error instanceof Error ? error.message : String(error)}`);
                    this.emit('error', error);
                }
                try {
                    await delay(retryDelayMs, undefined, { signal: retryController.signal });
                }
                catch (abort) {
                    if (!retryController.signal.aborted)
                        throw abort;
                    break;
                }
                retryDelayMs = Math.min(retryDelayMs * 2, 10_000);
            }
        }
        this.retryController = null;
        this.logger.info('Long-poll loop stopped');
    }
    /** Stop the poll loop. */
    stop() {
        this.stopped = true;
        this.pollController?.abort();
        this.pollController = null;
        this.retryController?.abort();
    }
    get isRunning() {
        return !this.stopped;
    }
}
//# sourceMappingURL=poller.js.map