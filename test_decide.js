import test from 'node:test';
import assert from 'node:assert/strict';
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
    createSystem1Decider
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
});

