import { TypedEmitter } from '../core/events.js';
import type { Logger } from '../logger/types.js';
import type { ILinkApi } from '../protocol/api.js';
import type { WireMessage } from '../protocol/types.js';
import type { Storage } from '../storage/interface.js';
type PollerEventMap = {
    error: [error: unknown];
};
/**
 * Isolated long-poll loop.
 * 逐批交付报文，并等待该批收尾后再发起下一次轮询。
 * 管理游标、指数退避和会话过期后的凭证更新。
 */
export declare class MessagePoller extends TypedEmitter<PollerEventMap> {
    private readonly api;
    private readonly storage;
    private cursor;
    private stopped;
    private pollController;
    private retryController;
    private readonly logger;
    constructor(api: ILinkApi, storage: Storage, logger: Logger);
    /** Load persisted cursor from storage. */
    loadCursor(): Promise<void>;
    /** Reset cursor (e.g. on re-login). */
    resetCursor(): Promise<void>;
    /** Start the long-poll loop. */
    start(baseUrl: string, token: string, handlers: {
        messages: (messages: WireMessage[]) => Promise<void>;
        recover: () => Promise<{
            baseUrl: string;
            token: string;
        } | undefined>;
    }): Promise<void>;
    /** Stop the poll loop. */
    stop(): void;
    get isRunning(): boolean;
}
export {};
//# sourceMappingURL=poller.d.ts.map