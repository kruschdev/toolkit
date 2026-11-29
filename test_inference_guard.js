import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
    FIRST_CONTENT_TIMEOUT_MS,
    IDLE_TIMEOUT_MS,
    DEFAULT_REASONING_LIMIT_CHARS,
    OPTIONAL_INFERENCE_FIELDS,
    AGY_STRIPPED_ENV_KEYS,
    endsInLoop,
    createInferenceWatchdog,
    recoverRejectedOptionalField,
    parseAntigravityCliUsageOutput,
    readAntigravityUsageLimits,
} from './inference-guard.js';
import { PriorityQueue, PRIORITY } from './llm-queue.js';
import { streamChat } from './streaming.js';
import { chat } from './llm.js';

function createMockSseRes() {
    const chunks = [];
    const headers = new Map();
    const res = new EventEmitter();
    res.headersSent = false;
    res.writableEnded = false;
    res.destroyed = false;
    res.closed = false;
    res.statusCode = 200;
    res.setHeader = (k, v) => headers.set(k.toLowerCase(), v);
    res.getHeader = (k) => headers.get(k.toLowerCase());
    res.removeHeader = (k) => headers.delete(k.toLowerCase());
    res.write = (chunk) => {
        res.headersSent = true;
        chunks.push(String(chunk));
        return true;
    };
    res.end = () => {
        res.writableEnded = true;
        res.emit('close');
    };
    return { res, chunks };
}

test('endsInLoop detects exact repeats across period sizes and ignores benign prose', () => {
    assert.equal(FIRST_CONTENT_TIMEOUT_MS, 300_000);
    assert.equal(IDLE_TIMEOUT_MS, 120_000);
    assert.equal(DEFAULT_REASONING_LIMIT_CHARS, 128 * 1024);

    // 90-char unit repeated 60 times (5,400 chars >= 4 KiB)
    const unit = 'The local inference model is repeating this exact sentence over and over again forever.   ';
    assert.equal(unit.length, 90);
    assert.equal(endsInLoop(unit.repeat(60)), true);

    // Short period (<64 chars) scaled to smallest multiple >= 64
    assert.equal(endsInLoop('loop-token '.repeat(500)), true);

    // Period > 1024 chars is ignored
    const bigUnit = Array.from({ length: 1200 }, (_, i) => String.fromCharCode(65 + (i % 26))).join('') + 'UNIQUE_END';
    assert.equal(endsInLoop(bigUnit.repeat(10)), false);

    // Normal diverse text is never flagged
    const prose = Array.from({ length: 200 }, (_, i) => `Step ${i}: verifying unique token output #${i * 31}.`).join('\n');
    assert.equal(endsInLoop(prose), false);
    assert.equal(endsInLoop('short'), false);
});

test('createInferenceWatchdog requires two-step confirmation, caps reasoning, and exempts tool payloads', () => {
    const unit = 'I need to re-check the same condition again without making progress.    ';
    const watchdog = createInferenceWatchdog({ reasoningLimitChars: 256 });

    // Tool payloads are exempt even if massive and repetitive
    for (let i = 0; i < 80; i++) {
        assert.equal(watchdog.onDelta('tool', unit.repeat(2)), null);
    }
    assert.equal(watchdog.getState().answered, true);
    watchdog.reset();

    // Reasoning spiral > 256 chars with no answer trips reasoning-limit
    assert.equal(watchdog.onDelta('reasoning', 'Thinking step 1... '.repeat(10)), null);
    assert.equal(watchdog.onDelta('reasoning', 'Still thinking without answering... '.repeat(10)), 'reasoning-limit');
    assert.equal(watchdog.getState().trippedReason, 'reasoning-limit');
    watchdog.reset();

    // Answer loop confirmed across two consecutive 1 KiB checks
    let tripped = null;
    for (let i = 0; i < 120; i++) {
        tripped = watchdog.onDelta('answer', unit);
        if (tripped) break;
    }
    assert.equal(tripped, 'loop');

    // Final chunk confirmed via flush()
    const tailWatchdog = createInferenceWatchdog();
    // Grow to just over 4 KiB to trigger first suspected check (not yet confirmed)
    assert.equal(tailWatchdog.onDelta('answer', unit.repeat(60)), null);
    // Final sub-1KiB chunk does not hit checkEveryChars yet, but flush() confirms the loop
    assert.equal(tailWatchdog.onDelta('answer', unit.repeat(4)), null);
    assert.equal(tailWatchdog.flush(), 'loop');
});

test('recoverRejectedOptionalField strips only allowlisted fields with exact structured evidence', () => {
    assert.equal(OPTIONAL_INFERENCE_FIELDS.has('response_format'), true);
    assert.equal(OPTIONAL_INFERENCE_FIELDS.has('model'), false);

    const reqBody = {
        model: 'qwen3-coder-30b-moe',
        messages: [{ role: 'user', content: 'hi' }],
        response_format: { type: 'json_object' },
        reasoning_effort: 'high',
    };

    // OpenAI style { error: { param } }
    const openaiErr = JSON.stringify({ error: { message: 'Unsupported param', param: 'response_format' } });
    const recovered1 = recoverRejectedOptionalField(openaiErr, reqBody);
    assert.ok(recovered1);
    assert.equal(recovered1.field, 'response_format');
    assert.equal('response_format' in recovered1.body, false);
    assert.equal('response_format' in reqBody, true, 'must not mutate original requestBody');

    // FastAPI / Pydantic style { detail: [{ loc: ['body', 'reasoning_effort'] }] }
    const pydanticErr = { detail: [{ loc: ['body', 'reasoning_effort'], msg: 'Extra inputs are not permitted' }] };
    const recovered2 = recoverRejectedOptionalField(pydanticErr, reqBody);
    assert.ok(recovered2);
    assert.equal(recovered2.field, 'reasoning_effort');
    assert.equal('reasoning_effort' in recovered2.body, false);

    // Non-allowlisted required field must NEVER be stripped
    assert.equal(recoverRejectedOptionalField({ error: { param: 'model' } }, reqBody), null);
    assert.equal(recoverRejectedOptionalField({ error: { param: 'messages' } }, reqBody), null);

    // Malformed / non-object inputs return null safely
    assert.equal(recoverRejectedOptionalField('not-json', reqBody), null);
    assert.equal(recoverRejectedOptionalField(openaiErr, null), null);
    assert.equal(recoverRejectedOptionalField(openaiErr, [1, 2, 3]), null);
});

test('chatOpenAICompat performs a single safe retry when an allowlisted optional field is rejected', async () => {
    const seenBodies = [];
    const mockFetch = async (_url, init) => {
        const parsed = JSON.parse(init.body);
        seenBodies.push(parsed);
        if (seenBodies.length === 1) {
            return {
                ok: false,
                status: 400,
                text: async () => JSON.stringify({ error: { param: 'response_format', message: 'unsupported' } }),
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                choices: [{ message: { content: '{"ok":true}' } }],
                usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
        };
    };

    const reply = await chat(
        'Return JSON',
        'ping',
        {
            provider: 'ollama',
            model: 'gemma4:e2b',
            apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
            format: 'json',
        },
        { fetchImpl: mockFetch }
    );

    assert.equal(reply, '{"ok":true}');
    assert.equal(seenBodies.length, 2);
    assert.deepEqual(seenBodies[0].response_format, { type: 'json_object' });
    assert.equal('response_format' in seenBodies[1], false);

    // Disabled retry throws immediately on first 400
    await assert.rejects(
        () =>
            chat(
                'Return JSON',
                'ping',
                {
                    provider: 'ollama',
                    model: 'gemma4:e2b',
                    apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
                    format: 'json',
                },
                {
                    retryRejectedField: false,
                    fetchImpl: async () => ({
                        ok: false,
                        status: 400,
                        text: async () => JSON.stringify({ error: { param: 'response_format' } }),
                    }),
                }
            ),
        /ollama API 400/
    );
});

test('parseAntigravityCliUsageOutput and readAntigravityUsageLimits parse official agy JSON safely', async () => {
    const requestedAt = Date.parse('2026-11-25T18:45:58.000Z');
    const sampleStdout = [
        'telemetry disabled',
        JSON.stringify({
            status: 'SUCCESS',
            command: {
                name: 'usage',
                data: {
                    groups: [
                        {
                            name: 'Gemini Models',
                            buckets: [
                                {
                                    id: 'gemini-weekly',
                                    name: 'Weekly Limit Remaining',
                                    description: 'Partially used',
                                    window: 'weekly',
                                    remaining_fraction: 0.865,
                                    reset_time: '2026-11-30T20:08:40Z',
                                },
                                {
                                    id: 'gemini-disabled',
                                    window: '5h',
                                    remaining_fraction: 0.5,
                                    disabled: true,
                                },
                            ],
                        },
                        {
                            name: 'Claude and GPT models',
                            buckets: [
                                {
                                    id: '3p-5h',
                                    name: 'Five Hour Limit Remaining',
                                    window: '5h',
                                    remaining_fraction: 1,
                                    reset_time: '2026-11-25T23:45:58Z', // untouched rolling 5h window
                                },
                                {
                                    id: '3p-weekly',
                                    name: 'Weekly Limit Remaining',
                                    window: 'weekly',
                                    remaining_fraction: 1,
                                    reset_time: '1970-01-01T00:00:00Z', // epoch placeholder
                                },
                            ],
                        },
                    ],
                },
            },
        }),
    ].join('\n');

    const parsed = parseAntigravityCliUsageOutput(sampleStdout, requestedAt);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.windows.length, 3);
    assert.equal(parsed.windows[0].id, 'gemini-weekly');
    assert.equal(parsed.windows[0].family, 'Gemini');
    assert.equal(parsed.windows[0].remainingPercent, 86.5);
    assert.equal(parsed.windows[0].usedPercent, 13.5);
    assert.equal(parsed.windows[0].resetsAt, '2026-11-30T20:08:40.000Z');
    assert.equal(parsed.windows[1].resetsAt, undefined, 'untouched rolling 5h reset should be omitted');
    assert.equal(parsed.windows[2].resetsAt, undefined, 'unix epoch reset should be omitted');

    // Mock spawn verification: shell:false, closed stdin, stripped GUI env vars
    let capturedArgs = null;
    let capturedOpts = null;
    const mockSpawn = (_cmd, args, opts) => {
        capturedArgs = args;
        capturedOpts = opts;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(sampleStdout));
            child.emit('close', 0);
        });
        return child;
    };

    const probe = await readAntigravityUsageLimits({
        env: { PATH: '/usr/bin', DISPLAY: ':0', BROWSER: 'chrome' },
        spawnImpl: mockSpawn,
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.reason, 'ok');
    assert.deepEqual(capturedArgs, ['--print', '/usage', '--output-format', 'json', '--print-timeout', '15s']);
    assert.equal(capturedOpts.shell, false);
    assert.equal(capturedOpts.stdio[0], 'ignore');
    assert.equal('DISPLAY' in capturedOpts.env, false);
    assert.equal('BROWSER' in capturedOpts.env, false);
    assert.equal(capturedOpts.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
});

test('PriorityQueue enforces anti-starvation aging, QUEUE_FULL, QUEUE_TIMEOUT, AbortSignal, and getSnapshot', async () => {
    let fakeNow = 1_000;
    const pq = new PriorityQueue(1, {
        agingMs: 30_000,
        maxWaiting: 2,
        maxWaitMs: 60_000,
        now: () => fakeNow,
    });

    let releaseBlocker;
    const blockerDone = new Promise((resolve) => {
        releaseBlocker = resolve;
    });
    const order = [];

    const p0 = pq.enqueue(async () => {
        order.push('blocker');
        await blockerDone;
        return 'b';
    }, PRIORITY.CRITICAL);

    // Wait a tick so blocker occupies the active slot
    await new Promise((r) => setTimeout(r, 10));

    // Enqueue a LOW background task at t=1000
    const pLow = pq.enqueue(async () => {
        order.push('aged-low');
        return 'low';
    }, PRIORITY.LOW);

    // Advance clock past agingMs (30s) and enqueue a fresh HIGH task
    fakeNow = 35_000;
    const pHigh = pq.enqueue(async () => {
        order.push('fresh-high');
        return 'high';
    }, PRIORITY.HIGH);

    await new Promise((r) => setTimeout(r, 10));
    const snap = pq.getSnapshot();
    assert.equal(snap.capacity, 1);
    assert.equal(snap.active, 1);
    assert.equal(snap.waiting, 2);
    assert.equal(snap.queued[0].priority, PRIORITY.LOW);
    assert.equal(snap.queued[0].effectivePriority, PRIORITY.CRITICAL);

    // 3rd waiter exceeds maxWaiting=2 -> QUEUE_FULL
    await assert.rejects(
        () => pq.enqueue(async () => 'overflow', PRIORITY.HIGH),
        (err) => err?.code === 'QUEUE_FULL'
    );

    releaseBlocker();
    await Promise.all([p0, pLow, pHigh]);
    assert.deepEqual(order, ['blocker', 'aged-low', 'fresh-high']);

    // AbortSignal cancellation while queued
    const pqAbort = new PriorityQueue(1, { maxWaiting: 4, maxWaitMs: 60_000 });
    let releaseA;
    const blockA = new Promise((r) => {
        releaseA = r;
    });
    const activeTask = pqAbort.enqueue(async () => {
        await blockA;
        return 'a';
    }, PRIORITY.CRITICAL);
    await new Promise((r) => setTimeout(r, 10));

    const ac = new AbortController();
    const abortedTask = pqAbort.enqueue(async () => 'never-runs', PRIORITY.LOW, { signal: ac.signal });
    ac.abort();
    await assert.rejects(() => abortedTask, (err) => err?.code === 'QUEUE_ABORTED');
    releaseA();
    assert.equal(await activeTask, 'a');

    // QUEUE_TIMEOUT while waiting
    const pqTimeout = new PriorityQueue(1, { maxWaiting: 4, maxWaitMs: 40 });
    let releaseT;
    const blockT = new Promise((r) => {
        releaseT = r;
    });
    const holdTask = pqTimeout.enqueue(async () => {
        await blockT;
        return 'held';
    }, PRIORITY.CRITICAL);
    await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(
        () => pqTimeout.enqueue(async () => 'too-late', PRIORITY.MEDIUM),
        (err) => err?.code === 'QUEUE_TIMEOUT'
    );
    releaseT();
    assert.equal(await holdTask, 'held');
});

test('streamChat Ollama watchdog cancels runaway loops and allows watchdog: false override', async () => {
    const unit = 'Repeating the exact same answer chunk endlessly without ever stopping.  ';
    let readerCancelled = false;

    const makeLoopStreamFetch = () => async () => {
        let count = 0;
        return {
            ok: true,
            status: 200,
            body: {
                getReader() {
                    return {
                        async read() {
                            if (count >= 140) return { done: true, value: undefined };
                            count += 1;
                            const line = JSON.stringify({ message: { content: unit }, done: false }) + '\n';
                            return { done: false, value: new TextEncoder().encode(line) };
                        },
                        async cancel() {
                            readerCancelled = true;
                        },
                        releaseLock() {},
                    };
                },
            },
        };
    };

    const { res, chunks } = createMockSseRes();
    await streamChat(res, null, {
        systemPrompt: 'sys',
        userMessage: 'hi',
        config: { provider: 'ollama', model: 'gemma4:e2b', apiUrl: 'http://127.0.0.1:11434' },
        fetchImpl: makeLoopStreamFetch(),
        heartbeatMs: 0,
    });

    assert.equal(readerCancelled, true, 'watchdog must cancel upstream reader immediately');
    const joined = chunks.join('');
    assert.match(joined, /event: error/);
    assert.match(joined, /INFERENCE_WATCHDOG_STOP/);
    assert.match(joined, /"reason":"loop"/);

    // Watchdog disabled completes normally
    readerCancelled = false;
    const { res: res2, chunks: chunks2 } = createMockSseRes();
    await streamChat(res2, null, {
        systemPrompt: 'sys',
        userMessage: 'hi',
        config: { provider: 'ollama', model: 'gemma4:e2b', apiUrl: 'http://127.0.0.1:11434' },
        fetchImpl: makeLoopStreamFetch(),
        heartbeatMs: 0,
        watchdog: false,
    });
    assert.equal(readerCancelled, false);
    assert.match(chunks2.join(''), /event: done/);
});

test('Audit-Fix regressions (BUG-01..04, SEC-01, BUG-06): TDZ sync throw, maxWaiting:0, upstream abort, nested loc, frozen sets, and input clamping', async () => {
    // BUG-01: synchronous spawnImpl throw resolves cleanly instead of TDZ ReferenceError
    const syncThrowProbe = await readAntigravityUsageLimits({
        spawnImpl: () => {
            throw new Error('sync spawn failure');
        },
    });
    assert.equal(syncThrowProbe.ok, false);
    assert.equal(syncThrowProbe.reason, 'probe_failed');
    assert.match(syncThrowProbe.message, /sync spawn failure/);

    // BUG-02 & BUG-06: maxWaiting:0 admits idle slot and rejects 2nd concurrent task; NaN priority falls back safely
    const zeroWaitQueue = new PriorityQueue(1, { maxWaiting: 0, maxWaitMs: 5_000 });
    let releaseIdle;
    const idleHold = new Promise((r) => {
        releaseIdle = r;
    });
    const first = zeroWaitQueue.enqueue(async () => {
        await idleHold;
        return 'ok';
    }, Number.NaN);
    await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(
        () => zeroWaitQueue.enqueue(async () => 'busy', PRIORITY.CRITICAL),
        (err) => err?.code === 'QUEUE_FULL'
    );
    releaseIdle();
    assert.equal(await first, 'ok');

    // BUG-03: streamOllamaChat aborts the upstream fetch AbortSignal on watchdog stop
    let upstreamSignal = null;
    const unit = 'Repeating the exact same answer chunk endlessly without ever stopping.  ';
    const { res, chunks } = createMockSseRes();
    await streamChat(res, null, {
        systemPrompt: 'sys',
        userMessage: 'hi',
        config: { provider: 'ollama', model: 'gemma4:e2b', apiUrl: 'http://127.0.0.1:11434' },
        heartbeatMs: 0,
        fetchImpl: async (_url, init) => {
            upstreamSignal = init.signal;
            let count = 0;
            return {
                ok: true,
                status: 200,
                body: {
                    getReader() {
                        return {
                            async read() {
                                if (count >= 140) return { done: true, value: undefined };
                                count += 1;
                                return {
                                    done: false,
                                    value: new TextEncoder().encode(
                                        JSON.stringify({ message: { content: unit }, done: false }) + '\n'
                                    ),
                                };
                            },
                            async cancel() {},
                            releaseLock() {},
                        };
                    },
                },
            };
        },
    });
    assert.ok(upstreamSignal);
    assert.equal(upstreamSignal.aborted, true, 'upstream fetch signal must be aborted on watchdog stop');
    assert.match(chunks.join(''), /INFERENCE_WATCHDOG_STOP/);

    // BUG-04: nested Pydantic loc must NOT strip unrelated top-level optional fields
    const nestedErr = { detail: [{ loc: ['body', 'messages', 0, 'text'], msg: 'invalid nested text' }] };
    const topBody = {
        model: 'gemma4:e2b',
        messages: [{ role: 'user', content: 'hi' }],
        text: { format: { type: 'text' } },
    };
    assert.equal(recoverRejectedOptionalField(nestedErr, topBody), null);
    assert.deepEqual(
        recoverRejectedOptionalField({ detail: [{ loc: ['body', 'text'] }] }, topBody)?.field,
        'text'
    );

    // SEC-01: exported allowlist/denylist Sets are genuinely immutable at runtime
    assert.throws(() => OPTIONAL_INFERENCE_FIELDS.add('model'), TypeError);
    assert.throws(() => OPTIONAL_INFERENCE_FIELDS.delete('response_format'), TypeError);
    assert.throws(() => OPTIONAL_INFERENCE_FIELDS.clear(), TypeError);
    assert.equal(OPTIONAL_INFERENCE_FIELDS.has('model'), false);
    assert.throws(() => AGY_STRIPPED_ENV_KEYS.add('PATH'), TypeError);

    // BUG-06: non-positive watchdog thresholds clamp safely to defaults instead of producing bogus loop positives
    assert.equal(
        endsInLoop('hello world '.repeat(20), { probeChars: 0, minUnit: 0, minRepeats: 0, minSpan: 0 }),
        false
    );
});
