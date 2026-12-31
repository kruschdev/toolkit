import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseAIJson } from './json-parse.js';
import {
    fetchApiJson,
    useApiQuery,
    useSSEStream,
    getReactRuntime,
    setReactRuntime
} from './react.js';
import {
    applyWaste,
    calcDualPricing,
    confidenceEnvelope
} from './calculator.js';
import { startSpan, endSpan } from './tracing.js';

/**
 * Minimal synchronous headless React hook harness for testing useApiQuery and useSSEStream.
 */
function createHookHarness() {
    const states = [];
    const refs = [];
    const callbacks = [];
    const effects = [];
    let stateIdx = 0;
    let refIdx = 0;
    let cbIdx = 0;
    let effectIdx = 0;
    let currentHookResult = null;
    let activeRenderFn = null;

    const runtime = {
        useState(initial) {
            const idx = stateIdx++;
            if (!(idx in states)) {
                states[idx] = typeof initial === 'function' ? initial() : initial;
            }
            const setState = (next) => {
                states[idx] = typeof next === 'function' ? next(states[idx]) : next;
            };
            return [states[idx], setState];
        },
        useRef(initial) {
            const idx = refIdx++;
            if (!(idx in refs)) {
                refs[idx] = { current: initial };
            }
            return refs[idx];
        },
        useCallback(fn) {
            const idx = cbIdx++;
            callbacks[idx] = fn;
            return callbacks[idx];
        },
        useEffect(fn, deps) {
            const idx = effectIdx++;
            const prev = effects[idx];
            const changed = !prev || !deps || !prev.deps ||
                deps.length !== prev.deps.length ||
                deps.some((d, i) => !Object.is(d, prev.deps[i]));
            effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: changed };
        }
    };

    function render(renderFn) {
        activeRenderFn = renderFn;
        stateIdx = 0;
        refIdx = 0;
        cbIdx = 0;
        effectIdx = 0;
        currentHookResult = renderFn();
        return currentHookResult;
    }

    function flushEffects() {
        for (const eff of effects) {
            if (eff && eff.pending) {
                eff.pending = false;
                if (typeof eff.cleanup === 'function') {
                    eff.cleanup();
                }
                eff.cleanup = eff.fn();
            }
        }
    }

    function rerender() {
        return render(activeRenderFn);
    }

    function unmount() {
        for (const eff of effects) {
            if (eff && typeof eff.cleanup === 'function') {
                eff.cleanup();
                eff.cleanup = undefined;
            }
        }
    }

    return { runtime, render, rerender, flushEffects, unmount };
}

async function flushMicrotasks(ticks = 6) {
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
}

// ============================================================================
// json-parse.js
// ============================================================================

test('parseAIJson parses valid JSON with <think> and code fences verbatim before stripping', () => {
    const withThink = '{"notes":"<think>x</think>"}';
    assert.deepEqual(parseAIJson(withThink), { notes: '<think>x</think>' });

    const withFence = '{"code":"```js\\nexample\\n```"}';
    assert.deepEqual(parseAIJson(withFence), { code: '```js\nexample\n```' });

    const withBoth = '  {"a":"<think>keep</think>","b":"```json\\n{\\"k\\":1}\\n```"}  ';
    assert.deepEqual(parseAIJson(withBoth), {
        a: '<think>keep</think>',
        b: '```json\n{"k":1}\n```'
    });
});

test('parseAIJson still strips outer <think> block and markdown fences for wrapped JSON', () => {
    const wrapped = '<think>planning</think>\n```json\n{"ok":true}\n```';
    assert.deepEqual(parseAIJson(wrapped), { ok: true });

    const innerThinkFenced = '```json\n{"notes":"<think>x</think>"}\n```';
    assert.deepEqual(parseAIJson(innerThinkFenced), { notes: '<think>x</think>' });

    const outerAndInnerThink = '<think>planning {"draft":1}</think>\n```json\n{"notes":"<think>keep</think>"}\n```';
    assert.deepEqual(parseAIJson(outerAndInnerThink), { notes: '<think>keep</think>' });

    const fencedWithInnerFence = '```json\n{"code":"```js\\nexample\\n```"}\n```';
    assert.deepEqual(parseAIJson(fencedWithInnerFence), { code: '```js\nexample\n```' });
});

test('parseAIJson allowPartial extracts first balanced JSON object or array in source order', () => {
    assert.deepEqual(
        parseAIJson('first {"x":1} next {"y":2}', { allowPartial: true }),
        { x: 1 }
    );

    assert.deepEqual(
        parseAIJson('prefix {"notes":"<think>x</think>"} suffix', { allowPartial: true }),
        { notes: '<think>x</think>' }
    );

    assert.deepEqual(
        parseAIJson('prefix <think>ignore {"bad":1}</think> {"notes":"<think>keep</think>"} suffix', { allowPartial: true }),
        { notes: '<think>keep</think>' }
    );

    assert.deepEqual(
        parseAIJson('prefix {"a":"}not end","b":"escaped \\" } quote"} tail {"c":3}', { allowPartial: true }),
        { a: '}not end', b: 'escaped " } quote' }
    );

    assert.deepEqual(
        parseAIJson('items [1,{"k":"]"}] trailing [2]', { allowPartial: true }),
        [1, { k: ']' }]
    );

    assert.deepEqual(
        parseAIJson('bad {nope} ok {"valid":true}', { allowPartial: true }),
        { valid: true }
    );
});

test('R03 parseAIJson protects internal <think> tags, strips external <think> before fenced answers, and avoids U+0130 offset shift', () => {
    // 1. Trailing outer <think>done</think> must not stretch back into a JSON string containing "<think>first</think>"
    assert.deepEqual(
        parseAIJson('{"notes":"<think>first</think>"} <think>done</think>'),
        { notes: '<think>first</think>' }
    );
    assert.deepEqual(
        parseAIJson('```json\n{"notes":"<think>first</think>"}\n```\n<think>done</think>'),
        { notes: '<think>first</think>' }
    );
    assert.deepEqual(
        parseAIJson('Notes:\n{"notes":"<think>first</think>"}\n<think>done</think>'),
        { notes: '<think>first</think>' }
    );

    // 2. allowPartial: false with <think>{"draft":1}</think> before markdown-fenced [1,2] returns [1,2]
    assert.deepEqual(
        parseAIJson('<think>{"draft":1}</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis:\n<think>{"draft":1}</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis:\n<THINK>{"draft":1}</THINK>\n```json\n{"notes":"<think>keep</think>"}\n```', { allowPartial: false }),
        { notes: '<think>keep</think>' }
    );

    // 3. Fallback never globally strips <think> from JSON string literals
    assert.throws(
        () => parseAIJson('{"notes":"<think>keep</think>"} trailing {"other":1}', { allowPartial: false }),
        /could not extract valid JSON/
    );
    assert.deepEqual(
        parseAIJson('prefix {bad} {"notes":"<think>keep</think>"}', { allowPartial: true }),
        { notes: '<think>keep</think>' }
    );

    // 4. U+0130 (İ) length expansion on .toLowerCase() must not shift UTF-16 <think> offsets
    assert.deepEqual(
        parseAIJson('\u0130\u0130\u0130 <think>{"draft":1}</think> {"ok":true}', { allowPartial: true }),
        { ok: true }
    );
    assert.deepEqual(
        parseAIJson('<think>\u0130\u0130{"draft":1}</think> {"ok":true}', { allowPartial: true }),
        { ok: true }
    );
    assert.deepEqual(
        parseAIJson('\u0130\u0130 <THINK>{"draft":1}</THINK>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
});

test('R04 parseAIJson preserves embedded backticks with trailing nested <think> and skips quoted </think> inside <think> blocks', () => {
    // Astra P0-02: Trailing wrapper stripping must not corrupt embedded markdown backticks inside JSON strings
    assert.deepEqual(
        parseAIJson('{"code":"```"} <think>{"x":{},"tag":"<think>"}</think>'),
        { code: '```' }
    );
    assert.deepEqual(
        parseAIJson('{"code":"```js example```"} <think>{"x":{},"tag":"<think>"}</think>'),
        { code: '```js example```' }
    );
    assert.deepEqual(
        parseAIJson('```json\n{"code":"```js example```"}\n```\n<think>{"x":{},"tag":"<think>"}</think>'),
        { code: '```js example```' }
    );

    // Astra P1-01: Closing-tag detection must skip balanced JSON literals / quoted strings containing </think>
    assert.deepEqual(
        parseAIJson('Analysis: <think>[{"tag":"</think>"},{"draft":1}]</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis: <think>{"tag":"</think>","draft":{"draft":1}}</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis: <think>{"tag":"</think>","draft":[{"draft":1}]}</think>\n```json\n{"final":true}\n```', { allowPartial: false }),
        { final: true }
    );
    assert.deepEqual(
        parseAIJson('<think>[{"tag":"</think>"},{"draft":1}]</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis: <think>note "</think>" done</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );

    // Leading/trailing wrapper interaction when both JSON string and trailing <think> contain tags
    assert.deepEqual(
        parseAIJson('{"notes":"<think>keep</think>"} <think>{"tag":"</think>"}</think>'),
        { notes: '<think>keep</think>' }
    );
    assert.deepEqual(
        parseAIJson('<think>{"draft":1,"tag":"</think>"}</think> {"notes":"<think>keep</think>"} <think>{"tag":"</think>"}</think>'),
        { notes: '<think>keep</think>' }
    );
    assert.deepEqual(
        parseAIJson('prefix\n```json\n{"code":"```"}\n```\nsuffix', { allowPartial: false }),
        { code: '```' }
    );
});

test('R05 parseAIJson ignores prose double-quotes inside <think> and preserves embedded backticks in split-fence JSON', () => {
    // Astra P1-01 + Carbon P1: Prose double-quote inside <think> must not swallow real </think>
    assert.deepEqual(
        parseAIJson('<think>12" screen {"tag":"</think>","draft":{"draft":1}}</think>\n```json\n[1,2]\n```', { allowPartial: false }),
        [1, 2]
    );
    assert.deepEqual(
        parseAIJson('Analysis: <think>say "hi</think> ```json {"a": "1"} ``` <think>{"wrong":true}</think>', { allowPartial: false }),
        { a: '1' }
    );
    assert.deepEqual(
        parseAIJson('<think>{"draft":1} say "hi</think> {"a": "1"} <think>done</think>', { allowPartial: false }),
        { a: '1' }
    );
    assert.deepEqual(
        parseAIJson('Analysis: <think>{"draft":1} say "hi</think> ```json {"a": "1"} ``` <think>{"wrong":true}</think>', { allowPartial: true }),
        { a: '1' }
    );
    assert.deepEqual(
        parseAIJson('<think>{"draft":1} say "hi</think> {"a": "x", "b": "</think>"}', { allowPartial: true }),
        { a: 'x', b: '</think>' }
    );

    // Astra P0-02: Split-fence JSON keeps embedded markdown backticks verbatim
    assert.deepEqual(
        parseAIJson('```json\n{"code":"```js hi```",\n```\n```json\n"ok":true}\n```'),
        { code: '```js hi```', ok: true }
    );
    // Split-fence with escaped quotes and leading horizontal space before value string
    assert.deepEqual(
        parseAIJson('```json\n{"code": "```js console.log(\\"hi\\")```",\n```\n```json\n"ok": true}\n```'),
        { code: '```js console.log("hi")```', ok: true }
    );
    // Inch-mark prose before fenced JSON still strips external fences cleanly
    assert.deepEqual(
        parseAIJson('12" screen ```json {"a":1} ``` '),
        { a: 1 }
    );
});

test('R06 parseAIJson preserves reopened inline-fence JSON strings and skips exact quoted "</think>" literals when another closing tag follows', () => {
    // Astra P0: Reopened inline fence must check accumulated `out` so ":" (not "n" from "json") determines string start
    const splitInlineFence = '```json\n{"code":\n```\n```json "```js hi```"}\n```';
    assert.deepEqual(parseAIJson(splitInlineFence, { allowPartial: false }), { code: '```js hi```' });
    assert.deepEqual(parseAIJson(splitInlineFence, { allowPartial: true }), { code: '```js hi```' });

    // Astra P1: Exact quoted literal "</think>" inside <think> must not terminate early when another </think> occurs later
    const quotedCloseThink = '<think>Use the literal "</think>" for closing. {"draft":1}</think>\n[1,2]';
    assert.deepEqual(parseAIJson(quotedCloseThink, { allowPartial: false }), [1, 2]);
    assert.deepEqual(parseAIJson(quotedCloseThink, { allowPartial: true }), [1, 2]);

    // R07 Astra P1: Quoted "</think>" fallback must ignore closing tags inside subsequent JSON strings
    const trailingJsonCloseThink = '<think>{"draft":1} say "hi"</think>"Final answer" {"a":"x","b":"</think>"}';
    assert.deepEqual(parseAIJson(trailingJsonCloseThink, { allowPartial: false }), { a: 'x', b: '</think>' });
    assert.deepEqual(parseAIJson(trailingJsonCloseThink, { allowPartial: true }), { a: 'x', b: '</think>' });

    // R08 Carbon P1: Multi-quoted "</think>" fallback must select the last non-JSON candidate
    const multiQuotedCloseThink = '<think>Use "</think>" to close. {"draft":1} say "hi"</think>"Final" {"a":1}';
    assert.deepEqual(parseAIJson(multiQuotedCloseThink, { allowPartial: false }), { a: 1 });
    assert.deepEqual(parseAIJson(multiQuotedCloseThink, { allowPartial: true }), { a: 1 });

    const multiQuotedTrailingJson = '<think>Use "</think>" to close. {"draft":1} say "hi"</think>"Final answer" {"a":"x","b":"</think>"}';
    assert.deepEqual(parseAIJson(multiQuotedTrailingJson, { allowPartial: false }), { a: 'x', b: '</think>' });
    assert.deepEqual(parseAIJson(multiQuotedTrailingJson, { allowPartial: true }), { a: 'x', b: '</think>' });
});

// ============================================================================
// react.js
// ============================================================================

test('fetchApiJson JSON-serializes array bodies and sets Content-Type', async () => {
    let capturedInit = null;
    const mockFetch = async (_url, init) => {
        capturedInit = init;
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, data: { received: true } })
        };
    };

    const result = await fetchApiJson('https://example.test/items', {
        method: 'POST',
        body: [{ id: 1 }],
        fetchImpl: mockFetch
    });

    assert.deepEqual(result, { received: true });
    assert.equal(capturedInit.body, '[{"id":1}]');
    assert.equal(capturedInit.headers['Content-Type'], 'application/json');
});

test('fetchApiJson preserves caller Content-Type for array bodies', async () => {
    let capturedInit = null;
    const mockFetch = async (_url, init) => {
        capturedInit = init;
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ saved: 1 })
        };
    };

    await fetchApiJson('https://example.test/items', {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.custom+json' },
        body: [{ id: 2 }],
        fetchImpl: mockFetch
    });

    assert.equal(capturedInit.body, '[{"id":2}]');
    assert.equal(capturedInit.headers['content-type'], 'application/vnd.custom+json');
    assert.equal(capturedInit.headers['Content-Type'], undefined);
});

test('useApiQuery composes caller signal and settles loading false on independent abort', async () => {
    const prevRuntime = getReactRuntime();
    const harness = createHookHarness();
    setReactRuntime(harness.runtime);

    try {
        const callerController = new AbortController();
        let passedSignal = null;
        const mockFetch = (_url, init) => {
            passedSignal = init.signal;
            return new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    reject(err);
                }, { once: true });
            });
        };

        let state = harness.render(() =>
            useApiQuery('https://example.test/data', {
                fetchImpl: mockFetch,
                requestOptions: { signal: callerController.signal }
            })
        );
        harness.flushEffects();
        assert.ok(passedSignal, 'fetch should receive composed AbortSignal');
        assert.equal(passedSignal.aborted, false);

        state = harness.rerender();
        assert.equal(state.loading, true);

        callerController.abort();
        await flushMicrotasks();

        assert.equal(passedSignal.aborted, true);
        state = harness.rerender();
        assert.equal(state.loading, false);
        assert.equal(state.error, null);

        harness.unmount();
    } finally {
        setReactRuntime(prevRuntime);
    }
});

test('useApiQuery settles loading false when caller signal is already aborted', async () => {
    const prevRuntime = getReactRuntime();
    const harness = createHookHarness();
    setReactRuntime(harness.runtime);

    try {
        const callerController = new AbortController();
        callerController.abort();
        let called = false;
        const mockFetch = async () => {
            called = true;
            return { ok: true, status: 200, text: async () => '{}' };
        };

        harness.render(() =>
            useApiQuery('https://example.test/preaborted', {
                fetchImpl: mockFetch,
                requestOptions: { signal: callerController.signal }
            })
        );
        harness.flushEffects();
        await flushMicrotasks();

        const state = harness.rerender();
        assert.equal(called, false);
        assert.equal(state.loading, false);
        assert.equal(state.error, null);

        harness.unmount();
    } finally {
        setReactRuntime(prevRuntime);
    }
});

test('useApiQuery settles loading false when fetchImpl rejects with AbortError', async () => {
    const prevRuntime = getReactRuntime();
    const harness = createHookHarness();
    setReactRuntime(harness.runtime);

    try {
        const mockFetch = async () => {
            const err = new Error('external abort');
            err.name = 'AbortError';
            throw err;
        };

        harness.render(() =>
            useApiQuery('https://example.test/ext-abort', { fetchImpl: mockFetch })
        );
        harness.flushEffects();
        await flushMicrotasks();

        const state = harness.rerender();
        assert.equal(state.loading, false);
        assert.equal(state.error, null);

        harness.unmount();
    } finally {
        setReactRuntime(prevRuntime);
    }
});

test('useSSEStream preserves raw scalar token text and structured delta objects', async () => {
    const prevRuntime = getReactRuntime();
    const harness = createHookHarness();
    setReactRuntime(harness.runtime);

    try {
        const encoder = new TextEncoder();
        const payload = [
            'event: token\ndata: 42\n\n',
            'event: token\ndata: 0\n\n',
            'event: token\ndata: 42.0\n\n',
            'event: token\ndata: true\n\n',
            'event: token\ndata: false\n\n',
            'event: token\ndata: null\n\n',
            'event: token\ndata: {"delta":"!"}\n\n',
            'event: token\ndata: {"token":"?"}\n\n',
            'event: message\ndata: {"delta":"ok"}\n\n',
            'data: [DONE]\n\n'
        ].join('');

        const mockFetch = async () => ({
            ok: true,
            status: 200,
            body: {
                getReader() {
                    let sent = false;
                    return {
                        async read() {
                            if (!sent) {
                                sent = true;
                                return { value: encoder.encode(payload), done: false };
                            }
                            return { value: undefined, done: true };
                        },
                        cancel() {
                            return Promise.resolve();
                        },
                        releaseLock() {}
                    };
                }
            }
        });

        let state = harness.render(() =>
            useSSEStream('https://example.test/stream', { fetchImpl: mockFetch })
        );
        await state.start({ prompt: 'hi' });
        state = harness.rerender();

        assert.equal(state.status, 'done');
        assert.equal(state.text, '42042.0truefalsenull!?ok');
        assert.equal(state.events[0].data, 42);
        assert.equal(state.events[state.events.length - 1].event, 'done');

        harness.unmount();
    } finally {
        setReactRuntime(prevRuntime);
    }
});

test('useSSEStream breaks both loops on terminal done, cancels reader, and settles start immediately', async () => {
    const prevRuntime = getReactRuntime();
    const harness = createHookHarness();
    setReactRuntime(harness.runtime);

    try {
        const encoder = new TextEncoder();
        const chunk = [
            'event: token\ndata: hi\n\n',
            'event: done\ndata: {"ok":true}\n\n',
            'event: token\ndata: SHOULD_NOT_APPEAR\n\n'
        ].join('');

        let readCount = 0;
        let cancelCount = 0;

        const mockFetch = async () => ({
            ok: true,
            status: 200,
            body: {
                getReader() {
                    return {
                        read() {
                            readCount += 1;
                            if (readCount === 1) {
                                return Promise.resolve({ value: encoder.encode(chunk), done: false });
                            }
                            // Would hang forever if reader loop does not break on done
                            return new Promise(() => {});
                        },
                        cancel() {
                            cancelCount += 1;
                            return Promise.resolve();
                        },
                        releaseLock() {}
                    };
                }
            }
        });

        let state = harness.render(() =>
            useSSEStream('https://example.test/sse', { fetchImpl: mockFetch })
        );

        await Promise.race([
            state.start({ q: 'test' }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('start() did not settle')), 500))
        ]);

        state = harness.rerender();
        assert.equal(readCount, 1);
        assert.equal(cancelCount, 1);
        assert.equal(state.status, 'done');
        assert.equal(state.text, 'hi');
        assert.equal(state.events.length, 2);
        assert.equal(state.events[1].event, 'done');

        harness.unmount();
    } finally {
        setReactRuntime(prevRuntime);
    }
});

// ============================================================================
// calculator.js
// ============================================================================

test('applyWaste uses scaled decimal arithmetic without float overshoot', () => {
    assert.equal(applyWaste(100, 10), 110);
    assert.equal(applyWaste(100, 14), 114);
    assert.equal(applyWaste(10, 10), 11);
    assert.equal(applyWaste(100, 12.5), 113);
    assert.equal(applyWaste(2.5, 20), 3);
    assert.equal(applyWaste(100, 0), 100);
    assert.equal(applyWaste(0, 10), 0);
    assert.equal(applyWaste(100, 0.14), 101);
    assert.ok(Number.isNaN(applyWaste(NaN, 10)));
});

test('calcDualPricing computes gross marginPct and preserves markupPct', () => {
    assert.deepEqual(calcDualPricing(100, 25), {
        contractorCost: 100,
        customerPrice: 125,
        markupPct: 25,
        profit: 25,
        marginPct: 20
    });

    assert.deepEqual(calcDualPricing(0, 25), {
        contractorCost: 0,
        customerPrice: 0,
        markupPct: 25,
        profit: 0,
        marginPct: 0
    });

    assert.equal(calcDualPricing(100, 50).marginPct, 33.33);
    assert.equal(calcDualPricing(100, 50).markupPct, 50);
});

test('confidenceEnvelope supports { low, mid, high } ranges and preserves confidence: 0', () => {
    const ranged = confidenceEnvelope((x) => x.n * 2, {
        n: { low: 1, mid: 2, high: 3 }
    });
    assert.equal(ranged.low, 2);
    assert.equal(ranged.mid, 4);
    assert.equal(ranged.best, 4);
    assert.equal(ranged.high, 6);
    assert.equal(ranged.confidence, 100);

    const zeroConf = confidenceEnvelope((x) => x.n, {
        n: { value: 100, confidence: 0 }
    });
    assert.equal(zeroConf.confidence, 0);
    assert.equal(zeroConf.low, 80);
    assert.equal(zeroConf.mid, 100);
    assert.equal(zeroConf.best, 100);
    assert.equal(zeroConf.high, 120);

    const defaultConf = confidenceEnvelope((x) => x.n, {
        n: { value: 100 }
    });
    assert.equal(defaultConf.confidence, 50);
    assert.equal(defaultConf.low, 90);
    assert.ok(Math.abs(defaultConf.high - 110) < 1e-9);

    const mixed = confidenceEnvelope((x) => x.a + x.b + x.c, {
        a: { low: 1, mid: 2, high: 3 },
        b: { value: 10, confidence: 1 },
        c: 5
    });
    assert.equal(mixed.low, 16);
    assert.equal(mixed.mid, 17);
    assert.equal(mixed.best, 17);
    assert.equal(mixed.high, 18);
    assert.equal(mixed.confidence, 100);
});

// ============================================================================
// tracing.js
// ============================================================================

test('endSpan returns the written otlpLine after appending JSONL', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-tracing-1b-'));
    const traceFile = path.join(tmpDir, 'traces.jsonl');
    const prevPath = process.env.HALO_TRACES_PATH;
    process.env.HALO_TRACES_PATH = traceFile;

    try {
        const span = startSpan('function', 'unit_test');
        const okLine = endSpan(span, { 'custom.flag': true });
        assert.ok(okLine && typeof okLine === 'object');
        assert.equal(okLine.trace_id, span.trace_id);
        assert.equal(okLine.span_id, span.span_id);
        assert.equal(okLine.status.code, 'STATUS_CODE_OK');
        assert.equal(okLine.attributes['custom.flag'], true);

        const errSpan = startSpan('generation', 'failing_call', span);
        const errLine = endSpan(errSpan, { 'custom.step': 2 }, new Error('boom'));
        assert.equal(errLine.parent_span_id, span.span_id);
        assert.equal(errLine.status.code, 'STATUS_CODE_ERROR');
        assert.equal(errLine.status.message, 'boom');

        const lines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(lines.length, 2);
        assert.deepEqual(lines[0], okLine);
        assert.deepEqual(lines[1], errLine);
    } finally {
        if (prevPath === undefined) {
            delete process.env.HALO_TRACES_PATH;
        } else {
            process.env.HALO_TRACES_PATH = prevPath;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
