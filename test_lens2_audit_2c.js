import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    tokenizeWithOffsets,
    chunkConversationWindows,
    serializeConversationTurn,
    normalizeAppendOnlyWriteOp,
    auditMutationStream,
    assembleReaderEvidence,
    createRawRagIndex,
    displaceEvidenceTokenNeutral,
    executeConstraintRelaxation,
    createGovernedTopicDag
} from './raw-rag.js';

import {
    prunePreRetrieval,
    prunePostRetrieval,
    prunePreSynthesis,
    shouldActivateMemory,
    createContextPruner
} from './prune.js';

import {
    createKvCacheManager
} from './kv-cache-manager.js';

import {
    filterActiveMemories,
    buildMemoryLineage,
    MemoryInvalidationEngine,
    ArtifactVerificationGraph,
    computeArtifactHash
} from './memory-invalidation.js';

describe('Lens 2 Batch 2C Regressions', () => {
    describe('raw-rag.js', () => {
        it('appends 150,000 turns iteratively without RangeError stack overflow', async () => {
            const index = createRawRagIndex({
                offline: true,
                windowTokens: 256,
                overlapTokens: 32
            });
            const big = Array(150000).fill('a');
            const res = await index.addTurns(big);
            assert.equal(res.addedTurns, 150000);
            assert.equal(res.totalTurns, 150000);
            assert.ok(res.totalWindows > 0);
        });

        it('renders and validates a chain of 10,500 topics iteratively without stack overflow', () => {
            const dag = createGovernedTopicDag({ admissionK: 100000 });
            const root = dag.defineRoot('topic_0');
            let prev = root;
            for (let i = 1; i < 10500; i++) {
                const name = `topic_${i}`;
                const added = dag.proposeTopic(name, prev, '', '2026-01');
                assert.equal(added, name);
                prev = name;
            }
            assert.deepEqual(dag.checkInvariants(), []);
            const tree = dag.renderTree({ maxLines: 11000 });
            const lines = tree.split('\n');
            assert.equal(lines.length, 10500);
            assert.equal(lines[0], 'topic_0');
            assert.ok(lines[10499].endsWith('topic_10499?'));
        });

        it('tokenizes Unicode code points with /u so windows never split surrogate pairs', () => {
            const emoji = '😀';
            const tokens = tokenizeWithOffsets(`a ${emoji} b`);
            assert.deepEqual(tokens.map((t) => t.token), ['a', emoji, 'b']);
            assert.equal(tokens[1].end - tokens[1].start, 2);

            const content = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? '😀' : 'word')).join(' ');
            const { windows } = chunkConversationWindows(
                [{ turnId: 'u1', content }],
                { windowTokens: 16, overlapTokens: 4 }
            );
            assert.ok(windows.length >= 2);
            for (const win of windows) {
                // Ensure no lone high or low surrogates exist in any window text
                assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(win.text), false);
            }
        });

        it('excludes COMPLIANCE_TOMBSTONE erased turnIds from retrieve() and drops orphaned vectors', async () => {
            const index = createRawRagIndex({
                offline: true,
                windowTokens: 128,
                overlapTokens: 16
            });
            await index.applyWriteProposal({
                action: 'ADD',
                id: 'secret_1',
                date: '2026-05-01',
                speaker: 'User',
                text: 'Confidential token xylophone-erase-991 stored safely.'
            });
            await index.applyWriteProposal({
                action: 'ADD',
                id: 'keep_1',
                date: '2026-05-02',
                speaker: 'User',
                text: 'Public note cobalt-keep-224 remains searchable.'
            });

            const before = await index.retrieve('xylophone-erase-991');
            assert.match(before.contextText, /xylophone-erase-991/);
            const statsBefore = index.getStats();
            assert.ok(statsBefore.cachedVectors > 0);

            const erased = await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'secret_1' },
                { explicitComplianceErase: true }
            );
            assert.equal(erased.action, 'COMPLIANCE_TOMBSTONE');

            const afterSecret = await index.retrieve('xylophone-erase-991');
            assert.doesNotMatch(afterSecret.contextText, /xylophone-erase-991/);

            const afterKeep = await index.retrieve('cobalt-keep-224');
            assert.match(afterKeep.contextText, /cobalt-keep-224/);

            // Deleting last remaining record clears all windows and vectors
            await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'keep_1' },
                { explicitComplianceErase: true }
            );
            const statsEmpty = index.getStats();
            assert.equal(statsEmpty.windowCount, 0);
            assert.equal(statsEmpty.cachedVectors, 0);
            const afterAll = await index.retrieve('cobalt-keep-224');
            assert.equal(afterAll.contextText, '');
            assert.equal(afterAll.selectedWindowCount, 0);
            assert.equal(afterAll.retainedEntryCount, 0);
        });

        it('does not coerce null, empty string, or boolean into 0 for phase/timestamp/maxPhase/maxTimestamp', async () => {
            const turn = serializeConversationTurn({
                turnId: 't_null',
                date: '2026-06-15T00:00:00Z',
                phase: null,
                timestamp: null,
                content: 'Date fallback should run.'
            });
            assert.equal(turn.phase, null);
            assert.equal(turn.timestamp, Date.parse('2026-06-15T00:00:00Z'));

            const turnEmpty = serializeConversationTurn({
                turnId: 't_empty',
                date: '2026-06-16T00:00:00Z',
                phase: '',
                timestamp: '',
                content: 'Empty string fallback.'
            });
            assert.equal(turnEmpty.phase, null);
            assert.equal(turnEmpty.timestamp, Date.parse('2026-06-16T00:00:00Z'));

            const turnBool = serializeConversationTurn({
                turnId: 't_bool',
                phase: true,
                timestamp: false,
                content: 'Boolean ignored.'
            });
            assert.equal(turnBool.phase, null);
            assert.equal(turnBool.timestamp, null);

            const index = createRawRagIndex({ offline: true, windowTokens: 96, overlapTokens: 16 });
            await index.addTurns([
                { turnId: 'a', phase: 1, timestamp: 1000, content: 'Alpha phase one marker.' }
            ]);
            const resNull = await index.retrieve('Alpha', { maxPhase: null, maxTimestamp: '' });
            assert.match(resNull.contextText, /Alpha phase one marker/);
        });

        it('constructs cutoff-safe boundary windows when maxTimestamp or maxPhase cuts inside a multi-turn window', async () => {
            const index = createRawRagIndex({
                offline: true,
                isolatePhases: false,
                windowTokens: 256,
                overlapTokens: 32
            });
            await index.addTurns([
                { turnId: 'e1', phase: 1, timestamp: 100, speaker: 'User', content: 'EarlyFact emerald-100 recorded first.' },
                { turnId: 'l1', phase: 2, timestamp: 200, speaker: 'User', content: 'LateFact crimson-200 recorded later.' }
            ]);

            const byTs = await index.retrieve('emerald-100 crimson-200', { maxTimestamp: 150 });
            assert.match(byTs.contextText, /emerald-100/);
            assert.doesNotMatch(byTs.contextText, /crimson-200/);

            const byPhase = await index.retrieve('emerald-100 crimson-200', { maxPhase: 1 });
            assert.match(byPhase.contextText, /emerald-100/);
            assert.doesNotMatch(byPhase.contextText, /crimson-200/);
        });

        it('commits addTurns and applyWriteProposal atomically only after embedding succeeds', async () => {
            let shouldFail = true;
            const fetchImpl = async () => {
                if (shouldFail) {
                    throw new Error('simulated embed outage');
                }
                return {
                    ok: true,
                    json: async () => ({ embeddings: [[1, 0, 0, 0]] })
                };
            };

            const index = createRawRagIndex({
                offline: false,
                dimensions: 4,
                host: 'http://example.invalid',
                fetchImpl
            });

            await assert.rejects(
                () => index.addTurns([{ turnId: 't1', content: 'Atomic staging turn.' }]),
                /simulated embed outage/
            );
            assert.equal(index.getStats().turnCount, 0);
            assert.equal(index.getStats().windowCount, 0);
            assert.equal(index.getStats().cachedVectors, 0);

            await assert.rejects(
                () => index.applyWriteProposal({ action: 'ADD', id: 'p1', text: 'Atomic proposal text.' }),
                /simulated embed outage/
            );
            assert.equal(index.getStats().turnCount, 0);
            assert.equal(index.getStats().sidecarRecordCount, 0);
            assert.equal(index.getStats().mutationProposalCount, 0);

            shouldFail = false;
            const retry = await index.applyWriteProposal({ action: 'ADD', id: 'p1', text: 'Atomic proposal text.' });
            assert.equal(retry.action, 'ADD');
            assert.equal(index.getStats().turnCount, 1);
            assert.equal(index.getStats().sidecarRecordCount, 1);
            assert.equal(index.getStats().mutationProposalCount, 1);
        });

        it('preserves selected windows lacking valid turn links when deduplicateTurns is true', () => {
            const turns = [
                { turnId: 't0', date: '2026-01-01', speaker: 'User', content: 'Linked turn zero content.' }
            ];
            const selectedWindows = [
                { windowId: 'w_linked', windowIndex: 0, turnIndices: [0], text: 'Linked snippet', tokenCount: 2 },
                { windowId: 'w_orphan', windowIndex: 1, turnIndices: [], text: 'Orphan raw evidence preserved.', tokenCount: 4 },
                { windowId: 'w_bad_idx', windowIndex: 2, turnIndices: [999], text: 'Out of bounds evidence preserved.', tokenCount: 5 }
            ];

            const assembled = assembleReaderEvidence(selectedWindows, turns, {
                deduplicateTurns: true,
                turnExpansion: true,
                maxEvidenceTokens: 500
            });
            assert.equal(assembled.turnExpansionApplied, true);
            assert.equal(assembled.retainedEntryCount, 3);
            assert.match(assembled.contextText, /Linked turn zero content/);
            assert.match(assembled.contextText, /Orphan raw evidence preserved/);
            assert.match(assembled.contextText, /Out of bounds evidence preserved/);
        });

        it('limits strict token-neutral displacement admissions to removable unpinned token mass', () => {
            const existing = [
                { id: 'pin', text: 'pinned', bound: true, tokenCount: 52 }, // cost 60
                { id: 'free', text: 'free', score: 0.1, tokenCount: 32 } // cost 40
            ];
            const incoming = [
                { id: 'too_big', text: 'big', score: 0.9, tokenCount: 42 } // cost 50 > maxEvictable(40)
            ];
            const refused = displaceEvidenceTokenNeutral(existing, incoming, {
                tokenCap: 150,
                strictSwap: true
            });
            assert.deepEqual(refused.addedIds, []);
            assert.deepEqual(refused.droppedIds, []);
            assert.equal(refused.totalTokens, 100);

            const fits = displaceEvidenceTokenNeutral(existing, [{ id: 'fit', text: 'fit', tokenCount: 32 }], {
                tokenCap: 150,
                strictSwap: true
            });
            assert.deepEqual(fits.addedIds, ['fit']);
            assert.deepEqual(fits.droppedIds, ['free']);
            assert.equal(fits.totalTokens, 100);
        });

        it('preserves pinned posting-backed constraint keys during dead-value pruning and returns no match', () => {
            let matchCalled = false;
            const res = executeConstraintRelaxation(
                { entities: ['required_missing'], topics: ['live_topic'] },
                {
                    hasPostings: (key, val) => !(key === 'entities' && val === 'required_missing'),
                    match: () => {
                        matchCalled = true;
                        return ['should_not_return'];
                    }
                },
                {
                    postingKeys: ['entities', 'topics'],
                    pinnedKeys: ['entities']
                }
            );
            assert.equal(matchCalled, false);
            assert.deepEqual(res.ids, []);
            assert.equal(res.exhausted, true);
            assert.deepEqual(res.activeConstraints.entities, ['required_missing']);
            assert.deepEqual(res.prunedValues.entities, ['required_missing']);
        });

        it('includes selectedWindowCount: 0 and retainedEntryCount: 0 on empty/filtered retrieve()', async () => {
            const emptyIndex = createRawRagIndex({ offline: true });
            const emptyRes = await emptyIndex.retrieve('anything');
            assert.equal(emptyRes.selectedWindowCount, 0);
            assert.equal(emptyRes.retainedEntryCount, 0);

            await emptyIndex.addTurns([{ turnId: 'p2', phase: 2, content: 'Future phase two only.' }]);
            const filteredRes = await emptyIndex.retrieve('Future', { maxPhase: 1 });
            assert.equal(filteredRes.selectedWindowCount, 0);
            assert.equal(filteredRes.retainedEntryCount, 0);
        });

        it('rejects unsupported proposal actions like REPLACE as malformed/no-op', () => {
            const op = normalizeAppendOnlyWriteOp({ action: 'REPLACE', text: 'new text' }, []);
            assert.equal(op.action, 'NONE');
            assert.equal(op.originalAction, 'REPLACE');
            assert.equal(op.effectiveWrite, false);
            assert.equal(op.reason, 'UNSUPPORTED_ACTION');

            const audit = auditMutationStream([{ action: 'REPLACE', text: 'new text' }]);
            assert.equal(audit.effectiveAddCount, 0);
            assert.equal(audit.noopOrMalformedMutationCount, 1);
        });
    });

    describe('prune.js', () => {
        it('returns [] when maxHistoryTurns <= 0', () => {
            const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
            assert.deepEqual(prunePreRetrieval('query', history, { maxHistoryTurns: 0 }).history, []);
            assert.deepEqual(prunePreRetrieval('query', history, { maxHistoryTurns: -2 }).history, []);
        });

        it('enforces maxTokens and maxSentencesPerDoc: 0 before admitting the first item', () => {
            const post = prunePostRetrieval(
                ['This chunk is definitely longer than four tokens.'],
                'query',
                { maxTokens: 4 }
            );
            assert.deepEqual(post.chunks, []);
            assert.equal(post.prunedCount, 0);

            const synth = prunePreSynthesis(
                ['First meaningful sentence here. Second meaningful sentence here.'],
                { maxSentencesPerDoc: 0 }
            );
            assert.equal(synth.text, '');
        });

        it('uses word boundaries in shouldActivateMemory and exposes activate/reason aliases', () => {
            for (const word of ['corporate', 'export', 'generate']) {
                const res = shouldActivateMemory(`explain how ${word} works`);
                assert.equal(res.shouldActivate, false, `Expected ${word} not to trigger keyword match`);
                assert.equal(res.activate, res.shouldActivate);
                assert.equal(res.reason, res.rationale);
            }

            const hit = shouldActivateMemory('check our hourly rate and port 5432');
            assert.equal(hit.shouldActivate, true);
            assert.equal(hit.activate, true);
            assert.equal(hit.reason, hit.rationale);
        });

        it('merges factory defaults into every executePipeline stage before per-call overrides', async () => {
            const pruner = createContextPruner({
                maxHistoryTurns: 1,
                maxTokens: 20,
                maxSentencesPerDoc: 1
            });
            const history = [
                { role: 'user', content: 'turn 1' },
                { role: 'user', content: 'turn 2' },
                { role: 'user', content: 'turn 3' }
            ];
            const res = await pruner.executePipeline({
                query: 'check server status',
                history,
                fetchChunksFn: async () => [
                    'First sentence about server alpha. Second sentence about server alpha.',
                    'Another very long unrelated chunk exceeding twenty token budget completely and utterly.'
                ]
            });
            assert.equal(res.prunedHistory.length, 1);
            assert.equal(res.prunedHistory[0].content, 'turn 3');
            assert.equal(res.selectedChunks.length, 1);
            assert.doesNotMatch(res.synthesizedContext, /Second sentence/);
        });

        it('supports document objects { text } and { content } in prunePreSynthesis', () => {
            const res = prunePreSynthesis([
                { text: 'Document text object sentence one.' },
                { content: 'Document content object sentence two.' }
            ]);
            assert.match(res.text, /Document text object sentence one\./);
            assert.match(res.text, /Document content object sentence two\./);
        });
    });

    describe('kv-cache-manager.js', () => {
        it('evicts on handoffKvCache, preserves explicit 0 sharedTokens, and refreshes LRU on load/re-register', () => {
            const mgr = createKvCacheManager({ maxCacheEntries: 2 });
            mgr.registerAgentKvCache('a', { contextTokens: 1024 });
            mgr.registerAgentKvCache('b', { contextTokens: 1024 });

            // Load 'a' so 'b' becomes LRU
            assert.equal(mgr.loadAgentKvCache('a').success, true);

            // Handoff to 'c' with explicit 0 tokens should evict 'b' (not 'a') and keep sharedTokens === 0
            const handoff = mgr.handoffKvCache('a', 'c', 0);
            assert.equal(handoff.success, true);
            assert.equal(handoff.sharedTokens, 0);
            assert.equal(handoff.targetEntry.contextTokens, 0);
            assert.equal(mgr.getTelemetry().activeCachesCount, 2);
            assert.equal(mgr.loadAgentKvCache('b').success, false);
            assert.equal(mgr.loadAgentKvCache('a').success, true);

            // Replacement registration refreshes 'c' recency so adding 'd' evicts 'a'
            mgr.registerAgentKvCache('c', { contextTokens: 2048 });
            mgr.registerAgentKvCache('d', { contextTokens: 2048 });
            assert.equal(mgr.getTelemetry().activeCachesCount, 2);
            assert.equal(mgr.loadAgentKvCache('a').success, false);
            assert.equal(mgr.loadAgentKvCache('c').success, true);
            assert.equal(mgr.loadAgentKvCache('d').success, true);
        });
    });

    describe('memory-invalidation.js', () => {
        it('terminates on cycles/self-links in buildMemoryLineage and ignores self-supersede in addMemory', () => {
            const cyclic = [
                { id: 'A', supersedesId: 'B', supersededBy: 'B' },
                { id: 'B', supersedesId: 'A', supersededBy: 'A' }
            ];
            const lineage = buildMemoryLineage(cyclic, 'A');
            assert.equal(lineage.target.id, 'A');
            assert.deepEqual(lineage.ancestors.map((m) => m.id), ['B']);
            assert.deepEqual(lineage.descendants.map((m) => m.id), ['B']);

            const engine = new MemoryInvalidationEngine();
            engine.addMemory({ id: 'self_1', content: 'Initial' });
            const added = engine.addMemory({ id: 'self_1', supersedesId: 'self_1', content: 'Updated self' });
            assert.equal(added.supersedesId, null);
            assert.equal(added.status, 'ACTIVE');
            assert.equal(engine.getActiveMemories().length, 1);
        });

        it('normalizes constructor-loaded records with default tags array', () => {
            const engine = new MemoryInvalidationEngine([
                { id: 'c1', content: 'No tags provided', category: 'ops' }
            ]);
            assert.deepEqual(engine.getActiveMemories({ tag: 'prod' }), []);
            assert.equal(engine.getActiveMemories({ category: 'ops' }).length, 1);
        });

        it('normalizes numeric/string IDs and supersedesId references in filterActiveMemories', () => {
            const active = filterActiveMemories([
                { id: 1, content: 'Old numeric id' },
                { id: '2', supersedesId: '1', content: 'New string ref' }
            ]);
            assert.deepEqual(active.map((m) => m.id), ['2']);
        });

        it('applies category/entity/tag filters before dedupByEntity while preserving global invalidation', () => {
            const engine = new MemoryInvalidationEngine([
                { id: 'm1', entity: 'db', category: 'infra', tags: ['prod'], timestamp: '2026-01-01T00:00:00Z', content: 'v1' },
                { id: 'm2', entity: 'db', category: 'notes', tags: ['draft'], timestamp: '2026-01-02T00:00:00Z', content: 'v2' },
                { id: 'm3', entity: 'api', category: 'infra', tags: ['prod'], timestamp: '2026-01-01T00:00:00Z', content: 'api v1' }
            ]);
            // Global supersession from another category still hides m3
            engine.addMemory({ id: 'm4', entity: 'api', category: 'notes', supersedesId: 'm3', timestamp: '2026-01-03T00:00:00Z', content: 'api v2' });

            const res = engine.getActiveMemories({ category: 'infra', tag: 'prod', dedupByEntity: true });
            assert.deepEqual(res.map((m) => m.id), ['m1']);
        });

        it('hashes empty-string content and detects drift from "" to "nonempty"', () => {
            const graph = new ArtifactVerificationGraph();
            const claim = graph.anchorClaim({
                claimId: 'empty_claim',
                statement: 'Empty file stays empty',
                fileAnchors: [{ path: 'empty.txt', content: '' }]
            });
            assert.equal(claim.fileAnchors[0].hash, computeArtifactHash(''));
            assert.ok(claim.fileAnchors[0].hash.length > 0);

            const noDrift = graph.checkArtifactDrift([{ path: 'empty.txt', content: '' }]);
            assert.equal(noDrift.hasDrift, false);

            const drift = graph.checkArtifactDrift([{ path: 'empty.txt', content: 'nonempty' }]);
            assert.equal(drift.hasDrift, true);
            assert.deepEqual(drift.driftedClaimIds, ['empty_claim']);
        });
    });

    describe('R02 Lens 2 Regressions (raw-rag.js & memory-invalidation.js)', () => {
        it('serializes concurrent addTurns and applyWriteProposal calls without losing turns or duplicating IDs', async () => {
            const index = createRawRagIndex({
                offline: true,
                windowTokens: 64,
                overlapTokens: 8
            });

            await Promise.all([
                index.addTurns(['alpha unique token one']),
                index.addTurns(['beta unique token two'])
            ]);
            assert.equal(index.getStats().turnCount, 2);
            const snapTurns = index.exportSnapshot().serializedTurns;
            assert.equal(new Set(snapTurns.map((t) => t.turnId)).size, 2);

            await Promise.all([
                index.applyWriteProposal({ action: 'ADD', text: 'first sidecar note' }),
                index.applyWriteProposal({ action: 'ADD', text: 'second sidecar note' })
            ]);
            const snap = index.exportSnapshot();
            assert.equal(snap.sidecarRecords.length, 2);
            assert.equal(new Set(snap.sidecarRecords.map((r) => r.id)).size, 2);
            assert.equal(snap.sidecarRecords[0].id, 'rec_1');
            assert.equal(snap.sidecarRecords[1].id, 'rec_2');
        });

        it('assigns stable turnId on entry surviving earlier erasure and rejects colliding sidecar ADD IDs', async () => {
            const index = createRawRagIndex({ offline: true, windowTokens: 64, overlapTokens: 8 });
            await index.addTurns(['first turn to erase', 'second turn survives']);
            const initialTurns = index.exportSnapshot().serializedTurns;
            assert.equal(initialTurns[0].turnId, 'turn_0');
            assert.equal(initialTurns[1].turnId, 'turn_1');

            await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'turn_0' },
                { explicitComplianceErase: true }
            );
            const afterErase = index.exportSnapshot().serializedTurns;
            assert.equal(afterErase.length, 1);
            assert.equal(afterErase[0].turnId, 'turn_1');
            assert.equal(afterErase[0].content, 'second turn survives');

            await assert.rejects(
                () => index.applyWriteProposal({ action: 'ADD', id: 'turn_1', text: 'collision attempt' }),
                /collision/i
            );
        });

        it('snapshots immutable generation in retrieve() so concurrent erasure cannot leak future-phase turns', async () => {
            let signalEmbedStarted;
            const embedStarted = new Promise((resolve) => { signalEmbedStarted = resolve; });
            let releaseEmbed;
            const embedGate = new Promise((resolve) => { releaseEmbed = resolve; });

            const fetchImpl = async (_url, init) => {
                const body = JSON.parse(init.body);
                const inputs = Array.isArray(body.input) ? body.input : [body.input];
                const isQuery = inputs.length === 1 && String(inputs[0]).includes('query-secret');
                if (isQuery) {
                    signalEmbedStarted();
                    await embedGate;
                }
                const vec = new Array(1024).fill(0);
                vec[0] = 1;
                return new Response(JSON.stringify({ embeddings: inputs.map(() => vec) }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                });
            };

            const index = createRawRagIndex({
                offline: false,
                windowTokens: 64,
                overlapTokens: 8,
                isolatePhases: false,
                fetchImpl
            });

            await index.addTurns([
                { turnId: 'p1_erase', phase: 1, content: 'phase-one-erased alpha' },
                { turnId: 'p1_keep', phase: 1, content: 'phase-one-keep beta' },
                { turnId: 'p2_future', phase: 2, content: 'FUTURE_PHASE_LEAK_TOKEN' }
            ]);

            const retrievePromise = index.retrieve('query-secret', { maxPhase: 1 });
            await embedStarted;

            // Erase turn 0 while retrieve() is awaiting query embedding
            const erased = await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'p1_erase' },
                { explicitComplianceErase: true }
            );
            assert.equal(erased.action, 'COMPLIANCE_TOMBSTONE');
            assert.equal(index.getStats().turnCount, 2);
            releaseEmbed();

            const res = await retrievePromise;
            assert.doesNotMatch(res.contextText, /FUTURE_PHASE_LEAK_TOKEN/);
            assert.match(res.contextText, /phase-one-keep beta/);
        });

        it('clips boundary windows to [win.startToken, win.endToken) instead of expanding full early turn', async () => {
            const longEarlyWords = Array.from({ length: 200 }, (_, i) => `earlyword${i}`).join(' ');
            const index = createRawRagIndex({
                offline: true,
                windowTokens: 32,
                overlapTokens: 8,
                isolatePhases: false
            });
            await index.addTurns([
                { turnId: 'early', phase: 1, content: longEarlyWords },
                { turnId: 'late', phase: 2, content: 'future secret phase two content words' }
            ]);

            const res = await index.retrieve('earlyword195', {
                maxPhase: 1,
                turnExpansion: false
            });
            const boundaryWin = res.selectedWindows.find((w) => w.windowId.endsWith('_cutoff'));
            assert.ok(boundaryWin, 'Expected a clipped cutoff boundary window');
            assert.ok(
                boundaryWin.tokenCount <= 32,
                `Expected clipped boundary window <= 32 tokens, got ${boundaryWin.tokenCount}`
            );
            assert.doesNotMatch(res.contextText, /future secret/);
        });

        it('ignores self-references across all supersession aliases in filterActiveMemories and constructor', () => {
            const pool = [
                { id: 'self_camel', supersedesId: 'self_camel', content: 'keep 1' },
                { id: 'self_snake', supersedes_id: 'self_snake', content: 'keep 2' },
                { id: 'self_arr_camel', supersedesIds: ['self_arr_camel'], content: 'keep 3' },
                { id: 'self_arr_snake', supersedes_ids: ['self_arr_snake'], content: 'keep 4' },
                { id: 10, supersedesId: '10', content: 'keep 5' },
                { id: 'old_target', content: 'drop' },
                { id: 'replacer', supersedes_ids: ['old_target'], content: 'keep 6' }
            ];
            const filtered = filterActiveMemories(pool);
            assert.deepEqual(
                filtered.map((m) => String(m.id)),
                ['self_camel', 'self_snake', 'self_arr_camel', 'self_arr_snake', '10', 'replacer']
            );

            const engine = new MemoryInvalidationEngine(pool);
            const activeIds = engine.getActiveMemories().map((m) => String(m.id));
            assert.deepEqual(
                activeIds,
                ['self_camel', 'self_snake', 'self_arr_camel', 'self_arr_snake', '10', 'replacer']
            );
        });

        it('preserves missing/null/0 timestamps on constructor-loaded legacy records so dated records win entity dedup', () => {
            const engine = new MemoryInvalidationEngine([
                { id: 'legacy_undated', entity: 'host_ip', content: '192.0.2.1' },
                { id: 'dated_newer', entity: 'host_ip', timestamp: '2026-06-01T00:00:00Z', content: '192.0.2.2' },
                { id: 'legacy_zero', entity: 'port', timestamp: 0, content: '8080' },
                { id: 'dated_port', entity: 'port', timestamp: '2025-01-01T00:00:00Z', content: '9090' }
            ]);

            assert.equal(engine.memories.get('legacy_undated').timestamp, null);
            assert.equal(engine.memories.get('legacy_zero').timestamp, 0);

            const deduped = engine.getActiveMemories({ dedupByEntity: true });
            const byEntity = Object.fromEntries(deduped.map((m) => [m.entity, m.id]));
            assert.equal(byEntity.host_ip, 'dated_newer');
            assert.equal(byEntity.port, 'dated_port');
        });

        it('R03 memory-invalidation: preserves explicit timestamp: 0 over created_at during entity dedup', () => {
            const pool = [
                { id: 'ts_zero', entity: 'gateway', timestamp: 0, created_at: '2026-01-01T00:00:00Z', content: 'epoch' },
                { id: 'ts_2025', entity: 'gateway', timestamp: '2025-01-01T00:00:00Z', content: 'modern' }
            ];
            const filtered = filterActiveMemories(pool, { dedupByEntity: true });
            assert.deepEqual(filtered.map((m) => m.id), ['ts_2025']);

            const engine = new MemoryInvalidationEngine(pool);
            const active = engine.getActiveMemories({ dedupByEntity: true });
            assert.deepEqual(active.map((m) => m.id), ['ts_2025']);
        });

        it('R03 raw-rag: pre-reserves explicit turnIds before auto ID allocation and rejects duplicate/colliding IDs', async () => {
            const index = createRawRagIndex({ offline: true, windowTokens: 128, overlapTokens: 16 });
            await index.addTurns([
                'auto-allocated first turn',
                { turnId: 'turn_0', content: 'explicit-turn-zero-marker' }
            ]);
            const snap = index.exportSnapshot();
            const ids = snap.serializedTurns.map((t) => t.turnId);
            assert.equal(new Set(ids).size, 2);
            assert.ok(ids.includes('turn_0'));
            assert.ok(ids.includes('turn_1'));

            // Erasing explicit turn_0 must leave the auto-allocated turn intact
            await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'turn_0' },
                { explicitComplianceErase: true }
            );
            const afterErase = await index.retrieve('auto-allocated explicit-turn-zero-marker');
            assert.match(afterErase.contextText, /auto-allocated first turn/);
            assert.doesNotMatch(afterErase.contextText, /explicit-turn-zero-marker/);

            // Duplicate explicit IDs within a batch reject atomically
            const countBefore = index.getStats().turnCount;
            await assert.rejects(
                () => index.addTurns([
                    { turnId: 'dup_id', content: 'first dup' },
                    { turnId: 'dup_id', content: 'second dup' }
                ]),
                /Duplicate turnId/i
            );
            assert.equal(index.getStats().turnCount, countBefore);

            // Colliding with existing live or erased ID rejects atomically
            await assert.rejects(
                () => index.addTurns([{ turnId: 'turn_1', content: 'collides live' }]),
                /Turn ID collision/i
            );
            await assert.rejects(
                () => index.addTurns([{ turnId: 'turn_0', content: 'collides erased' }]),
                /Turn ID collision/i
            );
            assert.equal(index.getStats().turnCount, countBefore);
        });

        it('R03 raw-rag: rejects case-insensitive ADD id collisions via normalized originalAction', async () => {
            const index = createRawRagIndex({ offline: true });
            await index.addTurns([{ turnId: 'existing_1', content: 'original record' }]);
            await assert.rejects(
                () => index.applyWriteProposal({ action: 'add', id: 'existing_1', text: 'lowercase collision' }),
                /collision/i
            );
            await assert.rejects(
                () => index.applyWriteProposal({ action: ' Add ', id: 'existing_1', text: 'trimmed collision' }),
                /collision/i
            );
        });

        it('R03 raw-rag: clones turnIndices and turnIds across snapshots, rerankers, and return values', async () => {
            const index = createRawRagIndex({
                offline: true,
                isolatePhases: false,
                windowTokens: 256,
                overlapTokens: 32
            });
            await index.addTurns([
                { turnId: 'p1_safe', phase: 1, content: 'SAFE_PHASE_ONE_ALPHA' },
                { turnId: 'p2_secret', phase: 2, content: 'SECRET_PHASE_TWO_OMEGA' }
            ]);

            const firstRes = await index.retrieve('SAFE_PHASE_ONE_ALPHA', {
                rerankerFn: async (_q, cand) => {
                    cand.turnIndices.push(1, 999);
                    cand.turnIds.push('p2_secret', 'injected');
                    return 0.9;
                }
            });
            assert.ok(firstRes.selectedWindows.length >= 1);
            firstRes.selectedWindows[0].turnIndices.length = 0;
            firstRes.selectedWindows[0].turnIds.push('caller_mutated');

            const phase1Res = await index.retrieve('SAFE_PHASE_ONE_ALPHA SECRET_PHASE_TWO_OMEGA', {
                maxPhase: 1
            });
            assert.match(phase1Res.contextText, /SAFE_PHASE_ONE_ALPHA/);
            assert.doesNotMatch(phase1Res.contextText, /SECRET_PHASE_TWO_OMEGA/);
            assert.ok(!phase1Res.selectedWindows[0].turnIds.includes('injected'));
            assert.ok(!phase1Res.selectedWindows[0].turnIds.includes('caller_mutated'));
        });

        it('R03 raw-rag: discontinuous cutoff boundary window reports actual [minStartToken, maxEndToken) span', async () => {
            const index = createRawRagIndex({
                offline: true,
                isolatePhases: false,
                windowTokens: 256,
                overlapTokens: 32
            });
            await index.addTurns([
                { turnId: 't0', phase: 1, content: 'alpha one two' },
                { turnId: 't1', phase: 2, content: 'blocked middle secret tokens here' },
                { turnId: 't2', phase: 1, content: 'gamma three four' }
            ]);
            const snap = index.exportSnapshot();
            const tokCounts = snap.serializedTurns.map((t) => tokenizeWithOffsets(t.serialized).length);
            const expectedEnd = tokCounts[0] + tokCounts[1] + tokCounts[2];
            const expectedRetained = tokCounts[0] + tokCounts[2];

            const res = await index.retrieve('alpha gamma', {
                maxPhase: 1,
                turnExpansion: false
            });
            const boundaryWin = res.selectedWindows.find((w) => w.windowId.endsWith('_cutoff'));
            assert.ok(boundaryWin, 'expected cutoff boundary window');
            assert.equal(boundaryWin.startToken, 0);
            assert.equal(boundaryWin.endToken, expectedEnd);
            assert.equal(boundaryWin.tokenCount, expectedRetained);
            assert.ok(boundaryWin.endToken > boundaryWin.startToken + boundaryWin.tokenCount);
            assert.doesNotMatch(res.contextText, /blocked middle secret/);
        });

        it('R04 raw-rag: same-call rerankerFn mutation cannot leak maxPhase-blocked or erased turns', async () => {
            const index = createRawRagIndex({
                offline: true,
                isolatePhases: false,
                windowTokens: 256,
                overlapTokens: 32
            });
            await index.addTurns([
                { turnId: 'p1', phase: 1, content: 'SAFE_ALPHA phase one content.' },
                { turnId: 'p2', phase: 2, content: 'BLOCKED_PHASE_TWO_SECRET' }
            ]);

            const res = await index.retrieve('SAFE_ALPHA', {
                maxPhase: 1,
                turnExpansion: true,
                rerankerFn: async (_q, cand) => {
                    cand.turnIndices.push(1);
                    cand.turnIds.push('p2');
                    cand.text += ' INJECTED_TEXT';
                    return 0.9;
                }
            });

            assert.match(res.contextText, /SAFE_ALPHA/);
            assert.doesNotMatch(res.contextText, /BLOCKED_PHASE_TWO_SECRET/);
            assert.doesNotMatch(res.contextText, /INJECTED_TEXT/);
            assert.ok(res.selectedWindows.length >= 1);
            assert.ok(!res.selectedWindows[0].turnIds.includes('p2'));
            assert.ok(!res.selectedWindows[0].turnIndices.includes(1));

            // Also verify compliance-erased turns cannot be leaked by same-call rerankerFn mutation
            await index.applyWriteProposal({
                action: 'ADD',
                id: 'erased_turn',
                phase: 1,
                text: 'ERASED_COMPLIANCE_SECRET'
            });
            await index.applyWriteProposal(
                { action: 'DELETE', targetId: 'erased_turn' },
                { explicitComplianceErase: true }
            );
            const afterErase = await index.retrieve('SAFE_ALPHA', {
                turnExpansion: true,
                rerankerFn: async (_q, cand) => {
                    cand.turnIndices.push(2);
                    cand.turnIds.push('erased_turn');
                    return 0.95;
                }
            });
            assert.doesNotMatch(afterErase.contextText, /ERASED_COMPLIANCE_SECRET/);
            assert.ok(!afterErase.selectedWindows[0].turnIds.includes('erased_turn'));
            assert.ok(!afterErase.selectedWindows[0].turnIndices.includes(2));
        });

        it('R05 raw-rag: cloneRerankerValue detaches Buffer, DataView, ArrayBuffer, and offset TypedArray backing memory', async () => {
            const origBuf = Buffer.from([1, 2, 3, 4]);
            const backing = new ArrayBuffer(8);
            const fullView = new Uint8Array(backing);
            fullView.set([10, 20, 30, 40, 50, 60, 70, 80]);
            const origDataView = new DataView(backing, 2, 4); // [30, 40, 50, 60]
            const origSlice = new Uint8Array(backing, 2, 4); // [30, 40, 50, 60]
            const origArrayBuf = new Uint8Array([9, 8, 7, 6]).buffer;

            const index = createRawRagIndex({ offline: true, windowTokens: 128, overlapTokens: 16 });
            await index.addTurns([{ turnId: 't1', phase: 1, content: 'BINARY_DETACH_TEST token.' }]);

            const res = await index.retrieve('BINARY_DETACH_TEST', {
                rerankerFn: async (_q, cand) => {
                    cand.meta = {
                        buf: origBuf,
                        dv: origDataView,
                        slice: origSlice,
                        ab: origArrayBuf
                    };
                    return 0.9;
                }
            });
            assert.ok(res.selectedWindows.length >= 1);

            const { rerankCandidateWindows } = await import('./raw-rag.js');
            const ranked = await rerankCandidateWindows(
                'BINARY_DETACH_TEST',
                [{
                    windowId: 'w1',
                    text: 'BINARY_DETACH_TEST',
                    denseScore: 0.5,
                    meta: {
                        buf: origBuf,
                        dv: origDataView,
                        slice: origSlice,
                        ab: origArrayBuf
                    }
                }],
                {
                    rerankerFn: async (_q, cand) => {
                        assert.equal(Buffer.isBuffer(cand.meta.buf), true);
                        cand.meta.buf[0] = 99;
                        cand.meta.dv.setUint8(0, 88);
                        cand.meta.slice[1] = 77;
                        new Uint8Array(cand.meta.ab)[0] = 66;
                        return 1.0;
                    }
                }
            );

            assert.equal(origBuf[0], 1);
            assert.equal(origDataView.getUint8(0), 30);
            assert.equal(origSlice[1], 40);
            assert.equal(new Uint8Array(origArrayBuf)[0], 9);

            assert.equal(Buffer.isBuffer(ranked[0].meta.buf), true);
            assert.equal(ranked[0].meta.buf[0], 1);
            assert.equal(ranked[0].meta.dv.getUint8(0), 30);
            assert.equal(ranked[0].meta.dv.byteLength, 4);
            assert.equal(ranked[0].meta.slice[1], 40);
            assert.equal(ranked[0].meta.slice.byteLength, 4);
            assert.equal(new Uint8Array(ranked[0].meta.ab)[0], 9);
        });

        it('R06 raw-rag: cloneRerankerValue allocates unpooled Buffer copy so DataView writes cannot mutate slab backing memory', async () => {
            const { rerankCandidateWindows } = await import('./raw-rag.js');
            const orig = Buffer.from([1, 2, 3, 4]);
            let sawDetached = false;
            let sawZeroOffset = false;

            const ranked = await rerankCandidateWindows(
                'UNPOOLED_BUFFER_TEST',
                [{ windowId: 'w1', text: 'UNPOOLED_BUFFER_TEST', denseScore: 0.5, meta: orig }],
                {
                    rerankerFn: async (_q, cand) => {
                        const copy = cand.meta;
                        sawDetached = copy.buffer !== orig.buffer;
                        sawZeroOffset = copy.byteOffset === 0;
                        // Write via DataView at both copy offset 0 and orig.byteOffset (if within detached backing)
                        new DataView(copy.buffer).setUint8(0, 99);
                        if (orig.byteOffset < copy.buffer.byteLength) {
                            new DataView(copy.buffer).setUint8(orig.byteOffset, 99);
                        }
                        return 1.0;
                    }
                }
            );

            assert.equal(sawDetached, true);
            assert.equal(sawZeroOffset, true);
            assert.equal(orig[0], 1);
            assert.equal(ranked[0].meta.buffer !== orig.buffer, true);
            assert.equal(ranked[0].meta.byteOffset, 0);
            assert.deepEqual([...ranked[0].meta], [1, 2, 3, 4]);
        });
    });
});
