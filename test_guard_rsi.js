import test from 'node:test';
import assert from 'node:assert/strict';
import {
    RSI_MODULES,
    SIM_TRANSFER_MODES,
    SIM_CONTEXT_MODES,
    SPLICE_TRIGGER_REASONS,
    DETOUR_EFFICIENCY_CLASSES,
    SOFT_HURT_DECISIONS,
    GUARD_DEFAULTS,
    computePairedCriterionRegret,
    evaluateSoftHurtGate,
    createRejectionLedger,
    createSelfImprovementMemory,
    createModularRsiHarness,
    tagAllFailRolloutGroups,
    localizeTrajectorySplicePoint,
    computeContinuationTaskCorrelation,
    scoreSpliceOptionContinuations,
    evaluateTrajectoryDetourMetrics,
    summarizeDetourCohort
} from './index.js';

test('computePairedCriterionRegret separates Regressed, Unsolved Gap, and Mastered Pinned (Proposition 1 binary)', () => {
    const prev = {
        req_regressed: true,   // 1 -> 0 => deltaHurt=1, deltaGap=1, priority=2
        req_gap: false,        // 0 -> 0 => deltaHurt=0, deltaGap=1, priority=1
        req_mastered: true,    // 1 -> 1 => deltaHurt=0, deltaGap=0, priority=0
        req_fixed: false,      // 0 -> 1 => deltaHurt=0, deltaGap=0, priority=0
        req_ungraded_now: true // skipped per Def. 1 when absent from curr
    };
    const curr = {
        req_regressed: false,
        req_gap: false,
        req_mastered: true,
        req_fixed: true
    };

    const res = computePairedCriterionRegret(prev, curr);
    assert.equal(res.summary.totalCriteria, 4);
    assert.equal(res.summary.regressedCount, 1);
    assert.equal(res.summary.unsolvedGapCount, 1);
    assert.equal(res.summary.masteredCount, 2);

    assert.equal(res.regressed[0].criterionId, 'req_regressed');
    assert.equal(res.regressed[0].deltaHurt, 1);
    assert.equal(res.regressed[0].deltaGap, 1);
    assert.equal(res.regressed[0].priority, 2);
    assert.equal(res.regressed[0].action, 'wrap_in_iff_guard');

    assert.equal(res.unsolvedGaps[0].criterionId, 'req_gap');
    assert.equal(res.unsolvedGaps[0].priority, 1);
    assert.equal(res.unsolvedGaps[0].action, 'add_method_and_check');

    assert.deepEqual(
        res.masteredPinned.map((c) => c.criterionId),
        ['req_fixed', 'req_mastered']
    );
    assert.equal(res.priorityMap.req_regressed, 2);
    assert.equal(res.priorityMap.req_gap, 1);
    assert.equal(res.priorityMap.req_mastered, 0);
    assert.equal(res.priorityMap.req_fixed, 0);
    assert.equal('req_ungraded_now' in res.priorityMap, false);
});

test('computePairedCriterionRegret handles multi-rollout obedience and post-rejection deltaHurt', () => {
    // Proposition 1(ii): partial regression 1 -> 2/3 has priority (1/3 + 1/3) = 2/3 < static 0 -> 0 gap (1)
    const multi = computePairedCriterionRegret(
        { c_partial: [1, 1, 1], c_static: [0, 0, 0], c_equal_reg: [1, 1], c_equal_gap: [0, 1] },
        { c_partial: [1, 1, 0], c_static: [0, 0, 0], c_equal_reg: [0, 1], c_equal_gap: [0, 1] }
    );
    assert.ok(multi.priorityMap.c_equal_reg > multi.priorityMap.c_equal_gap); // Prop. 1(i): equal obey=0.5, regressed wins
    assert.ok(multi.priorityMap.c_static > multi.priorityMap.c_partial);       // Prop. 1(ii): 1.0 > 0.6667
    assert.deepEqual(multi.regressed.map((c) => c.criterionId), ['c_equal_reg', 'c_partial']);

    // Post-rejection mode (§4.2): incumbent stayed mastered (1), refused edit broke it (0)
    const postReject = computePairedCriterionRegret(
        null,
        { req_guard: true, req_gap: false, req_ok: true },
        { rejectedCandidateVerdicts: { req_guard: false, req_gap: false, req_ok: true } }
    );
    assert.equal(postReject.regressed.length, 1);
    assert.equal(postReject.regressed[0].criterionId, 'req_guard');
    assert.equal(postReject.regressed[0].deltaHurt, 1);
    assert.equal(postReject.regressed[0].deltaGap, 0);
    assert.equal(postReject.regressed[0].priority, 1);
    assert.deepEqual(postReject.masteredPinned.map((c) => c.criterionId), ['req_ok']);
});

test('evaluateSoftHurtGate enforces Theorem 1 non-regression, isolated REPAIR_IFF, and post-repair termination', () => {
    // 1. Clean promotion (0 hurts, positive mean gain)
    const clean = evaluateSoftHurtGate(
        { t1: 50, t2: 60, t3: 80, t4: 80 },
        { t1: 90, t2: 65, t3: 80, t4: 80 }
    );
    assert.equal(clean.decision, SOFT_HURT_DECISIONS.PROMOTE);
    assert.equal(clean.promoted, true);
    assert.equal(clean.hurtIds.length, 0);
    assert.deepEqual(clean.helpedIds, ['t1']);
    assert.ok(clean.meanGain > clean.hurtPenalty);

    // 2. Net-positive promotion with 1 hurt task paid for (meanGain > max(hurtPenalty, minMargin))
    const paid = evaluateSoftHurtGate(
        { t1: 20, t2: 20, t3: 80, t4: 80 },
        { t1: 90, t2: 90, t3: 60, t4: 80 }
    );
    // meanGain = (70 + 70 - 20)/4 = 30; hurtPenalty = 20/4 = 5 < 30; |Q^-| = 1 <= 1; |Q^+| = 2 >= 1
    assert.equal(paid.decision, SOFT_HURT_DECISIONS.PROMOTE);
    assert.equal(paid.hurtPenalty, 5);
    assert.equal(paid.meanGain, 30);

    // 3. Isolated regression exceeding hurt budget (or hurt == gain) -> triggers REPAIR_IFF
    const repairable = evaluateSoftHurtGate(
        { t1: 20, t2: 80, t3: 80, t4: 80 },
        { t1: 80, t2: 50, t3: 50, t4: 80 },
        { maxHurt: 1, maxRepairHurt: 2 }
    );
    assert.equal(repairable.decision, SOFT_HURT_DECISIONS.REPAIR_IFF);
    assert.equal(repairable.needsIffRepair, true);
    assert.deepEqual(repairable.hurtIds, ['t2', 't3']);

    // 4. Same candidate when isRepaired=true MUST REJECT (at most 1 repair pass, §4.4)
    const postRepairFail = evaluateSoftHurtGate(
        { t1: 20, t2: 80, t3: 80, t4: 80 },
        { t1: 80, t2: 50, t3: 50, t4: 80 },
        { maxHurt: 1, maxRepairHurt: 2, isRepaired: true }
    );
    assert.equal(postRepairFail.decision, SOFT_HURT_DECISIONS.REJECT);
    assert.equal(postRepairFail.needsIffRepair, false);

    // 5. Box C.1(b) scenario: hurt penalty equals lift (6.25 == 6.25) with 4 hurt tasks -> REJECT
    const tieReject = evaluateSoftHurtGate(
        { t1: 50, t2: 100, t3: 100, t4: 100, t5: 100 },
        { t1: 100, t2: 75, t3: 75, t4: 75, t5: 75 },
        { maxHurt: 1, maxRepairHurt: 2 }
    );
    assert.equal(tieReject.decision, SOFT_HURT_DECISIONS.REJECT);
    assert.equal(tieReject.reason, 'WIDESPREAD_REGRESSION_EXCEEDS_REPAIR_BUDGET');

    // 6. Replicate averaging (N_rep = 2, Eq. 7) & empty shared buffer safety
    const repPromoted = evaluateSoftHurtGate(
        { t1: [40, 60], t2: [80, 80] },
        { t1: [80, 90], t2: [80, 80] }
    );
    assert.equal(repPromoted.decision, SOFT_HURT_DECISIONS.PROMOTE);
    assert.equal(repPromoted.incumbentMean, 65);
    assert.equal(repPromoted.candidateMean, 82.5);

    const empty = evaluateSoftHurtGate({ a: 50 }, { b: 90 });
    assert.equal(empty.decision, SOFT_HURT_DECISIONS.REJECT);
    assert.equal(empty.reason, 'EMPTY_SHARED_BUFFER');
});

test('createRejectionLedger deduplicates, scrubs task IDs, enforces O(1) window, and round-trips JSONL', () => {
    const ledger = createRejectionLedger({ maxEntries: 3 });

    const r1 = ledger.recordRejection({
        moduleName: RSI_MODULES.TOOL_USE,
        rootCause: 'SCHEMA_ARGUMENT_ERROR',
        patch: { maxToolRetries: 4, retryOnMalformedArgs: true },
        ruleExcerpt: 'Always coerce args on task_42 and Episode-99',
        round: 1,
        decision: SOFT_HURT_DECISIONS.REJECT,
        reason: 'PURE_REGRESSION_REJECTED',
        meanGain: -5,
        hurtPenalty: 12.5,
        hurtIds: ['t2']
    });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.entry.ruleExcerpt.includes('task_42'), false);
    assert.equal(r1.entry.ruleExcerpt.includes('<TASK_ID>'), true);

    // Same patch with reordered keys deduplicates and increments rejectCount
    const r2 = ledger.recordRejection({
        moduleName: RSI_MODULES.TOOL_USE,
        rootCause: 'schema_argument_error',
        patch: { retryOnMalformedArgs: true, maxToolRetries: 4 },
        ruleExcerpt: 'Always coerce args on task_7 and Episode-11',
        round: 2
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.fingerprint, r1.fingerprint);
    assert.equal(r2.entry.rejectCount, 2);
    assert.equal(r2.activeCount, 1);

    // Scoped [iff] refinement produces distinct fingerprint (eligible!)
    assert.equal(
        ledger.hasRejected({
            moduleName: RSI_MODULES.TOOL_USE,
            rootCause: 'SCHEMA_ARGUMENT_ERROR',
            patch: { maxToolRetries: 4, retryOnMalformedArgs: true },
            ruleExcerpt: 'Always coerce args on task_42 and Episode-99'
        }),
        true
    );
    assert.equal(
        ledger.hasRejected({
            moduleName: RSI_MODULES.TOOL_USE,
            rootCause: 'SCHEMA_ARGUMENT_ERROR',
            patch: { maxToolRetries: 4, retryOnMalformedArgs: true },
            iffCondition: 'tool == create_ticket'
        }),
        false
    );

    // Window eviction at maxEntries=3
    ledger.recordRejection({ moduleName: RSI_MODULES.AGENT_LOOP, rootCause: 'r2', patch: { maxIterations: 30 }, round: 2 });
    ledger.recordRejection({ moduleName: RSI_MODULES.AGENT_LOOP, rootCause: 'r3', patch: { maxIterations: 40 }, round: 3 });
    ledger.recordRejection({ moduleName: RSI_MODULES.AGENT_LOOP, rootCause: 'r4', patch: { maxIterations: 50 }, round: 4 });
    assert.equal(ledger.getSummary().activeCount, 3);
    assert.equal(ledger.hasRejected(r1.fingerprint), false);

    // Text-only playbook rule rejection (no structured patch) deduplicates on scrubbed ruleExcerpt
    const textLedger = createRejectionLedger({ maxEntries: 5 });
    const tr1 = textLedger.recordRejection({
        moduleName: 'playbook',
        rootCause: 'over_trigger',
        ruleExcerpt: 'Always rewrite summary on task_12',
        round: 1
    });
    assert.equal(
        textLedger.hasRejected({
            moduleName: 'playbook',
            rootCause: 'over_trigger',
            ruleExcerpt: 'Always rewrite summary on task_99'
        }),
        true
    );
    assert.equal(
        textLedger.hasRejected({
            moduleName: 'playbook',
            rootCause: 'over_trigger',
            ruleExcerpt: 'Always rewrite summary on task_99',
            iffCondition: 'format == json'
        }),
        false
    );
    assert.equal(tr1.activeCount, 1);

    // JSONL round-trip with malformed line resilience
    const jsonl = `${ledger.toJsonl()}not-valid-json\n`;
    const reloaded = createRejectionLedger({ maxEntries: 3 });
    const loadStats = reloaded.loadJsonl(jsonl);
    assert.equal(loadStats.loaded, 3);
    assert.equal(loadStats.skipped, 1);
    assert.equal(reloaded.getSummary().activeCount, 3);
    assert.match(reloaded.formatForPrompt(), /Active Rejection Ledger \(3\/3 active/);
});

test('createModularRsiHarness.evaluateAndApplyRsiPatch gates regressions, blocks ledger retries, and transfers cleanly', () => {
    const harness = createModularRsiHarness();
    const initialMaxRetries = harness.getModuleSpec(RSI_MODULES.TOOL_USE).maxToolRetries;

    // 1. Regressive patch rejected without mutating moduleSpecs
    const rejected = harness.evaluateAndApplyRsiPatch(
        RSI_MODULES.TOOL_USE,
        { maxToolRetries: 5 },
        'Broad retry bump caused timeouts',
        { rootCause: 'TOOL_RETRY_LOOP', round: 1 },
        {
            incumbentScores: { t1: 80, t2: 80, t3: 80 },
            candidateScores: { t1: 50, t2: 50, t3: 80 },
            gateOptions: { maxHurt: 1, maxRepairHurt: 1 }
        }
    );
    assert.equal(rejected.applied, false);
    assert.equal(rejected.decision, SOFT_HURT_DECISIONS.REJECT);
    assert.equal(harness.getModuleSpec(RSI_MODULES.TOOL_USE).maxToolRetries, initialMaxRetries);
    assert.equal(harness.getRejectionLedger().getSummary().activeCount, 1);

    // 2. Verbatim retry immediately blocked by ledger before scoring
    const blockedRetry = harness.evaluateAndApplyRsiPatch(
        RSI_MODULES.TOOL_USE,
        { maxToolRetries: 5 },
        'Same retry bump without scope',
        { rootCause: 'TOOL_RETRY_LOOP', round: 2 },
        {
            incumbentScores: { t1: 50, t2: 50 },
            candidateScores: { t1: 100, t2: 100 }
        }
    );
    assert.equal(blockedRetry.applied, false);
    assert.equal(blockedRetry.reason, 'PREVIOUSLY_REJECTED_IN_LEDGER');
    assert.equal(harness.getModuleSpec(RSI_MODULES.TOOL_USE).maxToolRetries, initialMaxRetries);

    // 3. Narrowed [iff] refinement clears ledger and promotes under Soft-HURT
    const promoted = harness.evaluateAndApplyRsiPatch(
        RSI_MODULES.TOOL_USE,
        { maxToolRetries: 5 },
        'Scoped retry only on transient JSON schema coercion failures',
        { rootCause: 'TOOL_RETRY_LOOP', round: 3 },
        {
            iffCondition: 'error_type == SCHEMA_COERCION_TRANSIENT',
            incumbentScores: { t1: 50, t2: 80, t3: 80 },
            candidateScores: { t1: 95, t2: 80, t3: 80 }
        }
    );
    assert.equal(promoted.applied, true);
    assert.equal(promoted.decision, SOFT_HURT_DECISIONS.PROMOTE);
    assert.equal(harness.getModuleSpec(RSI_MODULES.TOOL_USE).maxToolRetries, 5);
    assert.equal(GUARD_DEFAULTS.noiseFloor, 15);

    // 4. continueHarness resets ledger on COLD_START and carries it on FULL_SIM
    const fullChild = harness.continueHarness({ mode: SIM_TRANSFER_MODES.FULL_SIM });
    assert.equal(fullChild.getRejectionLedger().getSummary().activeCount, 1);
    const coldChild = harness.continueHarness({ mode: SIM_TRANSFER_MODES.COLD_START });
    assert.equal(coldChild.getRejectionLedger().getSummary().activeCount, 0);
});

test('arXiv:2611.28244 Context Folding & Unused-Lesson Deletion: addressable attempt IDs, alias lookup, and idle skill pruning', () => {
    const sim = createSelfImprovementMemory();

    // P1: opened at round 1, never exercised again -> stale by round 4 (idle = 3 >= maxIdleRounds=3)
    sim.recordAttempt({
        round: 1,
        sample: 0,
        rootCause: 'Legacy regex escaping quirk',
        what: 'Escape literal dollar in legacy template',
        rationale: 'Long verbose rationale about a one-off legacy parser fixture '.repeat(8),
        files: ['legacy.js'],
        predicted: ['t_leg'],
        fixed: ['t_leg'],
        total: 10
    });

    // P2: opened at round 1, actively exercised via markLessonUsed at round 3 -> survives at round 4
    sim.recordAttempt({
        round: 1,
        sample: 1,
        rootCause: 'Env integer fallback on NaN',
        what: 'Check Number.isNaN(parsed) before returning envInt',
        rationale: 'Long verbose rationale about environment integer parsing '.repeat(8),
        files: ['config.js'],
        predicted: ['t_cfg1', 't_cfg2'],
        fixed: ['t_cfg1'],
        missed: ['t_cfg2'],
        total: 10
    });

    // P3: opened at round 2, merged into P2 -> alias P3@R2.0 must resolve cleanly via getAttempt
    sim.recordAttempt({
        round: 2,
        sample: 0,
        rootCause: 'Empty env var falsy coercion',
        what: 'Ignore whitespace-only env string in envBool',
        rationale: 'Long verbose rationale about boolean fallback '.repeat(8),
        files: ['config.js'],
        predicted: ['t_cfg3'],
        fixed: ['t_cfg3'],
        total: 10
    });
    sim.mergeProblems('P3', 'P2');

    // Addressable attempt lookup (including via merged alias P3 -> P2)
    const viaAlias = sim.getAttempt('P3@R2.0');
    assert.ok(viaAlias);
    assert.equal(viaAlias.attemptId, 'P2@R2.0');
    assert.equal(viaAlias.attempt.what, 'Ignore whitespace-only env string in envBool');
    assert.equal(sim.getAttempt('P99@R1.0'), null);

    // Folded prompt is strictly more compact than full JSON when older verbose rationales collapse into index rows
    sim.recordAttempt({
        round: 3,
        sample: 0,
        rootCause: 'Balanced JSON trailing-prose scanner',
        what: 'Track brace depth outside string literals',
        rationale: 'Active round rationale',
        files: ['json-parse.js'],
        predicted: ['t_json'],
        fixed: ['t_json'],
        total: 10
    });
    const markRes = sim.markLessonUsed('P2', 3);
    assert.equal(markRes.updated, true);
    assert.equal(markRes.lastUsedRound, 3);

    const fullCompiled = sim.compileOptimizerPrompt({ contextMode: SIM_CONTEXT_MODES.FULL });
    const foldedCompiled = sim.compileOptimizerPrompt({
        contextMode: SIM_CONTEXT_MODES.FOLDED,
        maxRecentExpanded: 1
    });
    const rollingCompiled = sim.compileOptimizerPrompt({
        contextMode: SIM_CONTEXT_MODES.ROLLING_SUMMARY,
        recencyWindow: 1
    });

    assert.ok(foldedCompiled.prompt.length < fullCompiled.prompt.length, 'Folded prompt must compress older attempts');
    assert.match(foldedCompiled.prompt, /\[P1@R1\.0\]/);
    assert.match(foldedCompiled.prompt, /\[P2@R1\.1\]/);
    assert.match(foldedCompiled.prompt, /\[P4@R3\.0\]/);
    assert.doesNotMatch(rollingCompiled.prompt, /\[P1@R1\.0\]/, 'Rolling summary baseline loses individual attempt addressability');

    // Dry-run skill deletion at round 4 (maxIdleRounds = 3): P1 (last active R1, idle=3) flagged; P2 (used R3) & P4 (R3) kept
    const dryPrune = sim.pruneUnusedLessons({ currentRound: 4, maxIdleRounds: 3, dryRun: true });
    assert.deepEqual(dryPrune.prunedIds, ['P1']);
    assert.deepEqual(dryPrune.retainedIds, ['P2', 'P4']);
    assert.equal(sim.getSummary().problemCount, 3, 'dryRun must not mutate SIM');

    // Real skill deletion removes P1 while retaining exercised P2 and recent P4
    const livePrune = sim.pruneUnusedLessons({ currentRound: 4, maxIdleRounds: 3 });
    assert.deepEqual(livePrune.prunedIds, ['P1']);
    assert.equal(sim.getProblem('P1'), null);
    assert.ok(sim.getProblem('P2'));
    assert.ok(sim.getProblem('P4'));

    // Prototype-key safety (toString / constructor / __proto__)
    assert.equal(sim.resolveProblemId('toString'), 'toString');
    assert.equal(sim.getProblem('constructor'), null);
    assert.equal(sim.getAttempt('toString@R1.0'), null);

    // maxRecentExpanded=0 omits expanded tail cleanly; non-numeric 'bad' falls back to 2 (no NaN leak)
    const zeroExpanded = sim.compileOptimizerPrompt({
        contextMode: SIM_CONTEXT_MODES.FOLDED,
        maxRecentExpanded: 0
    });
    assert.doesNotMatch(zeroExpanded.prompt, /### Active Recent Attempts/);
    const nanSafe = sim.compileOptimizerPrompt({
        contextMode: SIM_CONTEXT_MODES.FOLDED,
        maxRecentExpanded: 'not-a-number'
    });
    assert.match(nanSafe.prompt, /### Active Recent Attempts \(2\)/);

    // transferTo(FULL_SIM) preserves lessonUsage (lastUsedRound / usageCount) across stage boundaries
    sim.markLessonUsed('P2', 10);
    const transferred = sim.transferTo({ mode: SIM_TRANSFER_MODES.FULL_SIM });
    const postTransferPrune = transferred.pruneUnusedLessons({ currentRound: 11, maxIdleRounds: 3, dryRun: true });
    assert.equal(postTransferPrune.retainedIds.includes('P2'), true, 'P2 used at R10 must survive R11 after FULL_SIM transfer');
    assert.equal(postTransferPrune.prunedIds.includes('P4'), true, 'P4 untouched since R3 must prune at R11');
});

test('SPLICE trajectory failure localization, all-fail rollout grouping, and bounded-option continuation scoring (arXiv:2611.34777)', () => {
    // 1. All-fail rollout grouping (prototype-safe keys included)
    const grouped = tagAllFailRolloutGroups([
        { taskId: 'H05-round2-epsilon', rolloutId: 'r1', oraclePassed: false },
        { taskId: 'H05-round2-epsilon', rolloutId: 'r2', oraclePassed: false },
        { taskId: 'H04-deepmerge-proto', rolloutId: 'r1', oraclePassed: true },
        { taskId: 'H04-deepmerge-proto', rolloutId: 'r2', oraclePassed: false },
        { taskId: 'constructor', rolloutId: 'r1', oraclePassed: true }
    ]);
    assert.deepEqual(grouped.allFailTaskIds, ['H05-round2-epsilon']);
    assert.deepEqual(grouped.partialTaskIds, ['H04-deepmerge-proto']);
    assert.deepEqual(grouped.solvedTaskIds, ['constructor']);
    assert.equal(grouped.summary.allFailCount, 1);

    // 2. VERIFY_FAILURE cuts right before first faulty edit_file while preserving clean discovery prefix & stripping dangling tool_calls
    const verifyFailTraj = {
        oraclePassed: false,
        turns: [
            {
                turnNumber: 1,
                phase: 'PLAN',
                messagesSnapshotBefore: [{ role: 'user', content: 'Fix round2' }],
                toolCalls: [{ name: 'read_file', args: { path: 'calculator.js' }, hasError: false }]
            },
            {
                turnNumber: 2,
                phase: 'PLAN',
                messagesSnapshotBefore: [
                    { role: 'user', content: 'Fix round2' },
                    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: 'tc1', content: 'export function round2(v) {}' }
                ],
                toolCalls: [{ name: 'finish_plan', args: { planSummary: 'done' }, hasError: false }]
            },
            {
                turnNumber: 3,
                phase: 'IMPLEMENT',
                messagesSnapshotBefore: [
                    { role: 'user', content: 'Fix round2' },
                    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: 'tc1', content: 'export function round2(v) {}' },
                    { role: 'assistant', content: '', tool_calls: [{ id: 'tc2', function: { name: 'finish_plan', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: 'tc2', content: '{"ok":true}' },
                    // Dangling unresponded assistant tool_call should be stripped safely
                    { role: 'assistant', content: '', tool_calls: [{ id: 'dangling', function: { name: 'noop', arguments: '{}' } }] }
                ],
                toolCalls: [{ name: 'edit_file', args: { path: 'calculator.js' }, hasError: false }]
            },
            {
                turnNumber: 4,
                phase: 'VERIFY',
                toolCalls: [{ name: 'run_command', passed: false, exitCode: 1, errorSummary: 'AssertionError: -1 !== -1.01' }]
            }
        ]
    };
    const splicedVerify = localizeTrajectorySplicePoint(verifyFailTraj);
    assert.equal(splicedVerify.spliceFound, true);
    assert.equal(splicedVerify.reason, SPLICE_TRIGGER_REASONS.VERIFY_FAILURE);
    assert.equal(splicedVerify.spliceTurnIndex, 2);
    assert.equal(splicedVerify.errorTurnIndex, 3);
    assert.equal(splicedVerify.prefixLength, 2);
    assert.match(splicedVerify.errorSummary, /-1 !== -1\.01/);
    assert.equal(splicedVerify.seedMessages.length, 5, 'Must preserve read_file/finish_plan prefix and strip dangling assistant tool_calls');

    // 3. TOOL_ERROR cuts immediately at the failed edit_file turn
    const toolErrTraj = {
        passed: false,
        turns: [
            { turnNumber: 1, toolCalls: [{ name: 'read_file', hasError: false }] },
            { turnNumber: 2, toolCalls: [{ name: 'edit_file', hasError: true, errorSummary: 'Target string not found' }] }
        ]
    };
    const splicedTool = localizeTrajectorySplicePoint(toolErrTraj);
    assert.equal(splicedTool.reason, SPLICE_TRIGGER_REASONS.TOOL_ERROR);
    assert.equal(splicedTool.spliceTurnIndex, 1);
    assert.equal(splicedTool.faultyTool, 'edit_file');

    // 4. Passing rollout returns NONE
    assert.equal(localizeTrajectorySplicePoint({ oraclePassed: true, turns: [] }).reason, SPLICE_TRIGGER_REASONS.NONE);

    // 5. Option continuation scoring, return-weighted local targets, and continuation-to-oracle correlation
    const scored = scoreSpliceOptionContinuations([
        {
            optionId: 'opt_1_naive_eps',
            description: 'Add Number.EPSILON directly before Math.round',
            continuations: [
                { continuationPassed: false, oraclePassed: false, turns: 4, promptTokens: 8000 },
                { continuationPassed: false, oraclePassed: false, turns: 5, promptTokens: 9000 },
                { continuationPassed: false, oraclePassed: false, turns: 4, promptTokens: 8200 }
            ]
        },
        {
            optionId: 'opt_2_sign_aware_half_away',
            description: 'Multiply Math.sign(val) * Math.round((Math.abs(val) + 1e-12) * 100) / 100',
            continuations: [
                { continuationPassed: true, oraclePassed: true, turns: 3, promptTokens: 6100 },
                { continuationPassed: true, oraclePassed: true, turns: 3, promptTokens: 6200 },
                { continuationPassed: true, oraclePassed: true, turns: 4, promptTokens: 7000 }
            ]
        },
        {
            optionId: 'opt_3_partial_positive_only',
            description: 'Use toFixed(2) without negative half-away adjustment',
            continuations: [
                { continuationPassed: true, oraclePassed: false, turns: 4, promptTokens: 7100 },
                { continuationPassed: false, oraclePassed: false, turns: 5, promptTokens: 8100 },
                { continuationPassed: false, oraclePassed: false, turns: 5, promptTokens: 8300 }
            ]
        }
    ]);
    assert.equal(scored.bestOptionId, 'opt_2_sign_aware_half_away');
    assert.equal(scored.graduatedFromAllFail, true);
    assert.equal(scored.positiveOptionCount, 2);
    assert.equal(scored.options[1].targetWeight, 0.75);
    assert.equal(scored.options[2].targetWeight, 0.25);
    assert.ok(scored.correlation.pearsonR > 0.85, 'Continuation value must strongly correlate with oracle pass rate');
    assert.ok(scored.correlation.directionalLift > 0.4);

    // Zero-variance correlation safety (never returns NaN)
    const zeroVar = computeContinuationTaskCorrelation([
        { continuationValue: 0, taskPassed: 0 },
        { continuationValue: 0, taskPassed: 0 }
    ]);
    assert.equal(zeroVar.pearsonR, null);
    assert.equal(zeroVar.directionalLift, null);

    // Regression BUG-SPLICE-01..03: benign PLAN list_dir error skipped when later mutation runs;
    // partial tool_call responses stripped; null continuation elements ignored in denominator
    const benignProbeTraj = {
        oraclePassed: false,
        oracleError: 'AssertionError: expected 1.01',
        turns: [
            {
                turnNumber: 1,
                phase: 'PLAN',
                messagesSnapshotBefore: [{ role: 'user', content: 'Fix' }],
                toolCalls: [{ name: 'list_dir', hasError: true, errorSummary: 'Directory not found: test' }]
            },
            {
                turnNumber: 2,
                phase: 'PLAN',
                messagesSnapshotBefore: [{ role: 'user', content: 'Fix' }],
                toolCalls: [{ name: 'read_file', hasError: false }]
            },
            {
                turnNumber: 3,
                phase: 'IMPLEMENT',
                messagesSnapshotBefore: [
                    { role: 'user', content: 'Fix' },
                    { role: 'assistant', content: '', tool_calls: [{ id: 'a1' }, { id: 'a2' }] },
                    { role: 'tool', tool_call_id: 'a1', content: 'only one tool responded' }
                ],
                toolCalls: [{ name: 'edit_file', hasError: false }]
            }
        ]
    };
    const benignSpliced = localizeTrajectorySplicePoint(benignProbeTraj);
    assert.equal(benignSpliced.reason, SPLICE_TRIGGER_REASONS.PREMATURE_COMMIT_ORACLE_FAIL);
    assert.equal(benignSpliced.spliceTurnIndex, 2, 'Must skip benign PLAN list_dir probe and cut at actual mutation turn');
    assert.equal(benignSpliced.seedMessages.length, 1, 'Must strip incomplete 1-of-2 tool response block');

    const sparseScored = scoreSpliceOptionContinuations([
        { optionId: 'opt_sparse', continuations: [null, { continuationPassed: true, oraclePassed: true }] }
    ]);
    assert.equal(sparseScored.options[0].continuationTotal, 1);
    assert.equal(sparseScored.options[0].continuationValue, 1);
});

test('DetourBench minimum-action-bound & residual-work trajectory evaluation (arXiv:2611.20844)', () => {
    const opt = evaluateTrajectoryDetourMetrics({
        taskId: 'LH01',
        minActionBound: 7,
        actualSteps: 8,
        criteriaPassed: 4,
        criteriaTotal: 4,
        turnsExecuted: 6,
        maxTurns: 18
    });
    assert.equal(opt.efficiencyClass, DETOUR_EFFICIENCY_CLASSES.OPTIMAL);
    assert.equal(opt.residualWork, 0);
    assert.equal(opt.detourSteps, 1);

    const detour = evaluateTrajectoryDetourMetrics({
        taskId: 'LH02',
        minActionBound: 8,
        actualSteps: 14,
        criteriaPassed: 4,
        criteriaTotal: 4,
        turnsExecuted: 14,
        maxTurns: 18
    });
    assert.equal(detour.efficiencyClass, DETOUR_EFFICIENCY_CLASSES.BOUNDED_DETOUR);
    assert.equal(detour.detourRatio, 1.75);

    const stoppedShort = evaluateTrajectoryDetourMetrics({
        taskId: 'LH05',
        minActionBound: 7,
        actualSteps: 14,
        criteriaPassed: 3,
        criteriaTotal: 4,
        turnsExecuted: 9,
        maxTurns: 18
    });
    assert.equal(stoppedShort.efficiencyClass, DETOUR_EFFICIENCY_CLASSES.STOPPED_SHORT);
    assert.equal(stoppedShort.residualWork, 1);

    const wandering = evaluateTrajectoryDetourMetrics({
        taskId: 'LH03',
        minActionBound: 8,
        actualSteps: 26,
        failedSteps: 4,
        criteriaPassed: 0,
        criteriaTotal: 4,
        turnsExecuted: 15,
        maxTurns: 18,
        aborted: true
    });
    assert.equal(wandering.efficiencyClass, DETOUR_EFFICIENCY_CLASSES.WANDERING_EXHAUSTED);
    assert.equal(wandering.residualWork, 4);

    const cohort = summarizeDetourCohort([opt, detour, stoppedShort, wandering]);
    assert.equal(cohort.totalTasks, 4);
    assert.equal(cohort.solvedCount, 2);
    assert.equal(cohort.totalResidualWork, 5);
    assert.equal(cohort.classBreakdown[DETOUR_EFFICIENCY_CLASSES.OPTIMAL], 1);
    assert.equal(cohort.classBreakdown[DETOUR_EFFICIENCY_CLASSES.BOUNDED_DETOUR], 1);
    assert.equal(cohort.classBreakdown[DETOUR_EFFICIENCY_CLASSES.STOPPED_SHORT], 1);
    assert.equal(cohort.classBreakdown[DETOUR_EFFICIENCY_CLASSES.WANDERING_EXHAUSTED], 1);
});
