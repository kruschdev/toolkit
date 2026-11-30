import test from 'node:test';
import assert from 'node:assert/strict';

import * as rootBarrel from './index.js';
import {
    KITE_CANONICAL_REFUSAL,
    KITE_POSTPROC_RULES,
    KITE_DEFAULT_RELAX_ORDER,
    stemLexicalTokens,
    buildDocumentFrequencyIndex,
    evaluatePremiseGate,
    applyEpistemicPostproc,
    createChannelLedger,
    displaceEvidenceTokenNeutral,
    hasRelativeTimePhrase,
    executeConstraintRelaxation,
    renderDualDateFact,
    normalizeVocabCode,
    createGovernedTopicDag,
    proposeEntityMerges
} from './raw-rag.js';

// ---------------------------------------------------------------------------
// 0. Root barrel export parity
// ---------------------------------------------------------------------------
test('Root barrel re-exports all 4 harvested KITE pattern APIs', () => {
    const expected = [
        'KITE_CANONICAL_REFUSAL',
        'KITE_POSTPROC_RULES',
        'KITE_DEFAULT_RELAX_ORDER',
        'stemLexicalTokens',
        'buildDocumentFrequencyIndex',
        'evaluatePremiseGate',
        'applyEpistemicPostproc',
        'createChannelLedger',
        'displaceEvidenceTokenNeutral',
        'hasRelativeTimePhrase',
        'executeConstraintRelaxation',
        'renderDualDateFact',
        'normalizeVocabCode',
        'createGovernedTopicDag',
        'proposeEntityMerges'
    ];
    for (const sym of expected) {
        assert.ok(sym in rootBarrel, `Missing root barrel export: ${sym}`);
        assert.notEqual(rootBarrel[sym], undefined, `Root barrel export undefined: ${sym}`);
    }
    assert.equal(KITE_CANONICAL_REFUSAL, 'No information');
    assert.deepEqual([...KITE_POSTPROC_RULES], ['premise', 'hedge']);
    assert.equal(KITE_DEFAULT_RELAX_ORDER[0], 'grep');
});

// ---------------------------------------------------------------------------
// 1. Zero-LLM Premise Gate & Hedge-Contradiction Refusal Guard
// ---------------------------------------------------------------------------
test('stemLexicalTokens handles 6-char ASCII stems, CJK bigrams, and prototype keys safely', () => {
    assert.deepEqual(stemLexicalTokens('Henderson moved to Tokyo'), ['hender', 'moved', 'tokyo']);
    assert.deepEqual(stemLexicalTokens('东京塔很美'), ['东京', '京塔', '塔很', '很美']);
    assert.deepEqual(stemLexicalTokens(''), []);

    const idx = buildDocumentFrequencyIndex([
        'Dana owns the Henderson account now.',
        { content: 'Marcus handed off Henderson in June.' }
    ]);
    assert.equal(idx.docCount, 2);
    assert.equal(idx.byToken.hender, 2);
    assert.equal(idx.byToken.dana, 1);

    // Prototype property names like "Constructor" must never read Object.prototype
    const protoGate = evaluatePremiseGate('Where did Constructor deploy?', idx);
    assert.equal(protoGate.premiseRisk, true);
    assert.deepEqual(protoGate.absentSubjects, ['Constructor']);
});

test('evaluatePremiseGate flags absent factual subjects, ignores time words, and stands down on advice/speculative', () => {
    const idx = buildDocumentFrequencyIndex([
        'Dana manages the Henderson account.',
        'Marcus visited Tokyo on Tuesday.'
    ]);

    const absent = evaluatePremiseGate('When did Zephyrus acquire Acme Corp?', idx);
    assert.equal(absent.premiseRisk, true);
    assert.ok(absent.absentSubjects.includes('Zephyrus'));
    assert.equal(absent.stoodDownReason, null);

    // Sentence-initial possessive IS a subject anchor
    const possessive = evaluatePremiseGate("Elena's laptop broke when?", idx);
    assert.equal(possessive.premiseRisk, true);
    assert.deepEqual(possessive.absentSubjects, ['Elena']);

    // Known subject + calendar month/weekday (DF=0 for "November") must NOT trigger false premise
    const knownWithTime = evaluatePremiseGate('What happened with Henderson in November?', idx);
    assert.equal(knownWithTime.premiseRisk, false);
    assert.deepEqual(knownWithTime.absentSubjects, []);

    // Speculative intent stands down
    const spec = evaluatePremiseGate('Would Marcus enjoy Hemingway?', idx, { intent: 'speculative' });
    assert.equal(spec.premiseRisk, false);
    assert.equal(spec.stoodDownReason, 'speculative_intent');

    // Advice question stands down automatically
    const advice = evaluatePremiseGate('Can you recommend a Kyoto hotel for Marcus?', idx);
    assert.equal(advice.premiseRisk, false);
    assert.equal(advice.stoodDownReason, 'advice_question');
});

test('applyEpistemicPostproc enforces premise and hedge refusal rules and fails closed on unknown rules', () => {
    assert.throws(
        () => applyEpistemicPostproc({ question: 'q', answer: 'a' }, { rules: 'premise,bogus_rule' }),
        /unknown post-processing rule/i
    );

    const premiseHit = applyEpistemicPostproc(
        {
            question: 'Where is Zephyrus located?',
            answer: 'Zephyrus is headquartered in Austin.',
            premiseGate: { subjects: ['Zephyrus'], absentSubjects: ['Zephyrus'], premiseRisk: true }
        },
        { rules: 'premise,hedge' }
    );
    assert.equal(premiseHit.refusedByPostproc, true);
    assert.equal(premiseHit.answer, KITE_CANONICAL_REFUSAL);
    assert.equal(premiseHit.fired[0].rule, 'premise_refusal');

    // Hedge contradiction: asserts substance while declaring evidence absent
    const hedgeHit = applyEpistemicPostproc(
        {
            question: 'What is the quarterly revenue?',
            answer: 'The quarterly revenue was probably $12M, although there is no evidence of the exact revenue figure in the logs.'
        },
        { rules: ['hedge'] }
    );
    assert.equal(hedgeHit.refusedByPostproc, true);
    assert.equal(hedgeHit.answer, KITE_CANONICAL_REFUSAL);
    assert.equal(hedgeHit.fired[0].rule, 'hedge_refusal');

    // Pure leading refusal is NOT rewritten
    const alreadyRefusal = applyEpistemicPostproc(
        {
            question: 'What is the revenue?',
            answer: 'No information is provided in the conversation about revenue figures.'
        },
        { rules: ['hedge'] }
    );
    assert.equal(alreadyRefusal.refusedByPostproc, false);

    // allowRefusal: false stands down
    const standDown = applyEpistemicPostproc(
        {
            question: 'Where is Zephyrus located?',
            answer: 'Austin.',
            premiseGate: { subjects: ['Zephyrus'], absentSubjects: ['Zephyrus'], premiseRisk: true },
            allowRefusal: false
        },
        { rules: ['premise'] }
    );
    assert.equal(standDown.refusedByPostproc, false);
    assert.equal(standDown.answer, 'Austin.');
});

// ---------------------------------------------------------------------------
// 2. Observation-Only ChannelLedger & Token-Neutral Evidence Displacement
// ---------------------------------------------------------------------------
test('createChannelLedger tracks channels, excludes subsetChannels from totals, and returns defensive snapshots', () => {
    const ledger = createChannelLedger({ subsetChannels: ['bound_rows'] });
    ledger.charge('symbolic_rows', { compact: 120, real: 180, count: 4 });
    ledger.charge('lexical_rows', { compact: 80, real: 110, count: 3 });
    ledger.charge('bound_rows', { compact: 60, real: 90, count: 2 }); // subset of symbolic_rows
    ledger.recordCall('answer', 'Answer this question with the given evidence rows.');
    ledger.recordCall('round2_answer', 'Answer this question with expanded second round evidence rows and context.');
    ledger.note('premise', { risk: false });

    const snap = ledger.snapshot();
    assert.equal(snap.compactTotal, 200);
    assert.equal(snap.realTotal, 290);
    assert.equal(snap.callTotal, 2);
    assert.ok(snap.promptTokensMax >= snap.readerCalls[0].promptTokens);
    assert.equal(snap.channels.bound_rows.compact, 60);

    // Mutating snapshot must not corrupt ledger state
    snap.channels.symbolic_rows.compact = 99999;
    assert.equal(ledger.snapshot().compactTotal, 200);

    ledger.reset();
    assert.equal(ledger.snapshot().compactTotal, 0);
    assert.equal(ledger.snapshot().callTotal, 0);
});

test('displaceEvidenceTokenNeutral evicts lowest-scoring unbound rows, protects bound rows, and respects hard tokenCap', () => {
    const existing = [
        { id: 'f1', text: 'pinned anchor fact', score: 0.1, bound: true, tokenCount: 20, date: '2026-01-01' },
        { id: 'f2', text: 'weak lexical tail', score: 0.2, tokenCount: 22, date: '2026-01-05' },
        { id: 'f3', text: 'medium lexical hit', score: 0.5, tokenCount: 22, date: '2026-01-10' },
        { id: 'f4', text: 'strong symbolic hit', score: 0.9, tokenCount: 22, date: '2026-01-15' }
    ];
    // Each row costs tokenCount + 8 overhead => 28 + 30 + 30 + 30 = 118 tokens
    const incoming = [
        { id: 'f5', text: 'targeted round2 evidence', score: 0.8, tokenCount: 22, date: '2026-01-03' },
        { id: 'f5', text: 'duplicate incoming ignored', score: 0.8, tokenCount: 22, date: '2026-01-03' }
    ];

    const res = displaceEvidenceTokenNeutral(existing, incoming, {
        tokenCap: 120,
        strictSwap: true,
        chronologicalOrder: true
    });
    assert.deepEqual(res.addedIds, ['f5']);
    assert.deepEqual(res.droppedIds, ['f2']); // f1 is bound even though score 0.1 < 0.2!
    assert.equal(res.freedTokens, 30);
    assert.equal(res.incomingTokens, 30);
    assert.equal(res.totalTokens, 118);
    assert.deepEqual(res.rows.map((r) => r.id), ['f1', 'f5', 'f3', 'f4']);

    // Hard cap when all existing rows are bound: refuses incoming that cannot fit
    const allBound = [
        { id: 'b1', text: 'bound 1', bound: true, tokenCount: 42 },
        { id: 'b2', text: 'bound 2', bound: true, tokenCount: 42 }
    ]; // 100 tokens total
    const capped = displaceEvidenceTokenNeutral(allBound, [{ id: 'n1', text: 'too big', tokenCount: 20 }], {
        tokenCap: 105,
        enforceHardCap: true
    });
    assert.deepEqual(capped.addedIds, []);
    assert.deepEqual(capped.droppedIds, []);
    assert.equal(capped.totalTokens, 100);
});

// ---------------------------------------------------------------------------
// 3. Dead-Value Pruning + Ordered RELAX_ORDER & Dual-Date Rendering
// ---------------------------------------------------------------------------
test('executeConstraintRelaxation prunes dead postings before relaxing live constraints and protects pinned/last anchor', () => {
    const inputConstraints = {
        units: ['s1'], // pinned anchor — never relaxed
        topics: [{ code: 'travel', closure: false }, { code: 'nonexistent_topic', closure: true }],
        grep: 'unmatched_stem',
        who: ['alice']
    };
    const inputSnapshot = JSON.stringify(inputConstraints);

    const res = executeConstraintRelaxation(
        inputConstraints,
        {
            hasPostings: (key, val) => {
                if (key === 'topics') return val.code === 'travel';
                return true;
            },
            match: (c) => {
                // Only matches once dead topic is pruned AND grep is relaxed AND topic closure widened
                const hasLiveTravel = Array.isArray(c.topics) && c.topics.some((t) => t.code === 'travel');
                const closureOpen = Array.isArray(c.topics) && c.topics.some((t) => t.closure === true);
                if (!c.units || !c.units.includes('s1')) return [];
                if (c.grep) return [];
                if (!hasLiveTravel || !closureOpen) return [];
                return ['s1F1', 's1F2'];
            }
        }
    );

    // Original caller object must never be mutated
    assert.equal(JSON.stringify(inputConstraints), inputSnapshot);
    assert.deepEqual(res.ids, ['s1F1', 's1F2']);
    assert.equal(res.exhausted, false);
    assert.equal(res.prunedValues.topics.length, 1);
    assert.equal(res.prunedValues.topics[0].code, 'nonexistent_topic');
    assert.ok(res.relaxedKeys.includes('grep'));
    assert.ok(res.relaxedKeys.includes('topics'));
    assert.deepEqual(res.activeConstraints.units, ['s1']);

    // Guardrail: never relax away the last content anchor into a full-corpus scan
    let fullScanCalled = false;
    const guarded = executeConstraintRelaxation(
        { grep: 'missing_term', who: ['alice'] },
        {
            match: (c) => {
                if (!c.grep) fullScanCalled = true;
                return [];
            }
        }
    );
    assert.equal(fullScanCalled, false);
    assert.equal(guarded.exhausted, true);
    assert.ok(guarded.trace.some((step) => step.stage === 'skip_last_anchor' && step.key === 'grep'));
});

test('renderDualDateFact annotates relative phrases with both event and session dates and bounds speaker labels', () => {
    assert.equal(hasRelativeTimePhrase('She went to the dentist last Tuesday.'), true);
    assert.equal(hasRelativeTimePhrase('She lives in Kyoto.'), false);

    const dual = renderDualDateFact(
        {
            id: 's3F2',
            src: ['s3L4'],
            eventDate: '2026-05-12',
            sessionDate: '2026-05-19',
            speaker: 'assistant\nwith\tnewlines',
            text: 'You visited Kyoto last week.'
        },
        { dualDate: true, speakerLabel: true, maxSpeakerChars: 20 }
    );
    assert.equal(dual.dualDateApplied, true);
    assert.equal(dual.hasRelativePhrase, true);
    assert.ok(dual.rendered.includes('[event: 2026-05-12 | said: 2026-05-19]'));
    assert.ok(dual.rendered.includes('assistant with newli: You visited Kyoto last week.'));

    // Non-relative text with differing dates stays single-date unless annotateAll is true
    const single = renderDualDateFact(
        { eventDate: '2026-05-12', sessionDate: '2026-05-19', text: 'Alice bought a bike.' },
        { dualDate: true }
    );
    assert.equal(single.dualDateApplied, false);
    assert.ok(single.rendered.startsWith('[2026-05-12]'));
});

// ---------------------------------------------------------------------------
// 4. Governed Topic DAG Lifecycle & Entity Digit-Guard Merge Proposals
// ---------------------------------------------------------------------------
test('createGovernedTopicDag enforces admissionK cap, promotion, downset bounds, and merge rewrite maps', () => {
    const dag = createGovernedTopicDag({ admissionK: 2, promoteUnits: 3, promoteBuckets: 2 });
    dag.defineRoot('travel');

    // Orphan rejected
    assert.equal(dag.proposeTopic('hotels', 'missing_root', 'u1', '2026-01'), null);

    // Admission cap = 2 per unit; 3rd proposal in u1 folds into parent 'travel'
    assert.equal(dag.proposeTopic('flights', 'travel', 'u1', '2026-01'), 'flights');
    assert.equal(dag.proposeTopic('flight_deals', 'travel', 'u1', '2026-01'), 'flight_deals');
    assert.equal(dag.proposeTopic('trains', 'travel', 'u1', '2026-01'), 'travel');

    // Touch 'flights' across 3 units and 2 buckets -> promotes to canonical
    dag.proposeTopic('flights', 'travel', 'u2', '2026-01');
    dag.proposeTopic('flights', 'travel', 'u3', '2026-02');
    assert.deepEqual(dag.runPromotionPass(), ['flights']);

    // Downset without candidates includes only canonical nodes
    assert.deepEqual(dag.downset('travel', { includeCandidates: false }), ['flights', 'travel']);
    assert.deepEqual(dag.downset('travel', { includeCandidates: true }), ['flight_deals', 'flights', 'travel']);

    // Propose sibling merges (affix match: hotel / hotel_booking)
    dag.proposeTopic('hotel', 'travel', 'u2', '2026-01');
    dag.proposeTopic('hotel_booking', 'travel', 'u3', '2026-02');
    const mergeProposals = dag.proposeTopicMerges({ minShared: 2 });
    assert.ok(mergeProposals.some(([a, b]) => a === 'hotel' && b === 'hotel_booking'));

    // Merge returns rewrite map and preserves resolution + invariants
    const rewrite = dag.mergeTopics(['hotel_booking'], 'hotel');
    assert.deepEqual(rewrite, { hotel_booking: 'hotel' });
    assert.equal(dag.resolveTopic('hotel_booking'), 'hotel');
    assert.deepEqual(dag.checkInvariants(), []);
    assert.ok(dag.renderTree().includes('travel'));
});

test('proposeEntityMerges proposes typo/containment aliases while blocking digit-bearing values', () => {
    const proposals = proposeEntityMerges([
        'rtx_3060',
        'rtx_3070',
        'gpt_4',
        'gpt_5',
        '50mg',
        '60mg',
        'acmedev',
        'acmedav',
        'henderson',
        'henderson_account',
        'ca',
        'co'
    ]);

    const pairs = proposals.map((p) => `${p.pair[0]}:${p.pair[1]}:${p.reason}`);
    assert.ok(pairs.includes('acmedav:acmedev:hamming_1'));
    assert.ok(pairs.includes('henderson:henderson_account:containment'));

    // Digit-bearing codes and short 2-char acronyms must NEVER be merged
    assert.ok(!pairs.some((p) => p.includes('3060') || p.includes('3070')));
    assert.ok(!pairs.some((p) => p.includes('gpt_4') || p.includes('gpt_5')));
    assert.ok(!pairs.some((p) => p.includes('50mg') || p.includes('60mg')));
    assert.ok(!pairs.some((p) => p.includes('ca:co')));
    assert.equal(normalizeVocabCode('  RTX-2080 Ti! '), 'rtx_2080_ti');
});

// ---------------------------------------------------------------------------
// 5. Audit-Fix Regression Suite (all 10 verified audit findings)
// ---------------------------------------------------------------------------
test('Audit-fix regressions: __proto__ ledger safety, total-order chrono sort, ISO prefix, parent->child merge, Unicode parity', () => {
    // 1. __proto__ must be an own data property, never prototype mutation
    const ledger = createChannelLedger();
    ledger.charge('__proto__', { compact: 10, real: 15, count: 1 });
    ledger.note('__proto__', 'safe-note');
    const snap = ledger.snapshot();
    assert.equal(Object.prototype.hasOwnProperty.call(snap.channels, '__proto__'), true);
    assert.equal(snap.channels['__proto__'].compact, 10);
    assert.equal(Object.prototype.hasOwnProperty.call(snap.notes, '__proto__'), true);
    assert.equal(snap.notes['__proto__'], 'safe-note');
    assert.equal(Object.getPrototypeOf(snap.channels), Object.prototype);

    // 2. recordCall ignores string-coerced numbers; accepts finite numbers only
    const strLedger = createChannelLedger({ tokenCounter: () => '42' });
    assert.equal(strLedger.recordCall('answer', 'hi'), 0);

    // 3. displaceEvidenceTokenNeutral: duplicate existing IDs evict by origIdx only + total-order sort
    const dupExisting = [
        { id: 'dup', text: 'low copy', score: 0.1, tokenCount: 12, date: '2026-01-01', timestamp: null },
        { id: 'dup', text: 'high copy', score: 0.9, tokenCount: 12, date: '2026-01-01', timestamp: 100 }
    ];
    const disp = displaceEvidenceTokenNeutral(
        dupExisting,
        [{ id: 'new1', text: 'incoming', score: 0.5, tokenCount: 12, date: '2026-01-01', timestamp: 50 }],
        { strictSwap: true, chronologicalOrder: true }
    );
    assert.equal(disp.droppedRows.length, 1);
    assert.equal(disp.droppedRows[0].text, 'low copy');
    assert.deepEqual(disp.rows.map((r) => r.id), ['new1', 'dup']);

    // 4. renderDualDateFact: partial ISO prefix must not slice garbage; id=0 preserved; fractional maxSpeakerChars
    const dual = renderDualDateFact(
        {
            id: 0,
            eventDate: '2026-05 foo',
            sessionDate: '2026-06 bar',
            speaker: 'alice',
            text: 'We met last month.'
        },
        { dualDate: true, speakerLabel: true, maxSpeakerChars: 0.5 }
    );
    assert.equal(dual.dualDateApplied, true);
    assert.ok(dual.rendered.includes('[event: 2026-05 | said: 2026-06]'));
    assert.ok(dual.rendered.includes('(0)'));
    assert.ok(dual.rendered.includes('alice: We met last month.'));

    // 5. mergeTopics: merging parent into its child inherits grandparents so child is never orphaned
    const dag = createGovernedTopicDag();
    dag.defineRoot('tech');
    dag.proposeTopic('ai', 'tech', 'u1', '2026-01');
    dag.proposeTopic('llm_agents', 'ai', 'u2', '2026-02');
    const rw = dag.mergeTopics(['ai'], 'llm_agents');
    assert.deepEqual(rw, { ai: 'llm_agents' });
    assert.deepEqual(dag.checkInvariants(), []);
    assert.deepEqual(dag.snapshot().topics.llm_agents.parents, ['tech']);

    // 6. normalizeVocabCode: ASCII+CJK pinned (matches Python identically on accented chars)
    assert.equal(normalizeVocabCode('café'), 'caf');
    assert.equal(normalizeVocabCode('东京_cafe'), '东京_cafe');

    // 7. applyEpistemicPostproc accepts snake_case premise_risk / absent_subjects
    const snake = applyEpistemicPostproc({
        question: 'Where is Zephyrus?',
        answer: 'Zephyrus is in Boston.',
        premiseGate: { subjects: ['Zephyrus'], absent_subjects: ['Zephyrus'], premise_risk: true }
    });
    assert.equal(snake.refusedByPostproc, true);
    assert.deepEqual(snake.fired[0].absentSubjects, ['Zephyrus']);
});
