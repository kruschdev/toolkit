/**
 * @file test_lens3_audit_3b.js
 * @description Targeted regression test suite for Lens 3 Batch 3B P0/P1 fixes.
 * Covers every verified R01 trigger across all 14 modules.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSkillStateManager } from './skill-state.js';
import { applySkillPatch } from './skillopt.js';
import { SpatialKnowledgeGraph, InfrastructureEdge } from './spatial-kg.js';
import { MatterportImporter, MatterportMeshMetadata } from './matterport-importer.js';
import { EvidenceGroundingEngine } from './evqa-grounding.js';
import { ActionFlowSequence, HydraWorldModelEngine } from './hydra-action-flow.js';
import { VLD_PATTERNS, createVldScalingEngine } from './vld-scaling.js';
import { createSecondThoughtEngine } from './second-thought.js';
import { extractTrajectoryValue } from './dhd-deliberation.js';
import { PhysCaPPolicyGenerator } from './physcap-policy.js';
import { SparsePROptimizer, VideoTokenBlock } from './sparse-pr.js';
import { evaluateSkillTransfer } from './skiller.js';
import { planDisjointTaskWaves } from './parallel-planner.js';
import { evaluatePlausibility, evaluatePairwise, evaluateDirect } from './evaluator.js';

function startMockChatServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(async (req, res) => {
            let body = '';
            for await (const chunk of req) body += chunk;
            let parsed = {};
            try {
                parsed = JSON.parse(body || '{}');
            } catch {
                parsed = {};
            }
            const reply = await handler(parsed, req);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }]
            }));
        });
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                apiUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
                close: () => new Promise((r) => server.close(r))
            });
        });
    });
}

// 1. skill-state.js
test('Batch 3B #1: skill-state rollback truncates snapshots/ledger and deep-clones state on input and output', () => {
    const mgr = createSkillStateManager({
        skillSpec: 'Immutable test skill',
        initialState: { nested: { count: 0 }, items: ['init'] },
        stateValidator: (candidate, prev, delta) => {
            // Mutate validator inputs maliciously; must not corrupt internal state
            candidate.nested.count = 9999;
            prev.items.push('validator-leak');
            delta.nested.count = 8888;
            return { valid: true };
        }
    });

    const inputDelta = { nested: { count: 1 }, items: ['step1'] };
    const r1 = mgr.applyStateMutation({ stateDelta: inputDelta, action: { name: 'op1' }, observationSummary: 'first' });
    assert.equal(r1.success, true);
    assert.equal(r1.step, 1);

    // Mutate caller's input delta and returned state after commit
    inputDelta.nested.count = -1;
    r1.updatedState.nested.count = -2;
    r1.updatedState.items.push('caller-leak');
    assert.deepEqual(mgr.getState().nested, { count: 1 });
    assert.deepEqual(mgr.getState().items, ['step1']);

    // Commit step 2
    const r2 = mgr.applyStateMutation({ stateDelta: { nested: { count: 2 }, items: ['step2'] }, action: { name: 'op2' }, observationSummary: 'second' });
    assert.equal(r2.step, 2);
    assert.equal(mgr.getExecutionLedger().length, 2);

    // Invalid delta return must be a clone
    const bad = mgr.applyStateMutation({ stateDelta: null });
    assert.equal(bad.success, false);
    bad.updatedState.nested.count = 777;
    assert.equal(mgr.getState().nested.count, 2);

    // Rollback to step 1 truncates snapshot for step 2 and ledger entries > 1
    const rb = mgr.rollback(1);
    assert.equal(rb.restored, true);
    assert.equal(rb.step, 1);
    rb.state.nested.count = 555;
    assert.equal(mgr.getState().nested.count, 1);
    assert.equal(mgr.getExecutionLedger().length, 1);
    assert.equal(mgr.getExecutionLedger()[0].step, 1);

    // Stale snapshot at step 2 must no longer exist
    const staleRb = mgr.rollback(2);
    assert.equal(staleRb.restored, false);
    staleRb.state.nested.count = 444;
    assert.equal(mgr.getState().nested.count, 1);

    // Failed rollback preserves state; branch forward cleanly
    const branch = mgr.applyStateMutation({ stateDelta: { nested: { count: 10 } }, action: { name: 'branch' } });
    assert.equal(branch.step, 2);
    assert.equal(mgr.getState().nested.count, 10);
});

// 2. skillopt.js
test('Batch 3B #2: skillopt preserves literal $ sequences and protects ALL SLOW_UPDATE blocks', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skillopt-3b-'));
    const filePath = path.join(tmpDir, 'SKILL.md');
    try {
        const initial = [
            '# Skill',
            '<!-- SLOW_UPDATE_START -->',
            'BLOCK_ONE price is $$100 and $& token $1',
            '<!-- SLOW_UPDATE_END -->',
            'Replace token: OLD_TEXT',
            'Fuzzy   match:  FUZZY_OLD',
            '<!-- SLOW_UPDATE_START -->',
            'BLOCK_TWO rule stays intact $$200 $1',
            '<!-- SLOW_UPDATE_END -->',
            'End line'
        ].join('\n');
        await fs.writeFile(filePath, initial, 'utf8');

        const updated = await applySkillPatch(filePath, [
            { op: 'replace', target: 'OLD_TEXT', content: 'NEW $$100 $& $1 VALUE' },
            { op: 'replace', target: 'Fuzzy match: FUZZY_OLD', content: 'FUZZY $$50 $& $2' },
            { op: 'replace', target: 'BLOCK_TWO rule stays intact', content: 'TAMPERED' }
        ]);

        assert.ok(updated.includes('BLOCK_ONE price is $$100 and $& token $1'));
        assert.ok(updated.includes('BLOCK_TWO rule stays intact $$200 $1'));
        assert.ok(!updated.includes('TAMPERED'));
        assert.ok(updated.includes('Replace token: NEW $$100 $& $1 VALUE'));
        assert.ok(updated.includes('FUZZY $$50 $& $2'));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

// 3. spatial-kg.js
test('Batch 3B #3: spatial-kg avoids tuple edge ID collisions and duplicate adjacency entries', () => {
    const kg = new SpatialKnowledgeGraph('prop-1');

    const e1 = new InfrastructureEdge({ sourceId: 'a', relation: 'feeds', targetId: 'b-feeds-c' });
    const e2 = new InfrastructureEdge({ sourceId: 'a-feeds-b', relation: 'feeds', targetId: 'c' });
    assert.notEqual(e1.id, e2.id);

    kg.addEdge(e1);
    kg.addEdge(e2);
    assert.equal(kg.edges.size, 2);

    // Updating existing edge ID must not duplicate adjacency / reverseAdjacency entries
    kg.addEdge({ sourceId: 'a', relation: 'feeds', targetId: 'b-feeds-c', properties: { diameter_in: 2 } });
    assert.equal(kg.edges.size, 2);
    assert.equal(kg.adjacency.get('a').filter(e => e.edgeId === e1.id).length, 1);
    assert.equal(kg.reverseAdjacency.get('b-feeds-c').filter(e => e.edgeId === e1.id).length, 1);
    assert.deepEqual(kg.edges.get(e1.id).properties, { diameter_in: 2 });
});

// 4. matterport-importer.js
test('Batch 3B #4: matterport-importer normalizes both {x,y,z} and [x,y,z] coordinates', () => {
    const importer = new MatterportImporter();
    const stations = importer.parseSweepGraph([
        { id: 's_obj', name: 'Obj Station', position: { x: 1.5, y: 2.5, z: -3.5 }, room: 'kitchen' },
        { id: 's_arr', name: 'Arr Station', position: [4.0, 5.0, 6.0], room: 'hall' }
    ]);

    const meta = new MatterportMeshMetadata({ modelId: 'm-1' });
    for (const s of stations) meta.addSweep(s);
    // Also test direct plain object bypass into fuseWithSpatialGraph
    meta.sweepStations.push({ sweepId: 's_raw_obj', label: 'Raw Obj', position: { x: 7, y: 8, z: 9 }, room: 'bath', panoramaUrl: null });

    const { fusedGraph } = importer.fuseWithSpatialGraph(meta);
    assert.deepEqual(fusedGraph.getNode('station-s_obj').location, { x: 1.5, y: 2.5, z: -3.5 });
    assert.deepEqual(fusedGraph.getNode('station-s_arr').location, { x: 4.0, y: 5.0, z: 6.0 });
    assert.deepEqual(fusedGraph.getNode('station-s_raw_obj').location, { x: 7, y: 8, z: 9 });
});

// 5. evqa-grounding.js
test('Batch 3B #5: EvidenceGroundingEngine.fromJSON parses string input preserving propertyId and evidence', () => {
    const engine = new EvidenceGroundingEngine('prop-abc');
    engine.indexEvidence({
        sourceClip: 'walk.mp4',
        startSec: 12,
        endSec: 18,
        description: 'Main shutoff valve',
        entities: ['shutoff_valve']
    });

    const jsonStr = JSON.stringify(engine.toJSON());
    const hydrated = EvidenceGroundingEngine.fromJSON(jsonStr);

    assert.equal(hydrated.propertyId, 'prop-abc');
    assert.equal(hydrated.evidenceIndex.length, 1);
    assert.equal(hydrated.evidenceIndex[0].sourceClip, 'walk.mp4');
    assert.equal(hydrated.evidenceIndex[0].description, 'Main shutoff valve');
});

// 6. hydra-action-flow.js
test('Batch 3B #6: hydra-action-flow snapshots addVectors input and defaults missing dx/dy/dz to 0', () => {
    const seq = new ActionFlowSequence('self-copy');
    seq.addVector({ x: 10, y: 20, dx: 5, dy: 0 });
    // Exact R01 trigger: adding seq.vectors to itself must terminate with doubled length
    seq.addVectors(seq.vectors);
    assert.equal(seq.vectors.length, 2);

    const engine = new HydraWorldModelEngine();
    const res = engine.predictForward(
        { timestep: 0, entities: [{ id: 'ent-1', x: 10, y: 20, z: 1 }] },
        [{ x: 10, y: 20, dx: 3 }] // missing dy and dz
    );
    assert.equal(res.entities[0].x, 13);
    assert.equal(res.entities[0].y, 20);
    assert.equal(res.entities[0].z, 1);
    assert.equal(Number.isNaN(res.entities[0].z), false);
});

// 7. vld-scaling.js
test('Batch 3B #7: vld-scaling executes SEQUENCE in compiled order and deep-clones rollback checkpoints', async () => {
    const engine = createVldScalingEngine({ baseLayers: 3, defaultPattern: VLD_PATTERNS.SEQUENCE });
    const trace = [];
    const fns = [
        (s) => { trace.push('L0'); return { ...s, seq: [...s.seq, 'L0'] }; },
        (s) => { trace.push('L1'); return { ...s, seq: [...s.seq, 'L1'] }; },
        (s) => { trace.push('L2'); return { ...s, seq: [...s.seq, 'L2'] }; }
    ];

    const seqRes = await engine.executeVldPipeline(
        { seq: [] },
        fns,
        { pattern: VLD_PATTERNS.SEQUENCE, vldFactor: 1 }
    );
    assert.deepEqual(trace, ['L0', 'L0', 'L1', 'L1', 'L2', 'L2']);
    assert.deepEqual(seqRes.finalState.seq, ['L0', 'L0', 'L1', 'L1', 'L2', 'L2']);

    // Mutate state in-place across CYCLE passes; early rollback must preserve pass 1 snapshot cleanly
    let passCount = 0;
    const mutatingLayer = (state) => {
        passCount++;
        state.payload.items.push(`p${passCount}`);
        state.score = passCount === 1 ? 0.95 : (passCount === 2 ? 0.50 : 0.20);
        return state;
    };

    const rbRes = await engine.executeVldPipeline(
        { payload: { items: [] }, score: 0 },
        [mutatingLayer],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 4,
            scoreFn: (s) => s.score
        }
    );
    assert.equal(rbRes.haltedEarly, true);
    assert.deepEqual(rbRes.finalState.payload.items, ['p1']);
});

// 8. second-thought.js
test('Batch 3B #8: second-thought honors explicit ok/isError booleans and checks expectedObservationSignature', async () => {
    const engine = createSecondThoughtEngine();

    // Explicit ok:true + isError:false with error-like property names must match SUCCESS
    const okRes = await engine.executeWithSecondThought({
        action: { type: 'TOOL_CALL', name: 'check' },
        executorFn: async () => ({ ok: true, isError: false, errors: [], failed: 0 }),
        mockSpeculationFn: async () => ({
            successHypothesis: { reasoning: 'Clean pass', nextAction: { name: 'done' } },
            failureHypothesis: { reasoning: 'Should not trigger', recoveryAction: { name: 'retry' } }
        })
    });
    assert.equal(okRes.speculationHit, true);
    assert.equal(okRes.matchedBranch, 'SUCCESS');

    // Explicit ok:false without error words must match FAILURE
    const failRes = await engine.executeWithSecondThought({
        action: { type: 'TOOL_CALL', name: 'check' },
        executorFn: async () => ({ ok: false, status: 'nope' }),
        mockSpeculationFn: async () => ({
            successHypothesis: { reasoning: 'Should not trigger', nextAction: { name: 'done' } },
            failureHypothesis: { reasoning: 'Recover', recoveryAction: { name: 'retry' } }
        })
    });
    assert.equal(failRes.speculationHit, true);
    assert.equal(failRes.matchedBranch, 'FAILURE');

    // Mismatched expectedObservationSignature must return DIVERGENT
    const divRes = await engine.executeWithSecondThought({
        action: { type: 'TOOL_CALL', name: 'check' },
        executorFn: async () => 'service standby mode',
        mockSpeculationFn: async () => ({
            successHypothesis: {
                expectedObservationSignature: 'active (running)',
                reasoning: 'Expected running',
                nextAction: { name: 'proceed' }
            }
        })
    });
    assert.equal(divRes.speculationHit, false);
    assert.equal(divRes.matchedBranch, 'DIVERGENT');
    assert.equal(divRes.nextAction, null);
});

// 9. dhd-deliberation.js
test('Batch 3B #9: dhd-deliberation deduplicates step names per candidate before consensus counting', () => {
    const val = extractTrajectoryValue([
        { id: 'c1', isCorrect: true, steps: [{ name: 'lint' }, { name: 'lint' }, { name: 'lint' }] },
        { id: 'c2', isCorrect: true, steps: [{ name: 'test' }] },
        { id: 'c3', isCorrect: true, steps: [{ name: 'test' }] }
    ]);
    // 'lint' appears in only 1/3 candidates (below 60% threshold ceil(3 * 0.6) = 2), even though repeated 3x
    assert.equal(val.commonInvariants.some(i => i.includes('[lint]')), false);
    assert.equal(val.commonInvariants.some(i => i.includes('[test]')), true);
});

// 10. physcap-policy.js
test('Batch 3B #10: physcap-policy validates zero runLengthFt and safely serializes quotes in generated JS', async () => {
    const gen = new PhysCaPPolicyGenerator();
    const res = gen.generatePolicy('Install 2" PVC drain line', {
        runLengthFt: 0,
        verticalDropInches: 1
    });

    assert.equal(res.isSafeToExecute, false);
    assert.equal(res.validations.length, 1);
    assert.ok(res.violations[0].includes('greater than 0'));

    // Generated policy script must be syntactically valid JavaScript despite inch marks (")
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'physcap-3b-'));
    const scriptPath = path.join(tmpDir, 'policy.mjs');
    try {
        await fs.writeFile(scriptPath, res.policyScript, 'utf8');
        const mod = await import(`${scriptPath}?t=${Date.now()}`);
        assert.equal(typeof mod.executePhysicalAction, 'function');
        await assert.rejects(() => mod.executePhysicalAction({}), /greater than 0/);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

// 11. sparse-pr.js
test('Batch 3B #11: sparse-pr preserves explicit 0 for targetSparsity and residualWeight', () => {
    const opt = new SparsePROptimizer({ targetSparsity: 0, residualWeight: 0 });
    assert.equal(opt.targetSparsity, 0);
    assert.equal(opt.residualWeight, 0);

    const blocks = [
        new VideoTokenBlock({ blockId: 'b1', frameIndex: 0, spatialCoords: [0, 0, 16, 16], embedding: [1, 0] }),
        new VideoTokenBlock({ blockId: 'b2', frameIndex: 0, spatialCoords: [16, 0, 16, 16], embedding: [0, 1] })
    ];
    const part = opt.partitionSupport(blocks, [1, 0]);
    assert.equal(part.denseSupport.length, 2);
    assert.equal(part.sparseResidual.length, 0);

    const recon = opt.reconstructResidual(blocks, 2);
    assert.deepEqual(recon.residualBiasVector, [0, 0]);
});

// 12. skiller.js
test('Batch 3B #12: skiller aligns fallback transferScore with passed when no evaluatorFn is provided', async () => {
    const mock = await startMockChatServer(() => 'I cannot complete this task right now.');
    try {
        const res = await evaluateSkillTransfer({
            skillMarkdown: '# Test Skill',
            taskPrompt: 'Do task',
            executorLlmConfig: { provider: 'ollama', apiUrl: mock.apiUrl, model: 'mock' }
        });
        assert.equal(res.passed, false);
        assert.equal(res.transferScore, 0);
    } finally {
        await mock.close();
    }
});

// 13. parallel-planner.js
test('Batch 3B #13: parallel-planner performs bounded BFS up to maxBlastHops (3rd/4th hop)', () => {
    const edges = [
        { from: 'b.js', to: 'a.js' }, // hop 1
        { from: 'c.js', to: 'b.js' }, // hop 2
        { from: 'd.js', to: 'c.js' }, // hop 3
        { from: 'e.js', to: 'd.js' }  // hop 4
    ];

    const plan4 = planDisjointTaskWaves({
        tasks: [
            { id: 'T1', targetFiles: ['a.js'] },
            { id: 'T2', targetFiles: ['e.js'] }
        ],
        edges,
        maxBlastHops: 4
    });

    assert.equal(plan4.ok, true);
    assert.equal(plan4.data.waveCount, 2);
    assert.equal(plan4.data.collisions.length, 1);
    assert.deepEqual(plan4.data.collisions[0].sharedFiles, ['e.js']);

    const t1 = plan4.data.leases.find(l => l.taskId === 'T1');
    assert.ok(t1.leaseCone.includes('d.js'));
    assert.ok(t1.leaseCone.includes('e.js'));
    assert.deepEqual(t1.hop1Dependents, ['b.js']);
    assert.deepEqual(t1.hop2Dependents, ['c.js']);

    // With maxBlastHops=2, e.js is out of range so tasks stay in a single wave
    const plan2 = planDisjointTaskWaves({
        tasks: [
            { id: 'T1', targetFiles: ['a.js'] },
            { id: 'T2', targetFiles: ['e.js'] }
        ],
        edges,
        maxBlastHops: 2
    });
    assert.equal(plan2.data.waveCount, 1);
    assert.equal(plan2.data.collisions.length, 0);
});

// 14. evaluator.js
test('Batch 3B #14: evaluator rejects string "false" and non-boolean values for isPlausible', async () => {
    let responsePayload = { isPlausible: 'false', reasoning: 'Hallucinated claim' };
    const mock = await startMockChatServer(() => responsePayload);
    try {
        const resFalseStr = await evaluatePlausibility('ctx', 'out', {
            provider: 'ollama',
            apiUrl: mock.apiUrl,
            model: 'mock'
        });
        assert.equal(resFalseStr.isPlausible, false);

        responsePayload = { isPlausible: 'true', reasoning: 'Grounded' };
        const resTrueStr = await evaluatePlausibility('ctx', 'out', {
            provider: 'ollama',
            apiUrl: mock.apiUrl,
            model: 'mock'
        });
        assert.equal(resTrueStr.isPlausible, true);

        responsePayload = { isPlausible: 1, reasoning: 'Non-boolean number' };
        const resNum = await evaluatePlausibility('ctx', 'out', {
            provider: 'ollama',
            apiUrl: mock.apiUrl,
            model: 'mock'
        });
        assert.equal(resNum.isPlausible, false);

        responsePayload = { isPlausible: true, reasoning: 'Explicit boolean true' };
        const resBool = await evaluatePlausibility('ctx', 'out', {
            provider: 'ollama',
            apiUrl: mock.apiUrl,
            model: 'mock'
        });
        assert.equal(resBool.isPlausible, true);
    } finally {
        await mock.close();
    }
});

// ---------------------------------------------------------------------------
// R02 Regression Tests — Lens 3 Batch 3B
// ---------------------------------------------------------------------------

test('R02 skillopt: replace targeting placeholder digit does not corrupt protected slow-update blocks', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skillopt-r02-'));
    const filePath = path.join(tmpDir, 'SKILL.md');
    const original = [
        '# Demo',
        'version 0 here',
        '<!-- SLOW_UPDATE_START -->',
        'protected rule 0',
        '<!-- SLOW_UPDATE_END -->',
        'footer text'
    ].join('\n');
    try {
        await fs.writeFile(filePath, original, 'utf8');
        const updated = await applySkillPatch(filePath, [
            { op: 'replace', target: '0', content: '1' }
        ]);
        assert.ok(updated.includes('version 1 here'));
        assert.ok(updated.includes('<!-- SLOW_UPDATE_START -->\nprotected rule 0\n<!-- SLOW_UPDATE_END -->'));
        assert.ok(!updated.includes('___SLOW_UPDATE_PROTECTED_BLOCK_'));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('R02 skill-state: rollback handles 130,000-entry execution ledger without stack overflow', () => {
    const mgr = createSkillStateManager({
        skillSpec: 'Large ledger rollback test',
        initialState: { count: 0 },
        maxSnapshots: 5
    });
    for (let i = 1; i <= 10; i += 1) {
        mgr.applyStateMutation({ stateDelta: { count: i }, action: { name: `op_${i}` }, observationSummary: `s${i}` });
    }
    const ledger = mgr.getExecutionLedger();
    // Simulate a 130,000-entry ledger by inspecting internal path via rollback after many mutations
    assert.ok(Array.isArray(ledger));
    const mgrLarge = createSkillStateManager({
        skillSpec: 'Large',
        initialState: { n: 0 },
        maxSnapshots: 130_005
    });
    for (let i = 1; i <= 130_000; i += 1) {
        mgrLarge.applyStateMutation({ stateDelta: { n: i }, action: { name: 'tick' }, observationSummary: 'ok' });
    }
    const rb = mgrLarge.rollback(500);
    assert.equal(rb.restored, true);
    assert.equal(rb.step, 500);
    assert.equal(mgrLarge.getExecutionLedger().length, 500);
});

test('R02 vld-scaling: preserves functions/Buffer/Map/Set in checkpoints and restores optimal checkpoint on final pass halt', async () => {
    const helperFn = (x) => x * 2;
    const initialState = {
        step: 0,
        fn: helperFn,
        buf: Buffer.from('hello'),
        map: new Map([['k', 1]]),
        set: new Set(['a']),
        dt: new Date('2026-01-01T00:00:00.000Z'),
        re: /ready/gi
    };
    const scores = [0.9, 0.8, 0.7];
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });
    const res = await engine.executeVldPipeline(
        initialState,
        [
            async (st) => ({
                ...st,
                step: st.step + 1,
                buf: Buffer.from(`s${st.step + 1}`)
            })
        ],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            regressionTolerance: 0.05,
            scoreFn: (_st, pass) => scores[pass - 1]
        }
    );
    assert.equal(res.diagnostics.shouldHalt, true);
    assert.equal(res.finalState.step, 1);
    assert.equal(res.finalState.fn, helperFn);
    assert.ok(Buffer.isBuffer(res.finalState.buf));
    assert.equal(res.finalState.buf.toString('utf8'), 's1');
    assert.ok(res.finalState.map instanceof Map);
    assert.equal(res.finalState.map.get('k'), 1);
    assert.ok(res.finalState.set instanceof Set);
    assert.ok(res.finalState.set.has('a'));
    assert.ok(res.finalState.dt instanceof Date);
    assert.ok(res.finalState.re instanceof RegExp);
});

test('R02 hydra-action-flow: predictForward accepts plain JSON-serialized sequence objects with vectors array', () => {
    const seq = new ActionFlowSequence('demo');
    seq.addVector({ x: 10, y: 20, dx: 5, dy: -3, dz: 2, actionType: 'route_pipe' });
    const serialized = JSON.parse(JSON.stringify(seq));
    const engine = new HydraWorldModelEngine();
    const pred = engine.predictForward({ entities: [{ id: 'e1', x: 10, y: 20, z: 0 }] }, serialized);
    assert.equal(pred.appliedFlows, 1);
    assert.equal(pred.entities[0].x, 15);
    assert.equal(pred.entities[0].y, 17);
    assert.equal(pred.entities[0].z, 2);
});

test('R02 second-thought: preserves falsy observations 0 and false and handles global RegExp signatures consistently', async () => {
    const engine = createSecondThoughtEngine();

    const rZero = await engine.executeWithSecondThought({
        action: { name: 'check_zero' },
        executorFn: async () => 0,
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: '0', reasoning: 'zero ok', nextAction: { name: 'next' } }
        })
    });
    assert.equal(rZero.speculationHit, true);
    assert.equal(rZero.matchedBranch, 'SUCCESS');

    const rFalse = await engine.executeWithSecondThought({
        action: { name: 'check_false' },
        executorFn: async () => false,
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: 'false', reasoning: 'false ok', nextAction: { name: 'next' } }
        })
    });
    assert.equal(rFalse.speculationHit, true);
    assert.equal(rFalse.matchedBranch, 'SUCCESS');

    const globalRe = /ready/g;
    const hit1 = await engine.executeWithSecondThought({
        action: { name: 'check_re_1' },
        executorFn: async () => 'service ready',
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: globalRe, reasoning: 'ok', nextAction: { name: 'go' } }
        })
    });
    const hit2 = await engine.executeWithSecondThought({
        action: { name: 'check_re_2' },
        executorFn: async () => 'service ready',
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: globalRe, reasoning: 'ok', nextAction: { name: 'go' } }
        })
    });
    assert.equal(hit1.speculationHit, true);
    assert.equal(hit2.speculationHit, true);
});

test('R02 physcap-policy: strips U+2028 and U+2029 line/paragraph terminators from comment header', () => {
    const gen = new PhysCaPPolicyGenerator();
    const res = gen.generatePolicy('check\u2028line\u2029break', { runLengthFt: 4, verticalDropInches: 1 });
    const firstLine = res.policyScript.split('\n')[0];
    assert.ok(!firstLine.includes('\u2028'));
    assert.ok(!firstLine.includes('\u2029'));
    assert.ok(firstLine.includes('check line break'));
});

test('R02 evqa-grounding: preserves caller-supplied segment id', () => {
    const engine = new EvidenceGroundingEngine('prop-1');
    const seg = engine.indexEvidence({
        id: 'evidence-clip.mp4-1.104-2.100',
        sourceClip: 'clip.mp4',
        startSec: 1.104,
        endSec: 2.1,
        description: 'Copper valve'
    });
    assert.equal(seg.id, 'evidence-clip.mp4-1.104-2.100');
    assert.equal(engine.evidenceIndex[0].id, 'evidence-clip.mp4-1.104-2.100');
});

test('R02 evaluator: unwraps chatJson returnFullResponse payload for plausibility, pairwise, and direct scoring', async () => {
    let mode = 'plausible';
    let callIdx = 0;
    const mock = await startMockChatServer(() => {
        if (mode === 'plausible') return { isPlausible: true, reasoning: 'All grounded' };
        if (mode === 'pairwise') {
            callIdx += 1;
            return { winner: callIdx === 1 ? 'A' : 'B', confidence: 0.9, reason: 'Clearer' };
        }
        return { score: 4, evidence: ['e1'], justification: 'Solid', improvement: 'Add detail' };
    });
    try {
        const cfg = { provider: 'ollama', apiUrl: mock.apiUrl, model: 'mock' };
        const p = await evaluatePlausibility('ctx', 'out', cfg, { returnFullResponse: true });
        assert.equal(p.isPlausible, true);
        assert.equal(p.reason, 'All grounded');

        mode = 'pairwise';
        const pw = await evaluatePairwise('q', 'respA', 'respB', ['clarity'], cfg, { returnFullResponse: true });
        assert.equal(pw.winner, 'A');
        assert.ok(Math.abs(pw.confidence - 0.9) < 1e-9);

        mode = 'direct';
        const d = await evaluateDirect('q', 'resp', { name: 'clarity', description: 'clear' }, 5, cfg, { returnFullResponse: true });
        assert.equal(d.score, 4);
        assert.deepEqual(d.evidence, ['e1']);
    } finally {
        await mock.close();
    }
});

// ---------------------------------------------------------------------------
// R03 Regression Tests — Lens 3 Batch 3B
// ---------------------------------------------------------------------------

test('R03 skillopt P0 #2: searches ALL editable segments for exact match before fuzzy fallback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skillopt-r03-'));
    const filePath = path.join(tmpDir, 'SKILL.md');
    try {
        const initial = [
            'Keep  rule',
            '<!-- SLOW_UPDATE_START -->',
            'PROTECTED',
            '<!-- SLOW_UPDATE_END -->',
            'Keep rule'
        ].join('\n');
        await fs.writeFile(filePath, initial, 'utf8');

        const updated = await applySkillPatch(filePath, [
            { op: 'delete', target: 'Keep rule' }
        ]);
        assert.ok(updated.includes('Keep  rule'));
        assert.ok(updated.includes('PROTECTED'));
        assert.ok(!updated.endsWith('Keep rule'));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('R03 vld-scaling P0 #4 & P1 #15: preserves shared backing buffers, Map keys, URL, URLSearchParams, and boxed primitives', async () => {
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });
    const parent = new Uint8Array([10, 20, 30, 40]);
    const view = parent.subarray(1, 3);
    const dv = new DataView(parent.buffer, 0, 4);
    const rawBuf = Buffer.from(parent.buffer, 0, 4);
    const metaMap = new Map([[parent, 'parent-entry'], [rawBuf, 'buf-entry']]);

    const initialState = {
        parent,
        view,
        dv,
        rawBuf,
        metaMap,
        url: new URL('https://example.com/path?a=1#frag'),
        params: new URLSearchParams('k=v1&k=v2'),
        str: new String('hello'),
        num: new Number(42),
        bool: new Boolean(true)
    };

    let passCount = 0;
    const res = await engine.executeVldPipeline(
        initialState,
        [(s) => {
            passCount += 1;
            if (passCount === 2) {
                s.view[0] = 77;
            }
            return s;
        }],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            scoreFn: (_s, pass) => (pass === 1 ? 1.0 : 0.1),
            regressionTolerance: 0.05
        }
    );
    const restored = res.finalState;

    // Shared backing buffer preserved across clones and isolated from original
    assert.equal(restored.parent[1], 20);
    restored.view[0] = 99;
    assert.equal(restored.parent[1], 99);
    assert.equal(restored.dv.getUint8(1), 99);
    assert.equal(restored.rawBuf[1], 99);
    // Original mutated on pass 2 (77), proving restored is an independent cloned backing buffer
    assert.equal(parent[1], 77);

    // Map keyed by original typed array / Buffer resolves restored keys
    assert.equal(restored.metaMap.get(restored.parent), 'parent-entry');
    assert.equal(restored.metaMap.get(restored.rawBuf), 'buf-entry');

    // Internal-slot native objects remain functional
    assert.equal(restored.url.href, 'https://example.com/path?a=1#frag');
    assert.deepEqual(restored.params.getAll('k'), ['v1', 'v2']);
    assert.equal(restored.str.valueOf(), 'hello');
    assert.equal(restored.num.valueOf(), 42);
    assert.equal(restored.bool.valueOf(), true);
});

test('R03 second-thought P1 #17: preserves sticky RegExp flag so /ready/y rejects "not ready"', async () => {
    const engine = createSecondThoughtEngine();
    const stickyRe = /ready/y;

    const miss = await engine.executeWithSecondThought({
        action: { name: 'check_sticky_miss' },
        executorFn: async () => 'not ready',
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: stickyRe, reasoning: 'must match at index 0', nextAction: { name: 'go' } }
        })
    });
    assert.equal(miss.matchedBranch, 'DIVERGENT');
    assert.equal(miss.speculationHit, false);

    const hit = await engine.executeWithSecondThought({
        action: { name: 'check_sticky_hit' },
        executorFn: async () => 'ready now',
        mockSpeculationFn: async () => ({
            successHypothesis: { expectedObservationSignature: stickyRe, reasoning: 'matches at index 0', nextAction: { name: 'go' } }
        })
    });
    assert.equal(hit.matchedBranch, 'SUCCESS');
    assert.equal(hit.speculationHit, true);
    assert.equal(stickyRe.lastIndex, 0);
});

test('R04 P1-07 vld-scaling: preserves URL.searchParams binding and Map key identity in both traversal orders', async () => {
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });

    for (const reversed of [false, true]) {
        const url = new URL('https://example.com/items?a=1');
        const params = url.searchParams;
        const paramMap = new Map([[params, 'linked-meta']]);
        const initialState = reversed
            ? { params, url, paramMap }
            : { url, params, paramMap };

        let passCount = 0;
        const res = await engine.executeVldPipeline(
            initialState,
            [(s) => {
                passCount += 1;
                if (passCount === 2) {
                    s.params.set('a', '2');
                }
                return s;
            }],
            {
                pattern: VLD_PATTERNS.CYCLE,
                vldFactor: 2,
                scoreFn: (_s, pass) => (pass === 1 ? 1.0 : 0.1),
                regressionTolerance: 0.05
            }
        );

        const restored = res.finalState;
        assert.equal(restored.params, restored.url.searchParams, `reversed=${reversed}`);
        assert.equal(restored.paramMap.get(restored.url.searchParams), 'linked-meta', `reversed=${reversed}`);
        assert.equal(restored.url.href, 'https://example.com/items?a=1', `reversed=${reversed}`);
        restored.params.set('b', '3');
        assert.equal(restored.url.href, 'https://example.com/items?a=1&b=3', `reversed=${reversed}`);
        assert.equal(url.href, 'https://example.com/items?a=2', `reversed=${reversed}`);
    }
});

test('R05 P1-04 vld-scaling: evaluates indexed array getters once per checkpoint preserving URL.searchParams and Map identity', async () => {
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });
    const u1 = new URL('https://example.com/first?token=abc');
    const u2 = new URL('https://example.com/second?token=xyz');
    const params = u1.searchParams;
    const paramMap = new Map([[params, 'meta-first']]);

    let getterCalls = 0;
    const urls = [];
    Object.defineProperty(urls, 0, {
        enumerable: true,
        configurable: true,
        get() {
            getterCalls += 1;
            return getterCalls === 1 ? u1 : u2;
        }
    });

    const initialState = { urls, params, paramMap };
    let passCount = 0;
    const callsAtPassStart = [];
    const res = await engine.executeVldPipeline(
        initialState,
        [(s) => {
            callsAtPassStart.push(getterCalls);
            passCount += 1;
            if (passCount === 2) {
                s.params.set('mutated', 'yes');
            }
            return s;
        }],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            signatureFn: () => `sig-${passCount}`,
            scoreFn: (_s, pass) => (pass === 1 ? 1.0 : (pass === 2 ? 0.5 : 0.1)),
            regressionTolerance: 0.05
        }
    );

    const restored = res.finalState;
    assert.equal(res.diagnostics.shouldHalt, true);
    assert.deepEqual(callsAtPassStart, [0, 1, 2], 'indexed array getter must be evaluated at most once per checkpoint');
    assert.equal(getterCalls, 3);
    assert.equal(restored.urls[0].href, 'https://example.com/first?token=abc');
    assert.equal(restored.params, restored.urls[0].searchParams);
    assert.equal(restored.paramMap.get(restored.params), 'meta-first');
    assert.equal(restored.paramMap.get(restored.urls[0].searchParams), 'meta-first');
});

// ---------------------------------------------------------------------------
// R06 Regression Tests — Lens 3 Batch 3B (Astra)
// ---------------------------------------------------------------------------

test('R06 P1-02 vld-scaling: default signatureFn evaluates indexed array getters once per checkpoint', async () => {
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });
    const u1 = new URL('https://example.com/first?token=abc');
    const u2 = new URL('https://example.com/second?token=xyz');
    const params = u1.searchParams;
    const paramMap = new Map([[params, 'meta-first']]);

    let getterCalls = 0;
    const urls = [];
    Object.defineProperty(urls, 0, {
        enumerable: true,
        configurable: true,
        get() {
            getterCalls += 1;
            return getterCalls % 2 === 1 ? u1 : u2;
        }
    });

    const initialState = { urls, params, paramMap };
    let passCount = 0;
    const callsAtPassStart = [];
    const res = await engine.executeVldPipeline(
        initialState,
        [(s) => {
            callsAtPassStart.push(getterCalls);
            passCount += 1;
            if (passCount === 2) {
                s.params.set('mutated', 'yes');
            }
            return s;
        }],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            // Intentionally omit signatureFn to exercise default signature path
            scoreFn: (_s, pass) => (pass === 1 ? 1.0 : (pass === 2 ? 0.5 : 0.1)),
            regressionTolerance: 0.05
        }
    );

    const restored = res.finalState;
    assert.equal(res.diagnostics.shouldHalt, true);
    assert.deepEqual(callsAtPassStart, [0, 1, 2], 'default signatureFn must not trigger an extra getter call');
    assert.equal(getterCalls, 3);
    assert.equal(restored.urls[0].href, 'https://example.com/first?token=abc');
    assert.equal(restored.params, restored.urls[0].searchParams);
    assert.equal(restored.paramMap.get(restored.params), 'meta-first');
    assert.equal(restored.paramMap.get(restored.urls[0].searchParams), 'meta-first');
});

test('R06 P1-03 vld-scaling: self-deleting and self-replacing indexed array getters retain cached value during clone', async () => {
    const engine = createVldScalingEngine({ baseLayers: 1, defaultPattern: VLD_PATTERNS.CYCLE });

    for (const mode of ['delete', 'replace']) {
        const u1 = new URL('https://example.com/one?k=1');
        const u2 = new URL('https://example.com/two?k=2');
        const params = u1.searchParams;
        const paramMap = new Map([[params, 'meta-one']]);

        let getterCalls = 0;
        const urls = [];
        Object.defineProperty(urls, 0, {
            enumerable: true,
            configurable: true,
            get() {
                getterCalls += 1;
                if (mode === 'delete') {
                    delete urls[0];
                } else {
                    Object.defineProperty(urls, 0, {
                        value: u2,
                        writable: true,
                        enumerable: true,
                        configurable: true
                    });
                }
                return u1;
            }
        });

        let passCount = 0;
        const res = await engine.executeVldPipeline(
            { urls, params, paramMap },
            [(s) => {
                passCount += 1;
                if (passCount === 2) {
                    s.params.set('changed', 'true');
                }
                return s;
            }],
            {
                pattern: VLD_PATTERNS.CYCLE,
                vldFactor: 2,
                signatureFn: () => `custom-${passCount}`,
                scoreFn: (_s, pass) => (pass === 1 ? 1.0 : (pass === 2 ? 0.5 : 0.1)),
                regressionTolerance: 0.05
            }
        );

        const restored = res.finalState;
        assert.equal(res.diagnostics.shouldHalt, true, `mode=${mode}`);
        assert.equal(getterCalls, 1, `mode=${mode}`);
        assert.equal(restored.urls[0].href, 'https://example.com/one?k=1', `mode=${mode}`);
        assert.equal(restored.params, restored.urls[0].searchParams, `mode=${mode}`);
        assert.equal(restored.paramMap.get(restored.params), 'meta-one', `mode=${mode}`);
        assert.equal(restored.paramMap.get(restored.urls[0].searchParams), 'meta-one', `mode=${mode}`);
    }
});

test('R07 P0-03 & P1-01 vld-scaling: default signature preserves private-field toJSON receiver and self-truncating getter cache', async () => {
    class Sample {
        #v = 42;
        toJSON() {
            return this.#v;
        }
    }

    for (const pattern of [VLD_PATTERNS.SEQUENCE, VLD_PATTERNS.CYCLE]) {
        const engine = createVldScalingEngine();
        const res = await engine.executeVldPipeline(
            { record: new Sample() },
            [(s) => s],
            { pattern, vldFactor: 1 }
        );
        assert.equal(res.passHistory[0].stateSignature, '{"record":42}', `private-field toJSON pattern=${pattern}`);
    }

    const engine = createVldScalingEngine();
    let getterCalls = 0;
    const idx = [];
    Object.defineProperty(idx, 0, {
        configurable: true,
        enumerable: true,
        get() {
            getterCalls += 1;
            this.length = 0;
            return 'first';
        }
    });
    const res = await engine.executeVldPipeline(
        { idx },
        [(s) => s],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            scoreFn: (_s, pass) => (pass === 1 ? 1.0 : (pass === 2 ? 0.5 : 0.1)),
            regressionTolerance: 0.05
        }
    );
    assert.equal(getterCalls, 1);
    assert.equal(res.passHistory[0].stateSignature, '{"idx":["first"]}');
    assert.deepEqual(res.finalState.idx, ['first']);

    // Custom toJSON() returning a cached-getter array and own private-field getter
    let nestedGetterCalls = 0;
    const nestedArr = [];
    Object.defineProperty(nestedArr, 0, {
        configurable: true,
        enumerable: true,
        get() {
            nestedGetterCalls += 1;
            this.length = 0;
            return 'cached-via-tojson';
        }
    });
    class Wrap {
        #secret = 's';
        items = nestedArr;
        toJSON() {
            return { s: this.#secret, items: this.items };
        }
    }
    class OwnGetter {
        #g = 7;
        constructor() {
            Object.defineProperty(this, 'val', {
                enumerable: true,
                get: () => this.#g
            });
        }
    }
    const wrapEngine = createVldScalingEngine();
    const wrapRes = await wrapEngine.executeVldPipeline(
        { w: new Wrap(), og: new OwnGetter() },
        [(s) => s],
        { pattern: VLD_PATTERNS.SEQUENCE, vldFactor: 1 }
    );
    assert.equal(nestedGetterCalls, 1);
    assert.equal(wrapRes.passHistory[0].stateSignature, '{"w":{"s":"s","items":["cached-via-tojson"]},"og":{"val":7}}');
});

test('R08 P1-01..03 vld-scaling: self-truncation preserves earlier data elements, self-returning/chained toJSON, and Map subclasses', async () => {
    // P1-01: ['head', truncatingGetter] retains 'head' and 'last' with 1 getter eval
    let tailCalls = 0;
    const arr = ['head'];
    Object.defineProperty(arr, 1, {
        configurable: true,
        enumerable: true,
        get() {
            tailCalls += 1;
            this.length = 0;
            return 'last';
        }
    });
    const engine1 = createVldScalingEngine();
    const res1 = await engine1.executeVldPipeline(
        { arr },
        [(s) => s],
        {
            pattern: VLD_PATTERNS.CYCLE,
            vldFactor: 2,
            scoreFn: (_s, pass) => (pass === 1 ? 1.0 : (pass === 2 ? 0.5 : 0.1)),
            regressionTolerance: 0.05
        }
    );
    assert.equal(tailCalls, 1);
    assert.equal(res1.passHistory[0].stateSignature, '{"arr":["head","last"]}');
    assert.deepEqual(res1.finalState.arr, ['head', 'last']);

    // P1-02: self-returning toJSON() and chained toJSON() preserve own properties and prevent false convergence
    const engine2 = createVldScalingEngine();
    const res2 = await engine2.executeVldPipeline(
        { item: { n: 0, toJSON() { return this; } } },
        [(s) => { s.item.n += 1; return s; }],
        { pattern: VLD_PATTERNS.CYCLE, vldFactor: 4 }
    );
    assert.equal(res2.passHistory[0].stateSignature, '{"item":{"n":1}}');
    assert.equal(res2.passHistory[1].stateSignature, '{"item":{"n":2}}');
    assert.equal(res2.diagnostics.fixedPointReached, false);

    const b = { v: 2, toJSON() { return { v: 999 }; } };
    const a = { toJSON() { return b; } };
    const nested = { inner: b };
    const engine2b = createVldScalingEngine();
    const res2b = await engine2b.executeVldPipeline(
        { a, nested },
        [(s) => s],
        { pattern: VLD_PATTERNS.SEQUENCE, vldFactor: 1 }
    );
    assert.equal(res2b.passHistory[0].stateSignature, '{"a":{"v":2},"nested":{"inner":{"v":999}}}');

    // P1-03: Map subclasses with private-field toJSON() and own private-field getters
    class SecretMapJson extends Map {
        #n = 0;
        bump() { this.#n += 1; }
        toJSON() { return { n: this.#n }; }
    }
    class SecretMapGetter extends Map {
        #n = 0;
        constructor() {
            super();
            Object.defineProperty(this, 'n', {
                enumerable: true,
                get: () => this.#n
            });
        }
        bump() { this.#n += 1; }
    }
    const engine3 = createVldScalingEngine();
    const res3 = await engine3.executeVldPipeline(
        { j: new SecretMapJson(), g: new SecretMapGetter() },
        [(s) => { s.j.bump(); s.g.bump(); return s; }],
        { pattern: VLD_PATTERNS.CYCLE, vldFactor: 4 }
    );
    assert.equal(res3.passHistory[0].stateSignature, '{"j":{"n":1},"g":{"n":1}}');
    assert.equal(res3.passHistory[1].stateSignature, '{"j":{"n":2},"g":{"n":2}}');
    assert.equal(res3.diagnostics.fixedPointReached, false);

    // R09 Astra P1-01: accessor-backed toJSON getter is evaluated only once
    class Reading extends Map {
        #pending = 0;
        setReading(n) { this.#pending = n; }
        get toJSON() {
            const n = this.#pending;
            this.#pending = 0;
            return () => n;
        }
    }
    const r = new Reading();
    const engine4 = createVldScalingEngine();
    const res4 = await engine4.executeVldPipeline(
        { r },
        [(s, meta) => { s.r.setReading(meta.passNumber); return s; }],
        { pattern: VLD_PATTERNS.CYCLE, vldFactor: 2 }
    );
    assert.equal(res4.passHistory[0].stateSignature, '{"r":1}');
    assert.equal(res4.passHistory[1].stateSignature, '{"r":2}');
});
