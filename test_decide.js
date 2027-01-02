import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    decide,
    decideBatch,
    systemOne,
    toSystemOneImageDataUrl,
    classifyArchitecturalSheet,
    classifyJobsitePhoto,
    classifyBlueprintCrop,
    calibrateChoiceLogprobs,
    evaluateDeterministicDecision,
    createSystem1Decider,
    formatLiveLastState,
    reverseSystemOneQuestion,
    averageOrderProbabilities,
    fitCalibrationThreshold,
    resolveCalibrationProfile,
    applyCalibration,
    escalationStep,
    llmEscalationStep,
    humanEscalationStep,
    escalate,
    parseDecisionGraph,
    validateDecisionGraph,
    runDecisionGraph,
    CalibrationError,
    LowConfidenceError,
    EscalationError,
    EscalationBudgetError,
    DecisionGraphError
} from './decide.js';

test('@krusch/toolkit/decide — System 1 Single-Token Logit & Logprob Suite', async (t) => {
    await t.test('1. calibrateChoiceLogprobs computes softmax probabilities over candidate tokens', () => {
        const topLogprobs = [
            { token: ' YES', logprob: -0.05 },
            { token: ' NO', logprob: -3.05 },
            { token: ' Yes', logprob: -1.20 }
        ];
        const res = calibrateChoiceLogprobs(topLogprobs, ['YES', 'NO']);
        assert.equal(res.matchedLogprobs, true);
        assert.equal(res.choice, 'YES');
        assert.ok(res.confidence > 0.94, `Expected confidence > 0.94, got ${res.confidence}`);
        assert.ok(Math.abs(res.probabilities.YES + res.probabilities.NO - 1.0) < 0.001);
    });

    await t.test('2. decide() parses OpenAI/vLLM top_logprobs and returns calibrated System 1 choice', async () => {
        const mockFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                choices: [{
                    message: { content: 'LOCAL_PACK' },
                    logprobs: {
                        content: [{
                            token: 'LOCAL_PACK',
                            logprob: -0.08,
                            top_logprobs: [
                                { token: 'LOCAL_PACK', logprob: -0.08 },
                                { token: 'STATEWIDE_STATUTE', logprob: -2.60 },
                                { token: 'ABSTAIN', logprob: -4.10 }
                            ]
                        }]
                    }
                }]
            })
        });

        const res = await decide({
            state: { jurisdiction: 'CA-OAKLAND', ordinance: 'OMC 8.22.360', tenantProtected: true },
            question: 'Which authority controls an Oakland OMI eviction notice?',
            choices: ['LOCAL_PACK', 'STATEWIDE_STATUTE', 'ABSTAIN'],
            fetchImpl: mockFetch
        });

        assert.equal(res.mode, 'logprobs');
        assert.equal(res.choice, 'LOCAL_PACK');
        assert.ok(res.confidence > 0.90);
        assert.ok(res.probabilities.LOCAL_PACK > res.probabilities.STATEWIDE_STATUTE);
    });

    await t.test('3. decide() falls back to token mode when endpoint returns single token without logprobs', async () => {
        const mockFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                choices: [{
                    message: { content: 'NO' }
                }]
            })
        });

        const res = await decide({
            state: 'Single-family home built in 2004, exempt under Costa-Hawkins.',
            question: 'Does municipal rent cap apply?',
            choices: ['YES', 'NO'],
            fetchImpl: mockFetch
        });

        assert.equal(res.mode, 'token');
        assert.equal(res.choice, 'NO');
        assert.equal(res.confidence, 0.9);
    });

    await t.test('4. decide() degrades gracefully to deterministic_fallback when endpoint is unreachable', async () => {
        const failingFetch = async () => {
            throw new Error('ECONNREFUSED');
        };

        const res = await decide({
            state: 'Oakland municipal code OMC 8.22 requires 60-day relocation payment for no-fault eviction.',
            question: 'Does Oakland municipal code require relocation payment for no-fault eviction?',
            choices: ['YES', 'NO'],
            fetchImpl: failingFetch
        });

        assert.equal(res.mode, 'deterministic_fallback');
        assert.equal(res.choice, 'YES');
        assert.ok(res.confidence > 0.5);
    });

    await t.test('5. decideBatch() and createSystem1Decider() LRU cache operate in sub-millisecond time', async () => {
        let fetchCount = 0;
        const mockFetch = async () => {
            fetchCount++;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    choices: [{
                        message: { content: 'YES' },
                        logprobs: {
                            content: [{
                                top_logprobs: [
                                    { token: 'YES', logprob: -0.02 },
                                    { token: 'NO', logprob: -4.00 }
                                ]
                            }]
                        }
                    }]
                })
            };
        };

        const decider = createSystem1Decider({ fetchImpl: mockFetch, maxCacheSize: 16 });
        const first = await decider.decide({
            state: { statute: 'Civ. Code 1950.5' },
            question: 'Is deposit return deadline 21 calendar days?'
        });
        assert.equal(first.cached, false);
        assert.equal(first.choice, 'YES');
        assert.equal(fetchCount, 1);

        const second = await decider.decide({
            state: { statute: 'Civ. Code 1950.5' },
            question: 'Is deposit return deadline 21 calendar days?'
        });
        assert.equal(second.cached, true);
        assert.equal(second.latencyMs, 0);
        assert.equal(fetchCount, 1, 'LRU cache must serve repeat System 1 query without network I/O');

        const batch = await decideBatch({
            state: { statute: 'Civ. Code 1950.5' },
            questions: [
                'Does AB 12 cap security deposits at 1 month rent?',
                { question: 'Select statutory tier', choices: ['FLOOR', 'CEILING'] }
            ],
            fetchImpl: mockFetch
        });
        assert.equal(batch.length, 2);
        assert.equal(batch[0].choice, 'YES');
    });

    await t.test('6. PriorityQueue enforces concurrency ceiling and round-robin endpoint selection under concurrent load (BUG-02)', async () => {
        const { PriorityQueue, PRIORITY } = await import('./llm-queue.js');
        const pq = new PriorityQueue(2);
        pq.endpoints = ['http://node-1:11434', 'http://node-2:11434', 'http://node-3:11434'];

        let currentInFlight = 0;
        let peakInFlight = 0;
        const seenEndpoints = [];

        const tasks = Array.from({ length: 6 }, (_, idx) =>
            pq.enqueue(async (ep) => {
                seenEndpoints.push(ep);
                currentInFlight++;
                peakInFlight = Math.max(peakInFlight, currentInFlight);
                await new Promise((r) => setTimeout(r, 10));
                currentInFlight--;
                return `${idx}:${ep}`;
            }, idx % 2 === 0 ? PRIORITY.HIGH : PRIORITY.LOW)
        );

        const results = await Promise.all(tasks);
        assert.equal(results.length, 6);
        assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);
        assert.equal(pq.active, 0);
        assert.deepEqual(seenEndpoints, [
            'http://node-1:11434',
            'http://node-2:11434',
            'http://node-3:11434',
            'http://node-1:11434',
            'http://node-2:11434',
            'http://node-3:11434'
        ]);
    });

    await t.test('7. systemOne() calls native /v1/systemone and returns choice/noul/score answers with 0 output tokens', async () => {
        let capturedUrl = '';
        let capturedBody = null;
        const mockFetch = async (url, init) => {
            capturedUrl = url;
            capturedBody = JSON.parse(init.body);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        verdict: {
                            type: 'choice',
                            choice: 'dismissed',
                            probabilities: { confirmed: 0.02, dismissed: 0.97, uncertain: 0.01 },
                            confidence: 0.87
                        },
                        has_failure: { type: 'noul', noul: 0.002 }
                    },
                    usage: { input_tokens: 680, output_tokens: 0 }
                })
            };
        };

        const res = await systemOne({
            state: 'Parameterized query $1 with Number.isSafeInteger guard',
            questions: {
                verdict: { type: 'choice', criteria: { confirmed: null, dismissed: null, uncertain: null } },
                has_failure: { type: 'noul', instructions: 'Exploitable SQLi?' }
            },
            endpoint: 'http://127.0.0.1:18080',
            model: 'vllm-d3:q4_k_m',
            fetchImpl: mockFetch
        });

        assert.equal(capturedUrl, 'http://127.0.0.1:18080/v1/systemone');
        assert.equal(capturedBody.model, 'vllm-d3:q4_k_m');
        assert.equal(res.mode, 'systemone');
        assert.equal(res.usage.output_tokens, 0);
        assert.equal(res.answers.verdict.choice, 'dismissed');
        assert.equal(res.answers.has_failure.noul, 0.002);
    });

    await t.test('8. decideBatch() with provider="systemone" evaluates all questions in ONE single /v1/systemone call', async () => {
        let calls = 0;
        const mockFetch = async (url, init) => {
            calls++;
            const body = JSON.parse(init.body);
            assert.equal(url, 'http://127.0.0.1:18080/v1/systemone');
            assert.deepEqual(Object.keys(body.questions), ['q_0', 'q_1']);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        q_0: { type: 'choice', choice: 'YES', probabilities: { YES: 0.94, NO: 0.06 }, confidence: 0.88 },
                        q_1: { type: 'choice', choice: 'HIGH', probabilities: { LOW: 0.05, HIGH: 0.95 }, confidence: 0.90 }
                    },
                    usage: { input_tokens: 412, output_tokens: 0 }
                })
            };
        };

        const batch = await decideBatch({
            state: 'Dockerfile omits npm run build',
            questions: [
                'Does this break production startup?',
                { question: 'Severity?', choices: ['LOW', 'HIGH'] }
            ],
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: mockFetch
        });

        assert.equal(calls, 1, 'decideBatch(provider=systemone) must issue exactly 1 HTTP request');
        assert.equal(batch[0].mode, 'systemone');
        assert.equal(batch[0].choice, 'YES');
        assert.equal(batch[1].choice, 'HIGH');
    });

    await t.test('9. toSystemOneImageDataUrl() and classifyArchitecturalSheet() classify multimodal blueprint views & angles in 1 pass', async () => {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
        const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
        assert.ok(toSystemOneImageDataUrl(pngHeader).startsWith('data:image/png;base64,'));
        assert.ok(toSystemOneImageDataUrl(jpegHeader).startsWith('data:image/jpeg;base64,'));
        assert.equal(toSystemOneImageDataUrl('data:image/webp;base64,AAAA'), 'data:image/webp;base64,AAAA');

        let posted = null;
        const mockFetch = async (_url, init) => {
            posted = JSON.parse(init.body);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        view_type: {
                            type: 'choice',
                            choice: 'exterior_elevation',
                            probabilities: { exterior_elevation: 0.96, floor_plan: 0.02, cross_section: 0.02 },
                            confidence: 0.94
                        },
                        elevation_angle: {
                            type: 'choice',
                            choice: 'multi_elevation_sheet',
                            probabilities: { multi_elevation_sheet: 0.91, north_or_front: 0.06, not_an_elevation: 0.03 },
                            confidence: 0.88
                        },
                        discipline: {
                            type: 'choice',
                            choice: 'architectural',
                            probabilities: { architectural: 0.98, structural: 0.02 },
                            confidence: 0.96
                        },
                        orientation: {
                            type: 'choice',
                            choice: 'upright_0',
                            probabilities: { upright_0: 0.99, rotated_90_cw: 0.01 },
                            confidence: 0.98
                        },
                        is_2d_blueprint: { type: 'noul', noul: 0.994 },
                        has_visual_defect: { type: 'noul', noul: 0.012 }
                    },
                    usage: { input_tokens: 1840, output_tokens: 0 }
                })
            };
        };

        const out = await classifyArchitecturalSheet({
            image: pngHeader,
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: mockFetch
        });

        assert.equal(Array.isArray(posted.images), true);
        assert.equal(posted.images.length, 1);
        assert.ok(posted.images[0].startsWith('data:image/png;base64,'));
        assert.equal(out.viewType, 'exterior_elevation');
        assert.equal(out.elevationAngle, 'multi_elevation_sheet');
        assert.equal(out.discipline, 'architectural');
        assert.equal(out.orientation, 'upright_0');
        assert.equal(out.is2dBlueprintProb, 0.994);
        assert.equal(out.hasVisualDefectProb, 0.012);
    });

    await t.test('10. /audit-fix regressions (T3..T9, T11): SYSTEM_ONE defaults, prefix collisions, prototype guard, retry-storm guard, wrapper validation, and cache keys', async () => {
        // T3: decide({ provider: "systemone" }) without explicit model/endpoint must route to SYSTEM_ONE_URL (:18080) + SYSTEM_ONE_MODEL
        const prevUrl = process.env.SYSTEM_ONE_URL;
        const prevModel = process.env.SYSTEM_ONE_MODEL;
        process.env.SYSTEM_ONE_URL = 'http://sys1.local:18080';
        process.env.SYSTEM_ONE_MODEL = 'vllm-d3:q4_k_m';
        try {
            let hitUrl = '';
            let hitModel = '';
            const s1Res = await decide({
                state: 'Check default routing',
                question: 'Is System-1 default used?',
                choices: ['YES', 'NO'],
                provider: 'systemone',
                fetchImpl: async (url, init) => {
                    hitUrl = url;
                    hitModel = JSON.parse(init.body).model;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            answers: { decision: { choice: 'YES', probabilities: { YES: 0.91, NO: 0.09 } } }
                        })
                    };
                }
            });
            assert.equal(hitUrl, 'http://sys1.local:18080/v1/systemone');
            assert.equal(hitModel, 'vllm-d3:q4_k_m');
            assert.equal(s1Res.mode, 'systemone');
            assert.equal(s1Res.choice, 'YES');
        } finally {
            if (prevUrl === undefined) delete process.env.SYSTEM_ONE_URL; else process.env.SYSTEM_ONE_URL = prevUrl;
            if (prevModel === undefined) delete process.env.SYSTEM_ONE_MODEL; else process.env.SYSTEM_ONE_MODEL = prevModel;
        }

        // T4 & D2: Prefix-overlapping choices ('NO' vs 'NONE', longer surface token 'WARNINGS' vs ['WARN', 'WARNING']), empty normalized choices ('+', '-'), and NaN logprobs
        const overlap = calibrateChoiceLogprobs([{ token: 'NONE', logprob: -0.01 }], ['NO', 'NONE']);
        assert.equal(overlap.choice, 'NONE');
        assert.ok(overlap.probabilities.NONE > 0.99);

        const superOverlap = calibrateChoiceLogprobs([{ token: 'WARNINGS', logprob: -0.01 }], ['WARN', 'WARNING']);
        assert.equal(superOverlap.choice, 'WARNING');
        assert.ok(superOverlap.probabilities.WARNING > 0.99);

        // D4 & D5: Empty token must not false-match empty choice, whitespace/leading-comma URL normalizes cleanly, and decideBatch rejects empty question
        const emptyTok = await decide({
            state: 'Oakland municipal code requires relocation payment',
            question: 'Does Oakland municipal code require relocation payment?',
            choices: ['YES', ''],
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ choices: [{ message: { content: '' } }] })
            })
        });
        assert.equal(emptyTok.mode, 'deterministic_fallback');
        assert.equal(emptyTok.choice, 'YES');

        let commaHitUrl = '';
        await systemOne({
            state: 's',
            endpoint: ' , http://backup.local:18080/ ',
            questions: { q: { type: 'noul' } },
            fetchImpl: async (u) => {
                commaHitUrl = String(u);
                return { ok: true, status: 200, json: async () => ({ answers: { q: { noul: 0.5 } } }) };
            }
        });
        assert.equal(commaHitUrl, 'http://backup.local:18080/v1/systemone');
        await assert.rejects(
            () => decideBatch({ state: 's', questions: [''], provider: 'systemone', fetchImpl: async () => ({}) }),
            /non-empty question/
        );

        const symChoices = calibrateChoiceLogprobs([{ token: 'YES', logprob: -0.05 }], ['+', '-']);
        assert.equal(symChoices.matchedLogprobs, false);

        const nanLogprob = calibrateChoiceLogprobs([{ token: 'YES', logprob: Number.NaN }], ['YES', 'NO']);
        assert.equal(nanLogprob.matchedLogprobs, false);

        const tokenOverlap = await decide({
            state: 'No logprobs token overlap',
            question: 'Select level',
            choices: ['NO', 'NONE'],
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ choices: [{ message: { content: 'NONE' } }] })
            })
        });
        assert.equal(tokenOverlap.mode, 'token');
        assert.equal(tokenOverlap.choice, 'NONE');

        // T5: Out-of-set choice ('toString') must not resolve Object.prototype.toString or return NaN confidence
        const protoGuard = await decide({
            state: ' test ',
            question: 'Safe?',
            choices: ['YES', 'NO'],
            provider: 'systemone',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    answers: { decision: { choice: 'toString', probabilities: { YES: 0.5, NO: 0.5 } } }
                })
            })
        });
        assert.equal(protoGuard.mode, 'deterministic_fallback');
        assert.ok(['YES', 'NO'].includes(protoGuard.choice));
        assert.ok(Number.isFinite(protoGuard.confidence));

        // T6: decideBatch({ provider: 'systemone' }) failure must NOT trigger an N-request retry storm
        let batchCalls = 0;
        const failedBatch = await decideBatch({
            state: 'Service down',
            questions: ['Q1?', 'Q2?', 'Q3?', 'Q4?'],
            provider: 'systemone',
            fetchImpl: async () => {
                batchCalls++;
                throw new Error('ECONNREFUSED');
            }
        });
        assert.equal(batchCalls, 1, 'Failed batch must fire only 1 HTTP request, not 1 + N retries');
        assert.equal(failedBatch.length, 4);
        assert.ok(failedBatch.every((r) => r.mode === 'deterministic_fallback'));

        // T7 & T8: Array answers rejected; empty wrapper { data } rejected
        await assert.rejects(
            () => systemOne({
                state: 'x',
                questions: { q: { type: 'noul' } },
                fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ answers: [] }) })
            }),
            /missing required "answers" object/
        );
        assert.throws(() => toSystemOneImageDataUrl({ data: '   ' }), /must not be empty/);
        assert.throws(() => toSystemOneImageDataUrl({ data: new Uint8Array(0) }), /must not be empty/);

        // T9 & T11: createSystem1Decider distinguishes model/provider in cache key, respects maxCacheSize=0, handles BigInt state, and returns question in decideBatch
        let modelCalls = 0;
        const dec = createSystem1Decider({
            fetchImpl: async (_u, init) => {
                modelCalls++;
                const b = JSON.parse(init.body);
                const ch = b.model === 'model-b' ? 'NO' : 'YES';
                return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: ch } }] }) };
            }
        });
        const rA = await dec.decide({ state: { id: 42n }, question: 'Allow?', model: 'model-a' });
        const rB = await dec.decide({ state: { id: 42n }, question: 'Allow?', model: 'model-b' });
        assert.equal(rA.choice, 'YES');
        assert.equal(rB.choice, 'NO');
        assert.equal(modelCalls, 2);

        const batchOut = await dec.decideBatch({ state: { id: 42n }, questions: ['Allow?'], model: 'model-a' });
        assert.equal(batchOut[0].question, 'Allow?');
        assert.equal(batchOut[0].cached, true);

        const zeroCache = createSystem1Decider({
            maxCacheSize: 0,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'YES' } }] }) })
        });
        await zeroCache.decide({ state: 's', question: 'Q?' });
        assert.equal(zeroCache.getCacheSize(), 0);
    });

    await t.test('11. classifyJobsitePhoto() and classifyBlueprintCrop() classify trades/phases/hazards and drawing callouts in 1 multimodal pass', async () => {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
        const photoOut = await classifyJobsitePhoto({
            image: pngHeader,
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        trade: { choice: 'plumbing', probabilities: { plumbing: 0.94, electrical: 0.06 } },
                        phase: { choice: 'rough_in', probabilities: { rough_in: 0.97, trim_finishes: 0.03 } },
                        capture_quality: { choice: 'usable_sharp', probabilities: { usable_sharp: 0.96, motion_blur: 0.04 } },
                        is_blurry_or_unusable: { noul: 0.03 },
                        has_code_or_safety_hazard: { noul: 0.81 },
                        shows_exposed_mep: { noul: 0.98 }
                    },
                    usage: { input_tokens: 1510, output_tokens: 0 }
                })
            })
        });
        assert.equal(photoOut.trade, 'plumbing');
        assert.equal(photoOut.tradeConfidence, 0.94);
        assert.equal(photoOut.phase, 'rough_in');
        assert.equal(photoOut.captureQuality, 'usable_sharp');
        assert.equal(photoOut.hasSafetyOrCodeHazardProb, 0.81);
        assert.equal(photoOut.showsExposedMepProb, 0.98);

        const cropOut = await classifyBlueprintCrop({
            image: pngHeader,
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3:q4_k_m',
                    answers: {
                        crop_kind: { choice: 'schedule_table', probabilities: { schedule_table: 0.95, detail_callout: 0.05 } },
                        orientation: { choice: 'upright_0', probabilities: { upright_0: 0.99 } },
                        has_scale_bar_or_text: { noul: 0.08 },
                        has_dimension_strings: { noul: 0.91 }
                    },
                    usage: { input_tokens: 1280, output_tokens: 0 }
                })
            })
        });
        assert.equal(cropOut.cropKind, 'schedule_table');
        assert.equal(cropOut.cropConfidence, 0.95);
        assert.equal(cropOut.orientation, 'upright_0');
        assert.equal(cropOut.hasDimensionStringsProb, 0.91);
    });

    await t.test('12. systemOne() scheduler-gated loraScale toggles /lora-adapters idempotently and handles edge cases', async () => {
        const sampleAnswer = {
            model: 'vllm-d3:q4_k_m',
            answers: { verdict: { choice: 'dismissed', probabilities: { confirmed: 0.1, dismissed: 0.9 } } },
            usage: { input_tokens: 120, output_tokens: 0 }
        };
        const baseQ = { verdict: { type: 'choice', criteria: { confirmed: 'real', dismissed: 'fp' } } };

        // 12a. Default (loraScale omitted): single POST /v1/systemone, zero calls to /lora-adapters
        {
            const calls = [];
            const res = await systemOne({
                state: 's',
                questions: baseQ,
                endpoint: 'http://127.0.0.1:18080',
                fetchImpl: async (url, init) => {
                    calls.push({ url, method: init?.method });
                    return { ok: true, status: 200, json: async () => sampleAnswer };
                }
            });
            assert.equal(res.ok, true);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].url, 'http://127.0.0.1:18080/v1/systemone');
        }

        // 12b. loraScale: 0 switches adapter from 0.5 -> 0 before /v1/systemone
        {
            const calls = [];
            const res = await systemOne({
                state: 's',
                questions: baseQ,
                endpoint: 'http://127.0.0.1:18080',
                loraScale: 0,
                fetchImpl: async (url, init) => {
                    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
                    if (url.endsWith('/lora-adapters') && init?.method === 'GET') {
                        return { ok: true, status: 200, json: async () => [{ id: 0, scale: 0.5 }] };
                    }
                    if (url.endsWith('/lora-adapters') && init?.method === 'POST') {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return { ok: true, status: 200, json: async () => sampleAnswer };
                }
            });
            assert.equal(res.ok, true);
            assert.equal(calls.length, 3);
            assert.equal(calls[0].url, 'http://127.0.0.1:18080/lora-adapters');
            assert.equal(calls[0].method, 'GET');
            assert.equal(calls[1].url, 'http://127.0.0.1:18080/lora-adapters');
            assert.equal(calls[1].method, 'POST');
            assert.deepEqual(calls[1].body, [{ id: 0, scale: 0 }]);
            assert.equal(calls[2].url, 'http://127.0.0.1:18080/v1/systemone');
        }

        // 12c. loraScale: 0.5 skips POST when already at 0.5
        {
            const calls = [];
            const res = await systemOne({
                state: 's',
                questions: baseQ,
                endpoint: 'http://127.0.0.1:18080',
                loraScale: 0.5,
                fetchImpl: async (url, init) => {
                    calls.push({ url, method: init?.method });
                    if (url.endsWith('/lora-adapters') && init?.method === 'GET') {
                        return { ok: true, status: 200, json: async () => [{ id: 0, scale: 0.5 }] };
                    }
                    return { ok: true, status: 200, json: async () => sampleAnswer };
                }
            });
            assert.equal(res.ok, true);
            assert.equal(calls.length, 2);
            assert.equal(calls[0].method, 'GET');
            assert.equal(calls[1].url, 'http://127.0.0.1:18080/v1/systemone');
        }

        // 12d. GET /lora-adapters 404 fails open cleanly
        {
            const calls = [];
            const res = await systemOne({
                state: 's',
                questions: baseQ,
                endpoint: 'http://127.0.0.1:18080',
                loraScale: 0,
                fetchImpl: async (url, init) => {
                    calls.push({ url, method: init?.method });
                    if (url.endsWith('/lora-adapters')) {
                        return { ok: false, status: 404, text: async () => 'Not Found' };
                    }
                    return { ok: true, status: 200, json: async () => sampleAnswer };
                }
            });
            assert.equal(res.ok, true);
            assert.equal(calls.length, 2);
            assert.equal(calls[1].url, 'http://127.0.0.1:18080/v1/systemone');
        }

        // 12e. POST /lora-adapters 500 fails closed without calling /v1/systemone
        {
            const calls = [];
            await assert.rejects(
                () => systemOne({
                    state: 's',
                    questions: baseQ,
                    endpoint: 'http://127.0.0.1:18080',
                    loraScale: 0,
                    fetchImpl: async (url, init) => {
                        calls.push({ url, method: init?.method });
                        if (url.endsWith('/lora-adapters') && init?.method === 'GET') {
                            return { ok: true, status: 200, json: async () => [{ id: 0, scale: 0.5 }] };
                        }
                        if (url.endsWith('/lora-adapters') && init?.method === 'POST') {
                            return { ok: false, status: 500, text: async () => 'adapter error' };
                        }
                        return { ok: true, status: 200, json: async () => sampleAnswer };
                    }
                }),
                /System One LoRA adapter HTTP 500/
            );
            assert.equal(calls.length, 2);
        }

        // 12f. Invalid loraScale rejects before any fetchImpl call
        {
            let fetched = false;
            const spyFetch = async () => { fetched = true; return { ok: true, status: 200, json: async () => sampleAnswer }; };
            for (const bad of [-0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
                await assert.rejects(
                    () => systemOne({ state: 's', questions: baseQ, loraScale: bad, fetchImpl: spyFetch }),
                    RangeError
                );
            }
            assert.equal(fetched, false);
        }
    });

    await t.test('13. orders: 2 averages forward & reversed option orders in ONE /v1/systemone call (choice, score, noul) and logprobs path', async () => {
        // Unit helpers
        const revChoice = reverseSystemOneQuestion({ type: 'choice', instructions: 'Pick', criteria: { a: 'A', b: 'B', c: 'C' } });
        assert.deepEqual(Object.keys(revChoice.criteria), ['c', 'b', 'a']);
        const revScore = reverseSystemOneQuestion({ type: 'score', criteria: ['low', 'mid', 'high'] });
        assert.deepEqual(revScore.criteria, ['high', 'mid', 'low']);
        const revNoul = reverseSystemOneQuestion({ type: 'noul', instructions: 'Valid?' });
        assert.equal(revNoul.type, 'choice');
        assert.deepEqual(Object.keys(revNoul.criteria), ['true', 'false']);

        const avgManual = averageOrderProbabilities({ A: 0.60, B: 0.40 }, { A: 0.30, B: 0.70 }, ['A', 'B']);
        assert.equal(avgManual.choice, 'B');
        assert.equal(avgManual.probabilities.A, 0.45);
        assert.equal(avgManual.probabilities.B, 0.55);
        assert.equal(avgManual.orderDelta, 0.3);

        // Invalid orders rejects before any network call
        let touched = false;
        await assert.rejects(
            () => systemOne({
                state: 's',
                questions: { q: { type: 'choice', criteria: { a: null, b: null } } },
                orders: 3,
                fetchImpl: async () => { touched = true; return { ok: true, json: async () => ({}) }; }
            }),
            RangeError
        );
        assert.equal(touched, false);

        // Single /v1/systemone request handles choice + score + noul with orders: 2
        let httpCalls = 0;
        let capturedWire = null;
        const mockFetch = async (_url, init) => {
            httpCalls++;
            const body = JSON.parse(init.body);
            capturedWire = body.questions;
            const keys = Object.keys(body.questions);
            assert.equal(keys.length, 6, '3 questions x 2 orders must pack into 6 wire entries in 1 call');
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3-flash:q4_k_m',
                    answers: {
                        // choice: forward leans A (0.55), reversed leans B (0.75) -> averaged favors B (0.60)
                        __s1_o2_f_0: { type: 'choice', choice: 'A', probabilities: { A: 0.55, B: 0.45 } },
                        __s1_o2_r_0: { type: 'choice', choice: 'B', probabilities: { B: 0.75, A: 0.25 } },
                        // score: ["low", "mid", "high"] vs ["high", "mid", "low"]
                        __s1_o2_f_1: { type: 'score', score: 1.8, probabilities: { '0': 0.05, '1': 0.10, '2': 0.85 } },
                        __s1_o2_r_1: { type: 'score', score: 0.25, probabilities: { '0': 0.80, '1': 0.15, '2': 0.05 } },
                        // noul: paired choice orders (false/true vs true/false)
                        __s1_o2_f_2: { type: 'choice', choice: 'true', probabilities: { false: 0.08, true: 0.92 } },
                        __s1_o2_r_2: { type: 'choice', choice: 'true', probabilities: { true: 0.84, false: 0.16 } }
                    },
                    usage: { input_tokens: 610, output_tokens: 0 }
                })
            };
        };

        const s1 = await systemOne({
            state: 'PR diff under review',
            orders: 2,
            endpoint: 'http://127.0.0.1:18080',
            questions: {
                verdict: { type: 'choice', instructions: 'Verdict?', criteria: { A: 'opt A', B: 'opt B' } },
                severity: { type: 'score', instructions: 'Severity?', criteria: ['low', 'mid', 'high'] },
                exploitable: { type: 'noul', instructions: 'Exploitable?' }
            },
            fetchImpl: mockFetch
        });

        assert.equal(httpCalls, 1);
        assert.equal(s1.orders, 2);
        assert.deepEqual(Object.keys(capturedWire.__s1_o2_f_0.criteria), ['A', 'B']);
        assert.deepEqual(Object.keys(capturedWire.__s1_o2_r_0.criteria), ['B', 'A']);
        assert.equal(s1.answers.verdict.choice, 'B');
        assert.equal(s1.answers.verdict.probabilities.B, 0.6);
        assert.equal(s1.answers.verdict.orderDelta, 0.3);
        assert.equal(s1.answers.severity.type, 'score');
        assert.equal(s1.answers.severity.probabilities['2'], 0.825);
        assert.equal(s1.answers.severity.legend['2'], 'high');
        assert.ok(s1.answers.severity.score > 1.7 && s1.answers.severity.score < 1.85);
        assert.equal(s1.answers.exploitable.type, 'noul');
        assert.equal(s1.answers.exploitable.noul, 0.88);
        assert.equal(s1.answers.exploitable.orderDelta, 0.08);

        // decide() OpenAI logprobs path with orders: 2 averages forward & reversed passes
        let oaiCalls = 0;
        const oaiRes = await decide({
            state: 'borderline prompt',
            question: 'Confirm?',
            choices: ['YES', 'NO'],
            orders: 2,
            fetchImpl: async (_url, init) => {
                oaiCalls++;
                const body = JSON.parse(init.body);
                const isReversed = body.messages[0].content.includes('NO, YES');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        choices: [{
                            logprobs: {
                                content: [{
                                    top_logprobs: isReversed
                                        ? [{ token: 'NO', logprob: -0.2 }, { token: 'YES', logprob: -1.7 }]
                                        : [{ token: 'YES', logprob: -0.5 }, { token: 'NO', logprob: -0.9 }]
                                }]
                            }
                        }]
                    })
                };
            }
        });
        assert.equal(oaiCalls, 2);
        assert.equal(oaiRes.orders, 2);
        assert.equal(oaiRes.mode, 'logprobs');
        assert.equal(oaiRes.choice, 'NO');
        assert.ok(oaiRes.orderDelta > 0.2);
    });

    await t.test('14. formatLiveLastState() produces deterministic KV-prefix-stable layouts and integrates with systemOne/decide', async () => {
        const sA = formatLiveLastState({
            instructions: 'Classify support email.',
            context: { z: 2.0, a: -0, at: new Date('2027-01-01T00:00:00.000Z'), nested: { b: 1n, a: 'ok' } },
            input: 'My door arrived cracked.',
            inputKey: 'message'
        });
        const sB = formatLiveLastState({
            instructions: 'Classify support email.',
            context: { nested: { a: 'ok', b: 1n }, at: new Date('2027-01-01T00:00:00.000Z'), a: 0, z: 2 },
            input: 'Need a refund for invoice 44.',
            inputKey: 'message'
        });
        const prefixA = sA.split('\n\nLatest:\n')[0];
        const prefixB = sB.split('\n\nLatest:\n')[0];
        assert.equal(prefixA, prefixB, 'Static prefix must be byte-identical regardless of object key insertion order');
        assert.ok(prefixA.includes('"at":"2027-01-01T00:00:00.000Z"'), 'Date instances must serialize to ISO strings');
        assert.ok(sA.endsWith('Latest:\n{"message":"My door arrived cracked."}'));
        assert.throws(() => formatLiveLastState({ context: { a: 1 } }), TypeError);

        let sentState = null;
        await systemOne({
            context: { company: 'TradesView', channel: 'email' },
            liveInput: 'Check rough-in panel clearance.',
            endpoint: 'http://127.0.0.1:18080',
            questions: { ok: { type: 'noul', instructions: 'Actionable?' } },
            fetchImpl: async (_url, init) => {
                sentState = JSON.parse(init.body).state;
                return { ok: true, status: 200, json: async () => ({ answers: { ok: { type: 'noul', noul: 0.9 } } }) };
            }
        });
        assert.ok(sentState.startsWith('Context:\n{"channel":"email","company":"TradesView"}\n\nLatest:\nCheck rough-in panel clearance.'));
    });

    await t.test('15. fitCalibrationThreshold(), resolveCalibrationProfile(), and applyCalibration() enforce tie-safe thresholds and strict per-format calibration', () => {
        const rows = [
            { confidence: 0.95, correct: true },
            { confidence: 0.90, correct: true },
            { confidence: 0.80, correct: true },
            { confidence: 0.80, correct: true },
            { confidence: 0.70, correct: false },
            { confidence: 0.70, correct: true },
            { confidence: 0.50, correct: false }
        ];
        const fitted = fitCalibrationThreshold(rows, { targetPrecision: 0.95, formatId: 'vllm-d3-flash:q4_k_m' });
        assert.equal(fitted.ok, true);
        assert.equal(fitted.threshold, 0.8);
        assert.equal(fitted.precision, 1);
        assert.equal(fitted.coverage, Number((4 / 7).toFixed(6)));
        assert.equal(fitted.formatId, 'vllm-d3-flash:q4_k_m');

        // Unreachable target precision fails closed
        assert.throws(
            () => fitCalibrationThreshold([{ confidence: 0.9, correct: false }, { confidence: 0.9, correct: true }], { targetPrecision: 0.95 }),
            CalibrationError
        );

        // Strict per-format profile refuses silently reusing another model/quant threshold
        const multiFormat = {
            threshold: 0.6,
            byFormat: {
                'vllm-d3-flash:q4_k_m': { threshold: 0.82, targetPrecision: 0.95 },
                'vllm-d3:q4_k_m': { threshold: 0.74, targetPrecision: 0.95 }
            }
        };
        assert.equal(resolveCalibrationProfile(multiFormat, { formatId: 'vllm-d3-flash:q4_k_m' }).threshold, 0.82);
        assert.throws(
            () => resolveCalibrationProfile(multiFormat, { formatId: 'unknown-quant:int4' }),
            CalibrationError
        );
        assert.equal(resolveCalibrationProfile(multiFormat, { formatId: 'unknown-quant:int4', allowFallback: true }).threshold, 0.6);

        // applyCalibration checks abstainLabels and threshold without mutating input
        const rawDec = { choice: 'UNCERTAIN', confidence: 0.99, probabilities: { YES: 0.01, UNCERTAIN: 0.99 } };
        const byLabel = applyCalibration(rawDec, 0.8, { abstainLabels: ['UNCERTAIN'] });
        assert.equal(byLabel.abstained, true);
        assert.equal(byLabel.abstainReason, 'abstain_label');

        const byThresh = applyCalibration({ choice: 'YES', confidence: 0.72, probabilities: { YES: 0.72, NO: 0.28 } }, multiFormat, { formatId: 'vllm-d3-flash:q4_k_m' });
        assert.equal(byThresh.abstained, true);
        assert.equal(byThresh.threshold, 0.82);
        assert.equal(byThresh.calibrationFormatId, 'vllm-d3-flash:q4_k_m');
    });

    await t.test('16. Fail-closed escalation chains (escalate, onLowConfidence, budgetMs, legacy escalateFn, and cache isolation)', async () => {
        // Pre-validation rejects malformed policy BEFORE calling fetchImpl
        let netCalled = false;
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                onLowConfidence: 'invalid_policy',
                fetchImpl: async () => { netCalled = true; return { ok: true, json: async () => ({}) }; }
            }),
            TypeError
        );
        assert.equal(netCalled, false);

        const lowConfFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'vllm-d3-flash:q4_k_m',
                answers: { decision: { choice: 'YES', probabilities: { YES: 0.58, NO: 0.42 }, confidence: 0.16 } },
                usage: { input_tokens: 80, output_tokens: 0 }
            })
        });

        // onLowConfidence: 'error' throws LowConfidenceError
        await assert.rejects(
            () => decide({
                state: 'ambiguous diff',
                question: 'Exploitable?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.85,
                onLowConfidence: 'error',
                fetchImpl: lowConfFetch
            }),
            LowConfidenceError
        );

        // Multi-step escalation: LLM abstains -> human resolves with full audit trail
        const stepsSeen = [];
        const resolved = await decide({
            state: 'ambiguous diff',
            question: 'Exploitable?',
            choices: ['YES', 'NO'],
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            calibration: 0.85,
            onLowConfidence: escalate([
                llmEscalationStep(async (ctx) => {
                    stepsSeen.push(`llm:${ctx.decision.choice}`);
                    return { choice: 'YES', confidence: 0.62, abstained: true };
                }, { name: 'qwen4-second-chair' }),
                humanEscalationStep(async (ctx) => {
                    stepsSeen.push(`human:${ctx.escalations.length}`);
                    return 'NO';
                })
            ], { budgetMs: 5000 }),
            fetchImpl: lowConfFetch
        });
        assert.deepEqual(stepsSeen, ['llm:YES', 'human:2']);
        assert.equal(resolved.choice, 'NO');
        assert.equal(resolved.abstained, false);
        assert.equal(resolved.escalated, true);
        assert.equal(resolved.decidedBy, 'human');
        assert.equal(resolved.escalations.length, 2);
        assert.equal(resolved.escalations[0].decidedBy, 'vllm-d3-flash:q4_k_m');
        assert.equal(resolved.escalations[1].decidedBy, 'qwen4-second-chair');

        // Fail-closed: step returning choice outside allowed choices throws EscalationError
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                choices: ['YES', 'NO'],
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.85,
                onLowConfidence: escalate([escalationStep('bad-step', () => 'MAYBE')]),
                fetchImpl: lowConfFetch
            }),
            EscalationError
        );

        // Fail-closed: step exceeding budgetMs throws EscalationBudgetError
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                choices: ['YES', 'NO'],
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.85,
                onLowConfidence: escalate([
                    escalationStep('slow-step', () => new Promise((r) => setTimeout(() => r('NO'), 250)))
                ], { budgetMs: 25 }),
                fetchImpl: lowConfFetch
            }),
            EscalationBudgetError
        );

        // Legacy confidenceThreshold + escalateFn compatibility
        const legacyRes = await decide({
            state: 's',
            question: 'Q?',
            choices: ['YES', 'NO'],
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            confidenceThreshold: 0.85,
            escalateFn: () => 'NO',
            fetchImpl: lowConfFetch
        });
        assert.equal(legacyRes.choice, 'NO');
        assert.equal(legacyRes.escalated, true);
        assert.equal(legacyRes.decidedBy, 'escalateFn');

        // createSystem1Decider isolates orders: 1 vs orders: 2 keys and never caches escalated answers
        let deciderFetches = 0;
        const decider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                deciderFetches++;
                const body = JSON.parse(init.body);
                const answers = Object.fromEntries(
                    Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.92, NO: 0.08 } }])
                );
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
            }
        });
        await decider.decide({ state: 's', question: 'Q?', orders: 1 });
        await decider.decide({ state: 's', question: 'Q?', orders: 2 });
        assert.equal(deciderFetches, 2, 'orders: 1 and orders: 2 must use distinct LRU cache keys');

        const escDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            calibration: 0.9,
            onLowConfidence: escalate([humanEscalationStep(() => 'NO')]),
            fetchImpl: lowConfFetch
        });
        const e1 = await escDecider.decide({ state: 's', question: 'Q?' });
        assert.equal(e1.escalated, true);
        assert.equal(escDecider.getCacheSize(), 0, 'Escalated decisions must not be cached in System 1 LRU');
    });

    await t.test('17. Declarative YAML decision graphs (parseDecisionGraph, cycle checks, batched stages, short-circuiting, escalation)', async () => {
        // Static validation: cycle detection & reserved keys
        assert.throws(
            () => validateDecisionGraph({
                graph: 'cyclic',
                nodes: {
                    a: { question: 'A?', when: { node: 'b', is: 'YES' } },
                    b: { question: 'B?', when: { node: 'a', is: 'YES' } }
                }
            }),
            (err) => err instanceof DecisionGraphError && /cycle:.*a -> b -> a|b -> a -> b/.test(err.message)
        );
        assert.throws(
            () => validateDecisionGraph({
                graph: 'bad_proto',
                nodes: { constructor: { question: 'Bad?' } }
            }),
            DecisionGraphError
        );

        const supportYaml = `
graph: support_intake
version: "1.0.0"
params:
  - company
  - teams
nodes:
  kind:
    question: Is this message spam or legitimate?
    choices:
      - legitimate
      - spam
  team:
    question: Which team should handle this?
    labels:
      param: teams
    orders: 2
    calibration: 0.75
    when:
      node: kind
      is: legitimate
  urgency:
    type: score
    question: How urgent is this message?
    criteria:
      - low
      - normal
      - critical
    when:
      node: kind
      is: legitimate
  ticket:
    code: makeTicket
    after:
      - team
      - urgency
    when:
      all:
        - node: kind
          is: legitimate
        - node: team
          abstained: false
outputs:
  - kind
  - team
  - urgency
  - ticket
`;
        const compiled = parseDecisionGraph(supportYaml);
        assert.equal(compiled.id, 'support_intake');
        assert.deepEqual(compiled.order, ['kind', 'team', 'urgency', 'ticket']);

        // Pre-flight rejects missing code handler or policy targeting code node before stage 0
        let calledOnBadPreflight = false;
        await assert.rejects(
            () => runDecisionGraph(compiled, {
                input: 'hello',
                params: { company: 'Acme', teams: { deliveries: 'Shipping', refunds: 'Billing' } },
                code: {},
                endpoint: 'http://127.0.0.1:18080',
                fetchImpl: async () => { calledOnBadPreflight = true; return { ok: true, json: async () => ({}) }; }
            }),
            DecisionGraphError
        );
        await assert.rejects(
            () => runDecisionGraph(compiled, {
                input: 'hello',
                params: { company: 'Acme', teams: { deliveries: 'Shipping', refunds: 'Billing' } },
                code: { makeTicket: () => ({}) },
                policies: { ticket: 'error' },
                endpoint: 'http://127.0.0.1:18080',
                fetchImpl: async () => { calledOnBadPreflight = true; return { ok: true, json: async () => ({}) }; }
            }),
            DecisionGraphError
        );
        assert.equal(calledOnBadPreflight, false);

        // Path A: Legitimate message -> stage 1 (kind), stage 2 batches team(orders=2) + urgency into ONE HTTP call, stage 3 code node
        const stageBodies = [];
        const legitRun = await runDecisionGraph(compiled, {
            input: 'My wardrobe arrived crushed!',
            context: { channel: 'email' },
            params: {
                company: 'FurnitureCo',
                teams: { deliveries: 'Shipping & damaged deliveries', refunds: 'Refunds & billing' }
            },
            code: {
                makeTicket: ({ nodes }) => ({
                    assignedTeam: nodes.team.choice,
                    urgencyScore: nodes.urgency.score
                })
            },
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                stageBodies.push(body);
                if (body.questions.kind) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            model: 'vllm-d3-flash:q4_k_m',
                            answers: { kind: { choice: 'legitimate', probabilities: { legitimate: 0.99, spam: 0.01 } } }
                        })
                    };
                }
                // Stage 2: team (2 orders: __b_0_f, __b_0_r) + urgency (1 order) in ONE request!
                assert.ok(body.questions.__b_0_f && body.questions.__b_0_r && body.questions.urgency);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3-flash:q4_k_m',
                        answers: {
                            __b_0_f: { choice: 'deliveries', probabilities: { deliveries: 0.94, refunds: 0.06 } },
                            __b_0_r: { choice: 'deliveries', probabilities: { refunds: 0.10, deliveries: 0.90 } },
                            urgency: { type: 'score', score: 1.85, probabilities: { '0': 0.02, '1': 0.11, '2': 0.87 }, confidence: 0.86 }
                        }
                    })
                };
            }
        });

        assert.equal(legitRun.ok, true);
        assert.equal(legitRun.systemOneCalls, 2, '3 decision nodes across 2 stages must execute in exactly 2 HTTP calls');
        assert.equal(legitRun.outputs.kind.choice, 'legitimate');
        assert.equal(legitRun.outputs.team.choice, 'deliveries');
        assert.equal(legitRun.outputs.team.orders, 2);
        assert.equal(legitRun.outputs.team.probabilities.deliveries, 0.92);
        assert.equal(legitRun.outputs.urgency.score, 1.85);
        assert.deepEqual(legitRun.outputs.ticket.value, { assignedTeam: 'deliveries', urgencyScore: 1.85 });

        // Path B: Spam short-circuits downstream nodes cleanly in 1 HTTP call
        let spamCalls = 0;
        let ticketCalled = false;
        const spamRun = await runDecisionGraph(compiled, {
            input: 'WIN FREE CRYPTO NOW CLICK HERE',
            params: {
                company: 'FurnitureCo',
                teams: { deliveries: 'Shipping', refunds: 'Billing' }
            },
            code: {
                makeTicket: () => { ticketCalled = true; return {}; }
            },
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async () => {
                spamCalls++;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3-flash:q4_k_m',
                        answers: { kind: { choice: 'spam', probabilities: { legitimate: 0.01, spam: 0.99 } } }
                    })
                };
            }
        });
        assert.equal(spamCalls, 1);
        assert.equal(ticketCalled, false);
        assert.equal(spamRun.outputs.kind.choice, 'spam');
        assert.equal(spamRun.outputs.team.skipped, true);
        assert.equal(spamRun.outputs.urgency.skipped, true);
        assert.equal(spamRun.outputs.ticket.skipped, true);
    });

    await t.test('18. R01 regressions: fail-closed policy propagation, strict nested calibration, responding model identity, exact thresholds', async () => {
        // Policy errors must propagate out of BOTH native /v1/systemone and OpenAI paths (never swallowed into fallback)
        const lowConfSystemOne = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'model-a',
                answers: { decision: { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } } }
            })
        });
        await assert.rejects(
            () => decide({
                state: 'ready',
                question: 'ready?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                model: 'model-a',
                calibration: 0.8,
                onLowConfidence: 'error',
                fetchImpl: lowConfSystemOne
            }),
            LowConfidenceError
        );

        const lowConfOpenAi = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'openai-a',
                choices: [{
                    message: { content: 'YES' },
                    logprobs: {
                        content: [{
                            token: 'YES',
                            logprob: Math.log(0.55),
                            top_logprobs: [
                                { token: 'YES', logprob: Math.log(0.55) },
                                { token: 'NO', logprob: Math.log(0.45) }
                            ]
                        }]
                    }
                }]
            })
        });
        await assert.rejects(
            () => decide({
                state: 'ready',
                question: 'ready?',
                provider: 'openai',
                endpoint: 'http://127.0.0.1:11434',
                model: 'openai-a',
                calibration: 0.8,
                onLowConfidence: 'error',
                fetchImpl: lowConfOpenAi
            }),
            LowConfidenceError
        );

        // Failing escalation handler executes exactly once (never retried via fallback catch)
        let handlerCalls = 0;
        await assert.rejects(
            () => decide({
                state: 'ready',
                question: 'ready?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                model: 'model-a',
                calibration: 1,
                onLowConfidence: escalate([escalationStep('boom', () => {
                    handlerCalls++;
                    throw new Error('step failed');
                })]),
                fetchImpl: lowConfSystemOne
            }),
            EscalationError
        );
        assert.equal(handlerCalls, 1, 'Throwing escalation handler must run exactly once');

        // Nested byFormat mismatch fails closed with CalibrationError; fallback marks usedFallback: true
        assert.throws(
            () => resolveCalibrationProfile({ byFormat: { A: { threshold: 0.8, formatId: 'B' } } }, { model: 'A' }),
            CalibrationError
        );
        const fbNoModel = resolveCalibrationProfile({ threshold: 0.7, byFormat: { A: 0.8 } }, { allowFallback: true });
        assert.equal(fbNoModel.usedFallback, true);
        const fbUnknownModel = resolveCalibrationProfile({ threshold: 0.7, byFormat: { A: 0.8 } }, { model: 'Z', allowFallback: true });
        assert.equal(fbUnknownModel.usedFallback, true);

        // Recalibration clears stale abstention and format metadata
        const firstCal = applyCalibration({ choice: 'YES', confidence: 0.55 }, { byFormat: { A: 0.8 } }, { model: 'A' });
        assert.equal(firstCal.abstained, true);
        assert.equal(firstCal.calibrationFormatId, 'A');
        assert.ok(firstCal.abstainReason);
        const secondCal = applyCalibration(firstCal, 0.1);
        assert.equal(secondCal.abstained, false);
        assert.equal(secondCal.abstainReason, undefined);
        assert.equal(secondCal.calibrationFormatId, undefined);
        assert.equal(secondCal.threshold, 0.1);

        // Responding model identity overrides requested alias for byFormat calibration
        const respModelBFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'B',
                answers: { decision: { choice: 'YES', probabilities: { YES: 0.85, NO: 0.15 } } }
            })
        });
        const mismatchedApplied = await decide({
            state: 's',
            question: 'Q?',
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            model: 'A',
            calibration: { byFormat: { A: 0.8, B: 0.9 } },
            fetchImpl: respModelBFetch
        });
        assert.equal(mismatchedApplied.abstained, true);
        assert.equal(mismatchedApplied.threshold, 0.9);
        assert.equal(mismatchedApplied.calibrationFormatId, 'B');

        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                model: 'A',
                calibration: { byFormat: { A: 0.8 } },
                fetchImpl: respModelBFetch
            }),
            CalibrationError
        );

        // fitCalibrationThreshold preserves exact unrounded threshold so replay matches reported precision & coverage
        const tightRows1 = [
            { confidence: 0.8000004, correct: true },
            { confidence: 0.8000001, correct: false }
        ];
        const fit1 = fitCalibrationThreshold(tightRows1, { targetPrecision: 1.0, minCoverage: 0.5 });
        assert.equal(fit1.threshold, 0.8000004);
        const accepted1 = tightRows1.filter((r) => r.confidence >= fit1.threshold);
        assert.equal(accepted1.length, 1);
        assert.equal(accepted1[0].correct, true);

        const tightRows2 = [
            { confidence: 0.8000006, correct: true },
            { confidence: 0.8000001, correct: false }
        ];
        const fit2 = fitCalibrationThreshold(tightRows2, { targetPrecision: 1.0, minCoverage: 0.5 });
        assert.equal(fit2.threshold, 0.8000006);
        assert.equal(tightRows2.filter((r) => r.confidence >= fit2.threshold).length, 1);

        const fitThird = fitCalibrationThreshold([
            { confidence: 2 / 3, correct: true },
            { confidence: 0.5, correct: false }
        ], { targetPrecision: 1.0, minCoverage: 0.5 });
        assert.equal(fitThird.threshold, 2 / 3);
    });

    await t.test('19. R01 regressions: numeric 2-order reversal, unrounded precision, distribution bounds, singleton rejection, and live-last normalization', async () => {
        // Integer-like choice keys genuinely reverse presentation order on the wire under orders: 2
        let numericPayload = null;
        const numRes = await systemOne({
            state: 'choose option',
            orders: 2,
            endpoint: 'http://127.0.0.1:18080',
            questions: {
                pick: {
                    type: 'choice',
                    instructions: 'Pick 0 or 1',
                    criteria: { '0': 'alpha', '1': 'bravo' }
                }
            },
            fetchImpl: async (_url, init) => {
                numericPayload = JSON.parse(init.body);
                const fwdKeys = Object.keys(numericPayload.questions.__s1_o2_f_0.criteria);
                const revKeys = Object.keys(numericPayload.questions.__s1_o2_r_0.criteria);
                assert.deepEqual(revKeys, [...fwdKeys].reverse(), 'Wire criteria keys must genuinely reverse even for numeric labels');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3-flash:q4_k_m',
                        answers: {
                            __s1_o2_f_0: { choice: fwdKeys[0], probabilities: { [fwdKeys[0]]: 0.7, [fwdKeys[1]]: 0.3 } },
                            __s1_o2_r_0: { choice: fwdKeys[0], probabilities: { [fwdKeys[1]]: 0.2, [fwdKeys[0]]: 0.8 } }
                        }
                    })
                };
            }
        });
        assert.equal(numRes.answers.pick.choice, '0');
        assert.equal(numRes.answers.pick.probabilities['0'], 0.75);
        assert.equal(numRes.answers.pick.probabilities['1'], 0.25);

        // Unrounded OpenAI 2-order argmax: 0.49999 vs 0.50001 must pick NO (not flip to YES via premature rounding)
        const tightOpenAiRes = await decide({
            state: 'edge',
            question: 'Q?',
            choices: ['YES', 'NO'],
            orders: 2,
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'openai-edge',
                    choices: [{
                        message: { content: 'NO' },
                        logprobs: {
                            content: [{
                                token: 'NO',
                                logprob: Math.log(0.50001),
                                top_logprobs: [
                                    { token: 'YES', logprob: Math.log(0.49999) },
                                    { token: 'NO', logprob: Math.log(0.50001) }
                                ]
                            }]
                        }
                    }]
                })
            })
        });
        assert.equal(tightOpenAiRes.choice, 'NO');

        // Unrounded 2-order noul and score precision (uniform 3-level score === 1; 7-level score <= 6)
        const scoreNoulRes = await systemOne({
            state: 's',
            orders: 2,
            endpoint: 'http://127.0.0.1:18080',
            questions: {
                flag: { type: 'noul', instructions: 'Flag?' },
                tri: { type: 'score', instructions: 'Tri?', criteria: ['low', 'mid', 'high'] },
                seven: { type: 'score', instructions: 'Seven?', criteria: ['0', '1', '2', '3', '4', '5', '6'] }
            },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3-flash:q4_k_m',
                    answers: {
                        __s1_o2_f_0: { probabilities: { false: 0.50001, true: 0.49999 } },
                        __s1_o2_r_0: { probabilities: { true: 0.49999, false: 0.50001 } },
                        __s1_o2_f_1: { probabilities: { '0': 1 / 3, '1': 1 / 3, '2': 1 / 3 } },
                        __s1_o2_r_1: { probabilities: { '0': 1 / 3, '1': 1 / 3, '2': 1 / 3 } },
                        __s1_o2_f_2: { probabilities: { '0': 0, '1': 0, '2': 0, '3': 0, '4': 0, '5': 0, '6': 1 } },
                        __s1_o2_r_2: { probabilities: { '0': 1, '1': 0, '2': 0, '3': 0, '4': 0, '5': 0, '6': 0 } }
                    }
                })
            })
        });
        assert.equal(scoreNoulRes.answers.flag.rawNoul < 0.5, true);
        assert.equal(scoreNoulRes.answers.tri.score, 1);
        assert.ok(scoreNoulRes.answers.seven.score <= 6);

        // averageOrderProbabilities strict validation (empty rev, out-of-range >1, duplicate keys)
        assert.throws(() => averageOrderProbabilities({ A: 0.9, B: 0.1 }, {}, ['A', 'B']), RangeError);
        assert.throws(() => averageOrderProbabilities({ A: 2, B: 0 }, { A: 0, B: 1 }, ['A', 'B']), RangeError);
        assert.throws(() => averageOrderProbabilities({ A: 0.5, B: 0.5 }, { A: 0.5, B: 0.5 }, ['A', 'A', 'B']), RangeError);

        // Explicit singleton choices are rejected consistently (never silently converted to YES/NO)
        await assert.rejects(
            () => decide({ state: 's', question: 'Q?', choices: ['ops'], endpoint: 'http://127.0.0.1:18080' }),
            RangeError
        );
        const singletonGraph = validateDecisionGraph({
            graph: 'singleton_team',
            params: ['teams'],
            nodes: { team: { question: 'Which team?', labels: { param: 'teams' } } }
        });
        await assert.rejects(
            () => runDecisionGraph(singletonGraph, { input: 'hi', params: { teams: ['ops'] } }),
            DecisionGraphError
        );

        // Live-last normalization: depth guard (10,000 nested objects -> RangeError), Map/Set/Date/DataView/circular class/__proto__
        let deep = { leaf: 1 };
        for (let i = 0; i < 10_000; i++) deep = { a: deep };
        assert.throws(() => formatLiveLastState({ input: deep }), RangeError);

        class CustomBox {
            constructor(a, b) {
                this.b = b;
                this.a = a;
                this.self = this;
            }
        }
        const protoObj = Object.defineProperty({}, '__proto__', { value: 'data', enumerable: true });
        const dv = new DataView(new Uint8Array([1, 2, 3, 4]).buffer);
        const formattedComplex = formatLiveLastState({
            context: new Map([['k', 'v']]),
            input: {
                set: new Set([1, 2]),
                when: new Date('2027-01-01T00:00:00.000Z'),
                box: new CustomBox(1, 2),
                protoObj,
                dv
            }
        });
        assert.ok(formattedComplex.includes('"$type":"Map"'));
        assert.ok(formattedComplex.includes('"__proto__":"data"'));
        assert.ok(formattedComplex.includes('"[Circular]"'));
        assert.ok(formattedComplex.includes('"$type":"DataView"'));
        assert.ok(formattedComplex.includes('2027-01-01T00:00:00.000Z'));
    });

    await t.test('20. R01 regressions: escalation deadlines/signals/validation and createSystem1Decider LRU isolation', async () => {
        const lowConfFetch = async (_url, init) => {
            const body = JSON.parse(init.body);
            const answers = Object.fromEntries(
                Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } }])
            );
            return { ok: true, status: 200, json: async () => ({ model: body.model || 'm-default', answers }) };
        };

        // Standalone event-loop test: referenced budget timer delivers EscalationBudgetError (never exits with code 13)
        const testDir = path.dirname(fileURLToPath(import.meta.url));
        const standaloneOut = execFileSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { decide, escalate, escalationStep, EscalationBudgetError } from './decide.js';
const lowFetch = async () => ({ ok: true, status: 200, json: async () => ({ model: 'm', answers: { decision: { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } } } }) });
try {
  await decide({ state: 's', question: 'Q?', provider: 'systemone', endpoint: 'http://127.0.0.1:18080', calibration: 0.9, onLowConfidence: escalate([escalationStep('hang', () => new Promise(() => {}))], { budgetMs: 25 }), fetchImpl: lowFetch });
  process.exit(2);
} catch (err) {
  if (err instanceof EscalationBudgetError) { console.log('CAUGHT_BUDGET_ERR'); process.exit(0); }
  console.error(err);
  process.exit(3);
}`
            ],
            { cwd: testDir, encoding: 'utf8', timeout: 5000 }
        );
        assert.ok(standaloneOut.includes('CAUGHT_BUDGET_ERR'));

        // Sync busy-wait step exceeding budgetMs throws EscalationBudgetError
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.9,
                onLowConfidence: escalate([escalationStep('sync-slow', () => {
                    const end = Date.now() + 15;
                    while (Date.now() < end) { /* busy wait */ }
                    return 'NO';
                })], { budgetMs: 2 }),
                fetchImpl: lowConfFetch
            }),
            EscalationBudgetError
        );

        // Aborting caller signal promptly cancels a hanging unbudgeted escalation step
        const abortCtrl = new AbortController();
        const abortReason = new Error('caller cancelled escalation');
        setTimeout(() => abortCtrl.abort(abortReason), 20);
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.9,
                signal: abortCtrl.signal,
                onLowConfidence: escalate([escalationStep('hang', () => new Promise(() => {}))]),
                fetchImpl: lowConfFetch
            }),
            (err) => err === abortReason
        );

        // Multi-step escalation latencyMs must not double-count earlier steps
        const tMultiStart = performance.now();
        const multiRes = await decide({
            state: 's',
            question: 'Q?',
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            calibration: 0.9,
            onLowConfidence: escalate([
                escalationStep('step1', async () => {
                    await new Promise((r) => setTimeout(r, 35));
                    return { choice: 'YES', confidence: 0.5, abstained: true };
                }),
                escalationStep('step2', () => 'NO')
            ]),
            fetchImpl: lowConfFetch
        });
        const multiWallMs = performance.now() - tMultiStart;
        assert.equal(multiRes.choice, 'NO');
        assert.ok(multiRes.latencyMs <= multiWallMs + 15, `Expected single-counted latencyMs <= ${multiWallMs.toFixed(1)} + 15, got ${multiRes.latencyMs}`);

        // Malformed NaN confidence rejected; omitted probabilities with explicit confidence stays consistent
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.9,
                onLowConfidence: escalate([escalationStep('nan-step', () => ({ choice: 'YES', confidence: NaN }))]),
                fetchImpl: lowConfFetch
            }),
            EscalationError
        );
        const partialConfRes = await decide({
            state: 's',
            question: 'Q?',
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            calibration: 0.9,
            onLowConfidence: escalate([escalationStep('partial', () => ({ choice: 'YES', confidence: 0.3 }))]),
            fetchImpl: lowConfFetch
        });
        assert.equal(partialConfRes.confidence, 0.3);
        assert.equal(partialConfRes.probabilities.YES, 0.3);
        assert.equal(partialConfRes.probabilities.NO, 0.7);

        // Structurally supplied invalid policy fails preflight before inference
        let calledOnBadPolicy = false;
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                onLowConfidence: {
                    kind: 'escalate_policy',
                    steps: [{ kind: 'escalation_step', name: '   ', handler: () => 'YES' }],
                    budgetMs: NaN
                },
                fetchImpl: async () => { calledOnBadPolicy = true; return { ok: true, json: async () => ({}) }; }
            }),
            TypeError
        );
        assert.equal(calledOnBadPolicy, false);

        // Circular state never collapses unrelated LRU keys
        const circState = { tag: 'x' };
        circState.self = circState;
        const circDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const q = body.questions.decision;
                const firstKey = Object.keys(q.criteria)[0];
                const probs = Object.fromEntries(Object.keys(q.criteria).map((k, i) => [k, i === 0 ? 0.95 : 0.05]));
                return { ok: true, status: 200, json: async () => ({ model: body.model, answers: { decision: { choice: firstKey, probabilities: probs } } }) };
            }
        });
        const c1 = await circDecider.decide({ state: circState, question: 'first', model: 'A', choices: ['YES', 'NO'] });
        const c2 = await circDecider.decide({ state: circState, question: 'second', model: 'B', choices: ['ALPHA', 'BETA'] });
        assert.equal(c1.choice, 'YES');
        assert.equal(c2.choice, 'ALPHA');

        // Cached abstention under 'return' still enforces 'error', escalate(...), and strict allowCalibrationFallback: false on repeat hits
        const policyDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            model: 'A',
            fetchImpl: lowConfFetch
        });
        const p1 = await policyDecider.decide({ state: 'p', question: 'Q?', calibration: { threshold: 0.8, byFormat: { OTHER: 0.9 } }, allowCalibrationFallback: true });
        assert.equal(p1.abstained, true);
        assert.equal(p1.cached, false);
        await assert.rejects(
            () => policyDecider.decide({ state: 'p', question: 'Q?', calibration: 0.8, onLowConfidence: 'error' }),
            LowConfidenceError
        );
        const pEsc = await policyDecider.decide({ state: 'p', question: 'Q?', calibration: 0.8, onLowConfidence: escalate([humanEscalationStep(() => 'NO')]) });
        assert.equal(pEsc.choice, 'NO');
        assert.equal(pEsc.escalated, true);
        assert.equal(pEsc.cached, false);
        await assert.rejects(
            () => policyDecider.decide({ state: 'p', question: 'Q?', calibration: { threshold: 0.8, byFormat: { OTHER: 0.9 } }, allowCalibrationFallback: false }),
            CalibrationError
        );

        // Changing process.env.SYSTEM_ONE_MODEL separates cache keys, and decideBatch inherits default state/criteria & isolates per-question models
        const prevEnvModel = process.env.SYSTEM_ONE_MODEL;
        try {
            const seenModels = [];
            const envDecider = createSystem1Decider({
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                state: 'default-state',
                criteria: { up: 'go up', down: 'go down' },
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    seenModels.push({ model: body.model, state: body.state, questions: body.questions });
                    const answers = Object.fromEntries(
                        Object.entries(body.questions).map(([k, q]) => {
                            const keys = Object.keys(q.criteria);
                            return [k, { choice: keys[0], probabilities: Object.fromEntries(keys.map((c, i) => [c, i === 0 ? 0.92 : 0.08])) }];
                        })
                    );
                    return { ok: true, status: 200, json: async () => ({ model: body.model, answers }) };
                }
            });
            process.env.SYSTEM_ONE_MODEL = 'env-model-1';
            await envDecider.decide({ question: 'Dir?' });
            process.env.SYSTEM_ONE_MODEL = 'env-model-2';
            await envDecider.decide({ question: 'Dir?' });
            assert.deepEqual(seenModels.map((s) => s.model), ['env-model-1', 'env-model-2']);

            const batchOut = await envDecider.decideBatch({
                questions: [
                    'Dir?',
                    { question: 'Override?', choices: ['LEFT', 'RIGHT'], model: 'model-B' }
                ]
            });
            assert.equal(batchOut[0].choice, 'up');
            assert.equal(batchOut[0].cached, true);
            assert.equal(batchOut[1].choice, 'LEFT');
            assert.equal(seenModels[2].model, 'model-B');
            assert.equal(seenModels[2].state, 'default-state');
            assert.deepEqual(Object.keys(seenModels[2].questions.m_0.criteria), ['LEFT', 'RIGHT']);
        } finally {
            if (prevEnvModel === undefined) delete process.env.SYSTEM_ONE_MODEL;
            else process.env.SYSTEM_ONE_MODEL = prevEnvModel;
        }
    });

    await t.test('21. R01 regressions: collision-free graph batching, deep iterative DAG, strict compile checks, typed fallback/escalation, snapshot isolation', async () => {
        // Collision-free wire keys when a same-stage node is literally named "__b_0_f"
        const collisionGraph = validateDecisionGraph({
            graph: 'wire_collision_safe',
            nodes: {
                a: { question: 'Ready A?', orders: 2 },
                __b_0_f: { question: 'Other B?' }
            }
        });
        const colRun = await runDecisionGraph(collisionGraph, {
            input: 'payload',
            context: 'Static string context preserved',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                assert.ok(body.state.includes('Static string context preserved'), 'String context must not be dropped');
                assert.equal(Object.keys(body.questions).length, 3, '2-order node + colliding 1-order sibling must produce 3 distinct wire keys');
                const answers = {};
                for (const [k, q] of Object.entries(body.questions)) {
                    if (q.instructions === 'Ready A?') {
                        answers[k] = { choice: 'YES', probabilities: { YES: 0.8, NO: 0.2 } };
                    } else {
                        answers[k] = { choice: 'NO', probabilities: { YES: 0.1, NO: 0.9 } };
                    }
                }
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
            }
        });
        assert.equal(colRun.systemOneCalls, 1);
        assert.equal(colRun.outputs.a.choice, 'YES');
        assert.equal(colRun.outputs.a.probabilities.YES, 0.8);
        assert.equal(colRun.outputs.__b_0_f.choice, 'NO');
        assert.equal(colRun.outputs.__b_0_f.probabilities.NO, 0.9);

        // One malformed 2-order response in a stage must NOT discard valid sibling answers
        const partialMalformedGraph = validateDecisionGraph({
            graph: 'partial_malformed',
            nodes: {
                sibling: { question: 'Valid sibling?' },
                broken: { question: 'Broken two-order?', orders: 2 }
            }
        });
        const pmRun = await runDecisionGraph(partialMalformedGraph, {
            input: 's',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const answers = { sibling: { choice: 'NO', probabilities: { YES: 0.1, NO: 0.9 } } };
                // Intentionally omit broken's reversed answer
                const fwdKey = Object.keys(body.questions).find((k) => k !== 'sibling');
                answers[fwdKey] = { choice: 'YES', probabilities: { YES: 0.8, NO: 0.2 } };
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
            }
        });
        assert.equal(pmRun.outputs.sibling.mode, 'systemone');
        assert.equal(pmRun.outputs.sibling.choice, 'NO');
        assert.equal(pmRun.outputs.broken.mode, 'deterministic_fallback');

        // Iterative DFS handles 5,000-node acyclic DAG without stack overflow
        const deepNodes = {};
        for (let i = 0; i < 5000; i++) {
            deepNodes[`n${i}`] = i < 4999
                ? { question: `Q${i}?`, after: [`n${i + 1}`] }
                : { question: `Q${i}?` };
        }
        const deepCompiled = validateDecisionGraph({ graph: 'deep_5000', nodes: deepNodes });
        assert.equal(deepCompiled.order.length, 5000);
        assert.equal(deepCompiled.order[0], 'n4999');
        assert.equal(deepCompiled.order[4999], 'n0');

        // Compile-time & preflight safety checks
        assert.throws(() => validateDecisionGraph({ graph: 'bad_code_ctor', nodes: { c: { code: 'constructor' } } }), DecisionGraphError);
        const inheritedCodeGraph = validateDecisionGraph({ graph: 'bad_code_toString', nodes: { c: { code: 'toString' } } });
        await assert.rejects(
            () => runDecisionGraph(inheritedCodeGraph, { input: 'x', code: {} }),
            DecisionGraphError
        );
        assert.throws(() => validateDecisionGraph({
            graph: 'bad_pred_on_code',
            nodes: {
                c: { code: 'compute' },
                d: { question: 'D?', when: { node: 'c', abstained: false } }
            }
        }), DecisionGraphError);
        assert.throws(() => validateDecisionGraph({
            graph: 'bad_any_null',
            nodes: { a: { question: 'A?' }, b: { question: 'B?', when: { any: [null] } } }
        }), DecisionGraphError);
        assert.throws(() => validateDecisionGraph({
            graph: 'bad_mixed_when',
            nodes: { a: { question: 'A?' }, b: { question: 'B?', when: { all: [{ node: 'a', is: 'YES' }], any: [{ node: 'a', is: 'NO' }] } } }
        }), DecisionGraphError);
        assert.throws(() => validateDecisionGraph({
            graph: 'bad_inferred_param',
            nodes: { a: { question: 'A?', labels: { param: 'constructor' } } }
        }), DecisionGraphError);

        // Skipped dependency under `not` stays skipped; BigInt/circular code values do not throw in condition diagnostics;
        // snapshot immutability; compiled graph immutability; final code abort propagation
        const mutableWhen = { node: 'gate', is: 'YES' };
        const diagGraph = validateDecisionGraph({
            graph: 'diag_and_isolation',
            nodes: {
                gate: { question: 'Open gate?' },
                skippedBranch: { question: 'Never runs?', when: mutableWhen },
                notSkipped: { question: 'Should skip when dep skipped?', when: { not: { node: 'skippedBranch', is: 'YES' } } },
                bigCode: { code: 'makeBig' },
                afterBig: { question: 'After big?', when: { node: 'bigCode', is: 1 } },
                mutator: { code: 'mutateDep', after: ['bigCode'] }
            }
        });
        mutableWhen.is = 'NO'; // Mutating input object after compilation must NOT affect compiled graph!

        const diagRun = await runDecisionGraph(diagGraph, {
            input: 's',
            endpoint: 'http://127.0.0.1:18080',
            code: {
                makeBig: () => {
                    const obj = { amount: 1, big: 2n };
                    obj.self = obj;
                    return obj;
                },
                mutateDep: ({ nodes }) => {
                    nodes.bigCode.value.amount = 999;
                    return { saw: nodes.bigCode.value.amount };
                }
            },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3-flash:q4_k_m',
                    answers: { gate: { choice: 'NO', probabilities: { YES: 0.05, NO: 0.95 } } }
                })
            })
        });
        assert.equal(diagRun.outputs.skippedBranch.skipped, true);
        assert.equal(diagRun.outputs.notSkipped.skipped, true, 'when.not over a skipped dependency must remain skipped');
        assert.equal(diagRun.outputs.afterBig.skipped, true, 'BigInt/circular value mismatch must skip cleanly without throwing');
        assert.equal(diagRun.outputs.bigCode.value.amount, 1, 'Mutating snapshot inside downstream code handler must not mutate upstream output');

        // Typed score & noul nodes retain .score/.legend/.noul on HTTP 503 fallback AND on escalation
        const typedGraph = validateDecisionGraph({
            graph: 'typed_fallback_and_esc',
            nodes: {
                sev: { type: 'score', question: 'Severity?', criteria: ['low', 'medium', 'critical'], calibration: 0.99 },
                urgent: { type: 'noul', question: 'Urgent?', calibration: 0.99 }
            }
        });
        const fb503Run = await runDecisionGraph(typedGraph, {
            input: 'critical outage',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'unavailable' })
        });
        assert.equal(typeof fb503Run.outputs.sev.score, 'number');
        assert.equal(fb503Run.outputs.sev.legend['2'], 'critical');
        assert.equal(typeof fb503Run.outputs.urgent.noul, 'number');

        const escTypedRun = await runDecisionGraph(typedGraph, {
            input: 'critical outage',
            endpoint: 'http://127.0.0.1:18080',
            policies: {
                sev: escalate([humanEscalationStep(() => '2')]),
                urgent: escalate([humanEscalationStep(() => 'true')])
            },
            fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'unavailable' })
        });
        assert.equal(escTypedRun.outputs.sev.score, 2);
        assert.equal(escTypedRun.outputs.sev.value, 2);
        assert.equal(escTypedRun.outputs.sev.legend['2'], 'critical');
        assert.equal(escTypedRun.outputs.urgent.noul, 1);
        assert.equal(escTypedRun.outputs.urgent.value, true);

        // Aborting caller signal inside the final code handler must reject instead of returning { ok: true }
        const codeAbortCtrl = new AbortController();
        const codeAbortErr = new Error('aborted in final code node');
        const finalCodeGraph = validateDecisionGraph({
            graph: 'final_code_abort',
            nodes: { end: { code: 'finish' } }
        });
        await assert.rejects(
            () => runDecisionGraph(finalCodeGraph, {
                input: 'x',
                signal: codeAbortCtrl.signal,
                code: {
                    finish: () => {
                        codeAbortCtrl.abort(codeAbortErr);
                        return 42;
                    }
                }
            }),
            (err) => err === codeAbortErr
        );
    });

    await t.test('22. R02 regressions: TypeError fetch fallback, LoRA preflight, mixed-model OpenAI 2-order, cache key wire/media/env isolation, escalation mass', async () => {
        // Real Node fetch() network failures throw TypeError("fetch failed") -> must degrade to deterministic_fallback (C-05)
        const typeErrFetch = async () => { throw new TypeError('fetch failed'); };
        const fbOpenAi = await decide({
            state: 'ready',
            question: 'ready?',
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            fetchImpl: typeErrFetch
        });
        assert.equal(fbOpenAi.mode, 'deterministic_fallback');

        const fbSystemOne = await decide({
            state: 'ready',
            question: 'ready?',
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: typeErrFetch
        });
        assert.equal(fbSystemOne.mode, 'deterministic_fallback');

        // Malformed all-zero 2-order server probabilities degrade to deterministic_fallback (not uncaught RangeError)
        const zeroOrderFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'vllm-d3-flash:q4_k_m',
                answers: {
                    __s1_o2_f_0: { probabilities: { YES: 0, NO: 0 } },
                    __s1_o2_r_0: { probabilities: { YES: 0.5, NO: 0.5 } }
                }
            })
        });
        const fbMalformedOrder = await decide({
            state: 's',
            question: 'Q?',
            provider: 'systemone',
            orders: 2,
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: zeroOrderFetch
        });
        assert.equal(fbMalformedOrder.mode, 'deterministic_fallback');

        // Invalid LoRA options still fail closed BEFORE transport AND BEFORE cache hits
        await assert.rejects(
            () => decide({ state: 's', question: 'Q?', provider: 'systemone', endpoint: 'http://127.0.0.1:18080', loraScale: -1, fetchImpl: typeErrFetch }),
            RangeError
        );
        const loraDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ model: 'm', answers: { decision: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } })
            })
        });
        const warmHit = await loraDecider.decide({ state: 's', question: 'Q?' });
        assert.equal(warmHit.cached, false);
        await assert.rejects(
            () => loraDecider.decide({ state: 's', question: 'Q?', loraScale: Number.NaN }),
            RangeError
        );

        // Mixed-model OpenAI 2-order passes fail closed under model-keyed calibration (cannot mask uncalibrated B with A)
        let mixedPass = 0;
        const mixedModelOpenAiFetch = async () => {
            mixedPass++;
            const isFwd = mixedPass === 1;
            const pYes = isFwd ? 0.99 : 0.65;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: isFwd ? 'B' : 'A',
                    choices: [{
                        message: { content: 'YES' },
                        logprobs: {
                            content: [{
                                token: 'YES',
                                logprob: Math.log(pYes),
                                top_logprobs: [
                                    { token: 'YES', logprob: Math.log(pYes) },
                                    { token: 'NO', logprob: Math.log(1 - pYes) }
                                ]
                            }]
                        }
                    }]
                })
            };
        };
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                orders: 2,
                provider: 'openai',
                endpoint: 'http://127.0.0.1:11434',
                model: 'A',
                calibration: { byFormat: { A: 0.8 } },
                onLowConfidence: 'error',
                fetchImpl: mixedModelOpenAiFetch
            }),
            CalibrationError
        );

        // Direct calibration format-mismatch fallback marks usedFallback: true consistently
        const directFb = resolveCalibrationProfile({ formatId: 'A', threshold: 0.7 }, { model: 'B', allowFallback: true });
        assert.equal(directFb.usedFallback, true);

        // Cache key distinguishes TypedArray vs Array wire states, circular vs "[Circular]", and different videos/images
        const wireDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const isArray = body.state.includes('[1,2]');
                const isVideoB = Array.isArray(body.videos) && body.videos[0] === 'b';
                const isLiteralCirc = body.state.includes('"[Circular]"');
                const ansChoice = (isArray || isVideoB || isLiteralCirc) ? 'NO' : 'YES';
                const answers = Object.fromEntries(
                    Object.keys(body.questions).map((k) => [
                        k,
                        { choice: ansChoice, probabilities: { YES: ansChoice === 'YES' ? 0.9 : 0.1, NO: ansChoice === 'NO' ? 0.9 : 0.1 } }
                    ])
                );
                return { ok: true, status: 200, json: async () => ({ model: body.model || 'm', answers }) };
            }
        });
        const taRes = await wireDecider.decide({ state: { a: new Int16Array([1, 2]) }, question: 'Same?' });
        const arrRes = await wireDecider.decide({ state: { a: [1, 2] }, question: 'Same?' });
        assert.equal(taRes.choice, 'YES');
        assert.equal(arrRes.choice, 'NO');
        assert.equal(arrRes.cached, false);

        const circObj = {};
        circObj.self = circObj;
        const cObjRes = await wireDecider.decide({ state: circObj, question: 'Circ?' });
        const cLitRes = await wireDecider.decide({ state: { self: '[Circular]' }, question: 'Circ?' });
        assert.equal(cObjRes.choice, 'YES');
        assert.equal(cLitRes.choice, 'NO');
        assert.equal(cLitRes.cached, false);

        const vidA = await wireDecider.decideBatch({ state: 'clip', questions: ['Scene?'], videos: ['a'] });
        const vidB = await wireDecider.decideBatch({ state: 'clip', questions: ['Scene?'], videos: ['b'] });
        assert.equal(vidA[0].choice, 'YES');
        assert.equal(vidB[0].choice, 'NO');
        assert.equal(vidB[0].cached, false);

        // Native factory batch captures resolvedModel at prepare time (mid-batch env change cannot cache B under A)
        const prevModel = process.env.SYSTEM_ONE_MODEL;
        try {
            process.env.SYSTEM_ONE_MODEL = 'A';
            const dispatchedModels = [];
            const envRaceDecider = createSystem1Decider({
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    dispatchedModels.push(body.model);
                    if (body.model === 'X') {
                        process.env.SYSTEM_ONE_MODEL = 'B';
                    }
                    const answers = Object.fromEntries(
                        Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.92, NO: 0.08 } }])
                    );
                    return { ok: true, status: 200, json: async () => ({ model: body.model, answers }) };
                }
            });
            await envRaceDecider.decideBatch({
                state: 'race',
                questions: [{ question: 'first', model: 'X' }, 'second']
            });
            assert.deepEqual(dispatchedModels, ['X', 'A']);
        } finally {
            if (prevModel === undefined) delete process.env.SYSTEM_ONE_MODEL;
            else process.env.SYSTEM_ONE_MODEL = prevModel;
        }

        // Escalation rejects zero-mass, >1-mass, and confidence/probability mismatches
        const lowFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({ model: 'm', answers: { decision: { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } } } })
        });
        for (const badReturn of [
            { choice: 'YES', probabilities: { YES: 0, NO: 0 } },
            { choice: 'YES', probabilities: { YES: 1, NO: 1 } },
            { choice: 'YES', confidence: 0.99, probabilities: { YES: 0.01, NO: 0.99 } }
        ]) {
            await assert.rejects(
                () => decide({
                    state: 's',
                    question: 'Q?',
                    provider: 'systemone',
                    endpoint: 'http://127.0.0.1:18080',
                    calibration: 0.9,
                    onLowConfidence: escalate([escalationStep('bad-dist', () => badReturn)]),
                    fetchImpl: lowFetch
                }),
                EscalationError
            );
        }

        // Public probability helpers validate duplicate / singleton choice sets consistently
        assert.throws(() => calibrateChoiceLogprobs([{ token: 'A', logprob: -0.1 }], ['A', 'A', 'B']), RangeError);
        assert.throws(() => evaluateDeterministicDecision('a', 'q', ['ops']), RangeError);
    });

    await t.test('23. R02 regressions: graph-level orders:2 integer order, unrounded score/noul/OpenAI graphs, escalated noul, Kleene 3-valued logic, deep cloning, context-only Map, literal param key', async () => {
        // Graph-level orders: 2 preserves integer-array choice presentation order & tie-break
        const intOrderGraph = validateDecisionGraph({
            graph: 'int_order',
            nodes: { pick: { question: 'Pick?', choices: ['10', '2'] } }
        });
        let capturedFwdCrit = null;
        const intOrderRun = await runDecisionGraph(intOrderGraph, {
            input: 'x',
            orders: 2,
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                capturedFwdCrit = body.questions.__b_0_f.criteria;
                const keys = Object.keys(capturedFwdCrit);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3-flash:q4_k_m',
                        answers: {
                            __b_0_f: { probabilities: { [keys[0]]: 0.5, [keys[1]]: 0.5 } },
                            __b_0_r: { probabilities: { [keys[1]]: 0.5, [keys[0]]: 0.5 } }
                        }
                    })
                };
            }
        });
        assert.deepEqual(Object.values(capturedFwdCrit), ['10', '2']);
        assert.equal(intOrderRun.outputs.pick.choice, '10');

        // Native 2-order score preserves unrounded winning index (0.49999 vs 0.50001 -> value: 1)
        const tightScoreGraph = validateDecisionGraph({
            graph: 'tight_score',
            nodes: {
                a: { type: 'score', question: 'Rate?', criteria: ['low', 'high'], orders: 2 },
                after: { code: 'done', when: { node: 'a', is: 1 } }
            }
        });
        const tightScoreRun = await runDecisionGraph(tightScoreGraph, {
            input: 'x',
            endpoint: 'http://127.0.0.1:18080',
            code: { done: () => 'ok' },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3-flash:q4_k_m',
                    answers: {
                        __b_0_f: { probabilities: { '0': 0.49999, '1': 0.50001 } },
                        __b_0_r: { probabilities: { '0': 0.50001, '1': 0.49999 } }
                    }
                })
            })
        });
        assert.equal(tightScoreRun.outputs.a.value, 1);
        assert.equal(tightScoreRun.outputs.a.choice, '1');
        assert.equal(tightScoreRun.outputs.after.skipped, false);

        // OpenAI 2-order noul preserves unrounded P(true)=0.49999 -> false; OpenAI score computes expected score & includes legend in prompt
        const openAiTypedGraph = validateDecisionGraph({
            graph: 'openai_typed',
            nodes: {
                flag: { type: 'noul', question: 'Flag?', orders: 2 },
                sev: { type: 'score', question: 'Severity?', criteria: ['low', 'medium', 'high'] }
            }
        });
        let sevPrompt = '';
        const openAiRun = await runDecisionGraph(openAiTypedGraph, {
            input: 'x',
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            model: 'openai-m',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const userMsg = body.messages[1].content;
                if (userMsg.includes('Question: Flag?')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            model: 'openai-m',
                            choices: [{
                                message: { content: 'false' },
                                logprobs: {
                                    content: [{
                                        token: 'false',
                                        logprob: Math.log(0.50001),
                                        top_logprobs: [
                                            { token: 'false', logprob: Math.log(0.50001) },
                                            { token: 'true', logprob: Math.log(0.49999) }
                                        ]
                                    }]
                                }
                            }]
                        })
                    };
                }
                sevPrompt = userMsg;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'openai-m',
                        choices: [{
                            message: { content: '2' },
                            logprobs: {
                                content: [{
                                    token: '2',
                                    logprob: Math.log(0.5),
                                    top_logprobs: [
                                        { token: '0', logprob: Math.log(0.2) },
                                        { token: '1', logprob: Math.log(0.3) },
                                        { token: '2', logprob: Math.log(0.5) }
                                    ]
                                }]
                            }
                        }]
                    })
                };
            }
        });
        assert.equal(openAiRun.outputs.flag.value, false);
        assert.equal(openAiRun.outputs.flag.choice, 'false');
        assert.equal(openAiRun.outputs.sev.score, 1.3);
        assert.ok(sevPrompt.includes('0: low') && sevPrompt.includes('2: high'), 'OpenAI score prompt must include level descriptions');

        // Escalated noul returning {...decision, choice: 'false', probabilities: { true: 0, false: 1 }} discards stale native noul
        const escNoulGraph = validateDecisionGraph({
            graph: 'esc_noul_clean',
            nodes: { flag: { type: 'noul', question: 'Flag?', calibration: 0.9 } }
        });
        const escNoulRun = await runDecisionGraph(escNoulGraph, {
            input: 'x',
            endpoint: 'http://127.0.0.1:18080',
            policies: {
                flag: escalate([humanEscalationStep(({ decision }) => ({
                    ...decision,
                    choice: 'false',
                    abstained: false,
                    confidence: 1,
                    probabilities: { true: 0, false: 1 }
                }))])
            },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'vllm-d3-flash:q4_k_m',
                    answers: { flag: { type: 'noul', noul: 0.85 } }
                })
            })
        });
        assert.equal(escNoulRun.outputs.flag.value, false);
        assert.equal(escNoulRun.outputs.flag.noul, 0);

        // Kleene 3-valued compound conditions: commutative not(all([U, F])) === not(all([F, U])) === T, and not(any([F, U])) === U (skipped)
        const kleeneGraph = validateDecisionGraph({
            graph: 'kleene_k3',
            nodes: {
                gate: { question: 'Gate?' },
                a: { code: 'makeA', when: { node: 'gate', is: 'YES' } }, // skipped when gate === 'NO'
                b: { code: 'makeB' }, // returns 0
                notAllUF: { code: 'run1', when: { not: { all: [{ node: 'a', is: 1 }, { node: 'b', is: 1 }] } } },
                notAllFU: { code: 'run2', when: { not: { all: [{ node: 'b', is: 1 }, { node: 'a', is: 1 }] } } },
                notAnyFU: { code: 'run3', when: { not: { any: [{ node: 'b', is: 1 }, { node: 'a', is: 1 }] } } }
            }
        });
        const kleeneRun = await runDecisionGraph(kleeneGraph, {
            input: 'x',
            endpoint: 'http://127.0.0.1:18080',
            code: { makeA: () => 1, makeB: () => 0, run1: () => 'ok', run2: () => 'ok', run3: () => 'should-skip' },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { gate: { choice: 'NO', probabilities: { YES: 0.05, NO: 0.95 } } } })
            })
        });
        assert.equal(kleeneRun.outputs.notAllUF.skipped, false);
        assert.equal(kleeneRun.outputs.notAllFU.skipped, false);
        assert.equal(kleeneRun.outputs.notAnyFU.skipped, true);

        // Deep snapshot isolation (Int16Array) + compiled graph Date isolation + context-only Map normalization + literal 'param' choice label
        const srcDate = new Date(0);
        const cloneGraph = validateDecisionGraph({
            graph: 'clone_and_param',
            nodes: {
                kind: {
                    question: 'Bug type?',
                    criteria: { param: 'Parameter validation', auth: 'Auth error' },
                    context: { created: srcDate }
                },
                arrA: { code: 'makeArr' },
                arrB: { code: 'mutateArr', after: ['arrA'] }
            }
        });
        srcDate.setTime(999_999_999);
        assert.deepEqual(cloneGraph.params, []);

        let capturedContextOnlyState = null;
        const cloneRun = await runDecisionGraph(cloneGraph, {
            context: { facts: new Map([['x', 1]]) },
            endpoint: 'http://127.0.0.1:18080',
            code: {
                makeArr: () => new Int16Array([1]),
                mutateArr: ({ nodes }) => {
                    nodes.arrA.value[0] += 1;
                    return nodes.arrA.value[0];
                }
            },
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                capturedContextOnlyState = body.state;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'vllm-d3-flash:q4_k_m',
                        answers: { kind: { choice: 'param', probabilities: { param: 0.95, auth: 0.05 } } }
                    })
                };
            }
        });
        assert.ok(capturedContextOnlyState.includes('1970-01-01T00:00:00.000Z'), 'Mutating source Date after compile must not change compiled graph');
        assert.ok(capturedContextOnlyState.includes('"$type":"Map"'), 'Context-only graph state must normalize Map instead of emitting {}');
        assert.equal(cloneRun.outputs.kind.choice, 'param');
        assert.equal(cloneRun.outputs.arrA.value[0], 1, 'Mutating Int16Array snapshot in handler B must not mutate handler A output');
        assert.equal(cloneRun.outputs.arrB.value, 2);
    });

    await t.test('24. R03 regressions: explicit formatId mixed-model rejection, immutable batch state, multimodal decide/grouping parity, calibrated OpenAI precision & tie-break, class/Date/Error.cause snapshots, escalation cleanup & inclusive tolerance', async () => {
        // Explicit formatId still rejects mixed-model OpenAI 2-order without permitted fallback
        let mixTurn = 0;
        const mixFetch = async () => {
            mixTurn++;
            const pYes = mixTurn === 1 ? 0.99 : 0.65;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: mixTurn === 1 ? 'B' : 'A',
                    choices: [{
                        message: { content: 'YES' },
                        logprobs: {
                            content: [{
                                token: 'YES',
                                logprob: Math.log(pYes),
                                top_logprobs: [
                                    { token: 'YES', logprob: Math.log(pYes) },
                                    { token: 'NO', logprob: Math.log(1 - pYes) }
                                ]
                            }]
                        }
                    }]
                })
            };
        };
        await assert.rejects(
            () => decide({
                state: 's',
                question: 'Q?',
                orders: 2,
                provider: 'openai',
                endpoint: 'http://127.0.0.1:11434',
                model: 'A',
                formatId: 'A',
                calibration: { byFormat: { A: 0.8 } },
                onLowConfidence: 'error',
                fetchImpl: mixFetch
            }),
            CalibrationError
        );

        // Mutable batch state cannot contaminate subsequent routing groups or pre-computed cache keys
        const mutableBatchState = { s: 'ready' };
        const batchStateDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const isBlocked = body.state.includes('"blocked"');
                const answers = Object.fromEntries(
                    Object.keys(body.questions).map((k) => {
                        if (body.model === 'G1') {
                            return [k, { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } }];
                        }
                        return [k, { choice: isBlocked ? 'NO' : 'YES', probabilities: isBlocked ? { YES: 0.1, NO: 0.9 } : { YES: 0.95, NO: 0.05 } }];
                    })
                );
                return { ok: true, status: 200, json: async () => ({ model: body.model, answers }) };
            }
        });
        const batchStateRes = await batchStateDecider.decideBatch({
            state: mutableBatchState,
            questions: [
                {
                    question: 'Q1?',
                    model: 'G1',
                    calibration: 0.9,
                    onLowConfidence: escalate([escalationStep('mutator', ({ state }) => {
                        state.s = 'blocked';
                        return 'NO';
                    })])
                },
                { question: 'Q2?', model: 'G2' }
            ]
        });
        assert.equal(mutableBatchState.s, 'ready', 'Escalation handler must not mutate caller state');
        assert.equal(batchStateRes[1].choice, 'YES', 'Second routing group must dispatch original ready state');
        const repeatG2 = await batchStateDecider.decide({ state: { s: 'ready' }, question: 'Q2?', model: 'G2' });
        assert.equal(repeatG2.choice, 'YES');
        assert.equal(repeatG2.cached, true);

        // Single decider.decide() forwards videos/images and shares clean multimodal cache with decideBatch()
        const mediaDecider = createSystem1Decider({
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const hasVidA = Array.isArray(body.videos) && body.videos.includes('a');
                const answers = Object.fromEntries(
                    Object.keys(body.questions).map((k) => [
                        k,
                        { choice: hasVidA ? 'YES' : 'NO', probabilities: hasVidA ? { YES: 0.92, NO: 0.08 } : { YES: 0.08, NO: 0.92 } }
                    ])
                );
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
            }
        });
        const singleVid = await mediaDecider.decide({ state: 's', question: 'q', videos: ['a'] });
        const batchVid = await mediaDecider.decideBatch({ state: 's', questions: ['q'], videos: ['a'] });
        assert.equal(singleVid.choice, 'YES');
        assert.equal(batchVid[0].choice, 'YES');
        assert.equal(batchVid[0].cached, true);

        // Class-getter private-field image wrappers group separately in BOTH factory and standalone decideBatch()
        class PrivateImage {
            #raw;
            constructor(b64) { this.#raw = b64; }
            get data() { return this.#raw; }
            get mimeType() { return 'image/png'; }
        }
        const img1 = new PrivateImage('YQ==');
        const img2 = new PrivateImage('Yg==');
        const getterImgFetch = async (_url, init) => {
            const body = JSON.parse(init.body);
            const isImg1 = Array.isArray(body.images) && body.images[0]?.endsWith('YQ==');
            const answers = Object.fromEntries(
                Object.keys(body.questions).map((k) => [
                    k,
                    { choice: isImg1 ? 'YES' : 'NO', probabilities: isImg1 ? { YES: 0.95, NO: 0.05 } : { YES: 0.05, NO: 0.95 } }
                ])
            );
            return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
        };
        const imgDecider = createSystem1Decider({ provider: 'systemone', endpoint: 'http://127.0.0.1:18080', fetchImpl: getterImgFetch });
        const imgFactoryRes = await imgDecider.decideBatch({
            state: 'img',
            questions: [
                { question: 'Q1?', images: [img1] },
                { question: 'Q2?', images: [img2] }
            ]
        });
        assert.equal(imgFactoryRes[0].choice, 'YES');
        assert.equal(imgFactoryRes[1].choice, 'NO');
        const imgStandaloneRes = await decideBatch({
            state: 'img',
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: getterImgFetch,
            questions: [
                { question: 'Q1?', images: [img1] },
                { question: 'Q2?', images: [img2] }
            ]
        });
        assert.equal(imgStandaloneRes[0].choice, 'YES');
        assert.equal(imgStandaloneRes[1].choice, 'NO');

        // Active calibration preserves unrounded OpenAI graph precision for noul & score (orders 1 & 2)
        const calOpenAiGraph = validateDecisionGraph({
            graph: 'cal_openai_precision',
            nodes: {
                flag: { type: 'noul', question: 'Flag?', calibration: 0.1 },
                onlyTrue: { code: 'ran', when: { node: 'flag', is: true } },
                rate: { type: 'score', question: 'Rate?', criteria: ['low', 'high'], calibration: 0.1 }
            }
        });
        const calOpenAiFetch = async (_url, init) => {
            const body = JSON.parse(init.body);
            const isFlag = body.messages[1].content.includes('Question: Flag?');
            const top = isFlag
                ? [{ token: 'false', logprob: Math.log(0.50001) }, { token: 'true', logprob: Math.log(0.49999) }]
                : [{ token: '0', logprob: Math.log(0.49999) }, { token: '1', logprob: Math.log(0.50001) }];
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'openai-m',
                    choices: [{ message: { content: top[0].token }, logprobs: { content: [{ token: top[0].token, logprob: top[0].logprob, top_logprobs: top }] } }]
                })
            };
        };
        for (const ord of [1, 2]) {
            const r = await runDecisionGraph(calOpenAiGraph, {
                input: 'x',
                provider: 'openai',
                endpoint: 'http://127.0.0.1:11434',
                model: 'openai-m',
                orders: ord,
                code: { ran: () => 'bad' },
                fetchImpl: calOpenAiFetch
            });
            assert.equal(r.outputs.flag.value, false, `Calibrated OpenAI noul (orders=${ord}) must remain false`);
            assert.equal(r.outputs.onlyTrue.skipped, true);
            assert.equal(r.outputs.rate.score, 0.50001, `Calibrated OpenAI score (orders=${ord}) must preserve 0.50001`);
        }

        // OpenAI noul exact 0.5/0.5 tie triggers abstainLabels: ['true'] + onLowConfidence: 'error'
        const tieNoulGraph = validateDecisionGraph({
            graph: 'tie_noul_abstain',
            nodes: {
                flag: { type: 'noul', question: 'Tie?', abstainLabels: ['true'], onLowConfidence: 'error' }
            }
        });
        const tieFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'openai-m',
                choices: [{
                    message: { content: 'false' },
                    logprobs: {
                        content: [{
                            token: 'false',
                            logprob: Math.log(0.5),
                            top_logprobs: [
                                { token: 'false', logprob: Math.log(0.5) },
                                { token: 'true', logprob: Math.log(0.5) }
                            ]
                        }]
                    }
                }]
            })
        });
        for (const ord of [1, 2]) {
            await assert.rejects(
                () => runDecisionGraph(tieNoulGraph, {
                    input: 'x',
                    provider: 'openai',
                    endpoint: 'http://127.0.0.1:11434',
                    model: 'openai-m',
                    orders: ord,
                    fetchImpl: tieFetch
                }),
                LowConfidenceError
            );
        }

        // Class-instance snapshots (Counter closure + Secret #private getter), shared Date Map key, and Error.cause
        class Counter {
            n = 0;
            inc = () => ++this.n;
        }
        class Secret {
            #x = 42;
            get x() { return this.#x; }
        }
        const snapGraph = validateDecisionGraph({
            graph: 'snapshot_edge_cases',
            nodes: {
                a: { code: 'makeAll' },
                b: { code: 'inspect', after: ['a'] }
            }
        });
        const counterInst = new Counter();
        const snapRun = await runDecisionGraph(snapGraph, {
            input: 'x',
            code: {
                makeAll: () => {
                    const key = new Date(1);
                    return {
                        counter: counterInst,
                        secret: new Secret(),
                        key,
                        map: new Map([[key, 'ok']]),
                        err: new Error('bad', { cause: new Error('root-cause') })
                    };
                },
                inspect: ({ nodes }) => {
                    const v = nodes.a.value;
                    return {
                        counterN: v.counter.n,
                        hasInc: typeof v.counter.inc,
                        secretX: v.secret.x,
                        mapLookup: v.map.get(v.key),
                        causeMsg: v.err.cause?.message
                    };
                }
            }
        });
        assert.equal(snapRun.outputs.b.value.counterN, 0);
        assert.equal(snapRun.outputs.b.value.hasInc, 'undefined', 'Closure method must not leak onto snapshot');
        assert.equal(counterInst.n, 0);
        assert.equal(snapRun.outputs.b.value.secretX, 42);
        assert.equal(snapRun.outputs.b.value.mapLookup, 'ok', 'Shared Date key identity must be preserved');
        assert.equal(snapRun.outputs.b.value.causeMsg, 'root-cause', 'Error.cause must be preserved');

        // Escalation clears stale margin/mode/decidedBy when step spreads {...decision} AND accepts exact 0.01 tolerance boundaries
        const openAi55Fetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'openai-m',
                choices: [{
                    message: { content: 'YES' },
                    logprobs: {
                        content: [{
                            token: 'YES',
                            logprob: Math.log(0.55),
                            top_logprobs: [
                                { token: 'YES', logprob: Math.log(0.55) },
                                { token: 'NO', logprob: Math.log(0.45) }
                            ]
                        }]
                    }
                }]
            })
        });
        const spreadEsc = await decide({
            state: 's',
            question: 'Q?',
            orders: 2,
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            model: 'openai-m',
            calibration: 0.9,
            onLowConfidence: escalate([humanEscalationStep(({ decision }) => ({
                ...decision,
                choice: 'NO',
                confidence: 1,
                abstained: false,
                probabilities: { YES: 0, NO: 1 }
            }))]),
            fetchImpl: openAi55Fetch
        });
        assert.equal(spreadEsc.margin, undefined, 'Stale pre-escalation margin must be cleared');
        assert.equal(spreadEsc.mode, 'escalated');
        assert.equal(spreadEsc.decidedBy, 'human');

        const boundary1 = await decide({
            state: 's',
            question: 'Q?',
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            calibration: 0.9,
            onLowConfidence: escalate([escalationStep('b1', () => ({ choice: 'YES', probabilities: { YES: 0.99, NO: 0 } }))]),
            fetchImpl: openAi55Fetch
        });
        assert.equal(boundary1.choice, 'YES');
        const boundary2 = await decide({
            state: 's',
            question: 'Q?',
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            calibration: 0.9,
            onLowConfidence: escalate([escalationStep('b2', () => ({ choice: 'YES', confidence: 0.81, probabilities: { YES: 0.8, NO: 0.2 } }))]),
            fetchImpl: openAi55Fetch
        });
        assert.equal(boundary2.choice, 'YES');
    });

    await t.test('25. R04 regressions: upfront escalation state snapshot, safe throwing-getter clone fallback, recursive closure omission, multi-step typed value cleanup, post-clone budget check, standalone default fetch, compiled shared Date & literal class param', async () => {
        const lowConfFetch = async (_url, init) => {
            const body = JSON.parse(init.body);
            const answers = Object.fromEntries(
                Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } }])
            );
            return { ok: true, status: 200, json: async () => ({ model: body.model || 'm', answers }) };
        };

        // 1. Upfront escalation state snapshot matches dispatched state even if caller mutates state before awaiting
        const raceState1 = { s: 'ready' };
        const pStandaloneBatch = decideBatch({
            state: raceState1,
            questions: ['Q?'],
            provider: 'systemone',
            endpoint: 'http://127.0.0.1:18080',
            calibration: 0.9,
            onLowConfidence: escalate([escalationStep('check', ({ state }) => (state.s === 'ready' ? 'YES' : 'NO'))]),
            fetchImpl: lowConfFetch
        });
        raceState1.s = 'blocked';
        const resBatchRace = await pStandaloneBatch;
        assert.equal(resBatchRace[0].choice, 'YES');

        const raceState2 = { s: 'ready' };
        const raceDecider = createSystem1Decider({ provider: 'systemone', endpoint: 'http://127.0.0.1:18080', fetchImpl: lowConfFetch });
        const pFactorySingle = raceDecider.decide({
            state: raceState2,
            question: 'Q?',
            calibration: 0.9,
            onLowConfidence: escalate([escalationStep('check', ({ state }) => (state.s === 'ready' ? 'YES' : 'NO'))])
        });
        raceState2.s = 'blocked';
        const resFactoryRace = await pFactorySingle;
        assert.equal(resFactoryRace.choice, 'YES');

        // 2. Throwing getter in state falls back to independent JSON snapshot (never exposes caller-owned mutable reference)
        const trickyState = {
            s: 'ready',
            toJSON() { return { s: this.s }; },
            get bad() { throw new Error('not loaded'); }
        };
        const trickyRes = await raceDecider.decideBatch({
            state: trickyState,
            questions: [
                {
                    question: 'G1?',
                    model: 'M1',
                    calibration: 0.9,
                    onLowConfidence: escalate([escalationStep('mut', ({ state }) => {
                        state.s = 'blocked';
                        return 'NO';
                    })])
                },
                {
                    question: 'G2?',
                    model: 'M2',
                    calibration: 0.9,
                    onLowConfidence: escalate([escalationStep('read', ({ state }) => (state.s === 'ready' ? 'YES' : 'NO'))])
                }
            ]
        });
        assert.equal(trickyState.s, 'ready', 'Caller object must never be mutated when getter throws during clone');
        assert.equal(trickyRes[1].choice, 'YES', 'Second routing group must see independent ready snapshot');

        // 3. Nested class closures inside plain objects/arrays are recursively stripped from graph snapshots
        class NestedCounter {
            n = 0;
            actions = { inc: () => ++this.n };
            list = [() => ++this.n];
        }
        const nestedInst = new NestedCounter();
        const nestedSnapGraph = validateDecisionGraph({
            graph: 'nested_closures',
            nodes: { a: { code: 'make' }, b: { code: 'check', after: ['a'] } }
        });
        const nestedRun = await runDecisionGraph(nestedSnapGraph, {
            input: 'x',
            code: {
                make: () => nestedInst,
                check: ({ nodes }) => ({
                    hasNestedInc: typeof nodes.a.value.actions.inc,
                    hasListFn: typeof nodes.a.value.list[0]
                })
            }
        });
        assert.equal(nestedRun.outputs.b.value.hasNestedInc, 'undefined');
        assert.equal(nestedRun.outputs.b.value.hasListFn, 'undefined');
        assert.equal(nestedInst.n, 0);

        // 4. Multi-step escalation clears stale typed .value between abstaining steps (noul & score)
        const multiTypedGraph = validateDecisionGraph({
            graph: 'multi_step_value',
            nodes: {
                flag: { type: 'noul', question: 'Flag?', calibration: 0.99 },
                sev: { type: 'score', question: 'Sev?', criteria: ['low', 'high'], calibration: 0.99 }
            }
        });
        let seenStep2NoulVal = 'unset';
        let seenStep2ScoreVal = 'unset';
        const multiTypedRun = await runDecisionGraph(multiTypedGraph, {
            input: 'x',
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            model: 'openai-m',
            policies: {
                flag: escalate([
                    escalationStep('s1', ({ decision }) => ({ ...decision, choice: 'false', abstained: true, confidence: 1, probabilities: { false: 1, true: 0 } })),
                    escalationStep('s2', ({ decision }) => {
                        seenStep2NoulVal = decision.value;
                        return decision.choice;
                    })
                ]),
                sev: escalate([
                    escalationStep('s1', ({ decision }) => ({ ...decision, choice: '0', abstained: true, confidence: 1, probabilities: { '0': 1, '1': 0 } })),
                    escalationStep('s2', ({ decision }) => {
                        seenStep2ScoreVal = decision.value;
                        return decision.choice;
                    })
                ])
            },
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                const isFlag = body.messages[1].content.includes('Question: Flag?');
                const top = isFlag
                    ? [{ token: 'true', logprob: Math.log(0.9) }, { token: 'false', logprob: Math.log(0.1) }]
                    : [{ token: '1', logprob: Math.log(0.9) }, { token: '0', logprob: Math.log(0.1) }];
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: 'openai-m',
                        choices: [{ message: { content: top[0].token }, logprobs: { content: [{ token: top[0].token, logprob: top[0].logprob, top_logprobs: top }] } }]
                    })
                };
            }
        });
        assert.equal(seenStep2NoulVal, undefined, 'Stale typed value must be stripped before step 2');
        assert.equal(seenStep2ScoreVal, undefined, 'Stale typed value must be stripped before step 2');
        assert.equal(multiTypedRun.outputs.flag.value, false);
        assert.equal(multiTypedRun.outputs.sev.value, 0);

        // 5. Post-clone budget check rejects expired steps BEFORE invoking handler (zero side effects)
        const hugeState = Array.from({ length: 25_000 }, (_, i) => ({ i, active: true }));
        let hugeHandlerCalled = false;
        await assert.rejects(
            () => decide({
                state: hugeState,
                question: 'Q?',
                provider: 'systemone',
                endpoint: 'http://127.0.0.1:18080',
                calibration: 0.9,
                onLowConfidence: escalate([escalationStep('never-run', () => {
                    hugeHandlerCalled = true;
                    return 'NO';
                })], { budgetMs: 1 }),
                fetchImpl: lowConfFetch
            }),
            EscalationBudgetError
        );
        assert.equal(hugeHandlerCalled, false, 'Expired budget after cloning must abort before handler side effects');

        // 6. Standalone decideBatch() with provider: 'openai' defaults to globalThis.fetch when fetchImpl is omitted
        const prevFetch = globalThis.fetch;
        const prevCi = process.env.CI;
        const prevMock = process.env.MOCK_LLM;
        try {
            delete process.env.CI;
            delete process.env.MOCK_LLM;
            let globalCalls = 0;
            globalThis.fetch = async () => {
                globalCalls++;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        model: globalCalls === 1 ? 'B' : 'A',
                        choices: [{
                            message: { content: 'YES' },
                            logprobs: {
                                content: [{
                                    token: 'YES',
                                    logprob: Math.log(0.9),
                                    top_logprobs: [{ token: 'YES', logprob: Math.log(0.9) }, { token: 'NO', logprob: Math.log(0.1) }]
                                }]
                            }
                        }]
                    })
                };
            };
            await assert.rejects(
                () => decideBatch({
                    state: 's',
                    questions: ['Q?'],
                    provider: 'openai',
                    endpoint: 'http://127.0.0.1:11434',
                    model: 'A',
                    orders: 2,
                    formatId: 'A',
                    calibration: { byFormat: { A: 0.8 } }
                }),
                CalibrationError
            );
            assert.equal(globalCalls, 2, 'Standalone OpenAI batch must use globalThis.fetch when fetchImpl is omitted');
        } finally {
            globalThis.fetch = prevFetch;
            if (prevCi === undefined) delete process.env.CI; else process.env.CI = prevCi;
            if (prevMock === undefined) delete process.env.MOCK_LLM; else process.env.MOCK_LLM = prevMock;
        }

        // 7 & 8. Compiled graph preserves shared Date key identity in Map AND never misreads class snapshot { param } as param ref
        class Metric {
            get param() { return 'product'; }
        }
        const sharedKey = new Date(1);
        const compiledMeta = validateDecisionGraph({
            graph: 'compiled_identity_and_literal_class',
            params: [],
            nodes: {
                a: {
                    question: 'Check?',
                    context: {
                        key: sharedKey,
                        map: new Map([[sharedKey, 'ok']]),
                        metric: new Metric()
                    }
                }
            }
        });
        assert.equal(compiledMeta.nodes.a.context.map.get(compiledMeta.nodes.a.context.key), 'ok');
        assert.deepEqual(compiledMeta.params, []);
        let capturedMetricState = '';
        await runDecisionGraph(compiledMeta, {
            input: 'x',
            params: { product: 'SHOULD_NOT_INJECT' },
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                capturedMetricState = JSON.parse(init.body).state;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { a: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } })
                };
            }
        });
        assert.ok(capturedMetricState.includes('"metric":{"param":"product"}'));
        assert.ok(!capturedMetricState.includes('SHOULD_NOT_INJECT'));
    });

    await t.test('26. R05 regressions: upfront graph state isolation across dispatch/escalation, microtask deadline recheck under concurrent cloning, and function-stripped literal param objects', async () => {
        // 1. runDecisionGraph snapshots caller state upfront across both systemone & openai dispatch and multi-step escalation
        const graphIso = validateDecisionGraph({
            graph: 'graph_state_iso',
            nodes: { a: { question: 'Ready?', calibration: 0.9 } }
        });
        const liveState1 = { s: 'ready' };
        let seenStep1 = null;
        let seenStep2 = null;
        const pGraphSys = runDecisionGraph(graphIso, {
            state: liveState1,
            endpoint: 'http://127.0.0.1:18080',
            policies: {
                a: escalate([
                    escalationStep('s1', ({ state }) => {
                        seenStep1 = state.s;
                        liveState1.s = 'mutated-between-steps';
                        return { choice: 'YES', confidence: 0.5, abstained: true };
                    }),
                    escalationStep('s2', ({ state }) => {
                        seenStep2 = state.s;
                        return state.s === 'ready' ? 'YES' : 'NO';
                    })
                ])
            },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { a: { choice: 'YES', probabilities: { YES: 0.55, NO: 0.45 } } } })
            })
        });
        liveState1.s = 'blocked';
        const graphSysRes = await pGraphSys;
        assert.equal(seenStep1, 'ready');
        assert.equal(seenStep2, 'ready');
        assert.equal(graphSysRes.outputs.a.choice, 'YES');

        const liveState2 = { s: 'ready' };
        const pGraphOpenAi = runDecisionGraph(graphIso, {
            state: liveState2,
            provider: 'openai',
            endpoint: 'http://127.0.0.1:11434',
            model: 'openai-m',
            policies: {
                a: escalate([escalationStep('check', ({ state }) => (state.s === 'ready' ? 'YES' : 'NO'))])
            },
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'openai-m',
                    choices: [{
                        message: { content: 'YES' },
                        logprobs: {
                            content: [{
                                token: 'YES',
                                logprob: Math.log(0.55),
                                top_logprobs: [{ token: 'YES', logprob: Math.log(0.55) }, { token: 'NO', logprob: Math.log(0.45) }]
                            }]
                        }
                    }]
                })
            })
        });
        liveState2.s = 'blocked';
        const graphOpenAiRes = await pGraphOpenAi;
        assert.equal(graphOpenAiRes.outputs.a.choice, 'YES');

        // 2. Concurrent OpenAI batch sibling cloning cannot cause an expired escalation handler to execute on the microtask turn
        const bigBatchState = Array.from({ length: 15_000 }, (_, i) => ({ i, active: true }));
        let expiredHandlerRan = false;
        const lowOpenAiBatchFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'openai-m',
                choices: [{
                    message: { content: 'YES' },
                    logprobs: {
                        content: [{
                            token: 'YES',
                            logprob: Math.log(0.55),
                            top_logprobs: [{ token: 'YES', logprob: Math.log(0.55) }, { token: 'NO', logprob: Math.log(0.45) }]
                        }]
                    }
                }]
            })
        });
        await assert.rejects(
            () => decideBatch({
                state: bigBatchState,
                provider: 'openai',
                endpoint: 'http://127.0.0.1:11434',
                model: 'openai-m',
                calibration: 0.9,
                fetchImpl: lowOpenAiBatchFetch,
                questions: [
                    {
                        question: 'Q0?',
                        onLowConfidence: escalate([escalationStep('first', ({ remainingBudgetMs }) => {
                            if (remainingBudgetMs <= 0) expiredHandlerRan = true;
                            expiredHandlerRan = true;
                            return 'NO';
                        })], { budgetMs: 30 })
                    },
                    ...Array.from({ length: 5 }, (_, idx) => ({
                        question: `Q${idx + 1}?`,
                        onLowConfidence: escalate([escalationStep(`sib${idx}`, () => 'NO')])
                    }))
                ]
            }),
            EscalationBudgetError
        );
        assert.equal(expiredHandlerRan, false, 'Expired handler must not execute after concurrent sibling cloning consumes budget');

        // 3. Plain object shrunk to { param } by function omission stays literal (never misread as a param ref)
        const fnStrippedGraph = validateDecisionGraph({
            graph: 'fn_stripped_literal_param',
            params: [],
            nodes: {
                a: {
                    question: 'Check?',
                    context: {
                        metric: { param: 'product', format() { return this.param; } }
                    }
                }
            }
        });
        assert.deepEqual(fnStrippedGraph.params, []);
        let fnStrippedWire = '';
        await runDecisionGraph(fnStrippedGraph, {
            input: 'x',
            params: { product: 'INJECTED_SECRET' },
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                fnStrippedWire = JSON.parse(init.body).state;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { a: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } })
                };
            }
        });
        assert.ok(fnStrippedWire.includes('"metric":{"param":"product"}'));
        assert.ok(!fnStrippedWire.includes('INJECTED_SECRET'));
    });

    await t.test('27. R06 regressions: graph toJSON() wire parity for plain DTOs and class instances, plus immutable parameterized criteria across async stages', async () => {
        // 1. Plain object toJSON() & class Money.toJSON() preserve exact wire serialization (no field leaks, no {} loss)
        const dtoState = {
            code: 1,
            internalNote: 'staff-only',
            toJSON() { return { status: 'ready' }; }
        };
        const toJsonGraph = validateDecisionGraph({
            graph: 'tojson_parity',
            nodes: { check: { question: 'Ready?' } }
        });
        for (const prov of ['systemone', 'openai']) {
            let capturedWire = '';
            const res = await runDecisionGraph(toJsonGraph, {
                state: dtoState,
                provider: prov,
                endpoint: prov === 'systemone' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:11434',
                model: prov === 'systemone' ? 'vllm-d3-flash:q4_k_m' : 'openai-m',
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    capturedWire = body.state ?? body.messages[1].content;
                    return { ok: false, status: 503, text: async () => 'unavailable' };
                }
            });
            assert.ok(capturedWire.includes('{"status":"ready"}'), `${prov} graph must serialize state via toJSON()`);
            assert.ok(!capturedWire.includes('staff-only'), `${prov} graph must not leak fields excluded by toJSON()`);
            assert.equal(res.outputs.check.choice, 'YES', `${prov} fallback must evaluate serialized toJSON() state`);
        }

        class Money {
            #cents;
            constructor(cents) { this.#cents = cents; }
            toJSON() { return { currency: 'USD', amount: this.#cents / 100 }; }
        }
        let moneyWire = '';
        await runDecisionGraph(toJsonGraph, {
            input: new Money(25_000),
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                moneyWire = JSON.parse(init.body).state;
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { check: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } }) };
            }
        });
        assert.ok(moneyWire.includes('"amount":250') && moneyWire.includes('"currency":"USD"'), 'Class toJSON() must not degrade to {}');

        // 2. Parameterized criteria objects are cloned immutably at preflight (mutating params.rubric mid-flight cannot alter Stage 1/2 criteria)
        const rubricGraph = validateDecisionGraph({
            graph: 'immutable_param_criteria',
            params: ['rubric'],
            nodes: {
                prep: { code: 'waitAsync' },
                decideNode: {
                    question: 'Allow?',
                    after: ['prep'],
                    criteria: { param: 'rubric' },
                    context: { rubric: { param: 'rubric' } }
                },
                afterNode: { code: 'inspectParams', after: ['decideNode'] }
            }
        });
        for (const prov of ['systemone', 'openai']) {
            const liveRubric = { YES: 'allow', NO: 'deny' };
            let wireCriteria = null;
            let wireState = '';
            const pRun = runDecisionGraph(rubricGraph, {
                input: 'req',
                params: { rubric: liveRubric },
                provider: prov,
                endpoint: prov === 'systemone' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:11434',
                model: prov === 'systemone' ? 'vllm-d3-flash:q4_k_m' : 'openai-m',
                code: {
                    waitAsync: async () => {
                        await new Promise((r) => setTimeout(r, 10));
                        return 'done';
                    },
                    inspectParams: ({ params }) => ({ ...params.rubric })
                },
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    if (prov === 'systemone') {
                        wireCriteria = body.questions.decideNode.criteria;
                        wireState = body.state;
                        return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { decideNode: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } }) };
                    }
                    wireState = body.messages[1].content;
                    wireCriteria = wireState;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            model: 'openai-m',
                            choices: [{ message: { content: 'YES' }, logprobs: { content: [{ token: 'YES', logprob: Math.log(0.9), top_logprobs: [{ token: 'YES', logprob: Math.log(0.9) }, { token: 'NO', logprob: Math.log(0.1) }] }] } }]
                        })
                    };
                }
            });
            // Mutate caller's rubric immediately after initiating runDecisionGraph()
            liveRubric.YES = 'deny';
            liveRubric.NO = 'allow';
            const out = await pRun;
            assert.deepEqual(out.outputs.afterNode.value, { YES: 'allow', NO: 'deny' });
            if (prov === 'systemone') {
                assert.deepEqual(wireCriteria, { YES: 'allow', NO: 'deny' }, 'SystemOne criteria must match original preflight params');
                assert.ok(wireState.includes('"YES":"allow"') && wireState.includes('"NO":"deny"'));
            } else {
                assert.ok(wireState.includes('- YES: allow') && wireState.includes('- NO: deny'), 'OpenAI criteria must match original preflight params');
            }
        }
    });

    await t.test('28. R07 regressions: global context toJSON() preserves node.context overrides, non-enumerable toJSON() context is kept, and normalizeByValue propagates toJSON(key)', async () => {
        // 1. Plain DTO context with toJSON() preserves distinct regional node.context overrides & redacts excluded fields
        const globalDtoCtx = {
            org: 'ACME',
            internalNote: 'staff-only',
            toJSON() { return { org: this.org }; }
        };
        const regionalGraph = validateDecisionGraph({
            graph: 'regional_tojson_ctx',
            nodes: {
                us: { question: 'Approved?', context: { region: 'US' } },
                eu: { question: 'Approved?', context: { region: 'EU' } }
            }
        });
        for (const prov of ['systemone', 'openai']) {
            const seenStates = [];
            await runDecisionGraph(regionalGraph, {
                context: globalDtoCtx,
                input: 'request',
                provider: prov,
                endpoint: prov === 'systemone' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:11434',
                model: prov === 'systemone' ? 'vllm-d3-flash:q4_k_m' : 'openai-m',
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    seenStates.push(body.state ?? body.messages[1].content);
                    if (prov === 'systemone') {
                        const answers = Object.fromEntries(
                            Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } }])
                        );
                        return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
                    }
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            model: 'openai-m',
                            choices: [{ message: { content: 'YES' }, logprobs: { content: [{ token: 'YES', logprob: Math.log(0.9), top_logprobs: [{ token: 'YES', logprob: Math.log(0.9) }, { token: 'NO', logprob: Math.log(0.1) }] }] } }]
                        })
                    };
                }
            });
            assert.equal(seenStates.length, 2, `${prov} must produce 2 distinct regional states`);
            assert.ok(seenStates.some((s) => s.includes('"org":"ACME"') && s.includes('"region":"US"')));
            assert.ok(seenStates.some((s) => s.includes('"org":"ACME"') && s.includes('"region":"EU"')));
            assert.ok(seenStates.every((s) => !s.includes('staff-only')));
        }

        // Non-enumerable toJSON() on an empty-keys plain context is NOT dropped as empty
        const nonEnumCtx = Object.defineProperty({}, 'toJSON', {
            value() { return { status: 'ready' }; },
            enumerable: false
        });
        const simpleGraph = validateDecisionGraph({
            graph: 'non_enum_tojson_ctx',
            nodes: { check: { question: 'Ready?' } }
        });
        let nonEnumWire = '';
        await runDecisionGraph(simpleGraph, {
            context: nonEnumCtx,
            input: 'hi',
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                nonEnumWire = JSON.parse(init.body).state;
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { check: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } }) };
            }
        });
        assert.ok(nonEnumWire.includes('Context:\n{"status":"ready"}'));

        // 2. Key-dependent toJSON(key) receives exact property key (matching JSON.stringify) across graph & formatLiveLastState
        const keyDepState = {
            account: {
                status: 'ready',
                secret: 'never-send',
                toJSON(key) {
                    return key.toLowerCase() === 'account' ? { status: this.status } : null;
                }
            }
        };
        for (const prov of ['systemone', 'openai']) {
            let wire = '';
            const res = await runDecisionGraph(simpleGraph, {
                state: keyDepState,
                provider: prov,
                endpoint: prov === 'systemone' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:11434',
                model: prov === 'systemone' ? 'vllm-d3-flash:q4_k_m' : 'openai-m',
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    wire = body.state ?? body.messages[1].content;
                    return { ok: false, status: 503, text: async () => 'unavailable' };
                }
            });
            assert.ok(wire.includes('{"account":{"status":"ready"}}'), `${prov} must pass property key to toJSON(key)`);
            assert.ok(!wire.includes('never-send'));
            assert.equal(res.outputs.check.choice, 'YES');
        }

        const keyLive = formatLiveLastState({
            input: {
                status: 'ok',
                toJSON(key) { return key === 'acct' ? { ok: true } : { ok: false }; }
            },
            inputKey: 'acct'
        });
        assert.ok(keyLive.includes('{"acct":{"ok":true}}'));
    });

    await t.test('29. R08 regressions: undefined node.context overrides suppress inherited caller keys and undefined non-plain base context omits empty Context section', async () => {
        // 1. Node override whose toJSON(key) returns undefined suppresses caller context.region (distinct batches/prompts on both providers)
        const baseContext = {
            org: 'ACME',
            region: 'US',
            toJSON() { return { org: this.org, region: this.region }; }
        };
        const shadowGraph = validateDecisionGraph({
            graph: 'shadow_undefined_override',
            params: ['region'],
            nodes: {
                base: { question: 'Base approved?' },
                override: { question: 'Override approved?', context: { region: { param: 'region' } } }
            }
        });
        const observedToJsonKeys = [];
        const undefRegionParam = {
            toJSON(key) {
                observedToJsonKeys.push(key);
                return undefined;
            }
        };
        for (const prov of ['systemone', 'openai']) {
            const seenStates = [];
            await runDecisionGraph(shadowGraph, {
                context: baseContext,
                input: 'req',
                params: { region: undefRegionParam },
                provider: prov,
                endpoint: prov === 'systemone' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:11434',
                model: prov === 'systemone' ? 'vllm-d3-flash:q4_k_m' : 'openai-m',
                fetchImpl: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    seenStates.push(body.state ?? body.messages[1].content);
                    if (prov === 'systemone') {
                        const answers = Object.fromEntries(
                            Object.keys(body.questions).map((k) => [k, { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } }])
                        );
                        return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers }) };
                    }
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            model: 'openai-m',
                            choices: [{ message: { content: 'YES' }, logprobs: { content: [{ token: 'YES', logprob: Math.log(0.9), top_logprobs: [{ token: 'YES', logprob: Math.log(0.9) }, { token: 'NO', logprob: Math.log(0.1) }] }] } }]
                        })
                    };
                }
            });
            assert.equal(seenStates.length, 2, `${prov} must not merge shadowed node into base context batch`);
            assert.ok(seenStates.some((s) => s.includes('Context:\n{"org":"ACME","region":"US"}')), `${prov} base node retains caller region`);
            assert.ok(seenStates.some((s) => s.includes('Context:\n{"org":"ACME"}') && !s.includes('"region"')), `${prov} override node suppresses caller region`);
        }
        assert.ok(observedToJsonKeys.length >= 2 && observedToJsonKeys.every((k) => k === 'region'));

        // 2. Non-plain caller context whose toJSON("context") returns undefined with empty nodeEntries omits empty Context section
        class EmptyToJsonContext {
            toJSON(key) {
                assert.equal(key, 'context');
                return undefined;
            }
        }
        const emptyCtxGraph = validateDecisionGraph({
            graph: 'empty_non_plain_ctx',
            params: ['region'],
            nodes: {
                check: { question: 'Ready?', context: { region: { param: 'region' } } }
            }
        });
        let emptyCtxWire = '';
        await runDecisionGraph(emptyCtxGraph, {
            context: new EmptyToJsonContext(),
            input: 'ping',
            params: { region: undefRegionParam },
            endpoint: 'http://127.0.0.1:18080',
            fetchImpl: async (_url, init) => {
                emptyCtxWire = JSON.parse(init.body).state;
                return { ok: true, status: 200, json: async () => ({ model: 'vllm-d3-flash:q4_k_m', answers: { check: { choice: 'YES', probabilities: { YES: 0.9, NO: 0.1 } } } }) };
            }
        });
        assert.equal(emptyCtxWire, 'Latest:\nping');
    });
});

