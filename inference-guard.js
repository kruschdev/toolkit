/**
 * @module inference-guard
 * @description Local LLM inference reliability primitives:
 *   1. Streaming runaway watchdog (exact-repeat loop detection, runaway reasoning cutoff, tool-arg exemption).
 *   2. Safe single optional-field rejection recovery for picky OpenAI-compatible local servers.
 *   3. Official `agy` CLI usage-limit parser & subprocess reader (ToS-compliant, zero keyring scraping).
 *
 * Adapted from MiaAI-Lab/m3code (`InferenceWatchdog.ts`, `InferenceRetry.ts`, `antigravityUsageLimits.ts`).
 * MIT License — Copyright (c) 2026 T3 Tools Inc.; Copyright (c) 2026 MiaAI-Lab.
 */

import { spawn } from 'node:child_process';

/** Ahead of the first generated token, a long prompt may still be prefilling. */
export const FIRST_CONTENT_TIMEOUT_MS = 300_000;
/** Maximum silence once generation has started. */
export const IDLE_TIMEOUT_MS = 120_000;
/** Maximum reasoning characters without an answer or tool call before stopping a reasoning spiral. */
export const DEFAULT_REASONING_LIMIT_CHARS = 128 * 1024;

export const WATCHDOG_DEFAULTS = Object.freeze({
    windowChars: 16 * 1024,
    checkEveryChars: 1024,
    minUnit: 64,
    maxUnit: 1024,
    minRepeats: 8,
    minSpan: 4 * 1024,
    probeChars: 64,
    reasoningLimitChars: DEFAULT_REASONING_LIMIT_CHARS,
});

function createFrozenSet(values) {
    const backing = new Set(values);
    const immutable = new Set(backing);
    const deny = (method) => () => {
        throw new TypeError(`Cannot mutate frozen Set via ${method}()`);
    };
    Object.defineProperties(immutable, {
        add: { value: deny('add'), enumerable: false, configurable: false, writable: false },
        delete: { value: deny('delete'), enumerable: false, configurable: false, writable: false },
        clear: { value: deny('clear'), enumerable: false, configurable: false, writable: false },
    });
    return Object.freeze(immutable);
}

/**
 * Allowlist of optional top-level OpenAI-compatible request fields that may be safely
 * stripped for a single retry when an inference server returns structured rejection evidence.
 */
export const OPTIONAL_INFERENCE_FIELDS = createFrozenSet([
    'stream_options',
    'metadata',
    'store',
    'parallel_tool_calls',
    'response_format',
    'text',
    'include',
    'prompt_cache_key',
    'safety_identifier',
    'reasoning',
    'reasoning_effort',
    'verbosity',
    'service_tier',
    'user',
    'seed',
    'logprobs',
    'top_logprobs',
    'logit_bias',
    'n',
    'modalities',
    'audio',
    'prediction',
    'web_search_options',
]);

/** GUI/desktop environment variables stripped before invoking `agy --print /usage`. */
export const AGY_STRIPPED_ENV_KEYS = createFrozenSet([
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'BROWSER',
    'GEMINI_HOME',
    'AGY_ACP_FORCE_FILE_STORAGE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'ELECTRON_RUN_AS_NODE',
    'CHROME_CRASHPAD_PIPE_NAME',
]);

const SUMMARY_WINDOW_MINS = new Map([
    ['5h', 5 * 60],
    ['weekly', 7 * 24 * 60],
]);

const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const MAX_USAGE_STDERR_BYTES = 32 * 1024;

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonValue(input) {
    if (input === null || input === undefined) return undefined;
    if (typeof input === 'string') {
        try {
            return JSON.parse(input);
        } catch {
            return undefined;
        }
    }
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
        try {
            return JSON.parse(Buffer.from(input).toString('utf8'));
        } catch {
            return undefined;
        }
    }
    return input;
}

function positiveInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Determine whether `text` ends in a single unit repeated back-to-back over the loop thresholds.
 *
 * @param {string} text - Tail window of generated text
 * @param {object} [options={}] - Optional threshold overrides
 * @returns {boolean}
 */
export function endsInLoop(text, options = {}) {
    if (typeof text !== 'string') return false;
    const minUnit = positiveInt(options.minUnit, WATCHDOG_DEFAULTS.minUnit);
    const maxUnit = Math.max(minUnit, positiveInt(options.maxUnit, WATCHDOG_DEFAULTS.maxUnit));
    const minRepeats = positiveInt(options.minRepeats, WATCHDOG_DEFAULTS.minRepeats);
    const minSpan = positiveInt(options.minSpan, WATCHDOG_DEFAULTS.minSpan);
    const probeChars = positiveInt(options.probeChars, WATCHDOG_DEFAULTS.probeChars);

    const length = text.length;
    if (length < minSpan || length <= probeChars) return false;

    const probe = text.slice(length - probeChars);
    const minPrevious = Math.max(0, length - probeChars - maxUnit);
    const maxCandidates = Math.min(maxUnit, 1024);
    let searchEnd = length - probeChars - 1;
    let checked = 0;

    // Evaluate bounded candidate periods so internal whitespace/repeat runs do not mask the outer period.
    while (searchEnd >= minPrevious && checked < maxCandidates) {
        const previous = text.lastIndexOf(probe, searchEnd);
        if (previous < minPrevious) return false;
        checked += 1;

        const period = length - probeChars - previous;
        searchEnd = previous - 1;
        if (period <= 0) continue;

        const unit = period < minUnit ? period * Math.ceil(minUnit / period) : period;
        if (unit > maxUnit) return false;

        const span = Math.max(unit * minRepeats, minSpan);
        if (span > length) continue;

        let matched = true;
        for (let index = length - span + unit; index < length; index++) {
            if (text.charCodeAt(index) !== text.charCodeAt(index - unit)) {
                matched = false;
                break;
            }
        }
        if (matched) return true;
    }
    return false;
}

/**
 * Create a streaming inference watchdog that detects:
 * - `'loop'`: exact back-to-back repetition confirmed on two consecutive checks
 * - `'reasoning-limit'`: excessive reasoning output without any answer or tool call
 *
 * Tool arguments (`channel === 'tool'`) are intentionally exempt because generated files
 * and structured JSON payloads can legitimately contain long repeated segments.
 *
 * @param {object} [options={}] - Watchdog configuration overrides
 * @returns {{
 *   onDelta: (channel: 'answer' | 'reasoning' | 'tool', text: string) => ('loop' | 'reasoning-limit' | null),
 *   flush: () => ('loop' | 'reasoning-limit' | null),
 *   getState: () => { trippedReason: 'loop' | 'reasoning-limit' | null, answered: boolean, reasoningChars: number, answerWindowLength: number, reasoningWindowLength: number },
 *   reset: () => void
 * }}
 */
export function createInferenceWatchdog(options = {}) {
    const windowChars = positiveInt(options.windowChars, WATCHDOG_DEFAULTS.windowChars);
    const checkEveryChars = positiveInt(options.checkEveryChars, WATCHDOG_DEFAULTS.checkEveryChars);
    const reasoningLimitChars = positiveInt(
        options.reasoningLimitChars,
        WATCHDOG_DEFAULTS.reasoningLimitChars
    );

    const windows = { answer: '', reasoning: '' };
    const grown = { answer: 0, reasoning: 0 };
    const suspected = { answer: false, reasoning: false };
    let reasoningChars = 0;
    let answered = false;
    let trippedReason = null;

    const evaluateChannel = (channel, force = false) => {
        if (!force && grown[channel] < checkEveryChars) return false;
        grown[channel] = 0;
        const looping = endsInLoop(windows[channel], options);
        const confirmed = looping && suspected[channel];
        suspected[channel] = looping;
        return confirmed;
    };

    const appendAndCheck = (channel, chunk) => {
        const next = windows[channel] + chunk;
        windows[channel] = next.length > windowChars ? next.slice(next.length - windowChars) : next;
        grown[channel] += chunk.length;
        return evaluateChannel(channel, false);
    };

    return {
        onDelta(channel, text) {
            if (trippedReason !== null) return trippedReason;
            const chunk = typeof text === 'string' ? text : String(text ?? '');
            if (channel === 'tool') {
                answered = true;
                return null;
            }
            if (channel === 'answer') {
                if (chunk.length > 0) answered = true;
                if (appendAndCheck('answer', chunk)) {
                    trippedReason = 'loop';
                    return trippedReason;
                }
                return null;
            }
            if (channel === 'reasoning') {
                reasoningChars += chunk.length;
                if (appendAndCheck('reasoning', chunk)) {
                    trippedReason = 'loop';
                    return trippedReason;
                }
                if (!answered && reasoningChars > reasoningLimitChars) {
                    trippedReason = 'reasoning-limit';
                    return trippedReason;
                }
                return null;
            }
            return null;
        },
        flush() {
            if (trippedReason !== null) return trippedReason;
            for (const channel of ['answer', 'reasoning']) {
                if (grown[channel] > 0 && evaluateChannel(channel, true)) {
                    trippedReason = 'loop';
                    return trippedReason;
                }
            }
            if (!answered && reasoningChars > reasoningLimitChars) {
                trippedReason = 'reasoning-limit';
                return trippedReason;
            }
            return null;
        },
        getState() {
            return {
                trippedReason,
                answered,
                reasoningChars,
                answerWindowLength: windows.answer.length,
                reasoningWindowLength: windows.reasoning.length,
            };
        },
        reset() {
            windows.answer = '';
            windows.reasoning = '';
            grown.answer = 0;
            grown.reasoning = 0;
            suspected.answer = false;
            suspected.reasoning = false;
            reasoningChars = 0;
            answered = false;
            trippedReason = null;
        },
    };
}

/**
 * Inspect structured error evidence from an OpenAI-compatible inference server and remove
 * at most one allowlisted optional top-level parameter for a single safe retry.
 *
 * Supports OpenAI `{ error: { param } }`, flat `{ param }`, Pydantic `{ loc: [..., field] }`,
 * and FastAPI `{ detail: [{ loc: ['body', field] }] }` shapes. Never mutates `requestBody`.
 *
 * @param {string | Uint8Array | object} errorPayload - Raw or parsed HTTP error payload
 * @param {string | Uint8Array | object} requestBody - Raw or parsed JSON request body
 * @param {object} [options={}] - Optional allowlist extension
 * @param {Iterable<string>} [options.extraOptionalFields] - Additional optional field names allowed to be stripped
 * @returns {{ field: string, body: Record<string, unknown> } | null}
 */
export function recoverRejectedOptionalField(errorPayload, requestBody, options = {}) {
    const parsedBody = parseJsonValue(requestBody);
    if (!isPlainObject(parsedBody)) return null;

    const parsedError = parseJsonValue(errorPayload);
    if (!isPlainObject(parsedError)) return null;

    const extractTopLevelLocField = (loc) => {
        if (!Array.isArray(loc)) return undefined;
        if (loc.length === 1 && typeof loc[0] === 'string') return loc[0];
        if (loc.length === 2 && loc[0] === 'body' && typeof loc[1] === 'string') return loc[1];
        return undefined;
    };

    const detail = isPlainObject(parsedError.error) ? parsedError.error : parsedError;
    const candidates = [];

    if (typeof detail.param === 'string') {
        candidates.push(detail.param);
    }
    const detailLocField = extractTopLevelLocField(detail.loc);
    if (detailLocField !== undefined) {
        candidates.push(detailLocField);
    }
    if (Array.isArray(parsedError.detail)) {
        for (const item of parsedError.detail) {
            if (isPlainObject(item)) {
                const itemLocField = extractTopLevelLocField(item.loc);
                if (itemLocField !== undefined) {
                    candidates.push(itemLocField);
                }
            }
        }
    }

    const extra = options.extraOptionalFields ? new Set(options.extraOptionalFields) : null;
    const field = candidates.find(
        (candidate) =>
            typeof candidate === 'string' &&
            (OPTIONAL_INFERENCE_FIELDS.has(candidate) || Boolean(extra?.has(candidate))) &&
            Object.prototype.hasOwnProperty.call(parsedBody, candidate) &&
            parsedBody[candidate] !== undefined
    );

    if (typeof field !== 'string') return null;

    const compatible = { ...parsedBody };
    delete compatible[field];
    return { field, body: compatible };
}

function extractJsonPayload(stdout) {
    const trimmed = String(stdout ?? '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) return trimmed;
    const lines = trimmed.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim();
        if (line && line.startsWith('{')) return line;
    }
    return trimmed;
}

function parseUsageResetTime(bucket, windowDurationMins, requestedAt) {
    if (!bucket?.reset_time || typeof bucket.reset_time !== 'string') return undefined;
    const epochMillis = Date.parse(bucket.reset_time);
    if (!Number.isFinite(epochMillis) || epochMillis <= 0) return undefined;
    // Untouched summary buckets can report a rolling full-window reset from now.
    const untouched =
        bucket.remaining_fraction === 1 &&
        bucket.description === undefined &&
        windowDurationMins !== undefined &&
        Math.abs(epochMillis - requestedAt - windowDurationMins * 60_000) <= 60_000;
    return untouched ? undefined : new Date(epochMillis).toISOString();
}

/**
 * Parse structured JSON emitted by the official Antigravity CLI
 * (`agy --print /usage --output-format json`).
 *
 * @param {string} stdout - Raw CLI stdout
 * @param {number} [requestedAt=Date.now()] - Probe timestamp in epoch milliseconds
 * @returns {{
 *   ok: boolean,
 *   checkedAt: string,
 *   windows: Array<{
 *     id: string,
 *     family: string,
 *     label: string,
 *     kind: 'weekly' | 'session' | 'other',
 *     usedPercent: number,
 *     remainingPercent: number,
 *     resetsAt?: string,
 *     windowDurationMins?: number
 *   }>,
 *   error?: string
 * }}
 */
export function parseAntigravityCliUsageOutput(stdout, requestedAt = Date.now()) {
    const checkedAt = new Date(requestedAt).toISOString();
    const jsonText = extractJsonPayload(stdout);
    if (!jsonText) {
        return { ok: false, checkedAt, windows: [], error: 'Empty usage output' };
    }

    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    } catch (err) {
        return {
            ok: false,
            checkedAt,
            windows: [],
            error: `Invalid JSON output: ${err instanceof Error ? err.message : String(err)}`,
        };
    }

    if (!isPlainObject(parsed)) {
        return { ok: false, checkedAt, windows: [], error: 'Usage output is not a JSON object' };
    }
    if (parsed.status !== undefined && parsed.status !== 'SUCCESS') {
        return {
            ok: false,
            checkedAt,
            windows: [],
            error: `Usage command returned status ${String(parsed.status)}`,
        };
    }

    const data = isPlainObject(parsed.command?.data) ? parsed.command.data : null;
    if (!data) {
        return { ok: false, checkedAt, windows: [], error: 'Missing command.data in usage output' };
    }

    const rawGroups =
        Array.isArray(data.groups) && data.groups.some((g) => Array.isArray(g?.buckets) && g.buckets.length > 0)
            ? data.groups
            : [{ buckets: Array.isArray(data.buckets) ? data.buckets : [] }];

    const windows = new Map();
    for (const group of rawGroups) {
        const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
        for (const bucket of buckets) {
            if (!isPlainObject(bucket) || typeof bucket.id !== 'string' || !bucket.id.trim()) continue;
            if (bucket.disabled) continue;
            if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) {
                continue;
            }
            const groupName = typeof group?.name === 'string' ? group.name.trim() : '';
            const family = bucket.id.startsWith('gemini-argon-')
                ? groupName || 'Gemini Argon'
                : bucket.id.startsWith('gemini-carbon-')
                  ? groupName || 'Gemini Carbon'
                  : bucket.id.startsWith('gemini-')
                    ? 'Gemini'
                    : bucket.id.startsWith('3p-')
                      ? 'Claude & GPT (shared)'
                      : groupName || bucket.id;

            const weekly = bucket.window === 'weekly';
            const session = bucket.window === '5h';
            const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? '');
            const resetsAt = parseUsageResetTime(bucket, windowDurationMins, requestedAt);
            const clampedRemaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
            const remainingPercent = Number((clampedRemaining * 100).toFixed(2));
            const usedPercent = Number(((1 - clampedRemaining) * 100).toFixed(2));

            windows.set(bucket.id, {
                id: bucket.id,
                family,
                label: `${family} · ${weekly ? 'Weekly' : session ? '5-hour' : (typeof bucket.name === 'string' && bucket.name.trim()) || 'Quota'}`,
                kind: weekly ? 'weekly' : session ? 'session' : 'other',
                usedPercent,
                remainingPercent,
                ...(resetsAt ? { resetsAt } : {}),
                ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
            });
        }
    }

    return {
        ok: windows.size > 0,
        checkedAt,
        windows: [...windows.values()],
        ...(windows.size === 0 ? { error: 'No usage limit windows found' } : {}),
    };
}

function buildSanitizedAgyEnv(baseEnv = process.env) {
    const env = {};
    for (const [key, value] of Object.entries(baseEnv || {})) {
        if (value === undefined) continue;
        if (!AGY_STRIPPED_ENV_KEYS.has(key.toUpperCase())) {
            env[key] = value;
        }
    }
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
    return env;
}

/**
 * Read Antigravity usage quota windows through the official `agy` CLI
 * (`agy --print /usage --output-format json --print-timeout 15s`) without touching
 * OS keyrings or undocumented APIs.
 *
 * @param {object} [options={}]
 * @param {string} [options.executable='agy'] - Path or command name for the `agy` CLI
 * @param {string} [options.printTimeout='15s'] - CLI `--print-timeout` argument
 * @param {number} [options.timeoutMs=25000] - Subprocess hard timeout in milliseconds
 * @param {NodeJS.ProcessEnv} [options.env=process.env] - Base environment variables
 * @param {typeof spawn} [options.spawnImpl=spawn] - Injectable spawn implementation for tests
 * @returns {Promise<{
 *   ok: boolean,
 *   checkedAt: string,
 *   windows: ReturnType<typeof parseAntigravityCliUsageOutput>['windows'],
 *   reason?: 'ok' | 'auth_required' | 'timeout' | 'probe_failed',
 *   message?: string
 * }>}
 */
export async function readAntigravityUsageLimits(options = {}) {
    const executable = String(options.executable || 'agy').trim() || 'agy';
    const printTimeout = String(options.printTimeout || '15s').trim() || '15s';
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 25_000;
    const spawnImpl = options.spawnImpl || spawn;
    const requestedAt = Date.now();
    const checkedAt = new Date(requestedAt).toISOString();

    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let killTimer = null;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stdoutChunks = [];
        const stderrChunks = [];

        const clearTimers = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (killTimer !== null) {
                clearTimeout(killTimer);
                killTimer = null;
            }
        };

        const finish = (payload) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            resolve(payload);
        };

        let child;
        try {
            child = spawnImpl(
                executable,
                ['--print', '/usage', '--output-format', 'json', '--print-timeout', printTimeout],
                {
                    env: buildSanitizedAgyEnv(options.env ?? process.env),
                    shell: false,
                    stdio: ['ignore', 'pipe', 'pipe'],
                }
            );
        } catch (err) {
            clearTimers();
            finish({
                ok: false,
                checkedAt,
                windows: [],
                reason: 'probe_failed',
                message: `Failed to spawn ${executable}: ${err instanceof Error ? err.message : String(err)}`,
            });
            return;
        }

        timer = setTimeout(() => {
            try {
                child.kill?.('SIGTERM');
            } catch {
                // ignore kill errors
            }
            killTimer = setTimeout(() => {
                try {
                    child.kill?.('SIGKILL');
                } catch {
                    // ignore kill errors
                }
            }, 2_000);
            killTimer.unref?.();
            finish({
                ok: false,
                checkedAt,
                windows: [],
                reason: 'timeout',
                message: `Antigravity usage probe timed out after ${timeoutMs}ms`,
            });
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.on('data', (chunk) => {
            if (settled || stdoutBytes >= MAX_USAGE_STDOUT_BYTES) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const remaining = MAX_USAGE_STDOUT_BYTES - stdoutBytes;
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
            stdoutChunks.push(slice);
            stdoutBytes += slice.length;
        });

        child.stderr?.on('data', (chunk) => {
            if (settled || stderrBytes >= MAX_USAGE_STDERR_BYTES) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const remaining = MAX_USAGE_STDERR_BYTES - stderrBytes;
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
            stderrChunks.push(slice);
            stderrBytes += slice.length;
        });

        child.on('error', (err) => {
            clearTimers();
            finish({
                ok: false,
                checkedAt,
                windows: [],
                reason: 'probe_failed',
                message: `Antigravity CLI error: ${err instanceof Error ? err.message : String(err)}`,
            });
        });

        child.on('close', (code) => {
            clearTimers();
            if (settled) return;
            const stdout = Buffer.concat(stdoutChunks).toString('utf8');
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            if (/authentication required/i.test(`${stdout}\n${stderr}`)) {
                finish({
                    ok: false,
                    checkedAt,
                    windows: [],
                    reason: 'auth_required',
                    message: 'Antigravity CLI sign-in has expired; sign in again and retry.',
                });
                return;
            }
            if (code !== 0) {
                finish({
                    ok: false,
                    checkedAt,
                    windows: [],
                    reason: 'probe_failed',
                    message: `Antigravity CLI exited with code ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
                });
                return;
            }
            const parsed = parseAntigravityCliUsageOutput(stdout, requestedAt);
            if (!parsed.ok) {
                finish({
                    ok: false,
                    checkedAt: parsed.checkedAt,
                    windows: [],
                    reason: 'probe_failed',
                    message: parsed.error || 'Could not parse Antigravity usage output',
                });
                return;
            }
            finish({
                ok: true,
                checkedAt: parsed.checkedAt,
                windows: parsed.windows,
                reason: 'ok',
            });
        });
    });
}
