import test from 'node:test';
import assert from 'node:assert/strict';
import {
    RSI_MODULES,
    SIM_TRANSFER_MODES,
    SOFT_HURT_DECISIONS,
    GUARD_DEFAULTS,
    computePairedCriterionRegret,
    evaluateSoftHurtGate,
    createRejectionLedger,
    createModularRsiHarness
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
