import test from 'node:test';
import assert from 'node:assert/strict';

import {
    chat,
    chatJson,
    createThreeChairCascadeRouter,
} from './llm.js';
import { PriorityQueue } from './llm-queue.js';
import {
    embed,
    chunkTextForEmbedding,
    clearToolkitEmbeddingCache,
} from './embeddings.js';
import {
    decide,
    toSystemOneImageDataUrl,
    classifyArchitecturalSheet,
    classifyJobsitePhoto,
    classifyBlueprintCrop,
    calibrateChoiceLogprobs,
    createSystem1Decider,
} from './decide.js';
import {
    createTierCircuitBreaker,
    selectCascadeTier,
    executeWithCascadeFallback,
} from './cascade.js';
import { endsInLoop } from './inference-guard.js';
import { HydraDbClient } from './hydradb.js';

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: { get: () => null },
        text: async () => JSON.stringify(body),
        json: async () => body,
    };
}

// ── 1. llm.js ─────────────────────────────────────────────────────────────────

test('llm.js: three-chair router isolates Gemini apiUrl, forwards messages, runs verifyResult, and never leaks Gemini apiKey to Ollama', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        calls.push({ url, headers: init.headers || {}, body });
        if (String(url).includes('generativelanguage.googleapis.com')) {
            return makeJsonResponse({
                candidates: [{
                    content: { parts: [{ text: 'frontier-ok' }] },
                    finishReason: 'STOP',
                }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
            });
        }
        return makeJsonResponse({
            choices: [{ message: { content: 'ollama-bad' } }],
            usage: { prompt_tokens: 5, completion_tokens: 3 },
        });
    };

    const tiers = [
        {
            id: 'L1_LOCAL',
            rank: 1,
            provider: 'ollama',
            defaultModel: 'gemma4:e2b',
            endpointUrl: 'http://127.0.0.1:11434',
            maxContextTokens: 16384,
            supportsTools: true,
            maxComplexity: 0.5,
            capabilities: ['chat', 'tools'],
        },
        {
            id: 'L3_GEMINI',
            rank: 2,
            provider: 'gemini',
            defaultModel: 'gemini-4-argon',
            endpointUrl: 'https://generativelanguage.googleapis.com',
            maxContextTokens: 1000000,
            supportsTools: true,
            isFrontier: true,
            maxComplexity: 1.0,
            capabilities: ['chat', 'tools'],
        },
    ];

    const verifyCalls = [];
    const messages = [
        { role: 'system', content: 'sys-msg' },
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'prior-answer' },
        { role: 'user', content: 'follow-up' },
    ];

    const router = createThreeChairCascadeRouter({
        tiers,
        breaker: createTierCircuitBreaker({ failureThreshold: 3 }),
        allowFrontier: true,
    });

    const out = await router.routeAndExecute(
        'sys',
        'ignored',
        {
            apiUrl: 'http://127.0.0.1:19999/v1/chat/completions',
            apiKey: 'secret-gemini-key',
            messages,
        },
        {
            complexityScore: 0.1,
            fetchImpl: mockFetch,
            verifyResult: (res, ctx) => {
                verifyCalls.push({ tierId: ctx.tier.id, text: res.text });
                if (ctx.tier.provider === 'ollama') {
                    return { ok: false, reason: 'reject-local' };
                }
                return { ok: true };
            },
        }
    );

    assert.equal(calls.length, 2);
    // Ollama must NOT receive Gemini apiKey
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.deepEqual(calls[0].body.messages, messages);

    // Gemini must NOT reuse config.apiUrl (127.0.0.1:19999); must call Google endpoint with /v1beta
    assert.match(calls[1].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-4-argon:generateContent/);
    assert.doesNotMatch(calls[1].url, /19999/);
    assert.ok(Array.isArray(calls[1].body.contents) && calls[1].body.contents.length === 3);

    // Gemini must flow through verifyResult AND routing metadata
    assert.equal(verifyCalls.length, 2);
    assert.equal(verifyCalls[1].tierId, 'L3_GEMINI');
    assert.equal(out.routedTierId, 'L3_GEMINI');
    assert.equal(out.routedModel, 'gemini-4-argon');
    assert.equal(out.text, 'frontier-ok');
});

test('llm.js: three-chair router treats sync and async verifyResult returning boolean false as rejection', async () => {
    for (const label of ['sync', 'async']) {
        const calls = [];
        const mockFetch = async (url) => {
            calls.push(String(url));
            if (String(url).includes('generativelanguage.googleapis.com')) {
                return makeJsonResponse({
                    candidates: [{
                        content: { parts: [{ text: 'frontier-ok' }] },
                        finishReason: 'STOP',
                    }],
                    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
                });
            }
            return makeJsonResponse({
                choices: [{ message: { content: 'ollama-bad' } }],
                usage: { prompt_tokens: 5, completion_tokens: 3 },
            });
        };
        const tiers = [
            {
                id: 'L1_LOCAL',
                rank: 1,
                provider: 'ollama',
                defaultModel: 'gemma4:e2b',
                endpointUrl: 'http://127.0.0.1:11434',
                maxContextTokens: 16384,
                supportsTools: true,
                maxComplexity: 0.5,
                capabilities: ['chat', 'tools'],
            },
            {
                id: 'L3_GEMINI',
                rank: 2,
                provider: 'gemini',
                defaultModel: 'gemini-4-argon',
                endpointUrl: 'https://generativelanguage.googleapis.com',
                maxContextTokens: 1000000,
                supportsTools: true,
                isFrontier: true,
                maxComplexity: 1.0,
                capabilities: ['chat', 'tools'],
            },
        ];
        const router = createThreeChairCascadeRouter({
            tiers,
            breaker: createTierCircuitBreaker({ failureThreshold: 3 }),
            allowFrontier: true,
        });
        const verifyResult = label === 'sync'
            ? (res, ctx) => ctx.tier.provider !== 'ollama'
            : async (res, ctx) => ctx.tier.provider !== 'ollama';
        const out = await router.routeAndExecute(
            'sys',
            'hello',
            { apiKey: 'secret-gemini-key' },
            { complexityScore: 0.1, fetchImpl: mockFetch, verifyResult }
        );
        assert.equal(calls.length, 2, `${label} verifyResult returning false must trigger fallback`);
        assert.equal(out.routedTierId, 'L3_GEMINI', `${label} verifyResult fallback tier`);
        assert.equal(out.text, 'frontier-ok', `${label} verifyResult fallback text`);
    }
});

test('llm.js: three-chair router estimates context tokens across full messages history and tools definitions', async () => {
    let calledTier = null;
    const hugeToolDesc = 'T'.repeat(8000);
    const tiers = [
        {
            id: 'SMALL_CTX',
            rank: 1,
            provider: 'ollama',
            defaultModel: 'gemma4:e2b',
            endpointUrl: 'http://127.0.0.1:11434',
            maxContextTokens: 1000,
            supportsTools: true,
            maxComplexity: 1.0,
            capabilities: ['chat', 'tools'],
        },
        {
            id: 'LARGE_CTX',
            rank: 2,
            provider: 'ollama',
            defaultModel: 'qwen3-coder-30b-moe:latest',
            endpointUrl: 'http://127.0.0.1:11435',
            maxContextTokens: 32768,
            supportsTools: true,
            maxComplexity: 1.0,
            capabilities: ['chat', 'tools'],
        },
    ];

    const router = createThreeChairCascadeRouter({
        tiers,
        breaker: createTierCircuitBreaker(),
    });

    const out = await router.routeAndExecute(
        'sys',
        'short',
        {},
        {
            complexityScore: 0.1,
            messages: [
                { role: 'user', content: 'hi' },
                { role: 'assistant', content: 'A'.repeat(4000) },
            ],
            tools: [{ type: 'function', function: { name: 'big_tool', description: hugeToolDesc } }],
            fetchImpl: async (url) => {
                calledTier = url;
                return makeJsonResponse({ choices: [{ message: { content: 'ok' } }] });
            },
        }
    );

    assert.equal(out.routedTierId, 'LARGE_CTX');
    assert.match(calledTier, /11435/);
});

test('llm.js: refuses dispatching classification-only vllm-d3 models on generative chat paths', async () => {
    let fetchCalled = false;
    await assert.rejects(
        () => chat('sys', 'hi', {
            provider: 'ollama',
            model: '  VLLM-D3:Q4_K_M  ',
            apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
        }, {
            bypassCascade: true,
            fetchImpl: async () => {
                fetchCalled = true;
                return makeJsonResponse({ choices: [{ message: { content: 'nope' } }] });
            },
        }),
        /classification-only/i
    );
    assert.equal(fetchCalled, false);

    // Also falls back cleanly in three-chair router
    const router = createThreeChairCascadeRouter({
        tiers: [
            {
                id: 'BAD_D3',
                rank: 1,
                provider: 'ollama',
                defaultModel: 'VLLM-D3:q4_k_m',
                endpointUrl: 'http://127.0.0.1:11434',
                maxContextTokens: 16384,
                supportsTools: false,
                maxComplexity: 1.0,
                capabilities: ['chat'],
            },
            {
                id: 'GOOD_GEN',
                rank: 2,
                provider: 'ollama',
                defaultModel: 'gemma4:e2b',
                endpointUrl: 'http://127.0.0.1:11435',
                maxContextTokens: 16384,
                supportsTools: false,
                maxComplexity: 1.0,
                capabilities: ['chat'],
            },
        ],
        breaker: createTierCircuitBreaker(),
    });
    const out = await router.routeAndExecute('sys', 'hi', {}, {
        complexityScore: 0.1,
        fetchImpl: async () => makeJsonResponse({ choices: [{ message: { content: 'gen-ok' } }] }),
    });
    assert.equal(out.routedTierId, 'GOOD_GEN');
});

test('llm.js: preserves config.messages fallback, forwards options.tools, honors chatGemini fetchImpl, handles chatJson returnFullResponse, and rejects empty choices', async () => {
    let capturedBody = null;
    const configMessages = [{ role: 'user', content: 'from-config' }];
    const callTools = [{ type: 'function', function: { name: 'lookup' } }];

    const text = await chat('sys', 'ignored', {
        provider: 'ollama',
        model: 'gemma4:e2b',
        apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
        messages: configMessages,
    }, {
        bypassCascade: true,
        tools: callTools,
        fetchImpl: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return makeJsonResponse({ choices: [{ message: { content: 'ok' } }] });
        },
    });
    assert.equal(text, 'ok');
    assert.deepEqual(capturedBody.messages, configMessages);
    assert.deepEqual(capturedBody.tools, callTools);

    // chatJson with returnFullResponse parses result.text & preserves metadata + literal code fences in valid JSON
    const rawJsonWithFence = JSON.stringify({ snippet: '```js\nconst x = 1;\n```', note: '<think>keep</think>' });
    const jsonRes = await chatJson('sys', 'ask', {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        apiKey: 'test-key',
    }, {
        bypassCascade: true,
        returnFullResponse: true,
        fetchImpl: async () => makeJsonResponse({
            candidates: [{ content: { parts: [{ text: rawJsonWithFence }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 },
        }),
    });
    assert.equal(jsonRes.text, rawJsonWithFence);
    assert.equal(jsonRes.usage.inputTokens, 12);
    assert.deepEqual(jsonRes.parsed, { snippet: '```js\nconst x = 1;\n```', note: '<think>keep</think>' });

    // Empty choices: [] must reject
    await assert.rejects(
        () => chat('sys', 'hi', {
            provider: 'ollama',
            model: 'gemma4:e2b',
            apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
        }, {
            bypassCascade: true,
            fetchImpl: async () => makeJsonResponse({ choices: [] }),
        }),
        /empty response/i
    );
});

// ── 2. llm-queue.js ───────────────────────────────────────────────────────────

test('llm-queue.js: concurrent requests get distinct rotation snapshots and comma-separated OLLAMA_URL splits cleanly', async () => {
    const prevUrl = process.env.OLLAMA_URL;
    const prevNodes = process.env.OLLAMA_NODES;
    try {
        delete process.env.OLLAMA_NODES;
        process.env.OLLAMA_URL = 'http://nic1.local:11434/, http://nic2.local:11434 , http://nic1.local:11434';
        const pq = new PriorityQueue(2);
        assert.equal(pq.endpoints[0], 'http://nic1.local:11434');
        assert.equal(pq.endpoints[1], 'http://nic2.local:11434');
        assert.equal(pq.endpoints.includes('http://nic1.local:11434/, http://nic2.local:11434'), false);

        pq.endpoints = ['http://node-a.local:11434', 'http://node-b.local:11434'];
        pq.rrIndex = 0;
        const attempts = { r1: [], r2: [] };
        let releaseGate;
        const gate = new Promise((r) => { releaseGate = r; });

        const p1 = pq.enqueue(async (ep) => {
            attempts.r1.push(ep);
            if (attempts.r1.length === 1) {
                await gate;
                throw new Error('fail-r1-first');
            }
            return `r1:${ep}`;
        });
        const p2 = pq.enqueue(async (ep) => {
            attempts.r2.push(ep);
            if (attempts.r2.length === 1) {
                releaseGate();
                throw new Error('fail-r2-first');
            }
            return `r2:${ep}`;
        });

        await Promise.all([p1, p2]);
        assert.deepEqual(attempts.r1, ['http://node-a.local:11434', 'http://node-b.local:11434']);
        assert.deepEqual(attempts.r2, ['http://node-b.local:11434', 'http://node-a.local:11434']);
    } finally {
        if (prevUrl === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = prevUrl;
        if (prevNodes === undefined) delete process.env.OLLAMA_NODES; else process.env.OLLAMA_NODES = prevNodes;
    }
});

// ── 3. embeddings.js ──────────────────────────────────────────────────────────

test('embeddings.js: never caches fallback Ollama vector under Gemini key and honors prefixDocuments/endpoint', async () => {
    clearToolkitEmbeddingCache();
    let geminiUp = false;
    let geminiCalls = 0;
    let ollamaCalls = 0;
    const mockFetch = async (url) => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
            geminiCalls += 1;
            if (!geminiUp) return makeJsonResponse({ error: 'down' }, 503);
            return makeJsonResponse({ embedding: { values: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)) } });
        }
        ollamaCalls += 1;
        return makeJsonResponse({ embeddings: [Array.from({ length: 1024 }, (_, i) => (i === 1 ? 1 : 0))] });
    };

    const opts = {
        model: 'gemini-embedding-001',
        apiKey: 'fake-key',
        allowProviderFallback: true,
        fetchImpl: mockFetch,
    };

    const first = await embed('cache-isolation-test', opts);
    assert.equal(geminiCalls, 1);
    assert.equal(ollamaCalls, 1);
    assert.equal(first[1], 1); // Ollama fallback vector

    // Once Gemini recovers, MUST NOT return the cached Ollama fallback vector!
    geminiUp = true;
    const second = await embed('cache-isolation-test', opts);
    assert.equal(geminiCalls, 2);
    assert.equal(second[0], 1); // Fresh Gemini vector

    // prefixDocuments must isolate cache keys for nomic-embed-text
    let nomicCalls = 0;
    const nomicFetch = async () => {
        nomicCalls += 1;
        return makeJsonResponse({ embeddings: [Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))] });
    };
    await embed('doc-text', { model: 'nomic-embed-text', host: 'http://127.0.0.1:11434', prefixDocuments: false, fetchImpl: nomicFetch });
    await embed('doc-text', { model: 'nomic-embed-text', host: 'http://127.0.0.1:11434', prefixDocuments: true, fetchImpl: nomicFetch });
    assert.equal(nomicCalls, 2);
});

test('embeddings.js: chunkTextForEmbedding respects maxChars strictly and preserves UTF-16 surrogate pairs', () => {
    const exactBoundary = 'a'.repeat(64) + ' b';
    const chunks = chunkTextForEmbedding(exactBoundary, { maxChars: 64, overlapChars: 0 });
    assert.ok(chunks.every((c) => c.length <= 64), `Expected all chunks <= 64, got lengths ${chunks.map((c) => c.length)}`);

    // 63 ASCII chars + 1 emoji (2 UTF-16 units) = index 63 is high surrogate, index 64 is low surrogate
    const withEmoji = 'x'.repeat(63) + '😀' + 'y'.repeat(40);
    const emojiChunks = chunkTextForEmbedding(withEmoji, { maxChars: 64, overlapChars: 0 });
    for (const chunk of emojiChunks) {
        const last = chunk.charCodeAt(chunk.length - 1);
        const first = chunk.charCodeAt(0);
        assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'Chunk must not end with lone high surrogate');
        assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'Chunk must not start with lone low surrogate');
    }
});

// ── 4. decide.js ──────────────────────────────────────────────────────────────

test('decide.js: createSystem1Decider preserves defaultConfig.choices on decideBatch and deep-clones cached probabilities', async () => {
    const seenChoices = [];
    const decider = createSystem1Decider({
        choices: ['ALLOW', 'DENY'],
        provider: 'systemone',
        endpoint: 'http://127.0.0.1:18080/v1/systemone',
        fetchImpl: async (_url, init) => {
            const payload = JSON.parse(init.body);
            const qKey = payload.questions.decision ? 'decision' : Object.keys(payload.questions)[0];
            const keys = Object.keys(payload.questions[qKey].criteria);
            seenChoices.push(keys);
            return makeJsonResponse({
                model: 'vllm-d3:q4_k_m',
                answers: {
                    [qKey]: {
                        choice: 'ALLOW',
                        confidence: 0.88,
                        probabilities: { ALLOW: 0.88, DENY: 0.12 },
                    },
                },
            });
        },
    });

    const batch = await decider.decideBatch({ state: 'ok', questions: ['permit?'] });
    assert.deepEqual(seenChoices[0], ['ALLOW', 'DENY']);
    assert.equal(batch[0].choice, 'ALLOW');

    // Mutate returned probabilities; cached hit must remain uncorrupted
    batch[0].probabilities.ALLOW = 0.01;
    const hit = await decider.decide({ state: 'ok', question: 'permit?' });
    assert.equal(hit.cached, true);
    assert.equal(hit.probabilities.ALLOW, 0.88);
});

test('decide.js: preserves confidence fallback when chosen label missing from raw probabilities map', async () => {
    const res = await decide({
        state: 's',
        question: 'q',
        choices: ['YES', 'NO'],
        provider: 'systemone',
        endpoint: 'http://127.0.0.1:18080/v1/systemone',
        fetchImpl: async () => makeJsonResponse({
            model: 'vllm-d3:q4_k_m',
            answers: {
                decision: {
                    choice: 'YES',
                    confidence: 0.92,
                    probabilities: { NO: 0.08 },
                },
            },
        }),
    });
    assert.equal(res.mode, 'systemone');
    assert.equal(res.choice, 'YES');
    assert.equal(res.confidence, 0.92);
});

test('decide.js: multimodal wrappers reject undeclared labels and non-finite probabilities', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sheet = await classifyArchitecturalSheet({
        image: png,
        fetchImpl: async () => makeJsonResponse({
            model: 'vllm-d3:q4_k_m',
            answers: {
                view_type: { choice: 'unknown_x', confidence: 0.99, probabilities: { floor_plan: 0.2, unknown_x: 0.9, roof_plan: Number.NaN } },
                elevation_angle: { choice: 'bogus', probabilities: { north_or_front: 1.5, bogus: 0.8 } },
                discipline: { choice: 'structural', probabilities: { structural: 0.85, rogue: 0.15 } },
                orientation: { choice: 'tilted', probabilities: {} },
            },
        }),
    });
    assert.equal(sheet.viewType, null);
    assert.equal(sheet.viewConfidence, 0);
    assert.deepEqual(sheet.viewProbabilities, { floor_plan: 0.2 });
    assert.equal(sheet.elevationAngle, null);
    assert.deepEqual(sheet.elevationProbabilities, { north_or_front: 1 });
    assert.equal(sheet.discipline, 'structural');
    assert.deepEqual(sheet.disciplineProbabilities, { structural: 0.85 });
    assert.equal(sheet.orientation, null);

    const job = await classifyJobsitePhoto({
        image: png,
        fetchImpl: async () => makeJsonResponse({
            model: 'vllm-d3:q4_k_m',
            answers: {
                trade: { choice: 'unknown_trade', probabilities: { electrical: 0.4, unknown_trade: 0.9 } },
                phase: { choice: 'rough_in', probabilities: { rough_in: 0.7 } },
                capture_quality: { choice: 'bad_label', probabilities: {} },
            },
        }),
    });
    assert.equal(job.trade, null);
    assert.deepEqual(job.tradeProbabilities, { electrical: 0.4 });
    assert.equal(job.phase, 'rough_in');
    assert.equal(job.captureQuality, null);

    const crop = await classifyBlueprintCrop({
        image: png,
        fetchImpl: async () => makeJsonResponse({
            model: 'vllm-d3:q4_k_m',
            answers: {
                crop_kind: { choice: 'unknown_crop', probabilities: { title_block: 0.3, unknown_crop: 0.8 } },
                orientation: { choice: 'upright_0', probabilities: { upright_0: 0.95 } },
            },
        }),
    });
    assert.equal(crop.cropKind, null);
    assert.deepEqual(crop.cropProbabilities, { title_block: 0.3 });
    assert.equal(crop.orientation, 'upright_0');
});

test('decide.js: detects JPEG/WebP MIME from decoded base64, populates margin/rawLogprobs, and handles leading-comma endpoints', async () => {
    const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
    const webpB64 = Buffer.from('RIFF\x00\x00\x00\x00WEBP').toString('base64');
    assert.ok(toSystemOneImageDataUrl(jpegB64).startsWith('data:image/jpeg;base64,'));
    assert.ok(toSystemOneImageDataUrl({ data: webpB64 }).startsWith('data:image/webp;base64,'));

    const noMatch = calibrateChoiceLogprobs([], ['YES', 'NO']);
    assert.equal(noMatch.margin, 0);
    assert.deepEqual(noMatch.rawLogprobs, {});

    const matched = calibrateChoiceLogprobs([
        { token: 'YES', logprob: -0.1 },
        { token: 'NO', logprob: -2.1 },
    ], ['YES', 'NO']);
    assert.equal(typeof matched.margin, 'number');
    assert.ok(matched.margin > 0.7);
    assert.equal(matched.rawLogprobs.YES, -0.1);
    assert.equal(matched.rawLogprobs.NO, -2.1);

    let hitUrl = null;
    await decide({
        state: 's',
        question: 'q',
        endpoint: ', http://backup.local:11434/',
        fetchImpl: async (url) => {
            hitUrl = url;
            return makeJsonResponse({ choices: [{ message: { content: 'YES' } }] });
        },
    });
    assert.equal(hitUrl, 'http://backup.local:11434/v1/chat/completions');
});

// ── 5. cascade.js ─────────────────────────────────────────────────────────────

test('cascade.js: breaker generation prevents stale slow success from closing circuit and protects in-flight probes from eviction', async () => {
    let now = 0;
    const breaker = createTierCircuitBreaker({
        failureThreshold: 1,
        cooldownMs: 1000,
        maxTiers: 1,
        nowFn: () => now,
    });

    const slowGate = breaker.canAttempt('TIER_A');
    assert.equal(slowGate.allowed, true);

    // Another request fails and opens TIER_A
    breaker.recordFailure('TIER_A', 'upstream-503');
    assert.equal(breaker.getState('TIER_A').state, 'OPEN');

    // Stale slow success from old generation MUST NOT close TIER_A
    breaker.recordSuccess('TIER_A', slowGate.generation);
    assert.equal(breaker.getState('TIER_A').state, 'OPEN');

    // Advance past cooldown and acquire in-flight HALF_OPEN probe
    now = 1500;
    const probeGate = breaker.canAttempt('TIER_A');
    assert.equal(probeGate.state, 'HALF_OPEN');
    assert.equal(probeGate.probe, true);

    // Adding TIER_B while maxTiers === 1 must NOT evict in-flight probe TIER_A
    breaker.recordFailure('TIER_B', 'b-fail');
    assert.equal(breaker.getState('TIER_A').state, 'HALF_OPEN');
    assert.equal(breaker.getState('TIER_A').halfOpenInFlight, true);

    // Matching probe generation closes TIER_A
    breaker.recordSuccess('TIER_A', probeGate.generation);
    assert.equal(breaker.getState('TIER_A').state, 'CLOSED');
});

test('cascade.js: executeWithCascadeFallback rejects empty choices[] and selectCascadeTier skips classification-only vllm-d3', async () => {
    const breaker = createTierCircuitBreaker({ failureThreshold: 2 });
    const execEnv = await executeWithCascadeFallback(
        [{ id: 'T1' }, { id: 'T2' }],
        async (tier) => {
            if (tier.id === 'T1') return { choices: [] };
            return { choices: [{ message: { content: 'fallback-ok' } }] };
        },
        { breaker }
    );
    assert.equal(execEnv.ok, true);
    assert.equal(execEnv.data.tierId, 'T2');
    assert.equal(breaker.getState('T1').failures, 1);

    const plan = selectCascadeTier({
        complexityScore: 0.5,
        tiers: [
            {
                id: 'D3_TIER',
                rank: 1,
                provider: 'ollama',
                defaultModel: '  VLLM-D3:q4_k_m ',
                endpointUrl: 'http://127.0.0.1:18080',
                maxContextTokens: 16384,
                supportsTools: true,
                maxComplexity: 1.0,
                capabilities: ['chat'],
            },
            {
                id: 'CHAT_TIER',
                rank: 2,
                provider: 'ollama',
                defaultModel: 'qwen3-coder-30b-moe:latest',
                endpointUrl: 'http://127.0.0.1:18081',
                maxContextTokens: 16384,
                supportsTools: true,
                maxComplexity: 1.0,
                capabilities: ['chat'],
            },
        ],
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.data.selectedTier.id, 'CHAT_TIER');
});

// ── 6. inference-guard.js ─────────────────────────────────────────────────────

test('inference-guard.js: endsInLoop detects repeating pattern with long internal whitespace run', () => {
    const looping = ('abc' + ' '.repeat(80)).repeat(70);
    assert.equal(endsInLoop(looping), true);
});

// ── 7. hydradb.js ─────────────────────────────────────────────────────────────

test('hydradb.js: waitForIndexing normalizes statuses->items and requires all requested ids', async () => {
    let callCount = 0;
    const client = new HydraDbClient({
        apiKey: 'k',
        baseUrl: 'http://hydradb.local:8080',
        fetchImpl: async () => {
            callCount += 1;
            if (callCount === 1) {
                return makeJsonResponse({
                    success: true,
                    data: { statuses: [{ id: 'a', status: 'completed' }] },
                });
            }
            return makeJsonResponse({
                success: true,
                data: {
                    statuses: [
                        { id: 'a', status: 'completed' },
                        { id: 'b', status: 'completed' },
                    ],
                },
            });
        },
    });

    const report = await client.waitForIndexing({
        ids: ['a', 'b'],
        requireCompleted: true,
        pollIntervalMs: 10,
        timeoutMs: 500,
    });
    assert.equal(callCount, 2);
    assert.equal(Array.isArray(report.items), true);
    assert.equal(report.items.length, 2);
});

test('hydradb.js: waitForIndexing propagates remaining deadline budget and does not hang past timeout', async () => {
    const started = Date.now();
    const client = new HydraDbClient({
        apiKey: 'k',
        baseUrl: 'http://hydradb.local:8080',
        timeoutMs: 10_000,
        retryDelayMs: 500,
        maxRetries: 3,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }),
    });

    await assert.rejects(
        () => client.waitForIndexing({ ids: ['a'], pollIntervalMs: 20, timeoutMs: 80 }),
        (err) => err.code === 'HYDRADB_INDEXING_TIMEOUT'
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `Expected timeout close to 80ms, took ${elapsed}ms`);
});

// ── R02 Lens 2 Regressions (llm.js, decide.js, cascade.js) ───────────────────

test('R02 llm.js: isClassificationOnlyModel blocks direct Gemini dispatch and analysisModel override before fetch', async () => {
    let fetchCalls = 0;
    const fetchImpl = async () => {
        fetchCalls += 1;
        throw new Error('fetch should not be called');
    };

    await assert.rejects(
        () => chat(
            'sys',
            'hi',
            { provider: 'gemini', model: 'vllm-d3:q4_k_m', apiKey: 'test-key' },
            { bypassCascade: true, fetchImpl }
        ),
        /classification-only/i
    );

    await assert.rejects(
        () => chat(
            'sys',
            'hi',
            { provider: 'gemini', model: 'gemini-4-argon', analysisModel: 'vllm-d3:q4_k_m', apiKey: 'test-key' },
            { useAnalysisModel: true, bypassCascade: true, fetchImpl }
        ),
        /classification-only/i
    );

    assert.equal(fetchCalls, 0);
});

test('R02 llm.js: chatGemini translates tool_calls/tool messages and extracts returned functionCall parts', async () => {
    let capturedPayload = null;
    const fetchImpl = async (_url, init) => {
        capturedPayload = JSON.parse(init.body);
        return makeJsonResponse({
            candidates: [{
                content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc-9', name: 'lookup_weather', args: { city: 'Austin' } } }]
                },
                finishReason: 'STOP'
            }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 }
        });
    };

    const messages = [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Weather in Austin and Denver?' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Austin"}' } },
                { id: 'c2', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Denver"}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'c1', content: '{"temp":85}' },
        { role: 'tool', tool_call_id: 'c2', content: 'cold and snowy' }
    ];

    const res = await chat(
        'Be helpful',
        '',
        { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'k', messages, tools: [{ functionDeclarations: [{ name: 'lookup_weather' }] }] },
        { bypassCascade: true, returnFullResponse: true, fetchImpl }
    );

    assert.deepEqual(capturedPayload.contents[1], {
        role: 'model',
        parts: [
            { functionCall: { name: 'lookup_weather', args: { city: 'Austin' } } },
            { functionCall: { name: 'lookup_weather', args: { city: 'Denver' } } }
        ]
    });
    assert.deepEqual(capturedPayload.contents[2], {
        role: 'user',
        parts: [
            { functionResponse: { name: 'lookup_weather', response: { temp: 85 } } },
            { functionResponse: { name: 'lookup_weather', response: { result: 'cold and snowy' } } }
        ]
    });
    assert.equal(res.text, '');
    assert.deepEqual(res.tool_calls, [
        {
            id: 'fc-9',
            type: 'function',
            function: { name: 'lookup_weather', arguments: '{"city":"Austin"}' }
        }
    ]);
});

test('R02 decide.js: createSystem1Decider rejects empty choices: [] and isolates explicit choice overrides from defaultConfig.choices cache key', async () => {
    const requestedChoices = [];
    const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        const keys = Object.keys(body.questions.decision.criteria);
        requestedChoices.push(keys);
        const answer = keys[0];
        return makeJsonResponse({
            answers: {
                decision: {
                    choice: answer,
                    probabilities: Object.fromEntries(keys.map((k, idx) => [k, idx === 0 ? 0.9 : 0.1]))
                }
            }
        });
    };

    const decider = createSystem1Decider({
        provider: 'systemone',
        endpoint: 'http://127.0.0.1:18080/v1/systemone',
        choices: ['APPROVE', 'REJECT'],
        fetchImpl
    });

    await assert.rejects(
        () => decider.decide({ state: 's', question: 'q?', choices: [] }),
        RangeError
    );

    const explicitOverride = await decider.decide({ state: 's', question: 'q?', choices: ['YES', 'NO'] });
    assert.equal(explicitOverride.choice, 'YES');

    const defaultCall = await decider.decide({ state: 's', question: 'q?' });
    assert.equal(defaultCall.choice, 'APPROVE');
    assert.equal(defaultCall.cached, false);
    assert.deepEqual(requestedChoices, [['YES', 'NO'], ['APPROVE', 'REJECT']]);
});

test('R02 cascade.js: rejects stale recordFailure after recovery while preserving concurrent same-gen CLOSED failures', () => {
    let now = 1000;
    const breaker = createTierCircuitBreaker({
        failureThreshold: 2,
        cooldownMs: 500,
        nowFn: () => now
    });

    // Two concurrent requests in same CLOSED generation (0) both fail -> circuit opens
    const a1 = breaker.canAttempt('t1');
    const a2 = breaker.canAttempt('t1');
    assert.equal(a1.generation, 0);
    assert.equal(a2.generation, 0);
    breaker.recordFailure('t1', 'err1', a1.generation);
    assert.equal(breaker.getState('t1').state, 'CLOSED');
    assert.equal(breaker.getState('t1').failures, 1);
    breaker.recordFailure('t1', 'err2', a2.generation);
    assert.equal(breaker.getState('t1').state, 'OPEN');

    // Cooldown elapses -> probe -> recovery to new CLOSED generation
    now += 600;
    const probe = breaker.canAttempt('t1');
    assert.equal(probe.state, 'HALF_OPEN');
    breaker.recordSuccess('t1', probe.generation);
    assert.equal(breaker.getState('t1').state, 'CLOSED');
    assert.equal(breaker.getState('t1').failures, 0);

    // Stale failure from old generation 0 must be ignored against recovered CLOSED generation
    const afterStale = breaker.recordFailure('t1', 'late-old-gen', a1.generation);
    assert.equal(afterStale.state, 'CLOSED');
    assert.equal(afterStale.failures, 0);
});

test('R02 cascade.js: never exceeds maxTiers when every existing entry has halfOpenInFlight=true', () => {
    let now = 1000;
    const breaker = createTierCircuitBreaker({
        failureThreshold: 1,
        cooldownMs: 100,
        maxTiers: 2,
        nowFn: () => now
    });

    breaker.recordFailure('t1', 'down');
    breaker.recordFailure('t2', 'down');
    now += 200;
    assert.equal(breaker.canAttempt('t1').probe, true);
    assert.equal(breaker.canAttempt('t2').probe, true);
    assert.equal(breaker.size(), 2);

    // Both existing entries are HALF_OPEN in-flight -> inserting t3 must NOT exceed maxTiers
    breaker.recordFailure('t3', 'down');
    breaker.recordSuccess('t3');
    assert.equal(breaker.size(), 2);
    assert.equal(breaker.getState('t1').halfOpenInFlight, true);
    assert.equal(breaker.getState('t2').halfOpenInFlight, true);
});

test('R03 llm.js: reorders out-of-order parallel tool responses to match originating assistant.tool_calls sequence', async () => {
    let capturedPayload = null;
    const messages = [
        { role: 'user', content: 'weather in Austin and Denver' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { id: 'call_austin', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Austin"}' } },
                { id: 'call_denver', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Denver"}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'call_denver', content: '{"temp":30}' },
        { role: 'tool', tool_call_id: 'call_austin', content: '{"temp":85}' },
        { role: 'tool', tool_call_id: 'call_extra', name: 'extra_tool', content: '{"ok":true}' }
    ];

    await chat('sys', 'ignored', {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        apiKey: 'test-key',
        messages
    }, {
        bypassCascade: true,
        fetchImpl: async (_url, init) => {
            capturedPayload = JSON.parse(init.body);
            return makeJsonResponse({
                candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }]
            });
        }
    });

    assert.deepEqual(capturedPayload.contents[2], {
        role: 'user',
        parts: [
            { functionResponse: { name: 'lookup_weather', response: { temp: 85 } } },
            { functionResponse: { name: 'lookup_weather', response: { temp: 30 } } },
            { functionResponse: { name: 'extra_tool', response: { ok: true } } }
        ]
    });
});

test('R03 cascade.js: delayed generation-0 failure cannot reopen recovered tier A after eviction at maxTiers: 1', () => {
    let now = 1000;
    const breaker = createTierCircuitBreaker({
        failureThreshold: 1,
        cooldownMs: 500,
        maxTiers: 1,
        nowFn: () => now
    });

    const aInitial = breaker.canAttempt('A');
    assert.equal(aInitial.generation, 0);
    breaker.recordFailure('A', 'initial-down');
    assert.equal(breaker.getState('A').state, 'OPEN');

    now += 600;
    const probe = breaker.canAttempt('A');
    assert.equal(probe.state, 'HALF_OPEN');
    breaker.recordSuccess('A', probe.generation);
    assert.equal(breaker.getState('A').state, 'CLOSED');

    // Evict recovered CLOSED tier A by failing tier B
    breaker.recordFailure('B', 'b-down');
    assert.equal(breaker.getState('B').state, 'OPEN');
    assert.equal(breaker.size(), 1);

    // Delayed failure from A's initial generation-0 attempt must NOT reopen A
    const afterStale = breaker.recordFailure('A', 'stale-gen-0', aInitial.generation);
    assert.equal(afterStale.state, 'CLOSED');
    assert.equal(afterStale.failures, 0);
    assert.equal(breaker.getState('B').state, 'OPEN');

    // A fresh acquisition after eviction uses the bumped watermark and CAN record failures
    const aFresh = breaker.canAttempt('A');
    assert.ok(aFresh.generation > aInitial.generation);
    assert.equal(breaker.recordFailure('A', 'real-down', aFresh.generation).state, 'OPEN');
});

test('R04 llm.js: preserves mixed-ID parallel Gemini tool response order without swapping results', async () => {
    const runMessages = async (messages) => {
        let capturedPayload = null;
        await chat('sys', 'ignored', {
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            apiKey: 'test-key',
            messages
        }, {
            bypassCascade: true,
            fetchImpl: async (_url, init) => {
                capturedPayload = JSON.parse(init.body);
                return makeJsonResponse({
                    candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }]
                });
            }
        });
        return capturedPayload.contents[2].parts.map((p) => p.functionResponse.response);
    };

    const mixedCalls = [
        { type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Austin"}' } },
        { id: 'call_b', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Denver"}' } }
    ];

    // Correctly ordered: A (no ID) then B (id: call_b) must stay [A, B]
    const inOrderNoId = await runMessages([
        { role: 'user', content: 'weather' },
        { role: 'assistant', content: null, tool_calls: mixedCalls },
        { role: 'tool', name: 'lookup_weather', content: '{"resultFrom":"A"}' },
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup_weather', content: '{"resultFrom":"B"}' }
    ]);
    assert.deepEqual(inOrderNoId, [{ resultFrom: 'A' }, { resultFrom: 'B' }]);

    // Correctly ordered: A (unmatched tool_call_id) then B (id: call_b) must stay [A, B]
    const inOrderUnmatchedId = await runMessages([
        { role: 'user', content: 'weather' },
        { role: 'assistant', content: null, tool_calls: mixedCalls },
        { role: 'tool', tool_call_id: 'unmatched_a', name: 'lookup_weather', content: '{"resultFrom":"A"}' },
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup_weather', content: '{"resultFrom":"B"}' }
    ]);
    assert.deepEqual(inOrderUnmatchedId, [{ resultFrom: 'A' }, { resultFrom: 'B' }]);

    // Reversed mixed-ID: B (call_b) before A (no ID) aligns back to [A, B]
    const reversedMixed = await runMessages([
        { role: 'user', content: 'weather' },
        { role: 'assistant', content: null, tool_calls: mixedCalls },
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup_weather', content: '{"resultFrom":"B"}' },
        { role: 'tool', content: '{"resultFrom":"A"}' }
    ]);
    assert.deepEqual(reversedMixed, [{ resultFrom: 'A' }, { resultFrom: 'B' }]);
});

test('R04 cascade.js: evicting unrelated tier A does not discard valid concurrent failures for tier B', () => {
    const breaker = createTierCircuitBreaker({
        failureThreshold: 2,
        cooldownMs: 500,
        maxTiers: 1
    });

    // Seed tier A (occupies the single slot)
    const aAttempt = breaker.canAttempt('A');
    assert.equal(breaker.recordFailure('A', 'a-fail-1', aAttempt.generation).state, 'CLOSED');
    assert.equal(breaker.size(), 1);

    // Two concurrent attempts for untracked tier B both capture generation 0
    const b1 = breaker.canAttempt('B');
    const b2 = breaker.canAttempt('B');
    assert.equal(b1.generation, 0);
    assert.equal(b2.generation, 0);

    // First failure for B evicts A; second valid concurrent failure for B must still count and open B
    const afterB1 = breaker.recordFailure('B', 'b-fail-1', b1.generation);
    assert.equal(afterB1.state, 'CLOSED');
    assert.equal(afterB1.failures, 1);

    const afterB2 = breaker.recordFailure('B', 'b-fail-2', b2.generation);
    assert.equal(afterB2.state, 'OPEN');
    assert.equal(afterB2.failures, 2);

    // Stale pre-eviction failure for evicted tier A must still be rejected
    const afterStaleA = breaker.recordFailure('A', 'stale-a', aAttempt.generation);
    assert.equal(afterStaleA.state, 'CLOSED');
    assert.equal(afterStaleA.failures, 0);
    assert.equal(breaker.getState('B').state, 'OPEN');
});

test('R05 llm.js: mixed-ID parallel tool response assignment uses 3 ordered passes and inherits slot name', async () => {
    const runParts = async (messages) => {
        let capturedPayload = null;
        await chat('sys', 'ignored', {
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            apiKey: 'test-key',
            messages
        }, {
            bypassCascade: true,
            fetchImpl: async (_url, init) => {
                capturedPayload = JSON.parse(init.body);
                return makeJsonResponse({
                    candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }]
                });
            }
        });
        return capturedPayload.contents[2].parts.map((p) => p.functionResponse);
    };

    // Trigger 1: same-name in-order swap with unmatched ID before matched ID before no-ID
    const t1 = await runParts([
        { role: 'user', content: 'run' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'lookup', arguments: '{"i":0}' } },
                { id: 'call_b', type: 'function', function: { name: 'lookup', arguments: '{"i":1}' } },
                { type: 'function', function: { name: 'lookup', arguments: '{"i":2}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'unmatched_0', name: 'lookup', content: '{"r":"SLOT_0"}' },
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup', content: '{"r":"SLOT_1"}' },
        { role: 'tool', name: 'lookup', content: '{"r":"SLOT_2"}' }
    ]);
    assert.deepEqual(t1, [
        { name: 'lookup', response: { r: 'SLOT_0' } },
        { name: 'lookup', response: { r: 'SLOT_1' } },
        { name: 'lookup', response: { r: 'SLOT_2' } }
    ]);

    // Trigger 2: 3-call Austin/Boston/Denver with omitted names inheriting slot name
    const t2 = await runParts([
        { role: 'user', content: 'weather' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'lookup', arguments: '{"c":"Austin"}' } },
                { type: 'function', function: { name: 'lookup', arguments: '{"c":"Boston"}' } },
                { id: 'b', type: 'function', function: { name: 'lookup', arguments: '{"c":"Denver"}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'unmatched_a', content: '{"city":"Austin"}' },
        { role: 'tool', content: '{"city":"Boston"}' },
        { role: 'tool', tool_call_id: 'b', content: '{"city":"Denver"}' }
    ]);
    assert.deepEqual(t2, [
        { name: 'lookup', response: { city: 'Austin' } },
        { name: 'lookup', response: { city: 'Boston' } },
        { name: 'lookup', response: { city: 'Denver' } }
    ]);

    // Trigger 3: unnamed no-ID must not steal explicitly-named no-ID slot
    const t3 = await runParts([
        { role: 'user', content: 'multi' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'A', arguments: '{}' } },
                { id: 'call_x', type: 'function', function: { name: 'C', arguments: '{}' } },
                { type: 'function', function: { name: 'B', arguments: '{}' } }
            ]
        },
        { role: 'tool', content: '{"r":"FOR_B"}' },
        { role: 'tool', name: 'A', content: '{"r":"FOR_A"}' },
        { role: 'tool', tool_call_id: 'call_x', name: 'C', content: '{"r":"FOR_C"}' }
    ]);
    assert.deepEqual(t3, [
        { name: 'A', response: { r: 'FOR_A' } },
        { name: 'C', response: { r: 'FOR_C' } },
        { name: 'B', response: { r: 'FOR_B' } }
    ]);

    // Trigger 4: unnamed no-ID must not steal explicitly-named unmatched-ID slot
    const t4 = await runParts([
        { role: 'user', content: 'multi' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'A', arguments: '{}' } },
                { type: 'function', function: { name: 'B', arguments: '{}' } },
                { id: 'call_c', type: 'function', function: { name: 'C', arguments: '{}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'unmatched_a', name: 'A', content: '{"r":"FOR_A"}' },
        { role: 'tool', content: '{"r":"FOR_B"}' },
        { role: 'tool', tool_call_id: 'call_c', name: 'C', content: '{"r":"FOR_C"}' }
    ]);
    assert.deepEqual(t4, [
        { name: 'A', response: { r: 'FOR_A' } },
        { name: 'B', response: { r: 'FOR_B' } },
        { name: 'C', response: { r: 'FOR_C' } }
    ]);

    // Astra P1 #2: reversed mixed-ID where Austin omits both ID and name inherits lookup_weather
    const t5 = await runParts([
        { role: 'user', content: 'weather' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Austin"}' } },
                { id: 'call_b', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Denver"}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup_weather', content: '{"resultFrom":"Denver"}' },
        { role: 'tool', content: '{"resultFrom":"Austin"}' }
    ]);
    assert.deepEqual(t5, [
        { name: 'lookup_weather', response: { resultFrom: 'Austin' } },
        { name: 'lookup_weather', response: { resultFrom: 'Denver' } }
    ]);
});

test('R05 cascade.js: preserves concurrent untracked attempts across 65 unrelated evictions', () => {
    const breaker = createTierCircuitBreaker({
        failureThreshold: 2,
        cooldownMs: 500,
        maxTiers: 1
    });

    const b1 = breaker.canAttempt('B');
    const b2 = breaker.canAttempt('B');
    assert.equal(b1.generation, b2.generation);

    for (let i = 0; i < 65; i += 1) {
        const tierId = `UNRELATED_${i}`;
        const att = breaker.canAttempt(tierId);
        breaker.recordFailure(tierId, `fail-${i}`, att.generation);
    }

    const afterB1 = breaker.recordFailure('B', 'b-fail-1', b1.generation);
    assert.equal(afterB1.state, 'CLOSED');
    assert.equal(afterB1.failures, 1);

    const afterB2 = breaker.recordFailure('B', 'b-fail-2', b2.generation);
    assert.equal(afterB2.state, 'OPEN');
    assert.equal(afterB2.failures, 2);
});

test('R05 cascade.js: clear() advances generation epoch so stale pre-clear generations stay rejected', () => {
    const breaker = createTierCircuitBreaker({
        failureThreshold: 1,
        cooldownMs: 500,
        maxTiers: 1
    });

    const aAttempt = breaker.canAttempt('A');
    assert.equal(aAttempt.generation, 0);
    breaker.recordFailure('A', 'a-fail', aAttempt.generation);
    // Evict A via B
    breaker.recordFailure('B', 'b-fail');
    assert.equal(breaker.getState('B').state, 'OPEN');

    breaker.clear();
    const afterStale = breaker.recordFailure('A', 'stale-gen-0', aAttempt.generation);
    assert.equal(afterStale.state, 'CLOSED');
    assert.equal(afterStale.failures, 0);

    // Fresh attempt after clear() uses the new epoch and can open A
    const aFresh = breaker.canAttempt('A');
    assert.ok(aFresh.generation > aAttempt.generation);
    const afterFresh = breaker.recordFailure('A', 'fresh-fail', aFresh.generation);
    assert.equal(afterFresh.state, 'OPEN');
    assert.equal(afterFresh.failures, 1);
});

test('R06 llm.js: resets toolCallNamesById per assistant turn and falls back to ID-bearing slot on explicit-name match', async () => {
    let capturedPayload = null;
    const runContents = async (messages) => {
        capturedPayload = null;
        await chat('sys', 'ignored', {
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            apiKey: 'test-key',
            messages
        }, {
            bypassCascade: true,
            fetchImpl: async (_url, init) => {
                capturedPayload = JSON.parse(init.body);
                return makeJsonResponse({
                    candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }]
                });
            }
        });
        return capturedPayload.contents;
    };

    // Astra P1-02: prior turn's call_0 ('previous') must not override current turn's ID-less 'lookup' slot
    const c1 = await runContents([
        { role: 'user', content: 'turn 1' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { id: 'call_0', type: 'function', function: { name: 'previous', arguments: '{}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'call_0', content: '{"from":"turn1"}' },
        { role: 'user', content: 'turn 2' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { type: 'function', function: { name: 'lookup', arguments: '{}' } }
            ]
        },
        { role: 'tool', tool_call_id: 'call_0', content: '{"from":"turn2"}' }
    ]);
    assert.deepEqual(c1[5].parts.map((p) => p.functionResponse), [
        { name: 'lookup', response: { from: 'turn2' } }
    ]);

    // Astra P1-01: mixed-ID explicit-name match falls back to remaining unused ID-bearing slot
    const c2 = await runContents([
        { role: 'user', content: 'run' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { id: 'a', type: 'function', function: { name: 'A', arguments: '{}' } },
                { type: 'function', function: { name: 'B', arguments: '{}' } },
                { id: 'c', type: 'function', function: { name: 'C', arguments: '{}' } }
            ]
        },
        { role: 'tool', name: 'A', content: '{"r":"A"}' },
        { role: 'tool', name: 'B', content: '{"r":"B"}' },
        { role: 'tool', tool_call_id: 'c', name: 'C', content: '{"r":"C"}' }
    ]);
    assert.deepEqual(c2[2].parts.map((p) => p.functionResponse), [
        { name: 'A', response: { r: 'A' } },
        { name: 'B', response: { r: 'B' } },
        { name: 'C', response: { r: 'C' } }
    ]);
});
