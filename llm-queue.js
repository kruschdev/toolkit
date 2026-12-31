/**
 * @module llm-queue
 * Priority queue for Ollama inference requests.
 * Prevents local or multi-node endpoints from being overwhelmed by batch tasks while prioritizing real-time agents.
 *
 * Anti-starvation aging, bounded queue admission, and wait timeouts adapted from
 * MiaAI-Lab/m3code (`InferenceAdmission.ts`, MIT License — Copyright (c) 2026 T3 Tools Inc.; MiaAI-Lab).
 */

import { envOr } from './config.js';

export const PRIORITY = {
    CRITICAL: 0, // Real-time UI / active IDE session
    HIGH: 1,     // Interactive agent
    MEDIUM: 2,   // Background agent processing
    LOW: 3       // Bulk embeddings / offline tasks
};

/** Default anti-starvation aging window: waiting tasks older than 30s promote to top rank. */
export const DEFAULT_AGING_MS = 30_000;
/** Default maximum queued waiters before rejecting with `QUEUE_FULL`. */
export const DEFAULT_MAX_WAITING = 64;
/** Default maximum wait duration in queue before rejecting with `QUEUE_TIMEOUT`. */
export const DEFAULT_MAX_WAIT_MS = 10 * 60_000;

export class AsyncLock {
    constructor() {
        this._chains = new Map();
    }

    async acquire(key, fn) {
        const prev = this._chains.get(key) || Promise.resolve();
        let release;
        const next = new Promise((resolve) => {
            release = resolve;
        });
        const current = prev.then(() => next);
        this._chains.set(key, current);
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (this._chains.get(key) === current) {
                this._chains.delete(key);
            }
        }
    }
}

export const DEFAULT_FLEET_OLLAMA_NODES = Object.freeze([
    'http://127.0.0.1:11434'
]);

function makeQueueError(code, message) {
    const err = new Error(message);
    err.code = code;
    if (code === 'QUEUE_ABORTED') {
        err.name = 'AbortError';
    }
    return err;
}

function parseEndpointList(raw) {
    if (!raw) return [];
    const seen = new Set();
    const out = [];
    for (const part of String(raw).split(',')) {
        const trimmed = part.trim().replace(/\/+$/, '');
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    }
    return out;
}

export class PriorityQueue {
    /**
     * @param {number} [concurrency=3] - Max concurrent tasks
     * @param {object} [options={}] - Admission and anti-starvation options
     * @param {number} [options.agingMs=30000] - Promote tasks waiting at least this long (0 disables aging)
     * @param {number} [options.agingPriority=0] - Effective priority assigned once aged
     * @param {number} [options.maxWaiting=64] - Max queued waiters before rejecting with `QUEUE_FULL` (`Infinity` disables)
     * @param {number} [options.maxWaitMs=600000] - Max wait time in queue before rejecting with `QUEUE_TIMEOUT` (`0`/`Infinity` disables)
     * @param {() => number} [options.now] - Injectable clock for deterministic testing
     */
    constructor(concurrency = 3, options = {}) {
        this.concurrency = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 3;
        this.agingMs =
            typeof options.agingMs === 'number' && Number.isFinite(options.agingMs) && options.agingMs >= 0
                ? options.agingMs
                : DEFAULT_AGING_MS;
        this.agingPriority =
            typeof options.agingPriority === 'number' && Number.isFinite(options.agingPriority)
                ? options.agingPriority
                : PRIORITY.CRITICAL;
        this.maxWaiting =
            typeof options.maxWaiting === 'number' && (Number.isFinite(options.maxWaiting) || options.maxWaiting === Infinity) && options.maxWaiting >= 0
                ? options.maxWaiting
                : DEFAULT_MAX_WAITING;
        this.maxWaitMs =
            typeof options.maxWaitMs === 'number' && (Number.isFinite(options.maxWaitMs) || options.maxWaitMs === Infinity) && options.maxWaitMs >= 0
                ? options.maxWaitMs
                : DEFAULT_MAX_WAIT_MS;
        this._now = typeof options.now === 'function' ? options.now : () => Date.now();
        this._seq = 0;

        this.active = 0;
        this.queue = [];
        this.endpoints = this.initEndpoints();
        this.rrIndex = 0;
        this._lock = new AsyncLock();
    }

    initEndpoints() {
        const confUrl = envOr('OLLAMA_URL');
        const nodes = envOr('OLLAMA_NODES');
        if (nodes) {
            const parsed = parseEndpointList(nodes);
            if (parsed.length > 0) return parsed;
        }
        if (confUrl) {
            const parsed = parseEndpointList(confUrl);
            if (parsed.length > 0) {
                const seen = new Set(parsed);
                return [...parsed, ...DEFAULT_FLEET_OLLAMA_NODES.filter((n) => !seen.has(n))];
            }
        }
        return [...DEFAULT_FLEET_OLLAMA_NODES];
    }

    getNextEndpoint() {
        const ep = this.endpoints[this.rrIndex];
        this.rrIndex = (this.rrIndex + 1) % this.endpoints.length;
        return ep;
    }

    _effectivePriority(item, now) {
        if (this.agingMs > 0 && item.priority > this.agingPriority && now - item.enqueuedAt >= this.agingMs) {
            return this.agingPriority;
        }
        return item.priority;
    }

    _sortQueue(now) {
        this.queue.sort(
            (a, b) =>
                this._effectivePriority(a, now) - this._effectivePriority(b, now) ||
                a.seq - b.seq
        );
    }

    /**
     * Return a point-in-time snapshot of queue capacity, active tasks, and waiting positions.
     */
    getSnapshot() {
        const now = this._now();
        const ordered = [...this.queue].sort(
            (a, b) =>
                this._effectivePriority(a, now) - this._effectivePriority(b, now) ||
                a.seq - b.seq
        );
        return {
            capacity: this.concurrency,
            active: this.active,
            waiting: ordered.length,
            queued: ordered.map((item, index) => ({
                priority: item.priority,
                effectivePriority: this._effectivePriority(item, now),
                waitMs: Math.max(0, now - item.enqueuedAt),
                position: index + 1,
            })),
        };
    }

    /**
     * Enqueue a task to run against an Ollama endpoint.
     * @param {function(string): Promise<unknown>} taskFn - The async function to run, receives endpoint URL.
     * @param {number} [priority=PRIORITY.MEDIUM] - Lower number = higher priority.
     * @param {object} [enqueueOptions={}] - Optional per-request overrides
     * @param {AbortSignal} [enqueueOptions.signal] - AbortSignal to cancel while queued
     * @param {number} [enqueueOptions.maxWaitMs] - Per-request queue wait timeout override
     */
    enqueue(taskFn, priority = PRIORITY.MEDIUM, enqueueOptions = {}) {
        const signal = enqueueOptions?.signal ?? null;
        if (signal?.aborted) {
            return Promise.reject(makeQueueError('QUEUE_ABORTED', '[OllamaQueue] Request aborted before enqueue'));
        }

        const effectiveMaxWaitMs =
            typeof enqueueOptions?.maxWaitMs === 'number' &&
            (Number.isFinite(enqueueOptions.maxWaitMs) || enqueueOptions.maxWaitMs === Infinity) &&
            enqueueOptions.maxWaitMs >= 0
                ? enqueueOptions.maxWaitMs
                : this.maxWaitMs;

        const normalizedPriority =
            typeof priority === 'number' && Number.isFinite(priority) ? priority : PRIORITY.MEDIUM;
        const enqueuedAt = this._now();
        const seq = this._seq++;

        return new Promise((resolve, reject) => {
            this._lock.acquire('pq', () => {
                if (signal?.aborted) {
                    throw makeQueueError('QUEUE_ABORTED', '[OllamaQueue] Request aborted before enqueue');
                }
                if (this.active + this.queue.length >= this.concurrency + this.maxWaiting) {
                    throw makeQueueError(
                        'QUEUE_FULL',
                        `[OllamaQueue] Queue full: ${this.maxWaiting} requests already waiting.`
                    );
                }

                const now = this._now();
                let waitTimer = null;
                let onAbort = null;
                const item = {
                    seq,
                    taskFn,
                    priority: normalizedPriority,
                    enqueuedAt,
                    resolve,
                    reject,
                    cleanup: () => {
                        if (waitTimer !== null) {
                            clearTimeout(waitTimer);
                            waitTimer = null;
                        }
                        if (signal && onAbort) {
                            signal.removeEventListener('abort', onAbort);
                            onAbort = null;
                        }
                    },
                };

                const cancelQueued = (err) => {
                    void this._lock.acquire('pq', () => {
                        const idx = this.queue.indexOf(item);
                        if (idx === -1) return false;
                        this.queue.splice(idx, 1);
                        item.cleanup();
                        return true;
                    }).then((removed) => {
                        if (removed) {
                            item.reject(err);
                        }
                    });
                };

                if (signal) {
                    onAbort = () => {
                        cancelQueued(makeQueueError('QUEUE_ABORTED', '[OllamaQueue] Queued request aborted'));
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                if (effectiveMaxWaitMs > 0 && Number.isFinite(effectiveMaxWaitMs)) {
                    waitTimer = setTimeout(() => {
                        cancelQueued(
                            makeQueueError(
                                'QUEUE_TIMEOUT',
                                `[OllamaQueue] No inference slot freed up within ${effectiveMaxWaitMs}ms.`
                            )
                        );
                    }, effectiveMaxWaitMs);
                }

                this.queue.push(item);
                this._sortQueue(now);
            }).then(() => {
                void this.process();
            }).catch(reject);
        });
    }

    async process() {
        const item = await this._lock.acquire('pq', () => {
            if (this.active >= this.concurrency || this.queue.length === 0) return null;
            this._sortQueue(this._now());
            const nextItem = this.queue.shift();
            if (!nextItem) return null;
            nextItem.cleanup?.();
            this.active++;
            return nextItem;
        });
        if (!item) return;

        let outcome = null;
        try {
            if (typeof item.taskFn !== 'function') {
                outcome = { ok: false, error: new TypeError('[OllamaQueue] taskFn must be a function') };
            } else if (!Array.isArray(this.endpoints) || this.endpoints.length === 0) {
                outcome = { ok: false, error: new Error('[OllamaQueue] No Ollama endpoints configured') };
            } else {
                const endpointsSnapshot = await this._lock.acquire('pq', () => {
                    const list = this.endpoints;
                    const len = list.length;
                    if (len === 0) return [];
                    const startIdx = this.rrIndex % len;
                    this.rrIndex = (startIdx + 1) % len;
                    return list.map((_, offset) => list[(startIdx + offset) % len]);
                });

                if (endpointsSnapshot.length === 0) {
                    outcome = { ok: false, error: new Error('[OllamaQueue] No Ollama endpoints configured') };
                } else {
                    let lastErr = null;
                    for (const endpoint of endpointsSnapshot) {
                        try {
                            const result = await item.taskFn(endpoint);
                            outcome = { ok: true, value: result };
                            break;
                        } catch (err) {
                            const errMsg = err instanceof Error ? err.message : String(err);
                            console.warn(`[OllamaQueue] Endpoint ${endpoint} failed: ${errMsg}. Retrying...`);
                            lastErr = err;
                        }
                    }

                    if (!outcome) {
                        const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
                        outcome = {
                            ok: false,
                            error: new Error(`[OllamaQueue] All fleet nodes failed. Last error: ${lastMsg}`)
                        };
                    }
                }
            }
        } catch (unexpectedErr) {
            outcome = {
                ok: false,
                error: unexpectedErr instanceof Error ? unexpectedErr : new Error(String(unexpectedErr))
            };
        } finally {
            await this._lock.acquire('pq', () => {
                this.active = Math.max(0, this.active - 1);
            });
            // Automatically process the next queued task before resuming caller continuations
            void this.process();
            if (outcome?.ok) {
                item.resolve(outcome.value);
            } else {
                item.reject(outcome?.error ?? new Error('[OllamaQueue] Queue task failed'));
            }
        }
    }
}

// Default concurrency allows 3 parallel requests across configured endpoints
export const ollamaQueue = new PriorityQueue(
    process.env.OLLAMA_MAX_CONCURRENCY ? parseInt(process.env.OLLAMA_MAX_CONCURRENCY, 10) : 3
);
export const globalQueue = ollamaQueue;
