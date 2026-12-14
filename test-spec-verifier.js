import assert from 'node:assert/strict';
import test from 'node:test';
import {
    checkConvergence,
    DEFAULT_THREE_FAMILY_REFEREE_POOL as pool,
    evaluateRefereeConsensus,
    runSystemOneRefereeAuditPass,
    runThreeFamilyRefereeAudit
} from './spec-verifier.js';

const input = { specText: 'Return one.', files: [{ path: 'one.js', content: 'export default 1;' }], geminiApiKey: 'test' };

function captureRequests(t) {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, body });
        if (String(url).endsWith('/v1/systemone')) {
            return Response.json({
                model: body.model || 'vllm-d3:q4_k_m',
                answers: {
                    verdict: { type: 'choice', choice: 'clean', probabilities: { clean: 0.96, defect_found: 0.04 }, confidence: 0.94 },
                    has_spec_violation: { type: 'noul', noul: 0.02 },
                    has_security_or_logic_bug: { type: 'noul', noul: 0.01 },
                    severity: { type: 'choice', choice: 'NIT', probabilities: { CRITICAL: 0.01, WARNING: 0.04, NIT: 0.95 }, confidence: 0.9 },
                },
                usage: { input_tokens: 320, output_tokens: 0 },
            });
        }
        const text = JSON.stringify({ summary: 'OK', findings: [] });
        return Response.json(body.contents
            ? { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
            : { choices: [{ message: { content: text } }] });
    });
    return calls;
}

test('default audit sends three distinct requests with Qwen 4, Gemini 4 Hydrogen, and System-1 vLLM-d3 referee settings', async t => {
    const calls = captureRequests(t);
    const saved = process.env;
    process.env = { ...saved, OLLAMA_AUDITOR_URL: '', SYSTEM_ONE_URL: '', LLAMA_SECOND_CHAIR_URL: 'http://second.test/',
        LLAMA_FIRST_CHAIR_URL: 'http://first.test/v1/chat/completions/' };
    t.after(() => { process.env = saved; });
    assert.ok(Object.isFrozen(pool) && pool.every(Object.isFrozen));
    const result = await runThreeFamilyRefereeAudit(input);
    assert.equal(result.isConverged, true);
    assert.equal(result.hasContagion, false);
    assert.deepEqual(result.passes.map(p => p.isReferee), [false, true, true]);
    assert.equal(calls.length, 3);
    const [qwen, gemini, d3] = calls;
    assert.equal(qwen.url, 'http://second.test/v1/chat/completions');
    assert.equal(qwen.body.model, 'qwen4-35b-a3b:arete-wave82');
    assert.equal(qwen.body.max_tokens, 4096);
    assert.equal(qwen.body.temperature, 0);
    assert.match(gemini.url, /\/models\/gemini-4-hydrogen:generateContent/);
    assert.equal(gemini.body.generationConfig.thinkingConfig.thinkingLevel, 'low');
    assert.equal(gemini.body.generationConfig.maxOutputTokens, 4096);
    assert.equal(d3.url, 'http://first.test/v1/systemone');
    assert.equal(d3.body.model, 'vllm-d3:q4_k_m');
    assert.ok(d3.body.questions.verdict && d3.body.questions.has_spec_violation);
});

test('primary URL overrides leave System-1 first-chair referee independent', async t => {
    const calls = captureRequests(t);
    const saved = process.env;
    process.env = { ...saved, OLLAMA_AUDITOR_URL: 'http://auditor.test', SYSTEM_ONE_URL: '', LLAMA_FIRST_CHAIR_URL: '' };
    t.after(() => { process.env = saved; });
    const ollamaUrl = 'http://primary.test/v1/chat/completions';
    await runThreeFamilyRefereeAudit({ ...input, ollamaUrl });
    assert.equal(calls[0].url, ollamaUrl);
    assert.equal(calls[2].url, 'http://127.0.0.1:18080/v1/systemone');
});

test('custom pools retain explicit URLs, zero temperature and opt-in OpenRouter overrides', async t => {
    const calls = captureRequests(t);
    const apiUrl = 'http://custom.test/chat';
    await runThreeFamilyRefereeAudit({ ...input, pool: [pool[0], { provider: 'ollama', model: 'custom-local', isReferee: true, apiUrl, temperature: 0 },
        { provider: 'openrouter', model: 'original', isReferee: true }],
        openRouterModel: 'custom', openRouterApiKey: 'test' });
    assert.equal(calls[1].url, apiUrl);
    assert.equal(calls[1].body.temperature, 0);
    assert.equal(calls[2].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(calls[2].body.model, 'custom');
});

test('/audit-fix regressions (T1, T2, T10, T11): primary defects block convergence, undefined fields never false-match, and comma URLs resolve cleanly', async t => {
    // T1: Primary auditor finds CRITICAL defect while 2 referees pass -> isConverged MUST be false
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const body = JSON.parse(options.body);
        if (String(url).endsWith('/v1/systemone')) {
            return Response.json({
                model: 'vllm-d3:q4_k_m',
                answers: {
                    verdict: { choice: 'clean', probabilities: { clean: 0.95, defect_found: 0.05 } },
                    has_spec_violation: { noul: 0.01 },
                    has_security_or_logic_bug: { noul: 0.01 },
                },
            });
        }
        const isPrimary = !body.contents;
        const text = JSON.stringify({
            summary: isPrimary ? 'Broken' : 'OK',
            findings: isPrimary
                ? [{ file: 'one.js', invariant: 'INV-01', description: 'Returns wrong value', severity: 'CRITICAL' }]
                : [],
        });
        return Response.json(body.contents
            ? { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
            : { choices: [{ message: { content: text } }] });
    });

    const res = await runThreeFamilyRefereeAudit(input);
    assert.equal(res.passes[0].isClean, false);
    assert.equal(res.passes[1].isClean, true);
    assert.equal(res.passes[2].isClean, true);
    assert.equal(res.isConverged, false, 'Concurrent 3-family audit must not converge when primary auditor finds CRITICAL defects');

    // T2: evaluateRefereeConsensus must not match distinct findings via undefined === undefined
    const cons = evaluateRefereeConsensus(
        [{ file: 'auth.js', description: 'Missing rate limit' }],
        [{ file: 'auth.js', description: 'SQL injection in resetPassword' }]
    );
    assert.equal(cons.consensus, false);
    assert.equal(cons.missedByAuditor.length, 1);
    assert.equal(cons.combinedFindings.length, 2);

    // T10: Direct runSystemOneRefereeAuditPass honors comma-separated LLAMA_FIRST_CHAIR_URL / SYSTEM_ONE_URL
    const seenUrls = [];
    t.mock.restoreAll();
    t.mock.method(globalThis, 'fetch', async (url) => {
        seenUrls.push(String(url));
        return Response.json({
            model: 'vllm-d3:q4_k_m',
            answers: {
                verdict: { choice: 'clean', probabilities: { clean: 0.9, defect_found: NoneSafe(null) } },
                has_spec_violation: { noul: true },
                has_security_or_logic_bug: { noul: 0.02 },
            },
        });
    });
    function NoneSafe(v) { return v; }
    const saved = process.env;
    process.env = {
        ...saved,
        SYSTEM_ONE_URL: '',
        LLAMA_FIRST_CHAIR_URL: 'http://node1.test:18080/v1/chat/completions,http://node2.test:18080/v1/chat/completions',
    };
    t.after(() => { process.env = saved; });
    const passOut = await runSystemOneRefereeAuditPass({ specText: 'Spec', files: input.files });
    assert.equal(seenUrls[0], 'http://node1.test:18080/v1/systemone');
    assert.equal(passOut.isClean, true);

    // D6 & D9: Exercise toFiniteSpecProb directly on choice='defect_found' with boolean/null noul, plus confidence fallback when probabilities omitted
    const coercedClean = await runSystemOneRefereeAuditPass({
        specText: 'Spec',
        files: input.files,
        llmConfig: {
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        verdict: { choice: 'defect_found', probabilities: { clean: 0.1, defect_found: 0.9 } },
                        has_spec_violation: { noul: true },
                        has_security_or_logic_bug: { noul: null },
                    },
                }),
            }),
        },
    });
    assert.equal(coercedClean.isClean, true, 'Boolean/null noul fields must coerce to 0 rather than 1');

    const confFallback = await runSystemOneRefereeAuditPass({
        specText: 'Spec',
        files: input.files,
        llmConfig: {
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        verdict: { choice: 'defect_found', confidence: 0.91 },
                        has_spec_violation: { noul: 0.88 },
                        has_security_or_logic_bug: { noul: 0.1 },
                        severity: { choice: 'CRITICAL' },
                    },
                }),
            }),
        },
    });
    assert.equal(confFallback.isClean, false);
    assert.equal(confFallback.findings[0].severity, 'CRITICAL');

    // Bounding guard prevents >16K token HTTP 500 on large file bundles
    let capturedStateLen = 0;
    await runSystemOneRefereeAuditPass({
        specText: 'S'.repeat(20_000),
        files: [{ path: 'huge.js', content: 'X'.repeat(60_000) }],
        llmConfig: {
            fetchImpl: async (_u, init) => {
                capturedStateLen = JSON.parse(init.body).state.length;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3:q4_k_m',
                        answers: { verdict: { choice: 'clean', probabilities: { clean: 0.99, defect_found: 0.01 } } },
                    }),
                };
            },
        },
    });
    assert.ok(capturedStateLen < 46_000, `Expected bounded System-1 state < 46000 chars, got ${capturedStateLen}`);

    // T11: checkConvergence treats non-array truthy findings consistently in lastPassClean
    const conv = checkConvergence([{ passNumber: 1, findings: { broken: true } }], 1);
    assert.equal(conv.isConverged, false);
    assert.equal(conv.lastPassClean, false);
});
