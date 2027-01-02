/**
 * Workload policy for the fleet's independent model and referee slots.
 * Only the admission layer owns database connections.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';
import { envOr } from './config.js';
export { createInferenceTimer } from './inference-budget.js';

const workloads = new AsyncLocalStorage();
const priorities = ['emergency', 'interactive', 'github', 'audit', 'sweep', 'background'];
const outcomes = new Set(['QUEUE_ABORTED', 'QUEUE_TIMEOUT', 'QUEUE_FULL', 'SCHEDULER_UNAVAILABLE']);
let fileSettings;
let dbFile;

function combineSignals(outer, inner) {
    if (!outer || outer === inner) return inner;
    return inner ? AbortSignal.any([outer, inner]) : outer;
}

/** @internal Keep workload cancellation hard across transfer to a cascade or fallback. */
export function inferenceCallerSignal(signal) {
    return combineSignals(workloads.getStore()?.signal, signal);
}

// Parallel legs share an outer watchdog. Resume it only after the final leg unblocks.
function scopeHook(parent, hook) {
    if (!hook || hook === parent) return parent;
    let parked = 0;
    return paused => {
        if (paused ? ++parked !== 1 : --parked !== 0) return;
        try {
            hook(paused);
        } finally {
            parent?.(paused);
        }
    };
}

/** Assign a trusted workload to this call chain, preserving sync and async return types. */
export function withInferenceWorkload(workload, fn, { onReviewPause, signal, onMetrics } = {}) {
    if (!priorities.includes(workload)) throw new TypeError('Unknown inference workload');
    const parent = workloads.getStore();
    return workloads.run({
        workload,
        signal: combineSignals(parent?.signal, signal),
        onReviewPause: scopeHook(parent?.onReviewPause, onReviewPause),
        onMetrics: typeof onMetrics === 'function' ? onMetrics : parent?.onMetrics,
    }, fn);
}

function setting(key) {
    fileSettings ??= readSettings();
    return envOr(key, fileSettings[key])?.trim();
}

function enabled() {
    if (process.env.KRUSCH_INFERENCE_SCHEDULER?.trim().toLowerCase() === 'off') return false;
    const mode = setting('KRUSCH_INFERENCE_SCHEDULER')?.toLowerCase();
    return mode !== 'off' && Boolean(mode || setting('KRUSCH_INFERENCE_DATABASE_URL') || setting('KRUSCH_INFERENCE_DB_ENV_FILE'));
}

function isQwenEndpoint(endpoint) {
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol)) return false;
    if (!/\/(?:chat\/completions|api\/chat)\/?$/.test(endpoint.pathname)) return false;
    // Older clients can send a legacy alias to a dedicated Qwen server.
    // Only explicitly configured origins count, never fallback URLs.
    const origins = [
        setting('KRUSCH_INFERENCE_QWEN_URL'),
        process.env.LLAMA_SECOND_CHAIR_URL,
        process.env.OLLAMA_AUDITOR_URL,
    ];
    return origins.some(list => list?.split(',').some(value => URL.parse(value.trim())?.origin === endpoint.origin));
}

async function classifyIp(host) {
    // security.js has top-level await. Keep synchronous Node consumers of
    // llm.js and decide.js loadable and defer its import until needed.
    const { isPrivateOrReservedIp } = await import('./security.js');
    if (isPrivateOrReservedIp(host)) return 'qwen4';
}

function selectResource({ resource, model, provider, apiUrl }) {
    if (resource !== undefined) {
        if (!['d3', 'qwen4', 'audit'].includes(resource)) throw new TypeError('Unknown inference resource');
        return resource;
    }
    if (!['ollama', 'openai-compatible', 'openai'].includes(provider)) return;
    if (!enabled()) return;
    const endpoint = apiUrl && URL.parse(apiUrl);
    if (isQwenEndpoint(endpoint)) return 'qwen4';
    if (typeof model !== 'string' || !/(?:^|\/)qwen[-_.]?4(?:$|[-_.:])/i.test(model.trim())) return;
    if (/\/systemone\/?$/.test(endpoint?.pathname)) return;
    if (provider !== 'openai') return 'qwen4';

    // The OpenAI adapter also serves cloud requests. Classify local endpoints
    // without DNS or a second request to the provider.
    const host = endpoint?.hostname;
    if (!host) return;
    if (isIP(host.replace(/^\[|\]$/g, ''))) return classifyIp(host);
    if (!host.includes('.') || /\.(?:local|lan|internal|localhost|ts\.net)$/.test(host)) return 'qwen4';
}

function unavailable() {
    return Object.assign(new Error('Inference scheduler unavailable. Check PostgreSQL configuration.'), {
        code: 'SCHEDULER_UNAVAILABLE',
    });
}

function readSettings() {
    try {
        const parsed = parseEnv(readFileSync(new URL('./.env.inference', import.meta.url), 'utf8'));
        return Object.fromEntries(Object.entries(parsed).filter(([key]) => key.startsWith('KRUSCH_INFERENCE_')));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw unavailable();
    }
}

function readDatabaseUrl(path) {
    if (!path || !isAbsolute(path)) throw new Error('Expected absolute database environment path');
    if (dbFile?.path !== path) {
        const { DBOS_DATABASE_URL } = parseEnv(readFileSync(path, 'utf8'));
        dbFile = { path, url: DBOS_DATABASE_URL };
    }
    return dbFile.url;
}

function databaseUrl(value, host) {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
        throw new Error('Expected PostgreSQL URL');
    }
    if (!host) return url.href;
    const hostname = isIP(host) === 6 ? `[${host}]` : host.toLowerCase();
    if (new URL(`http://${hostname}`).hostname !== hostname) throw new Error('Expected hostname only');
    url.hostname = hostname;
    // pg gives a query parameter precedence over the URL's host.
    url.searchParams.delete('host');
    return url.href;
}

function positiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
    if (value === undefined) return;
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
        throw new Error('Expected positive queue limit');
    }
    return number;
}

/** Zero disables review parking. Explicit limits count cumulative parked time per admission. */
export function inferenceReviewParkMs() {
    try {
        if (!enabled()) return 0;
        return positiveInteger(setting('KRUSCH_INFERENCE_MAX_PARK_MS') || undefined, 2_147_483_647) ?? 0;
    } catch {
        throw unavailable();
    }
}

function settings() {
    try {
        if (!enabled()) return;
        const mode = setting('KRUSCH_INFERENCE_SCHEDULER')?.toLowerCase();
        if (mode && mode !== 'on') throw new Error('Expected on or off');

        // A process-supplied connection must never be redirected by a file setting.
        const direct = process.env.KRUSCH_INFERENCE_DATABASE_URL?.trim();
        const source = process.env.KRUSCH_INFERENCE_DB_ENV_FILE?.trim();
        const url = direct || (source ? undefined : fileSettings.KRUSCH_INFERENCE_DATABASE_URL);
        const path = setting('KRUSCH_INFERENCE_DB_ENV_FILE');
        const host = direct ? process.env.KRUSCH_INFERENCE_DB_HOST?.trim() : setting('KRUSCH_INFERENCE_DB_HOST');
        return {
            databaseUrl: databaseUrl(url || readDatabaseUrl(path), host),
            maxWaitMs: positiveInteger(setting('KRUSCH_INFERENCE_MAX_WAIT_MS')),
            maxWaiting: positiveInteger(setting('KRUSCH_INFERENCE_MAX_WAITING')),
            agingMs: positiveInteger(setting('KRUSCH_INFERENCE_AGING_MS') || undefined, 2_147_483_647),
            maxParkMs: inferenceReviewParkMs() || undefined,
        };
    } catch {
        // Parse errors can include full URLs, raw paths or input text.
        throw unavailable();
    }
}

async function notifyObserver(onMetrics, metrics) {
    try {
        await onMetrics({ ...metrics });
    } catch {
        // Observer failures must not affect the scheduled call.
    }
}

function report(metrics, error, onMetrics) {
    try {
        const code = error?.code;
        if (outcomes.has(code)) metrics.outcome = code;
        console.error(JSON.stringify(metrics));
    } catch {
        // Telemetry must never change an inference result or mask a rejection.
    }
    if (onMetrics) void notifyObserver(onMetrics, metrics);
}

// Admission balances these transitions on every exit, including cap, disconnect and abort.
// Record elapsed holds here so failed requests get the same telemetry as admitted ones.
function parkingHook(metrics, outer, inner) {
    let started;
    let total = 0;
    return paused => {
        if (paused) {
            started = performance.now();
        } else {
            total += performance.now() - started;
            metrics.parkedMs = Math.round(total);
        }
        try {
            inner?.(paused);
        } finally {
            outer?.(paused);
        }
    };
}

async function admit(config, metrics, callerSignal, onReviewPause, run) {
    let admission;
    try {
        admission = await import('./inference-admission.js');
    } catch {
        throw unavailable();
    }
    return admission.withAdmission({
        ...config, resource: metrics.resource, priority: priorities.indexOf(metrics.workload), signal: callerSignal,
        onReviewPause,
    }, async ({ signal, waitMs, queueDepth, aged, parkedMs }) => {
        metrics.waitMs = waitMs;
        metrics.queueDepth = queueDepth;
        if (aged === true) metrics.aged = true;
        if (parkedMs !== undefined) metrics.parkedMs = parkedMs;
        const admitted = performance.now();
        try {
            return await run(signal);
        } finally {
            metrics.runMs = Math.round(performance.now() - admitted);
        }
    });
}

/**
 * Schedule one explicit slot or infer the local Qwen slot from provider and model.
 * Pass the callback signal to the underlying operation so lease loss cancels it.
 */
export async function scheduleInference(options, run) {
    // Preserve synchronous transport dispatch when coordination is disabled.
    const selected = selectResource(options);
    const resource = selected instanceof Promise ? await selected : selected;
    const scope = workloads.getStore();
    const signal = inferenceCallerSignal(options.signal);
    if (!resource) {
        scope?.signal?.throwIfAborted();
        return run(signal);
    }
    const workload = scope?.workload ?? 'interactive';
    const started = performance.now();
    const metrics = {
        event: 'inference_scheduler', resource, workload,
        waitMs: null, queueDepth: null, runMs: 0, outcome: 'error',
    };
    try {
        const config = settings();
        if (config) {
            const onReviewPause = config.maxParkMs
                ? parkingHook(metrics, scope?.onReviewPause, options.onReviewPause) : undefined;
            const result = await admit(config, metrics, signal, onReviewPause, run);
            metrics.outcome = 'ok';
            report(metrics, undefined, scope?.onMetrics);
            return result;
        }
    } catch (error) {
        metrics.waitMs ??= Math.round(performance.now() - started);
        report(metrics, error, scope?.onMetrics);
        throw error;
    }
    scope?.signal?.throwIfAborted();
    return run(signal);
}
