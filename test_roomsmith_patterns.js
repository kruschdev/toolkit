import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as rootBarrel from './index.js';
import {
    SPATIAL_GROUNDING_DEFAULTS,
    compileSpatialRoomModel,
    projectPlanPointToSvg,
    auditSpatialLayoutContainment,
    compileSpatialCameraPrompt,
    DEFAULT_STRUCTURAL_DESIGN_AXES,
    evaluateStructuralAxesDiversity,
    BATCH_RENDER_GATE_CODES,
    VALID_BATCH_RENDER_GATES,
    validateRenderBatchDryRun,
    createPilotSpendBatchGate
} from './grounded-harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function buildVictorianStudyConfig() {
    return {
        name: 'Back bedroom study',
        units: 'm',
        ceilingHeight: 2.65,
        confirmed: false,
        points: [
            [0, 0],
            [3.4, 0],
            [3.4, 3.8],
            [2.4, 3.8],
            [2.4, 3.45],
            [1.0, 3.45],
            [1.0, 3.8],
            [0, 3.8]
        ],
        keyDimensions: { across: 3.4, along: 3.8 },
        wallNames: {
            w1: { name: 'Entrance wall - door from landing', role: 'entrance' },
            w2: { name: 'Party wall - solid', role: 'flank' },
            w3: { name: 'Far wall - right alcove', role: 'alcove' },
            w4: { name: 'Chimney breast right return', role: 'return' },
            w5: { name: 'Chimney breast face', role: 'feature' },
            w6: { name: 'Chimney breast left return', role: 'return' },
            w7: { name: 'Far wall - left alcove', role: 'alcove' },
            w8: { name: 'External wall - sash window', role: 'flank' }
        },
        openings: [
            { tag: 'D1', type: 'door', wall: 'w1', pos: 0.75, width: 0.78, sill: 0.0, head: 1.98, desc: 'Four-panel door' },
            { tag: 'W1', type: 'window', wall: 'w8', pos: 1.9, width: 1.05, sill: 0.82, head: 2.05, desc: 'Sash window' }
        ],
        features: [
            { tag: 'RAD', kind: 'radiator', wall: 'w8', pos: 1.9, width: 1.0, height: 0.6, z: 0.15 },
            { tag: 'FP', kind: 'fireplace', wall: 'w5', pos: 0.7, width: 0.6, height: 0.6, z: 0.1 }
        ],
        mustAppear: [
            'Inherited oak partners desk, 1.6 m x 0.9 m',
            'Open shelving for 6 linear metres of books'
        ],
        shellNotes: [
            'Chimney breast projects 350 mm into the room and is 1400 mm wide.'
        ]
    };
}

// ---------------------------------------------------------------------------
// 0. Root barrel export parity
// ---------------------------------------------------------------------------
test('Root barrel re-exports all harvested Roomsmith spatial, diversity, and batch-gate APIs', () => {
    const expected = [
        'SPATIAL_GROUNDING_DEFAULTS',
        'compileSpatialRoomModel',
        'projectPlanPointToSvg',
        'auditSpatialLayoutContainment',
        'compileSpatialCameraPrompt',
        'DEFAULT_STRUCTURAL_DESIGN_AXES',
        'evaluateStructuralAxesDiversity',
        'BATCH_RENDER_GATE_CODES',
        'VALID_BATCH_RENDER_GATES',
        'validateRenderBatchDryRun',
        'createPilotSpendBatchGate'
    ];
    for (const sym of expected) {
        assert.ok(sym in rootBarrel, `Missing root barrel export: ${sym}`);
    }
});

// ---------------------------------------------------------------------------
// Pattern 1: Spatial Room Grounding, Polygon Containment & Chirality Fixes
// ---------------------------------------------------------------------------
test('Pattern 1A: compileSpatialRoomModel handles shapes, CW/CCW winding, keyDimensions, and opening invariants', () => {
    assert.equal(SPATIAL_GROUNDING_DEFAULTS.minWallRun, 0.05);
    assert.equal(SPATIAL_GROUNDING_DEFAULTS.tightRoomThreshold, 4.0);

    const study = compileSpatialRoomModel(buildVictorianStudyConfig());
    assert.equal(study.walls.length, 8);
    assert.equal(study.winding, 'ccw');
    assert.ok(Math.abs(study.area - (3.4 * 3.8 - 1.4 * 0.35)) < 1e-6);
    assert.equal(study.narrowDim, 3.4);
    assert.equal(study.longDim, 3.8);
    assert.deepEqual(study.solidWallIds, ['w2', 'w3', 'w4', 'w5', 'w6', 'w7']);

    // Clockwise polygon input still produces true interior normals pointing inside the room
    const cwRect = compileSpatialRoomModel({
        points: [[0, 0], [0, 5], [4, 5], [4, 0]],
        ceilingHeight: 2.5
    });
    assert.equal(cwRect.winding, 'cw');
    assert.ok(Math.abs(cwRect.area - 20) < 1e-6);
    // First wall (0,0)->(0,5): interior of [0..4]x[0..5] is +X, so inward must be (+1, 0)
    assert.ok(cwRect.walls[0].inward[0] > 0.99);
    assert.ok(Math.abs(cwRect.walls[0].inward[1]) < 1e-6);

    // Alcove shape keyDimensions beat inflated bounding box
    const alcoveRoom = compileSpatialRoomModel({
        shape: {
            type: 'rectangle_with_alcove',
            width: 3.12,
            length: 6.25,
            alcove: { wall: 'right', start: 2.0, end: 4.55, depth: 0.75 }
        },
        keyDimensions: { across: 3.12, along: 6.25 },
        ceilingHeight: 2.9
    });
    assert.ok(Math.abs(alcoveRoom.bbox.maxX - 3.87) < 1e-6);
    assert.equal(alcoveRoom.narrowDim, 3.12);

    // SVG projection flips Y so +X is right and +Y is up (preserving right-handed room chirality)
    const pNear = projectPlanPointToSvg(study, [0, 0], { scale: 100, marginLeft: 50, marginTop: 40 });
    const pFar = projectPlanPointToSvg(study, [3.4, 3.8], { scale: 100, marginLeft: 50, marginTop: 40 });
    assert.equal(pNear.x, 50);
    assert.equal(pNear.y, 40 + 380);
    assert.equal(pFar.x, 50 + 340);
    assert.equal(pFar.y, 40);

    // Invalid openings & boolean/NaN inputs throw cleanly
    assert.throws(() => compileSpatialRoomModel({ shape: { type: 'rectangle', width: true, length: 4 } }));
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 3, length: 4 },
            openings: [{ tag: 'D1', type: 'door', wall: 'w1', pos: 2.9, width: 0.9, sill: 0, head: 2.0 }]
        })
    );
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 4, length: 4 },
            openings: [
                { tag: 'D1', type: 'door', wall: 'w1', pos: 1.5, width: 0.9, sill: 0, head: 2.0 },
                { tag: 'W1', type: 'window', wall: 'w1', pos: 2.0, width: 0.9, sill: 0.9, head: 2.0 }
            ]
        })
    );
});

test('Pattern 1B: auditSpatialLayoutContainment catches concave chimney-breast intrusions, grazing corners, collisions, and elevation chirality', () => {
    const study = compileSpatialRoomModel(buildVictorianStudyConfig());

    // Valid alcove layout (left & right bookcases, desk, rug, high wall light above desk)
    const validItems = [
        { label: 'partners desk', x: 1.70, y: 0.15, w: 1.60, d: 0.90, h: 0.75 },
        { label: 'swing-arm light', x: 3.05, y: 0.60, w: 0.35, d: 0.40, z: 1.55, h: 0.35 },
        { label: 'left bookcase', x: 0.05, y: 3.53, w: 0.90, d: 0.25, h: 1.95 },
        { label: 'right bookcase', x: 2.45, y: 3.53, w: 0.90, d: 0.25, h: 1.95 },
        { label: 'reading chair', x: 0.05, y: 2.50, w: 0.72, d: 0.70, h: 0.92 },
        { label: 'rug', x: 1.10, y: 1.95, w: 1.75, d: 1.10, h: 0.02, allowFloorOverlay: true }
    ];
    const cleanAudit = auditSpatialLayoutContainment(study, validItems);
    assert.equal(cleanAudit.valid, true, JSON.stringify(cleanAudit.defects));

    // Right-handed interior elevation chirality on w8 ((0, 3.8) -> (0, 0)):
    // Facing w8 from inside the room ([2.4, 1.9] -> [0, 1.9]), y=0 (entrance) is on the LEFT and y=3.8 (alcove) is on the RIGHT.
    // Reading chair at y=2.50..3.20 sits near y=3.8, so its interiorLeftOffset on 3.8m wall w8 MUST be >= 2.45m (on the RIGHT half!).
    const chairAttr = cleanAudit.wallAttributions.find((a) => a.label === 'reading chair');
    assert.ok(chairAttr, 'Expected reading chair attributed to w8');
    assert.equal(chairAttr.wallId, 'w8');
    assert.ok(chairAttr.interiorLeftOffset > 2.4, `Expected right-half elevation offset, got ${chairAttr.interiorLeftOffset}`);

    // Grazing-corner rejection: alcove cabinet touching chimney-breast face w5 at a single corner (x=2.40, y=3.45)
    const grazingAudit = auditSpatialLayoutContainment(study, [
        { label: 'alcove unit', x: 2.40, y: 3.45, w: 0.92, d: 0.35, h: 2.1 }
    ]);
    assert.equal(grazingAudit.valid, true);
    const unitAttr = grazingAudit.wallAttributions.find((a) => a.label === 'alcove unit');
    assert.ok(unitAttr);
    assert.notEqual(unitAttr.wallId, 'w5', 'Grazing corner must not attribute zero-width ghost to chimney breast face');
    assert.ok(unitAttr.run >= SPATIAL_GROUNDING_DEFAULTS.minWallRun);

    // Concave intrusion 1: item placed directly inside the solid chimney breast (passes outer bbox [0..3.4]x[0..3.8], fails polygon!)
    const insideBreast = auditSpatialLayoutContainment(study, [
        { label: 'impossible cabinet', x: 1.40, y: 3.50, w: 0.60, d: 0.25, h: 0.9 }
    ]);
    assert.equal(insideBreast.valid, false);
    assert.ok(insideBreast.defects.some((d) => d.code === 'OUTSIDE_ROOM_POLYGON'));

    // Concave intrusion 2: wide credenza whose 4 corners sit inside left & right alcoves, cutting across the chimney breast!
    const bridgingBreast = auditSpatialLayoutContainment(study, [
        { label: 'bridging credenza', x: 0.40, y: 3.55, w: 2.60, d: 0.20, h: 0.8 }
    ]);
    assert.equal(bridgingBreast.valid, false);
    assert.ok(bridgingBreast.defects.some((d) => d.code === 'OUTSIDE_ROOM_POLYGON'));

    // Collision & blocked door opening detection
    const collisionAndDoor = auditSpatialLayoutContainment(study, [
        { label: 'hall cabinet', x: 0.45, y: 0.02, w: 0.70, d: 0.40, h: 1.80 },
        { label: 'chair overlap', x: 0.80, y: 0.20, w: 0.60, d: 0.60, h: 0.85 }
    ]);
    assert.equal(collisionAndDoor.valid, false);
    assert.ok(collisionAndDoor.defects.some((d) => d.code === 'OPENING_BLOCKED'));
    assert.ok(collisionAndDoor.defects.some((d) => d.code === 'ITEM_COLLISION'));
});

test('Pattern 1C: compileSpatialCameraPrompt aligns orientation sides with interior elevation chirality and flags scene contradictions', () => {
    const study = compileSpatialRoomModel(buildVictorianStudyConfig());

    const windowView = compileSpatialCameraPrompt(study, {
        id: 'window',
        from: [2.40, 1.90],
        lookAt: [0.00, 1.90],
        camera: 'Square-on to external wall from 2.4 m, 35 mm lens.',
        scene: 'Repaired sash window centred in wall, radiator uncovered below.'
    });
    assert.equal(windowView.isTightRoom, true);
    assert.deepEqual(windowView.visibleWindowTags, ['W1']);
    assert.ok(windowView.sides.LEFT.includes('w1'));
    assert.ok(windowView.sides.AHEAD.includes('w8'));
    assert.ok(windowView.sides.RIGHT.includes('w7') || windowView.sides.RIGHT.includes('w5'));
    assert.ok(windowView.solidClause.includes('Party wall'));
    assert.equal(windowView.sceneConflicts.length, 0);

    // Desk view faces party wall away from W1 (W1 is behind camera) -> claiming daylight window in shot triggers conflict
    const deskConflict = compileSpatialCameraPrompt(study, {
        id: 'desk',
        from: [1.30, 0.60],
        lookAt: [2.90, 1.20],
        camera: 'Over shoulder toward party wall.',
        scene: 'Bright sunlight streams directly through the visible sash window ahead of the desk.'
    });
    assert.deepEqual(deskConflict.visibleWindowTags, []);
    assert.ok(deskConflict.orientationBlock.includes('No windows are visible'));
    assert.ok(deskConflict.sceneConflicts.length >= 1);
});

// ---------------------------------------------------------------------------
// Pattern 2: Structural k-of-N Axes Diversity Matrix Gate
// ---------------------------------------------------------------------------
test('Pattern 2: evaluateStructuralAxesDiversity enforces 4-of-7 distinctness, lexical Jaccard near-duplicate detection, and budget tiers', () => {
    assert.equal(DEFAULT_STRUCTURAL_DESIGN_AXES.length, 7);

    const d1 = {
        id: '01',
        name: 'Make Good',
        budgetTier: 'A',
        axes: {
            plan: 'Corner partners desk at party wall leaving open central floor',
            ceiling: 'Retained lath and plaster in soft distemper with single paper pendant',
            floor: 'Stripped original pine boards in clear hardwax oil with loose antique wool rug',
            seating: 'Re-upholstered task chair plus freestanding fireside chair',
            storage: 'Two freestanding second-hand oak bookcases inside shallow alcoves',
            lighting: 'Plug-in brass swing-arm key light and floor lamp on surface trunking',
            programme: 'Dedicated single-person quiet study and reading room'
        }
    };
    const d2 = {
        id: '02',
        name: 'Fitted Library Bridge',
        budgetTier: 'C',
        axes: {
            plan: 'Central floating partners desk facing door with full-wall built-in joinery behind',
            ceiling: 'Acoustic wood-wool coffered baffle raft dropped 120 mm with perimeter wash',
            floor: 'Cork acoustic parquet laid floating over breathable wood-fibre board',
            seating: 'Built-in upholstered window seat bench plus ergonomic saddle stool',
            storage: 'Floor-to-ceiling fitted painted MDF library bridging chimney breast and alcoves',
            lighting: 'Hardwired 24V shelf-integrated LED framing linear wash and recessed spot',
            programme: 'Dual-use studio library and client consultation room'
        }
    };
    const diverse = evaluateStructuralAxesDiversity([d1, d2], { requiredBudgetTiers: ['A'] });
    assert.equal(diverse.valid, true);
    assert.equal(diverse.minDifferingAxes, 4);
    assert.equal(diverse.pairResults[0].diffCount, 7);
    assert.equal(diverse.nearDuplicates.length, 0);

    // Near-duplicate colourway restyle (same moves slightly reworded on 5 axes, differs on only 2)
    const d1Colourway = {
        id: '03',
        name: 'Make Good in Green',
        budgetTier: 'B',
        axes: {
            plan: 'Partners desk in party wall corner leaving central floor open',
            ceiling: 'Soft distemper retained lath and plaster ceiling with paper pendant',
            floor: 'Original pine boards stripped in clear hardwax oil with antique wool rug',
            seating: 'Freestanding fireside chair plus re-upholstered task chair',
            storage: 'Two freestanding oak bookcases set inside shallow alcoves',
            lighting: 'Track spotlight bar wired across ceiling joists',
            programme: 'Podcast recording booth and study'
        }
    };
    const dupCheck = evaluateStructuralAxesDiversity([d1, d1Colourway], { requiredBudgetTiers: ['A', 'C'] });
    assert.equal(dupCheck.valid, false);
    assert.equal(dupCheck.nearDuplicates.length, 1);
    assert.ok(dupCheck.nearDuplicates[0].diffCount < 4);
    assert.deepEqual(dupCheck.missingBudgetTiers, ['C']);

    // Missing axes never count as valid differentiation
    const incomplete = evaluateStructuralAxesDiversity([
        d1,
        { id: '04', budgetTier: 'A', axes: { plan: 'Completely new layout' } }
    ]);
    assert.equal(incomplete.valid, false);
    assert.equal(incomplete.missingAxes.length, 6);
});

// ---------------------------------------------------------------------------
// Pattern 3: Pilot-First & Spend-Ceiling Batch Gate + Dry-Run Preflight
// ---------------------------------------------------------------------------
test('Pattern 3A: validateRenderBatchDryRun separates errors from warnings and forecasts free windows vs paid spend', () => {
    const dry = validateRenderBatchDryRun({
        directions: [
            { id: '01-make-good', thesis: 'Repair historic fabric', render: { 'hero-in': 'Detailed hero scene' } },
            { id: '02-two-alcoves', thesis: 'Fitted alcoves', render: {} }
        ],
        views: [
            { id: 'hero-in', camera: '28mm from doorway', from: [0.75, 0.25], lookAt: [1.7, 3.6], drawings: ['plan'], photos: ['door.jpg'] },
            { id: 'window', camera: '35mm square-on', from: [2.4, 1.9], lookAt: [0.0, 1.9], drawings: ['elev-w8'], photos: [] }
        ],
        availableDrawings: ['01-make-good-plan.png', '01-make-good-elev-w8.png', '_shell-plan.png', '_shell-elev-w8.png'],
        availablePhotos: ['door.jpg'],
        roomConfirmed: false,
        backend: 'codex',
        freeQuotaPerWindow: 3
    });

    assert.equal(dry.valid, true);
    assert.equal(dry.totalViews, 4);
    assert.equal(dry.readyViews, 4);
    assert.equal(dry.errorCount, 0);
    assert.ok(dry.warningCount > 0);
    assert.equal(dry.forecast.isFree, true);
    assert.equal(dry.forecast.windowsNeeded, 2);
    assert.equal(dry.forecast.quotaPauses, 1);

    // Direction 02 falls back to _shell drawings -> SHELL_DRAWING_FALLBACK + UNCONFIRMED_DIMENSIONS warnings
    const d2Window = dry.viewReports.find((r) => r.directionId === '02-two-alcoves' && r.viewId === 'window');
    assert.ok(d2Window.warnings.some((w) => w.code === BATCH_RENDER_GATE_CODES.SHELL_DRAWING_FALLBACK));
    assert.ok(d2Window.warnings.some((w) => w.code === BATCH_RENDER_GATE_CODES.UNCONFIRMED_DIMENSIONS));

    // Missing camera, missing orientation vectors, and missing drawings trigger hard errors
    const brokenDry = validateRenderBatchDryRun({
        directions: [{ id: '01-make-good', thesis: 'Thesis' }],
        views: [{ id: 'broken', camera: '', drawings: ['plan'] }],
        availableDrawings: [],
        backend: 'openrouter',
        paidUsdPerImage: 0.20,
        maxSpendUsd: 0.10
    });
    assert.equal(brokenDry.valid, false);
    assert.ok(brokenDry.errorCount >= 3);
    assert.ok(brokenDry.viewReports[0].errors.some((e) => e.code === BATCH_RENDER_GATE_CODES.MISSING_ORIENTATION_VECTORS));
    assert.equal(brokenDry.forecast.exceedsCeiling, true);
});

test('Pattern 3B: createPilotSpendBatchGate enforces room-model, pilot-first pack stop, explicit spend fallback, ceiling, and 3-strike breaker', () => {
    assert.equal(VALID_BATCH_RENDER_GATES.length, 6);

    const gate = createPilotSpendBatchGate({
        defaultBackend: 'codex',
        fallbackBackend: 'openrouter',
        freeBackends: ['codex', 'local'],
        maxSpendUsd: 0.50,
        maxConsecutiveFailures: 3
    });

    const tasks = [
        { directionId: '01-make-good', viewId: 'hero-in' },
        { directionId: '01-make-good', viewId: 'window' },
        { directionId: '02-two-alcoves', viewId: 'hero-in' }
    ];

    // 1. Blocked before room-model gate
    const blockedRoom = gate.planBatchTodo(tasks);
    assert.equal(blockedRoom.ok, false);
    assert.equal(blockedRoom.code, BATCH_RENDER_GATE_CODES.ROOM_MODEL_UNAPPROVED);

    // 2. Approve room-model -> restricts strictly to pilot direction 01
    gate.approveGate('room-model', { by: 'owner', note: 'verified on site' });
    const pilotPlan = gate.planBatchTodo(tasks);
    assert.equal(pilotPlan.ok, true);
    assert.equal(pilotPlan.pilotRestricted, true);
    assert.equal(pilotPlan.allowedTasks.length, 2);
    assert.ok(pilotPlan.allowedTasks.every((t) => t.directionId === '01-make-good'));

    // 3. Once pilot tasks are completed, running again before pilot approval blocks with PILOT_UNAPPROVED
    const afterPilot = gate.planBatchTodo([
        { directionId: '01-make-good', viewId: 'hero-in', completed: true },
        { directionId: '01-make-good', viewId: 'window', completed: true },
        { directionId: '02-two-alcoves', viewId: 'hero-in', completed: false }
    ]);
    assert.equal(afterPilot.ok, false);
    assert.equal(afterPilot.code, BATCH_RENDER_GATE_CODES.PILOT_UNAPPROVED);

    // 4. Paid fallback refused until spend gate is approved
    const deniedFb = gate.resolveFallback('codex');
    assert.equal(deniedFb.ok, false);
    assert.equal(deniedFb.code, BATCH_RENDER_GATE_CODES.SPEND_GATE_UNAPPROVED);

    // 5. Approve pilot + spend -> unlocks remaining directions and paid fallback up to ceiling
    gate.approveGate('pilot', { by: 'owner', note: 'pack 01 passed critic' });
    gate.approveGate('spend', { by: 'owner', note: '$0.50 max' });
    const allowedFb = gate.resolveFallback('codex');
    assert.equal(allowedFb.ok, true);
    assert.equal(allowedFb.backend, 'openrouter');

    const fullPlan = gate.planBatchTodo([
        { directionId: '01-make-good', viewId: 'hero-in', completed: true },
        { directionId: '02-two-alcoves', viewId: 'hero-in', completed: false }
    ]);
    assert.equal(fullPlan.ok, true);
    assert.equal(fullPlan.pilotRestricted, false);
    assert.equal(fullPlan.allowedTasks.length, 1);

    // 6. Spend ceiling enforcement
    gate.recordOutcome({ directionId: '02-two-alcoves', viewId: 'hero-in', ok: true, costUsd: 0.30, backend: 'openrouter' });
    const hitCeiling = gate.recordOutcome({ directionId: '02-two-alcoves', viewId: 'window', ok: true, costUsd: 0.25, backend: 'openrouter' });
    assert.equal(hitCeiling.haltedCode, BATCH_RENDER_GATE_CODES.SPEND_CEILING_EXCEEDED);
    assert.equal(gate.resolveFallback('codex').ok, false);

    // 7. Consecutive failure circuit breaker & prototype-safe gate names
    const breakerGate = createPilotSpendBatchGate({ maxConsecutiveFailures: 3 });
    breakerGate.approveGate('room-model');
    breakerGate.approveGate('pilot');
    breakerGate.recordOutcome({ directionId: '01', viewId: 'v1', ok: false });
    breakerGate.recordOutcome({ directionId: '01', viewId: 'v2', ok: false });
    const tripped = breakerGate.recordOutcome({ directionId: '01', viewId: 'v3', ok: false });
    assert.equal(tripped.haltedCode, BATCH_RENDER_GATE_CODES.CONSECUTIVE_FAILURES_ABORT);
    assert.equal(breakerGate.planBatchTodo([{ directionId: '01', viewId: 'v4' }]).code, BATCH_RENDER_GATE_CODES.CONSECUTIVE_FAILURES_ABORT);
    assert.equal(breakerGate.isApproved('__proto__'), false);
    assert.throws(() => breakerGate.approveGate('toString'));
});

// ---------------------------------------------------------------------------
// Phase-4 Adversarial Audit Regressions (Findings #1-#11)
// ---------------------------------------------------------------------------
test('Phase-4 Audit Regressions: strict initialApprovals, pilot latching, 18mm partition & collinear gap containment, micro-gap ray-cast, and strict schemas', () => {
    // Finding #1: initialApprovals strict boolean/object validation
    const unapprovedSpendGate = createPilotSpendBatchGate({
        defaultBackend: 'local',
        fallbackBackend: 'openrouter',
        initialApprovals: {
            'room-model': { approved: true, by: 'architect', note: 'measured' },
            spend: { approved: false, by: 'owner', note: 'hold paid spend' }
        }
    });
    assert.equal(unapprovedSpendGate.isApproved('room-model'), true);
    assert.equal(unapprovedSpendGate.isApproved('spend'), false);
    assert.equal(unapprovedSpendGate.resolveFallback('local').code, BATCH_RENDER_GATE_CODES.SPEND_GATE_UNAPPROVED);
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: { approved: 0 } } }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: { approved: null } } }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: { approved: 'false' } } }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: { by: 123 } } }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: { note: false } } }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { spend: 'yes' } }));

    // Finding #2: pilotDirectionId latching across sequential calls (even when pending.length === 0 or via recordOutcome)
    const latchGateA = createPilotSpendBatchGate({ initialApprovals: { 'room-model': true } });
    const doneCall = latchGateA.planBatchTodo([{ directionId: '01-pilot', viewId: 'hero', completed: true }]);
    assert.equal(doneCall.ok, true);
    assert.equal(latchGateA.getState().pilotDirectionId, '01-pilot');
    const secondCallOnlyDir2 = latchGateA.planBatchTodo([{ directionId: '02-follow', viewId: 'hero', completed: false }]);
    assert.equal(secondCallOnlyDir2.ok, false);
    assert.equal(secondCallOnlyDir2.code, BATCH_RENDER_GATE_CODES.PILOT_UNAPPROVED);

    const latchGateB = createPilotSpendBatchGate({ initialApprovals: { 'room-model': true } });
    latchGateB.recordOutcome({ directionId: '01-recorded', viewId: 'hero', ok: true });
    assert.equal(latchGateB.getState().pilotDirectionId, '01-recorded');
    assert.equal(
        latchGateB.planBatchTodo([{ directionId: '02-follow', viewId: 'hero', completed: false }]).code,
        BATCH_RENDER_GATE_CODES.PILOT_UNAPPROVED
    );

    // Finding #3(a): 18mm thin partition wall slicing completely through desk interior
    const thinPartitionRoom = compileSpatialRoomModel({
        points: [
            [0, 0],
            [2.0, 0],
            [2.0, 2.0],
            [2.018, 2.0],
            [2.018, 0],
            [4.0, 0],
            [4.0, 4.0],
            [0, 4.0]
        ],
        ceilingHeight: 2.7
    });
    const slicedDeskAudit = auditSpatialLayoutContainment(thinPartitionRoom, [
        { label: 'sliced desk', x: 1.2, y: 0.5, w: 1.6, d: 0.8, h: 0.75 }
    ]);
    assert.equal(slicedDeskAudit.valid, false);
    assert.ok(slicedDeskAudit.defects.some((d) => d.code === 'OUTSIDE_ROOM_POLYGON'));

    // Finding #3(b): Off-center collinear wall gap [2.1, 2.8] bridged within boundaryTol of flanking walls
    const offCenterCutoutRoom = compileSpatialRoomModel({
        points: [
            [0, 0],
            [3.4, 0],
            [3.4, 3.8],
            [2.8, 3.8],
            [2.8, 3.45],
            [2.1, 3.45],
            [2.1, 3.8],
            [0, 3.8]
        ],
        ceilingHeight: 2.7
    });
    // Top edge at y = 3.805 (5mm past y = 3.8, within 10mm boundaryTol of [0, 2.1] and [2.8, 3.4]),
    // with midpoint x = 1.70 sitting on solid left alcove so naive [0, 0.25, 0.5, 0.75, 1] would miss smaller/shifted gaps!
    const gapBridgeAudit = auditSpatialLayoutContainment(offCenterCutoutRoom, [
        { label: 'gap bridge shelf', x: 0.2, y: 3.79, w: 3.0, d: 0.015, h: 1.2 }
    ]);
    assert.equal(gapBridgeAudit.valid, false);
    assert.ok(gapBridgeAudit.defects.some((d) => d.code === 'OUTSIDE_ROOM_POLYGON'));

    // Narrow collinear gap [2.1, 2.25] that falls strictly between fixed 0.5 and 0.75 sample points
    const narrowCollinearCutoutRoom = compileSpatialRoomModel({
        points: [
            [0, 0],
            [3.4, 0],
            [3.4, 3.8],
            [2.25, 3.8],
            [2.25, 3.45],
            [2.1, 3.45],
            [2.1, 3.8],
            [0, 3.8]
        ],
        ceilingHeight: 2.7
    });
    const narrowGapBridge = auditSpatialLayoutContainment(narrowCollinearCutoutRoom, [
        { label: 'narrow gap trim', x: 0.2, y: 3.79, w: 3.0, d: 0.015, h: 0.5 }
    ]);
    assert.equal(narrowGapBridge.valid, false);
    assert.ok(narrowGapBridge.defects.some((d) => d.code === 'OUTSIDE_ROOM_POLYGON'));

    // Finding #5 & #6: 6-decimal wallAttributions parity + h <= 0 and z < 0 rejections
    const precisionRoom = compileSpatialRoomModel({
        shape: { type: 'rectangle', width: 3.333333, length: 4.0 },
        ceilingHeight: 2.7
    });
    const precAudit = auditSpatialLayoutContainment(precisionRoom, [
        { label: 'precision console', x: 0.123456, y: 0.02, w: 1.111111, d: 0.35, z: 0.123456, h: 0.654321 }
    ]);
    assert.equal(precAudit.valid, true);
    assert.equal(precAudit.wallAttributions[0].wallUStart, 0.123456);
    assert.equal(precAudit.wallAttributions[0].run, 1.111111);
    assert.equal(precAudit.wallAttributions[0].z, 0.123456);
    assert.equal(precAudit.wallAttributions[0].h, 0.654321);
    assert.equal(
        precAudit.wallAttributions[0].interiorRightOffset,
        Number((precAudit.wallAttributions[0].interiorLeftOffset + precAudit.wallAttributions[0].run).toFixed(6))
    );
    assert.throws(() => auditSpatialLayoutContainment(precisionRoom, [{ label: 'zero-h', x: 0.5, y: 0.5, w: 0.5, d: 0.5, h: 0 }]));
    assert.throws(() => auditSpatialLayoutContainment(precisionRoom, [{ label: 'neg-z', x: 0.5, y: 0.5, w: 0.5, d: 0.5, z: -1, h: 0.5 }]));

    // Finding #7: Tight-room boundary formatting uses "<=" so 4.00m <= 4.00m is consistent
    const exactThresholdRoom = compileSpatialRoomModel({
        shape: { type: 'rectangle', width: 4.0, length: 5.0 }
    });
    const exactCam = compileSpatialCameraPrompt(exactThresholdRoom, {
        id: 'entry',
        from: [2.0, 0.5],
        lookAt: [2.0, 4.5]
    });
    assert.equal(exactCam.isTightRoom, true);
    assert.ok(exactCam.scaleBlock.includes('4.00m <= 4.00m'));

    // Finding #8: freeQuotaPerWindow integer >= 1, template placeholders, shell fallbacks, 6-decimal cost
    assert.throws(() =>
        validateRenderBatchDryRun({
            directions: [{ id: '01' }],
            views: [{ id: 'hero', camera: '28mm', from: [0, 0], lookAt: [1, 1] }],
            freeQuotaPerWindow: 0.5
        })
    );
    const templatedDry = validateRenderBatchDryRun({
        directions: [{ id: '01-oak' }, { id: '02-ash' }],
        views: [
            {
                id: 'hero',
                camera: '28mm',
                from: [0.5, 0.5],
                lookAt: [2.5, 3.0],
                drawings: ['{dir}/plan', 'elev-north']
            }
        ],
        availableDrawings: ['01-oak/plan.png', '01-oak-elev-north.png', 'shell/plan.png', 'shell-elev-north.png'],
        backend: 'openrouter',
        paidUsdPerImage: 0.183333,
        roomConfirmed: true
    });
    assert.equal(templatedDry.valid, true);
    assert.deepEqual(templatedDry.viewReports[0].resolvedRefs, ['01-oak/plan.png', '01-oak-elev-north.png']);
    assert.deepEqual(templatedDry.viewReports[1].resolvedRefs, ['shell/plan.png', 'shell-elev-north.png']);
    assert.equal(templatedDry.viewReports[1].warnings.length, 2);
    assert.equal(templatedDry.forecast.estimatedCostUsd, 0.366666);

    // Finding #9: Explicit walls micro-gap (5e-5 <= 1e-4) snapped so ray-casting at gap Y never leaks
    const microGapRoom = compileSpatialRoomModel({
        walls: [
            { id: 's', from: [0, 0], to: [4, 0] },
            { id: 'e1', from: [4, 0], to: [4, 1.99995] },
            { id: 'e2', from: [4, 2.00000], to: [4, 4] },
            { id: 'n', from: [4, 4], to: [0, 4] },
            { id: 'w', from: [0, 4], to: [0, 0] }
        ],
        features: [{ tag: 'NICHE', kind: 'niche', wall: 's', pos: 2.0 }]
    });
    assert.deepEqual(microGapRoom.walls[1].p1, microGapRoom.walls[2].p0);
    assert.equal(microGapRoom.features[0].width, 0.2);
    const rayAtGapAudit = auditSpatialLayoutContainment(microGapRoom, [
        { label: 'center table', x: 1.5, y: 1.59998, w: 0.8, d: 0.8, h: 0.75 }
    ]);
    assert.equal(rayAtGapAudit.valid, true, JSON.stringify(rayAtGapAudit.defects));

    // Finding #10: minDifferingAxes: 0 rejected; ROOM_MODEL_UNAPPROVED checked first; maxSpendUsd: 0 paid halt
    assert.throws(() => evaluateStructuralAxesDiversity([], { minDifferingAxes: 0 }));
    const priorityGate = createPilotSpendBatchGate({
        defaultBackend: 'openrouter',
        maxSpendUsd: 0,
        initialSpentUsd: 0.1234567,
        maxConsecutiveFailures: 1
    });
    assert.equal(priorityGate.getState().spentUsd, 0.123457);
    priorityGate.recordOutcome({ directionId: '01', viewId: 'v1', ok: false, costUsd: 0 });
    assert.equal(
        priorityGate.planBatchTodo([{ directionId: '01', viewId: 'v2' }]).code,
        BATCH_RENDER_GATE_CODES.ROOM_MODEL_UNAPPROVED
    );
    const zeroCeilingGate = createPilotSpendBatchGate({
        defaultBackend: 'local',
        maxSpendUsd: 0,
        initialApprovals: { 'room-model': true, pilot: true }
    });
    const zeroPaidOutcome = zeroCeilingGate.recordOutcome({
        directionId: '01',
        viewId: 'v1',
        ok: true,
        costUsd: 0,
        backend: 'openrouter'
    });
    assert.equal(zeroPaidOutcome.haltedCode, BATCH_RENDER_GATE_CODES.SPEND_CEILING_EXCEEDED);

    // Finding #11: Strict required non-empty strings on opening.tag/type, feature.tag/kind, item.label, viewConfig.id
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 3, length: 3 },
            openings: [{ type: 'door', wall: 'w1', pos: 1.5, width: 0.8 }]
        })
    );
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 3, length: 3 },
            openings: [{ tag: 'D1', wall: 'w1', pos: 1.5, width: 0.8 }]
        })
    );
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 3, length: 3 },
            features: [{ kind: 'radiator', wall: 'w1', pos: 1.5 }]
        })
    );
    assert.throws(() =>
        compileSpatialRoomModel({
            shape: { type: 'rectangle', width: 3, length: 3 },
            features: [{ tag: 'RAD', wall: 'w1', pos: 1.5 }]
        })
    );
    assert.throws(() => auditSpatialLayoutContainment(precisionRoom, [{ x: 0.5, y: 0.5, w: 0.5, d: 0.5 }]));
    assert.throws(() => compileSpatialCameraPrompt(precisionRoom, { from: [0.5, 0.5], lookAt: [2.0, 2.0] }));

    // Pass-2 parity regressions: self-loop fallback, approveGate({ approved: false }), non-PNG & prefix-strip shell fallback
    const selfFbGate = createPilotSpendBatchGate({ defaultBackend: 'codex', fallbackBackend: 'codex' });
    assert.equal(selfFbGate.resolveFallback().ok, false);
    assert.throws(() => selfFbGate.approveGate('spend', { approved: false }));
    assert.throws(() => createPilotSpendBatchGate({ initialApprovals: { brief: { by: '   ' } } }));

    const svgAndPrefixDry = validateRenderBatchDryRun({
        directions: [{ id: '01' }],
        views: [{ id: 'v1', camera: '35mm', from: [0, 0], lookAt: [1, 1], drawings: ['elev.svg', '01-iso.png'] }],
        availableDrawings: ['_shell-elev.svg', '_shell-iso.png'],
        roomConfirmed: true
    });
    assert.equal(svgAndPrefixDry.valid, true);
    assert.deepEqual(svgAndPrefixDry.viewReports[0].resolvedRefs, ['_shell-elev.svg', '_shell-iso.png']);
});

// ---------------------------------------------------------------------------
// INV-LEGO-11: Strict TypeScript .d.ts consumer compilation
// ---------------------------------------------------------------------------
test('INV-LEGO-11: Strict TypeScript tsc --noEmit --strict compiles consumer importing all harvested Roomsmith bricks', () => {
    const localTscBin = path.resolve(__dirname, 'node_modules/.bin/tsc');
    if (!fs.existsSync(localTscBin)) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-roomsmith-tsc-'));
    try {
        fs.writeFileSync(
            path.join(tmpDir, 'tsconfig.json'),
            JSON.stringify(
                {
                    compilerOptions: {
                        target: 'ES2022',
                        module: 'NodeNext',
                        moduleResolution: 'NodeNext',
                        strict: true,
                        noEmit: true,
                        skipLibCheck: true,
                        baseUrl: '.',
                        paths: {
                            '@krusch/toolkit': [path.join(__dirname, 'types/index.d.ts')],
                            '@krusch/toolkit/grounded-harness': [path.join(__dirname, 'types/grounded-harness.d.ts')]
                        }
                    },
                    include: ['consumer.ts']
                },
                null,
                2
            )
        );
        fs.writeFileSync(
            path.join(tmpDir, 'consumer.ts'),
            `import {
    SPATIAL_GROUNDING_DEFAULTS,
    compileSpatialRoomModel,
    projectPlanPointToSvg,
    auditSpatialLayoutContainment,
    compileSpatialCameraPrompt,
    DEFAULT_STRUCTURAL_DESIGN_AXES,
    evaluateStructuralAxesDiversity,
    BATCH_RENDER_GATE_CODES,
    VALID_BATCH_RENDER_GATES,
    validateRenderBatchDryRun,
    createPilotSpendBatchGate
} from '@krusch/toolkit';
import type {
    SpatialRoomModel,
    SpatialOpeningInput,
    SpatialFeatureInput,
    SpatialLayoutItemInput,
    SpatialCameraViewConfig,
    SpatialContainmentAuditResult,
    SpatialCameraPromptResult,
    StructuralAxesDiversityResult,
    RenderBatchDryRunResult,
    PilotSpendBatchGate
} from '@krusch/toolkit/grounded-harness';

const room: SpatialRoomModel = compileSpatialRoomModel({
    shape: { type: 'rectangle', width: 3.4, length: 3.8 },
    ceilingHeight: 2.65
});
const svgPt = projectPlanPointToSvg(room, [1.0, 2.0]);
const audit: SpatialContainmentAuditResult = auditSpatialLayoutContainment(room, [
    { label: 'desk', x: 0.2, y: 0.2, w: 1.4, d: 0.8, h: 0.75 }
]);
const cam: SpatialCameraPromptResult = compileSpatialCameraPrompt(room, {
    id: 'hero',
    from: [0.5, 0.3],
    lookAt: [1.7, 3.5]
});
const div: StructuralAxesDiversityResult = evaluateStructuralAxesDiversity([
    { id: '01', axes: Object.fromEntries(DEFAULT_STRUCTURAL_DESIGN_AXES.map((a) => [a, 'opt-a-' + a])) },
    { id: '02', axes: Object.fromEntries(DEFAULT_STRUCTURAL_DESIGN_AXES.map((a) => [a, 'opt-b-' + a])) }
]);
const dry: RenderBatchDryRunResult = validateRenderBatchDryRun({
    directions: [{ id: '01', thesis: 't' }],
    views: [{ id: 'hero', camera: 'cam', from: [0, 0], lookAt: [1, 1] }]
});
const gate: PilotSpendBatchGate = createPilotSpendBatchGate({ maxSpendUsd: 5 });
gate.approveGate(VALID_BATCH_RENDER_GATES[1]);
void SPATIAL_GROUNDING_DEFAULTS;
void BATCH_RENDER_GATE_CODES;
void svgPt;
void audit;
void cam;
void div;
void dry;

// @ts-expect-error tag is strictly required on SpatialOpeningInput
const badOpTag: SpatialOpeningInput = { type: 'door', wall: 'w1', pos: 1, width: 0.8 };
// @ts-expect-error type is strictly required on SpatialOpeningInput
const badOpType: SpatialOpeningInput = { tag: 'D1', wall: 'w1', pos: 1, width: 0.8 };
// @ts-expect-error tag is strictly required on SpatialFeatureInput
const badFeatTag: SpatialFeatureInput = { kind: 'rad', wall: 'w1', pos: 1 };
// @ts-expect-error label is strictly required on SpatialLayoutItemInput
const badItemLabel: SpatialLayoutItemInput = { x: 0, y: 0, w: 1, d: 1 };
// @ts-expect-error id is strictly required on SpatialCameraViewConfig
const badViewId: SpatialCameraViewConfig = { from: [0, 0], lookAt: [1, 1] };
void badOpTag;
void badOpType;
void badFeatTag;
void badItemLabel;
void badViewId;
`
        );
        execFileSync(localTscBin, ['--project', path.join(tmpDir, 'tsconfig.json')], { stdio: 'pipe' });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
