export declare const PRIORITY: {
    readonly CRITICAL: 0;
    readonly HIGH: 1;
    readonly MEDIUM: 2;
    readonly LOW: 3;
};

export declare const DEFAULT_AGING_MS: 30000;
export declare const DEFAULT_MAX_WAITING: 64;
export declare const DEFAULT_MAX_WAIT_MS: 600000;

export type PriorityLevel = (typeof PRIORITY)[keyof typeof PRIORITY] | number;

export interface PriorityQueueOptions {
    agingMs?: number;
    agingPriority?: PriorityLevel;
    maxWaiting?: number;
    maxWaitMs?: number;
    now?: () => number;
}

export interface EnqueueOptions {
    signal?: AbortSignal | null;
    maxWaitMs?: number;
}

export interface PriorityQueueSnapshotItem {
    priority: number;
    effectivePriority: number;
    waitMs: number;
    position: number;
}

export interface PriorityQueueSnapshot {
    capacity: number;
    active: number;
    waiting: number;
    queued: PriorityQueueSnapshotItem[];
}

export declare class AsyncLock {
    constructor();
    acquire<TResult>(key: string, fn: () => Promise<TResult> | TResult): Promise<TResult>;
}

export declare const DEFAULT_FLEET_OLLAMA_NODES: readonly string[];

export declare class PriorityQueue {
    concurrency: number;
    agingMs: number;
    agingPriority: number;
    maxWaiting: number;
    maxWaitMs: number;
    active: number;
    queue: Array<{
        seq: number;
        taskFn: (endpoint: string) => Promise<unknown>;
        priority: number;
        enqueuedAt: number;
        resolve: (value: any) => void;
        reject: (reason?: unknown) => void;
        cleanup?: () => void;
    }>;
    endpoints: string[];
    rrIndex: number;
    constructor(concurrency?: number, options?: PriorityQueueOptions);
    initEndpoints(): string[];
    getNextEndpoint(): string;
    getSnapshot(): PriorityQueueSnapshot;
    enqueue<TResult = unknown>(
        taskFn: (endpoint: string) => Promise<TResult> | TResult,
        priority?: PriorityLevel,
        enqueueOptions?: EnqueueOptions
    ): Promise<TResult>;
    process(): Promise<void>;
}

export declare const ollamaQueue: PriorityQueue;
export declare const globalQueue: PriorityQueue;
