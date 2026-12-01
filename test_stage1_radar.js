import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MERGE_CONFLICT_REASONS,
    shapeAwareThreeWayMerge,
    evaluateKnowledgeChainCoverage
} from './index.js';

function createDeterministicRng(seed) {
    let state = (seed >>> 0) || 1;
    return () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

test('shapeAwareThreeWayMerge: unions unbounded predicates, blocks maxCount/minCount/immutable/disjoint conflicts, and guards prototype keys (arXiv:2611.34870)', () => {
    const shapes = {
        port: { maxCount: 1, minCount: 1 },
        anchorHash: { maxCount: 1, immutable: true },
        tags: { maxCount: null },
        approvedBy: { disjointWith: ['revokedBy'] },
        revokedBy: { disjointWith: ['approvedBy'] },
        constructor: { maxCount: 1 }
    };

    const base = [
        { subject: 'svc:hydrascope', predicate: 'port', object: 4189 },
        { subject: 'svc:hydrascope', predicate: 'anchorHash', object: 'sha256:genesis' },
        { subject: 'svc:hydrascope', predicate: 'tags', object: 'legacy' },
        { subject: 'svc:hydrascope', predicate: 'tags', object: 'graph' },
        { subject: '__proto__', predicate: 'constructor', object: 'v1' }
    ];

    // Non-conflicting concurrent edits on unbounded `tags` + unilateral port update
    const cleanMerge = shapeAwareThreeWayMerge({
        base,
        ours: [
            { subject: 'svc:hydrascope', predicate: 'port', object: 4190 },
            { subject: 'svc:hydrascope', predicate: 'anchorHash', object: 'sha256:genesis' },
            { subject: 'svc:hydrascope', predicate: 'tags', object: 'graph' },
            { subject: 'svc:hydrascope', predicate: 'tags', object: 'ontology' },
            { subject: '__proto__', predicate: 'constructor', object: 'v1' }
        ],
        theirs: [
            { subject: 'svc:hydrascope', predicate: 'port', object: 4189 },
            { subject: 'svc:hydrascope', predicate: 'anchorHash', object: 'sha256:genesis' },
            { subject: 'svc:hydrascope', predicate: 'tags', object: 'legacy' },
            { subject: 'svc:hydrascope', predicate: 'tags', object: 'graph' },
            { subject: 'svc:hydrascope', predicate: 'tags', object: 'cypher' },
            { subject: '__proto__', predicate: 'constructor', object: 'v2' }
        ],
        shapes
    });

    assert.equal(cleanMerge.clean, true, 'Unilateral functional updates + concurrent unbounded tag edits must merge cleanly');
    const mergedTags = cleanMerge.mergedTriples
        .filter((t) => t.subject === 'svc:hydrascope' && t.predicate === 'tags')
        .map((t) => t.object);
    assert.deepEqual(mergedTags, ['cypher', 'graph', 'ontology'], 'Must delete legacy tag and union ontology + cypher');
    const mergedPort = cleanMerge.mergedTriples.find((t) => t.subject === 'svc:hydrascope' && t.predicate === 'port');
    assert.equal(mergedPort.object, 4190);
    const protoSlot = cleanMerge.mergedTriples.find((t) => t.subject === '__proto__' && t.predicate === 'constructor');
    assert.equal(protoSlot.object, 'v2');

    // Contended edits across all 4 conflict categories
    const contended = shapeAwareThreeWayMerge({
        base,
        ours: [
            { subject: 'svc:hydrascope', predicate: 'port', object: 4190 },
            { subject: 'svc:hydrascope', predicate: 'anchorHash', object: 'sha256:tampered' },
            { subject: 'svc:hydrascope', predicate: 'approvedBy', object: 'auditor-a' },
            { subject: '__proto__', predicate: 'constructor', object: 'v1' }
        ],
        theirs: [
            { subject: 'svc:hydrascope', predicate: 'port', object: 4195 },
            { subject: 'svc:hydrascope', predicate: 'anchorHash', object: 'sha256:genesis' },
            { subject: 'svc:hydrascope', predicate: 'revokedBy', object: 'auditor-a' }
            // theirs deleted __proto__.constructor while base had it -> delete/keep contention on functional slot
        ],
        shapes: {
            ...shapes,
            constructor: { maxCount: 1, minCount: 1 }
        }
    });

    assert.equal(contended.clean, false);
    const reasons = new Set(contended.conflicts.map((c) => c.reason));
    assert.equal(reasons.has(MERGE_CONFLICT_REASONS.MAX_COUNT_CONTENDED_SLOT), true);
    assert.equal(reasons.has(MERGE_CONFLICT_REASONS.IMMUTABLE_SLOT_MUTATION), true);
    assert.equal(reasons.has(MERGE_CONFLICT_REASONS.DISJOINT_PREDICATE_CONFLICT), true);
    assert.equal(reasons.has(MERGE_CONFLICT_REASONS.DELETE_MODIFY_CONTENTION), true);

    // Base port (4189) and immutable genesis hash preserved rather than fabricating 2 ports
    const portsAfterConflict = contended.mergedTriples.filter(
        (t) => t.subject === 'svc:hydrascope' && t.predicate === 'port'
    );
    assert.equal(portsAfterConflict.length, 1);
    assert.equal(portsAfterConflict[0].object, 4189);
});

test('shapeAwareThreeWayMerge 5-seed synthetic benchmark beats naive union and subject-overlap baseline (arXiv:2611.34870)', () => {
    const shapes = {
        status: { maxCount: 1, minCount: 1 },
        owner: { maxCount: 1 },
        tags: { maxCount: null },
        evidence: { maxCount: null }
    };

    let totalGroundTruthConflicts = 0;
    let totalShapeTruePositives = 0;
    let totalShapeFalsePositives = 0;
    let totalSubjectOverlapQuestions = 0;
    let totalFabricatedTriples = 0;

    for (let seed = 1; seed <= 5; seed++) {
        const rand = createDeterministicRng(seed * 7919);
        const base = [];
        const ours = [];
        const theirs = [];
        const expectedConflictSubjects = new Set();

        for (let e = 0; e < 30; e++) {
            const subj = `entity:${seed}:${e}`;
            base.push({ subject: subj, predicate: 'status', object: 'OPEN' });
            base.push({ subject: subj, predicate: 'owner', object: 'team-core' });
            base.push({ subject: subj, predicate: 'tags', object: 'baseline' });

            const mode = rand();
            if (mode < 0.25) {
                // True contended functional slot: ours sets IN_PROGRESS, theirs sets BLOCKED
                expectedConflictSubjects.add(`${subj}|status`);
                ours.push({ subject: subj, predicate: 'status', object: 'IN_PROGRESS' });
                theirs.push({ subject: subj, predicate: 'status', object: 'BLOCKED' });
                ours.push({ subject: subj, predicate: 'owner', object: 'team-core' });
                theirs.push({ subject: subj, predicate: 'owner', object: 'team-core' });
                ours.push({ subject: subj, predicate: 'tags', object: 'baseline' });
                theirs.push({ subject: subj, predicate: 'tags', object: 'baseline' });
            } else if (mode < 0.70) {
                // Concurrent non-conflicting edits on same entity (different unbounded tags + unilateral owner)
                ours.push({ subject: subj, predicate: 'status', object: 'OPEN' });
                theirs.push({ subject: subj, predicate: 'status', object: 'IN_PROGRESS' });
                ours.push({ subject: subj, predicate: 'owner', object: 'team-alpha' });
                theirs.push({ subject: subj, predicate: 'owner', object: 'team-core' });
                ours.push({ subject: subj, predicate: 'tags', object: 'baseline' });
                ours.push({ subject: subj, predicate: 'tags', object: 'tag-ours' });
                theirs.push({ subject: subj, predicate: 'tags', object: 'baseline' });
                theirs.push({ subject: subj, predicate: 'tags', object: 'tag-theirs' });
                theirs.push({ subject: subj, predicate: 'evidence', object: `ref-${e}` });
            } else {
                // Unchanged entity
                ours.push({ subject: subj, predicate: 'status', object: 'OPEN' });
                theirs.push({ subject: subj, predicate: 'status', object: 'OPEN' });
                ours.push({ subject: subj, predicate: 'owner', object: 'team-core' });
                theirs.push({ subject: subj, predicate: 'owner', object: 'team-core' });
                ours.push({ subject: subj, predicate: 'tags', object: 'baseline' });
                theirs.push({ subject: subj, predicate: 'tags', object: 'baseline' });
            }
        }

        const res = shapeAwareThreeWayMerge({ base, ours, theirs, shapes });
        const actualSet = new Set(res.conflicts.map((c) => `${c.subject}|${c.predicate}`));

        totalGroundTruthConflicts += expectedConflictSubjects.size;
        for (const k of actualSet) {
            if (expectedConflictSubjects.has(k)) totalShapeTruePositives += 1;
            else totalShapeFalsePositives += 1;
        }

        // Verify zero fabricated triples (every merged triple existed in base U ours U theirs)
        const universe = new Set(
            [...base, ...ours, ...theirs].map((t) => `${t.subject}|${t.predicate}|${JSON.stringify(t.object)}`)
        );
        for (const mt of res.mergedTriples) {
            if (!universe.has(`${mt.subject}|${mt.predicate}|${JSON.stringify(mt.object)}`)) {
                totalFabricatedTriples += 1;
            }
        }

        // Subject-overlap baseline: flags any entity modified by both ours and theirs
        const changedSubj = (side) => {
            const bSet = new Set(base.map((t) => `${t.subject}|${t.predicate}|${t.object}`));
            const sSet = new Set(side.map((t) => `${t.subject}|${t.predicate}|${t.object}`));
            const touched = new Set();
            for (const t of side) if (!bSet.has(`${t.subject}|${t.predicate}|${t.object}`)) touched.add(t.subject);
            for (const t of base) if (!sSet.has(`${t.subject}|${t.predicate}|${t.object}`)) touched.add(t.subject);
            return touched;
        };
        const oSubj = changedSubj(ours);
        const tSubj = changedSubj(theirs);
        for (const s of oSubj) {
            if (tSubj.has(s)) totalSubjectOverlapQuestions += 1;
        }
    }

    assert.ok(totalGroundTruthConflicts >= 25, `Expected >=25 contended slots across 5 seeds, got ${totalGroundTruthConflicts}`);
    assert.equal(totalShapeTruePositives, totalGroundTruthConflicts, '100% true-positive conflict recall');
    assert.equal(totalShapeFalsePositives, 0, '0 false-positive conflicts on unbounded/disjoint-field edits');
    assert.equal(totalFabricatedTriples, 0, '0 fabricated triples across all 5 seeds');
    assert.ok(
        totalSubjectOverlapQuestions > totalShapeTruePositives * 2,
        'Shape-aware merge slashes conflict questions by >2x vs coarse subject-overlap baseline'
    );
});

test('evaluateKnowledgeChainCoverage separates deep evidence chains, shallow breadth, and leapfrog hallucinations (arXiv:2611.34852)', () => {
    const rubric = [
        {
            directionId: 'security_containment',
            chain: [
                { stepId: 's1_symlink', requiredTerms: ['realpathsync', 'symlink'] },
                { stepId: 's2_hidden', requiredTerms: ['.hidden_tests', 'segment'] },
                { stepId: 's3_sqlite_pragma', requiredTerms: ['query_only', 'trusted_schema'] }
            ]
        },
        {
            directionId: 'context_efficiency',
            chain: [
                { stepId: 'c1_folded', requiredTerms: ['folded', 'getattempt'] },
                { stepId: 'c2_pruning', requiredTerms: ['pruneunusedlessons', 'idle'] }
            ]
        }
    ];

    // 1. Deep evidence-grounded report covering all links in order
    const deep = evaluateKnowledgeChainCoverage({
        directions: rubric,
        findings: [
            { text: 'Enforced fs.realpathSync canonical symlink containment', citations: ['assertion-feedback.js:17'] },
            { text: 'Blocked nested .hidden_tests path segment escapes', citations: ['assertion-feedback.js:12'] },
            { text: 'Added PRAGMA query_only and trusted_schema OFF on SQLite', citations: ['tools/index.js:51'] },
            { text: 'Implemented folded SIM index addressable via getAttempt', citations: ['modular-rsi.js:488'] },
            { text: 'Added pruneUnusedLessons removing idle lessons after 3 rounds', citations: ['modular-rsi.js:580'] }
        ]
    });
    assert.equal(deep.breadthScore, 1);
    assert.equal(deep.contiguousDepthScore, 1);
    assert.equal(deep.overallCoverageScore, 1);
    assert.equal(deep.leapfrogHallucinationCount, 0);

    // 2. Leapfrog report: asserts step 1 and step 3 (skipping step 2), plus unverified citationless step in dir 2
    const leapfrog = evaluateKnowledgeChainCoverage({
        directions: rubric,
        findings: [
            { text: 'Enforced fs.realpathSync canonical symlink containment', citations: ['assertion-feedback.js:17'] },
            // s2_hidden missing!
            { text: 'Added PRAGMA query_only and trusted_schema OFF on SQLite', citations: ['tools/index.js:51'] },
            { text: 'Implemented folded SIM index addressable via getAttempt', citations: [] } // missing citation!
        ]
    });
    assert.equal(leapfrog.breadthScore, 0.5, 'Dir 2 lacks evidence citation so root is ungrounded');
    assert.equal(leapfrog.perDirection[0].contiguousSteps, 1, 'Contiguous depth stops before missing link s2');
    assert.equal(leapfrog.perDirection[0].rawGroundedSteps, 2);
    assert.ok(leapfrog.leapfrogHallucinationCount >= 1, 'Must flag downstream step asserted past broken link');
    assert.ok(leapfrog.overallCoverageScore < deep.overallCoverageScore);
});
