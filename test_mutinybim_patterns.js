import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as rootBarrel from './index.js';
import {
    DEFAULT_CORE_TOOL_BUDGET,
    DEFAULT_ENABLE_PACK_TOOL,
    defineMcpTool,
    okMcpResult,
    createPackAwareMcpRegistry,
    registerPackAwareMcpHandlers
} from './mcp-server.js';
import {
    extractRuntimeImports,
    findRuntimeCycleGroups,
    evaluateLayerRules,
    evaluateImportRatchet,
    scanDirectoryImportGraph
} from './ast.js';
import {
    suggestClosestNames,
    lintAgentScriptPreflight,
    PERF_TIMING_UNITS,
    PERF_STRUCTURAL_UNITS,
    PERF_BUDGET_DEFAULTS,
    computeNearestRankPercentile,
    summarizePerfSamples,
    combinePerfRuns,
    detectNoisyPerfHost,
    evaluatePerfRegression,
    evaluatePerfBudgetGate
} from './grounded-harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// 0. Root barrel export parity
// ---------------------------------------------------------------------------
test('Root barrel re-exports all 4 harvested MutinyBIM pattern APIs', () => {
    const expected = [
        // Pattern 1: MCP core tool budget & dynamic pack enablement
        'DEFAULT_CORE_TOOL_BUDGET',
        'DEFAULT_ENABLE_PACK_TOOL',
        'createPackAwareMcpRegistry',
        'registerPackAwareMcpHandlers',
        // Pattern 2: Shrink-only import-layer & runtime cycle ratchet
        'extractRuntimeImports',
        'findRuntimeCycleGroups',
        'evaluateLayerRules',
        'evaluateImportRatchet',
        'scanDirectoryImportGraph',
        // Pattern 3: Static script pre-flight linter with closest-name hints
        'suggestClosestNames',
        'lintAgentScriptPreflight',
        // Pattern 4: Noisy-run-aware Median-of-N perf budget gate
        'PERF_TIMING_UNITS',
        'PERF_STRUCTURAL_UNITS',
        'PERF_BUDGET_DEFAULTS',
        'computeNearestRankPercentile',
        'summarizePerfSamples',
        'combinePerfRuns',
        'detectNoisyPerfHost',
        'evaluatePerfRegression',
        'evaluatePerfBudgetGate',
    ];
    for (const sym of expected) {
        assert.ok(sym in rootBarrel, `Missing root barrel export: ${sym}`);
    }
});

// ---------------------------------------------------------------------------
// Pattern 1: Script-first MCP core-tool budget & dynamic pack enablement
// ---------------------------------------------------------------------------
test('Pattern 1: createPackAwareMcpRegistry enforces core tool budget, aliases, and idempotent pack toggling', () => {
    assert.equal(DEFAULT_CORE_TOOL_BUDGET, 10);
    assert.equal(DEFAULT_ENABLE_PACK_TOOL, 'enable_tool_pack');

    const coreTools = Array.from({ length: 9 }, (_, i) =>
        defineMcpTool({ name: `core_tool_${i + 1}`, description: `Core ${i + 1}` })
    );
    const packs = [
        {
            id: 'ducts_pipes',
            slug: 'ducts-pipes',
            aliases: ['mutiny-ducts', 'mep_routing'],
            purpose: 'Duct and pipe routing tools',
            tools: [{ name: 'route_duct', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }],
        },
        {
            slug: 'electrical',
            purpose: 'Electrical panel and circuit tools',
            tools: [{ name: 'size_feeder' }, { name: 'balance_panel' }],
        },
    ];

    const events = [];
    const registry = createPackAwareMcpRegistry({
        coreTools,
        packs,
        onToolsChanged: (ev) => events.push(ev),
    });

    // 9 core + 1 pack switcher = 10 (exact budget)
    const budget = registry.assertCoreToolBudget();
    assert.equal(budget.ok, true);
    assert.equal(budget.totalDefaultCount, 10);
    assert.equal(budget.controlToolIncluded, true);
    assert.equal(registry.listTools().length, 10);
    assert.equal(registry.isToolActive('route_duct'), false);

    // Budget exceeded when 10 core + 1 switcher = 11 > 10
    assert.throws(
        () =>
            createPackAwareMcpRegistry({
                coreTools: [...coreTools, { name: 'core_tool_10' }],
                packs,
            }),
        /Core tool budget exceeded/
    );

    // Enable by alias (`ducts_pipes` -> `ducts-pipes`)
    const enabled = registry.enablePack('ducts_pipes');
    assert.equal(enabled.ok, true);
    assert.equal(enabled.pack, 'ducts-pipes');
    assert.equal(enabled.newlyEnabled, true);
    assert.equal(enabled.listChanged, true);
    assert.deepEqual(enabled.toolsAdded, ['route_duct']);
    assert.equal(registry.isToolActive('route_duct'), true);
    assert.equal(events.length, 1);

    // Re-enabling is idempotent and does NOT emit spurious change events
    const again = registry.enablePack('mep_routing');
    assert.equal(again.ok, true);
    assert.equal(again.alreadyEnabled, true);
    assert.equal(again.listChanged, false);
    assert.equal(events.length, 1);

    // Unknown pack returns closest-name suggestion
    const typo = registry.enablePack('electrcal');
    assert.equal(typo.ok, false);
    assert.equal(typo.error, 'UNKNOWN_PACK');
    assert.ok(typo.suggestions.includes('electrical'));

    // Disable pack removes tools and emits change
    const disabled = registry.disablePack('ducts-pipes');
    assert.equal(disabled.ok, true);
    assert.equal(disabled.newlyDisabled, true);
    assert.equal(disabled.listChanged, true);
    assert.equal(registry.isToolActive('route_duct'), false);
    assert.equal(events.length, 2);

    // initialPacks: 'all' exposes every tool and omits the pack switcher
    const allReg = createPackAwareMcpRegistry({ coreTools, packs, initialPacks: 'all' });
    assert.equal(allReg.enablePackToolName, null);
    assert.equal(allReg.listTools().length, 12);
});

test('Pattern 1: createPackAwareMcpRegistry rejects duplicate tools, core collisions, and reserved pack slugs', () => {
    assert.throws(
        () =>
            createPackAwareMcpRegistry({
                coreTools: [{ name: 'dup' }, { name: 'dup' }],
            }),
        /Duplicate core tool/
    );
    assert.throws(
        () =>
            createPackAwareMcpRegistry({
                coreTools: [{ name: 'core_a' }],
                packs: [{ slug: 'core', tools: [{ name: 'x' }] }],
            }),
        /Reserved pack slug/
    );
    assert.throws(
        () =>
            createPackAwareMcpRegistry({
                coreTools: [{ name: 'core_a' }],
                packs: [{ slug: 'alpha', tools: [{ name: 'core_a' }] }],
            }),
        /repeats core tool/
    );
});

test('Pattern 1: registerPackAwareMcpHandlers enforces disabled-pack hints and emits notifications/tools/list_changed', async () => {
    const handlers = new Map();
    let listChangedCalls = 0;
    const mockServer = {
        setRequestHandler(schema, fn) {
            handlers.set(schema, fn);
        },
        async sendToolListChanged() {
            listChangedCalls += 1;
        },
    };

    const registry = createPackAwareMcpRegistry({
        coreTools: [{ name: 'run_script', description: 'Run a script' }],
        packs: [
            {
                slug: 'electrical',
                purpose: 'Electrical calculations',
                tools: [
                    {
                        name: 'calc_feeder',
                        inputSchema: { type: 'object', properties: { amps: { type: 'number' } }, required: ['amps'] },
                    },
                ],
            },
        ],
    });

    const handle = registerPackAwareMcpHandlers(mockServer, registry, async (name, args) =>
        okMcpResult(name, 'Ran tool', { args })
    );

    // Initially lists core + switcher only
    const initialList = await handle.listTools();
    assert.deepEqual(
        initialList.tools.map((t) => t.name),
        ['run_script', 'enable_tool_pack']
    );

    // Calling disabled pack tool fails with PACK_NOT_ENABLED and tells agent exact pack
    const blocked = await handle.callTool({ params: { name: 'calc_feeder', arguments: { amps: 200 } } });
    assert.equal(blocked.isError, true);
    const blockedBody = JSON.parse(blocked.content[0].text);
    assert.equal(blockedBody.error.code, 'PACK_NOT_ENABLED');
    assert.equal(blockedBody.error.details.pack, 'electrical');

    // Listing packs via control tool does not emit list_changed
    const listedPacks = await handle.callTool({ params: { name: 'enable_tool_pack', arguments: {} } });
    assert.equal(listedPacks.isError, undefined);
    assert.equal(listChangedCalls, 0);
    assert.ok(listedPacks.content[0].text.includes('electrical'));

    // Enabling electrical pack emits sendToolListChanged once
    const enabled = await handle.callTool({ params: { name: 'enable_tool_pack', arguments: { pack: 'electrical' } } });
    assert.equal(enabled.isError, undefined);
    assert.equal(listChangedCalls, 1);

    // Missing required arg is caught by validateToolArgs
    const badArgs = await handle.callTool({ params: { name: 'calc_feeder', arguments: {} } });
    assert.equal(badArgs.isError, true);
    assert.equal(JSON.parse(badArgs.content[0].text).error.code, 'INVALID_ARGUMENTS');

    // Active tool executes cleanly
    const okRes = await handle.callTool({ params: { name: 'calc_feeder', arguments: { amps: 200 } } });
    assert.equal(okRes.isError, undefined);
    assert.equal(JSON.parse(okRes.content[0].text).data.args.amps, 200);
});

// ---------------------------------------------------------------------------
// Pattern 2: Shrink-only import-layer & runtime cycle ratchet
// ---------------------------------------------------------------------------
test('Pattern 2: extractRuntimeImports skips comments and TS type-only imports while keeping runtime bindings', () => {
    const src = [
        '// import foo from "./commented.js";',
        '/* export * from "./block-commented.js"; */',
        'import type { Model } from "./types-only.js";',
        'export type { Result } from "./export-type-only.js";',
        'import { type Alpha, type Beta } from "./all-inline-types.js";',
        'import { type Gamma, realFn } from "./mixed-runtime.js";',
        'export * from "./reexport-all.js";',
        'import "./side-effect.js";',
        'const legacy = require("./legacy.cjs");',
        'const url = "http://example.com"; // trailing comment',
    ].join('\n');

    const imports = extractRuntimeImports(src, { language: 'ts' });
    assert.deepEqual(
        imports.map((i) => i.specifier),
        ['./mixed-runtime.js', './reexport-all.js', './side-effect.js', './legacy.cjs']
    );
    assert.equal(imports[0].line, 6);
    assert.equal(imports[2].kind, 'side-effect');
    assert.equal(imports[3].kind, 'require');

    const pySrc = [
        '# from ignored import nope',
        'from .core import engine',
        'import os, json as j',
    ].join('\n');
    const pyImports = extractRuntimeImports(pySrc, { language: 'python' });
    assert.deepEqual(
        pyImports.map((i) => i.specifier),
        ['.core', 'json', 'os']
    );
    assert.equal(pyImports[0].isRelative, true);
});

test('Pattern 2: findRuntimeCycleGroups & evaluateImportRatchet enforce shrink-only cycles and layer rules', () => {
    const graph = new Map([
        ['primitives/units.ts', []],
        ['kernel/core.ts', ['primitives/units.ts']],
        ['kernel/a.ts', ['kernel/b.ts']],
        ['kernel/b.ts', ['kernel/a.ts']],
        ['packs/elec.ts', ['kernel/core.ts']],
    ]);

    assert.deepEqual(findRuntimeCycleGroups(graph), [['kernel/a.ts', 'kernel/b.ts']]);

    const rules = [
        {
            id: 'primitives-no-kernel',
            why: 'primitives cannot import kernel',
            from: 'primitives/',
            to: 'kernel/',
        },
        {
            id: 'packs-no-relative-kernel',
            why: 'packs must import kernel via package export',
            from: 'packs/',
            to: 'kernel/',
            requireRelative: true,
        },
    ];

    const relativeEdges = new Set(['packs/elec.ts -> kernel/core.ts']);
    const baseline = {
        runtimeCycleGroups: [['kernel/a.ts', 'kernel/b.ts']],
        layerViolations: {
            'primitives-no-kernel': [],
            'packs-no-relative-kernel': ['packs/elec.ts -> kernel/core.ts'],
        },
    };

    // Baseline matches cleanly
    const clean = evaluateImportRatchet({ graph, relativeEdges, rules, baseline });
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.failures, []);
    assert.deepEqual(clean.stale, []);

    // Adding a new violation or growing the cycle fails
    const regressed = new Map(graph);
    regressed.set('primitives/units.ts', ['kernel/core.ts']);
    regressed.set('kernel/b.ts', ['kernel/c.ts']);
    regressed.set('kernel/c.ts', ['kernel/a.ts']);
    const failed = evaluateImportRatchet({ graph: regressed, relativeEdges, rules, baseline });
    assert.equal(failed.ok, false);
    assert.ok(failed.failures.some((f) => f.startsWith('New or grown runtime import cycle (3 files)')));
    assert.ok(failed.failures.some((f) => f.includes('primitives-no-kernel')));

    // Fixing debt emits stale notices (ratchet only goes down)
    const improved = new Map(graph);
    improved.set('kernel/b.ts', []);
    const report = evaluateImportRatchet({ graph: improved, relativeEdges: new Set(), rules, baseline });
    assert.equal(report.ok, true);
    assert.equal(report.stale.length, 2);

    // strictStale turns leftover baseline debt into failure
    const strict = evaluateImportRatchet({
        graph: improved,
        relativeEdges: new Set(),
        rules,
        baseline,
        strictStale: true,
    });
    assert.equal(strict.ok, false);
});

test('Pattern 2: scanDirectoryImportGraph resolves real files on disk and skips .d.ts and tests', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-ratchet-'));
    try {
        fs.mkdirSync(path.join(tmp, 'core'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'app'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'core/a.ts'), 'import type { B } from "./b.js";\nexport const a = 1;\n');
        fs.writeFileSync(path.join(tmp, 'core/b.ts'), 'import { a } from "./a.js";\nexport const b = a + 1;\n');
        fs.writeFileSync(path.join(tmp, 'core/types.d.ts'), 'import { a } from "./a.js";\n');
        fs.writeFileSync(path.join(tmp, 'app/main.ts'), 'import { b } from "../core/b.js";\nexport const m = b;\n');
        fs.writeFileSync(path.join(tmp, 'app/main.test.ts'), 'import { m } from "./main.js";\n');

        const scanned = scanDirectoryImportGraph({ rootDir: tmp, dirs: ['core', 'app'] });
        assert.deepEqual(scanned.files, ['app/main.ts', 'core/a.ts', 'core/b.ts']);
        assert.deepEqual(findRuntimeCycleGroups(scanned.graph), []);
        assert.deepEqual(scanned.graph.get('core/a.ts'), []);
        assert.deepEqual(scanned.graph.get('core/b.ts'), ['core/a.ts']);
        assert.ok(scanned.relativeEdges.has('app/main.ts -> core/b.ts'));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Pattern 3: Static script pre-flight linter with closest-name hints
// ---------------------------------------------------------------------------
test('Pattern 3: suggestClosestNames ranks substring, prefix, and Levenshtein typos', () => {
    const members = ['wall', 'walls', 'spaceInWalls', 'level', 'door', 'window', 'create_level', 'create_elements'];
    assert.deepEqual(suggestClosestNames('wals', members).slice(0, 2), ['wall', 'walls']);
    assert.ok(suggestClosestNames('rooms', ['room', 'roof', 'floor']).includes('room'));
    assert.ok(suggestClosestNames('create_levl', members).includes('create_level'));
});

test('Pattern 3: lintAgentScriptPreflight catches forbidden primitives, kit typos, shadowed locals, commands, and missing reads', () => {
    const script = [
        'import { defineScript, building, parts } from "@demo/script-kit";',
        'import fs from "node:fs";',
        'export default defineScript({',
        '  kind: "layuot",',
        '  run(ctx) {',
        '    // building.fakeInComment();',
        '    const msg = "never call eval() inside a string";',
        '    const localParts = [];',
        '    building.wals();',
        '    building.spaceInWalls({ x: 0, y: 0 });',
        '    const r = Math.random();',
        '    ctx.edit({ type: "create_levl" });',
        '    return [msg, localParts, r];',
        '  }',
        '});',
    ].join('\n');

    const res = lintAgentScriptPreflight(script, {
        allowedImports: ['@demo/script-kit'],
        requiredExportPattern: /^\s*export\s+default\s+defineScript\s*\(/,
        requiredImportFrom: '@demo/script-kit',
        requiredImportSymbol: 'defineScript',
        allowedKinds: ['layout', 'route', 'part'],
        kitModule: '@demo/script-kit',
        kitNamespaces: {
            building: ['wall', 'walls', 'spaceInWalls', 'level'],
            parts: ['define', 'box'],
        },
        validCommands: ['create_level', 'create_elements', 'move_elements'],
        reads: { kinds: [] },
        readRequirements: [
            {
                id: 'space-in-walls',
                callPattern: /\bbuilding\.spaceInWalls\s*\(/,
                requiresRead: (r) => Array.isArray(r.kinds) && r.kinds.includes('wall'),
                unlessPattern: /\bbuilding\.walls?\s*\(/,
                message: (line) => `Line ${line}: add "wall" to reads.kinds before calling building.spaceInWalls.`,
            },
        ],
    });

    assert.equal(res.ok, false);
    // Disallowed import `node:fs`
    assert.ok(res.errors.some((f) => f.rule === 'source' && f.message.includes('node:fs')));
    // `Math.random()` caught, while `"never call eval()"` string literal is NOT flagged
    assert.ok(res.errors.some((f) => f.rule === 'source' && f.message.includes('Math.random')));
    assert.equal(
        res.findings.some((f) => f.message.includes('eval()')),
        false
    );
    // Invalid kind `"layuot"` suggests `"layout"`
    assert.ok(res.errors.some((f) => f.rule === 'shape' && f.message.includes('Near: layout')));
    // Commented `building.fakeInComment` is NOT flagged
    assert.equal(
        res.findings.some((f) => f.message.includes('fakeInComment')),
        false
    );
    // `building.wals()` suggests `building.walls`
    const kitWarn = res.warnings.find((f) => f.rule === 'kit' && f.member === 'wals');
    assert.ok(kitWarn);
    assert.ok(kitWarn.suggestions.includes('building.walls'));
    // Unknown command `create_levl` suggests `create_level`
    const cmdWarn = res.warnings.find((f) => f.rule === 'command' && f.command === 'create_levl');
    assert.ok(cmdWarn);
    assert.ok(cmdWarn.suggestions.includes('create_level'));
    // Missing reads warning
    assert.ok(res.warnings.some((f) => f.rule === 'reads' && f.requirementId === 'space-in-walls'));

    // Local variable shadowing suppresses false kit warnings
    const shadowed = [
        'import { defineScript, parts } from "@demo/script-kit";',
        'export default defineScript({',
        '  kind: "layout",',
        '  run() {',
        '    const parts = { customHelper() {} };',
        '    parts.customHelper();',
        '  }',
        '});',
    ].join('\n');
    const cleanShadow = lintAgentScriptPreflight(shadowed, {
        allowedImports: ['@demo/script-kit'],
        allowedKinds: ['layout'],
        kitModule: '@demo/script-kit',
        kitNamespaces: { parts: ['define'] },
    });
    assert.equal(cleanShadow.ok, true);
    assert.equal(cleanShadow.warnings.length, 0);
});

// ---------------------------------------------------------------------------
// Pattern 4: Noisy-run-aware Median-of-N perf budget gate
// ---------------------------------------------------------------------------
test('Pattern 4: nearest-rank percentile, Median-of-N combinePerfRuns, and dual-threshold regression', () => {
    assert.equal(computeNearestRankPercentile([10, 20, 30, 40, 50], 0.5), 30);
    assert.equal(computeNearestRankPercentile([10, 20, 30, 40, 50], 0.95), 50);
    assert.equal(computeNearestRankPercentile([Number.NaN, Infinity], 0.5), null);

    // Median-of-N rejects a single outlier warm run
    const combinedWarm = combinePerfRuns([
        { p50: 10, p95: 12, n: 21 },
        { p50: 11, p95: 13, n: 21 },
        { p50: 90, p95: 99, n: 21 },
    ]);
    assert.deepEqual(combinedWarm, { p50: 11, p95: 13, n: 63 });

    // Cold single-sample runs take nearest-rank p95 across runs
    const combinedCold = combinePerfRuns([10, 11, 12, 13, 50].map((v) => ({ p50: v, p95: v, n: 1 })));
    assert.deepEqual(combinedCold, { p50: 12, p95: 50, n: 5 });

    const tol = PERF_BUDGET_DEFAULTS.tolerances.ms; // rel 25%/50%, absFloor 5
    assert.equal(evaluatePerfRegression({ p50: 4, p95: 8, n: 5 }, { p50: 2, p95: 4, n: 5 }, tol), 'OK');
    assert.equal(evaluatePerfRegression({ p50: 120, p95: 200, n: 5 }, { p50: 100, p95: 180, n: 5 }, tol), 'OK');
    assert.equal(evaluatePerfRegression({ p50: 130, p95: 190, n: 5 }, { p50: 100, p95: 180, n: 5 }, tol), 'REGRESSED');
    assert.equal(evaluatePerfRegression({ p50: 100, p95: 400, n: 5 }, { p50: 100, p95: 180, n: 5 }, tol), 'REGRESSED');
    assert.equal(evaluatePerfRegression({ p50: 60, p95: 150, n: 5 }, { p50: 100, p95: 180, n: 5 }, tol), 'IMPROVED');
    assert.equal(evaluatePerfRegression({ p50: 1, p95: 1, n: 5 }, null, tol), 'NO-BASELINE');
});

test('Pattern 4: detectNoisyPerfHost & evaluatePerfBudgetGate enforce hardware matching, relative mode, and stale known failures', () => {
    assert.ok(PERF_TIMING_UNITS.includes('ms'));
    assert.ok(PERF_STRUCTURAL_UNITS.includes('MB'));

    const quietHost = detectNoisyPerfHost(
        {
            cpu: 'Xeon E5-2680',
            cores: 16,
            memoryGB: 64,
            freeMemoryGB: 24,
            loadAvg1m: 2.0,
        },
        { runnerPrefix: '' }
    );
    assert.equal(quietHost.noisy, false);
    assert.equal(quietHost.hardwareClass, 'xeon-e5-2680-16c-64g');

    const noisyHost = detectNoisyPerfHost({
        cpu: 'Xeon E5-2680',
        cores: 8,
        memoryGB: 16,
        freeMemoryGB: 2.5,
        loadAvg1m: 7.5,
    });
    assert.equal(noisyHost.noisy, true);
    assert.equal(noisyHost.noisyReasons.length, 2);

    const budgets = {
        regression: { defaults: { ms: PERF_BUDGET_DEFAULTS.tolerances.ms, MB: PERF_BUDGET_DEFAULTS.tolerances.MB } },
        metrics: {
            'edit.warm': { unit: 'ms', p50: 50, p95: 100 },
            'heap.peak': { unit: 'MB', p50: 512, p95: 600 },
            'known.slow': { unit: 'ms', p50: 20, p95: 40 },
        },
        invariants: {
            'elements.rewritten': { label: 'Incremental edit bound', max: 5 },
        },
    };

    // Missing tolerance fails loudly
    assert.throws(
        () =>
            evaluatePerfBudgetGate({
                budgets: {
                    regression: { defaults: {} },
                    metrics: { probe: { unit: 'us', p50: 10, p95: 20 } },
                },
            }),
        /Missing regression tolerance.*probe \(unit us\)/
    );

    // Relative mode ignores timing budget failure, STILL blocks structural MB & invariants, and flags resolved known failure
    const relReport = evaluatePerfBudgetGate({
        budgets,
        mode: 'relative',
        host: quietHost,
        knownBudgetFailures: ['known.slow'],
        baseline: {
            hardwareClass: 'different-laptop-8c-16g',
            metrics: { 'edit.warm': { p50: 10, p95: 20, n: 5 } },
        },
        runs: {
            'edit.warm': [{ p50: 120, p95: 220, n: 10 }], // timing over budget -> non-blocking in relative mode
            'heap.peak': [{ p50: 700, p95: 720, n: 3 }], // MB over budget -> ALWAYS blocks
            'known.slow': [{ p50: 10, p95: 15, n: 5 }], // now passes -> staleKnownFailures
        },
        invariants: {
            'elements.rewritten': 9, // exceeds max 5 -> ALWAYS blocks
        },
    });

    assert.equal(relReport.ok, false);
    assert.match(relReport.baselineSkippedReason, /hardware-class-mismatch/);
    assert.equal(relReport.metrics['edit.warm'].verdict, 'FAIL');
    assert.equal(relReport.metrics['edit.warm'].blocking, false);
    assert.equal(relReport.metrics['edit.warm'].regression, 'NO-BASELINE');
    assert.equal(relReport.metrics['heap.peak'].blocking, true);
    assert.equal(relReport.invariants['elements.rewritten'].verdict, 'FAIL');
    assert.equal(relReport.staleKnownFailures.length, 1);

    // Absolute mode blocks timing breaches & hardware-matched regressions
    const absReport = evaluatePerfBudgetGate({
        budgets,
        mode: 'absolute',
        host: quietHost,
        baseline: {
            hardwareClass: quietHost.hardwareClass,
            metrics: { 'edit.warm': { p50: 20, p95: 35, n: 5 } },
        },
        runs: {
            'edit.warm': [{ p50: 40, p95: 60, n: 5 }], // passes 50/100 budget, but regressed +100% vs 20/35 baseline
            'heap.peak': [{ p50: 400, p95: 450, n: 3 }],
            'known.slow': [{ p50: 15, p95: 25, n: 5 }],
        },
        invariants: { 'elements.rewritten': 2 },
    });
    assert.equal(absReport.ok, false);
    assert.equal(absReport.metrics['edit.warm'].verdict, 'PASS');
    assert.equal(absReport.metrics['edit.warm'].regression, 'REGRESSED');
    assert.equal(absReport.metrics['edit.warm'].blocking, true);
});

// ---------------------------------------------------------------------------
// 5. Adversarial Carbon Audit Regressions (#1 - #25)
// ---------------------------------------------------------------------------
test('Carbon Audit Regressions (#1-#4, #16, #22): MCP prototype safety, reserved aliases, observer isolation, initialPacks budget & hints', async () => {
    // #2: Reserved alias rejected + Array rawPack rejected
    assert.throws(
        () => createPackAwareMcpRegistry({ coreTools: [], packs: [{ slug: 'admin', aliases: ['all'], tools: [{ name: 't1' }] }] }),
        /Reserved pack alias/
    );
    assert.throws(
        () => createPackAwareMcpRegistry({ coreTools: [], packs: [[]] }),
        /plain object/
    );

    // #16: initialPacks array counts against maxCoreTools
    assert.throws(
        () =>
            createPackAwareMcpRegistry({
                coreTools: [{ name: 'c1' }, { name: 'c2' }],
                packs: [{ slug: 'big', tools: [{ name: 'p1' }, { name: 'p2' }] }],
                initialPacks: ['big'],
                maxCoreTools: 4, // 2 core + 1 switcher + 2 initial = 5 > 4
            }),
        /Core tool budget exceeded/
    );

    // #3: Throwing sync & async onToolsChanged observer never corrupts state or crashes
    const reg = createPackAwareMcpRegistry({
        coreTools: [{ name: 'core_read' }],
        packs: [{ slug: 'electrical', tools: [{ name: 'size_feeder' }] }],
        onToolsChanged: () => Promise.reject(new Error('observer boom')),
    });
    const enabled = reg.enablePack('electrical');
    assert.equal(enabled.ok, true);
    assert.equal(reg.isToolActive('size_feeder'), true);

    // #1: Non-string pack & null-prototype object rejected cleanly with INVALID_ARGUMENTS
    const nonStr = reg.handleControlTool({ pack: Object.create(null) });
    assert.equal(nonStr.result.isError, true);
    assert.equal(JSON.parse(nonStr.result.content[0].text).error.code, 'INVALID_ARGUMENTS');
    const numPack = reg.handleControlTool({ pack: 123 });
    assert.equal(numPack.result.isError, true);

    // #1: Prototype-inherited pack property ignored (lists packs instead of enabling)
    const inherited = Object.create({ pack: 'electrical' });
    const listed = reg.handleControlTool(inherited);
    assert.equal(listed.result.isError, undefined);
    assert.ok(listed.result.content[0].text.includes('Available tool packs'));

    // #22: disablePack includes Near: and Available: hints
    const badDisable = reg.disablePack('electrcal');
    assert.equal(badDisable.ok, false);
    assert.match(badDisable.message, /Near: electrical/);
    assert.match(badDisable.message, /Available: electrical/);

    // #22: Padded tool name trimmed in registerPackAwareMcpHandlers
    const handlers = new Map();
    const handle = registerPackAwareMcpHandlers(
        { setRequestHandler: (s, f) => handlers.set(s, f) },
        reg,
        async (name) => okMcpResult(name, 'OK', { name })
    );
    const paddedRes = await handle.callTool({ params: { name: '  core_read  ', arguments: {} } });
    assert.equal(paddedRes.isError, undefined);
    assert.equal(JSON.parse(paddedRes.content[0].text).data.name, 'core_read');
});

test('Carbon Audit Regressions (#5-#7, #17, #21, #23): AST scanner, type require, symlink containment, cycle split & stateful regex', () => {
    // #5 & #6: String literals, regex literals, import type = require, unsemicoloned ASI
    const trickyTs = [
        'const doc = `import fake from "./phantom-template.js"; require("./phantom-req.js")`;',
        'const re = /foo"bar/*not-comment/;',
        'import type Foo = require("./type-only-req.cjs");',
        'export const msg = "from"',
        'import { realVal } from "./real-after-asi.js"',
        'export function f() {} export { g } from "./same-line.js";',
    ].join('\n');
    const imps = extractRuntimeImports(trickyTs, { language: 'ts' });
    assert.deepEqual(
        imps.map((i) => i.specifier),
        ['./real-after-asi.js', './same-line.js']
    );
    assert.equal(imps[0].line, 5);
    assert.equal(imps[1].line, 6);

    // #5 & #17: Python triple-quoted docstring with backticks & bare-dot `from . import foo, bar`
    const trickyPy = [
        '"""',
        'Docstring with `backtick` and "quote"',
        'import fake_from_docstring',
        '"""',
        'from . import alpha, beta as b',
        'from ..pkg import gamma',
    ].join('\n');
    const pyImps = extractRuntimeImports(trickyPy, { language: 'python' });
    assert.deepEqual(
        pyImps.map((i) => i.specifier),
        ['.alpha', '.beta', '..pkg']
    );

    // #17 & #21 & #23: Cycle split detection + stateful /g regex in compileNodeMatcher + sorted stale
    const splitGraph = new Map([
        ['a.ts', ['b.ts']],
        ['b.ts', ['a.ts']],
        ['c.ts', ['d.ts']],
        ['d.ts', ['c.ts']],
    ]);
    const splitReport = evaluateImportRatchet({
        graph: splitGraph,
        rules: [{ id: 'r', from: /^a\./g, to: /^b\./g }],
        baseline: {
            runtimeCycleGroups: [['a.ts', 'b.ts', 'c.ts', 'd.ts']],
            layerViolations: { r: ['z -> y', 'a.ts -> b.ts', 'm -> n'] },
        },
    });
    assert.equal(splitReport.ok, true);
    assert.ok(splitReport.stale.some((s) => s.includes('split into 2 smaller cycles')));
    // Stale layer entries sorted deterministically
    const layerStale = splitReport.stale.filter((s) => s.startsWith('r:'));
    assert.equal(layerStale.length, 2);
    assert.ok(layerStale[0].includes('"m -> n"') && layerStale[1].includes('"z -> y"'));

    // #7: Path traversal blocked in scanDirectoryImportGraph
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-escape-'));
    try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src/a.py'), 'from . import b\n');
        fs.writeFileSync(path.join(tmp, 'src/b.py'), 'x = 1\n');
        assert.throws(
            () => scanDirectoryImportGraph({ rootDir: path.join(tmp, 'src'), dirs: ['..'] }),
            /escapes rootDir/
        );
        // #21: JS scanDirectoryImportGraph infers python language for .py files
        const pyScan = scanDirectoryImportGraph({ rootDir: tmp, dirs: ['src'], extensions: ['.py'] });
        assert.deepEqual(pyScan.graph.get('src/a.py'), ['src/b.py']);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Carbon Audit Regressions (#8-#11, #18, #24): Script linter template ${...}, multiline/dynamic imports, regex literals & call-site shadow fix', () => {
    // #8, #9, #10: Template `${eval(...)}`, multiline import, dynamic import(), Function(), regex literal `/foo"bar/`
    const hostile = [
        'import {',
        '  readFileSync',
        '} from "node:fs";',
        'const r = /foo"bar/;',
        'const x = `${eval("1+1")}`;',
        'const fn = Function("return 1")();',
        'const dyn = import("node:child_process");',
        'const g = globalThis;',
    ].join('\n');
    const res = lintAgentScriptPreflight(hostile, { allowedImports: ['@demo/kit'] });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((f) => f.message.includes('node:fs')));
    assert.ok(res.errors.some((f) => f.message.includes('node:child_process')));
    assert.ok(res.errors.some((f) => f.message.includes('eval()')));
    assert.ok(res.errors.some((f) => f.message.includes('Function()')));
    assert.ok(res.errors.some((f) => f.message.includes('globalThis')));

    // #11 & #18: Call-site `log(building)` does NOT silence `building.typo()`, alias `building as b` works,
    // string `'emit({ type: "fake" })'` does NOT trigger false command warning, and block-commented export fails shape
    const subtle = [
        'import { building as b } from "@demo/kit";',
        '/* export default defineScript({ kind: "layout" }) */',
        'const note = \'kind: "bad" emit({ type: "phantom_cmd" })\';',
        'function run(log) {',
        '  log(b);',
        '  b.wals();',
        '  b.constructor();',
        '}',
    ].join('\n');
    const subRes = lintAgentScriptPreflight(subtle, {
        allowedImports: ['@demo/kit'],
        requiredExportPattern: /export\s+default\s+defineScript/g, // #18 stateful /g regex
        kitModule: '@demo/kit',
        kitNamespaces: { building: ['wall', 'walls'] },
        validCommands: ['create_level'],
        checkDefaultForbidden: false,
    });
    assert.ok(subRes.errors.some((f) => f.rule === 'shape' && f.message.includes('missing a default export')));
    assert.ok(subRes.warnings.some((f) => f.rule === 'kit' && f.member === 'wals' && f.suggestions.includes('building.walls')));
    assert.ok(subRes.warnings.some((f) => f.rule === 'kit' && f.member === 'constructor')); // Object.hasOwn(Array.prototype) does NOT skip constructor
    assert.equal(subRes.warnings.some((f) => f.rule === 'command'), false);

    // #24: Deterministic ASCII sort in suggestClosestNames (`'B' < 'a'`)
    assert.deepEqual(suggestClosestNames('x', ['a_x', 'B_x']), ['B_x', 'a_x']);
});

test('Carbon Audit Regressions (#12-#15, #19, #20, #25): Perf gate relative regression, proto safety, NaN/Inf validation, pending & rounding', () => {
    // #13: Prototype key `unit: "toString"` fails loudly instead of reading Object.prototype.toString
    assert.throws(
        () =>
            evaluatePerfBudgetGate({
                budgets: { metrics: { bad: { unit: 'toString', p50: 1, p95: 2 } } },
            }),
        /Missing regression tolerance/
    );

    // #14: NaN/Infinity rejected in evaluatePerfRegression & budgetFactor
    assert.throws(
        () => evaluatePerfRegression({ p50: 10, p95: Number.NaN }, { p50: 5, p95: 10 }, PERF_BUDGET_DEFAULTS.tolerances.ms),
        /finite numeric/
    );
    assert.throws(
        () => evaluatePerfBudgetGate({ budgets: { metrics: { m: { unit: 'ms', p50: 1, p95: 2 } } }, budgetFactor: Infinity, useDefaultTolerances: true }),
        /budgetFactor/
    );

    // #20: combinePerfRuns rejects fractional n and p95 < p50; summarizePerfSamples avoids -0
    assert.equal(combinePerfRuns([{ p50: 10, p95: 5, n: 5 }]), null);
    assert.equal(combinePerfRuns([{ p50: 10, p95: 12, n: 1.5 }]), null);
    assert.equal(Object.is(summarizePerfSamples([-0]).p50, 0), true);

    // #12 & #19: In relative mode, hardware-matched timing regression STILL blocks (unless pending);
    // unknown knownBudgetFailures ID is flagged stale; dual snake_case keys accepted
    const host = detectNoisyPerfHost({ cpu: 'Xeon', cores: 8, memory_gb: 32, free_memory_gb: 16, load_avg_1m: 1 });
    const report = evaluatePerfBudgetGate({
        budgets: {
            regression: { defaults: { ms: { rel: { p50: 0.25, p95: 0.5 }, abs_floor: 5 } } },
            metrics: {
                'timing.regressed': { unit: 'ms', p50: 100, p95: 200 },
                'timing.pending': { unit: 'ms', p50: 10, p95: 20, status: 'pending' },
                'known.still_regressed': { unit: 'ms', p50: 100, p95: 200 },
            },
        },
        mode: 'relative',
        host,
        knownBudgetFailures: ['known.still_regressed', 'deleted.metric'],
        baseline: {
            hardware_class: host.hardwareClass,
            metrics: {
                'timing.regressed': { p50: 20, p95: 30, n: 5 },
                'timing.pending': { p50: 10, p95: 15, n: 5 },
                'known.still_regressed': { p50: 20, p95: 30, n: 5 },
            },
        },
        runs: {
            'timing.regressed': [40, 42, 45, 48, 50], // passes budget, regressed vs same-hw baseline -> BLOCKS in relative mode
            'timing.pending': [40, 45, 50], // pending -> NEVER blocks
            'known.still_regressed': [45, 46, 47], // passes budget, STILL regressed -> NOT stale!
        },
    });
    assert.equal(report.ok, false);
    assert.equal(report.metrics['timing.regressed'].blocking, true);
    assert.equal(report.metrics['timing.pending'].blocking, false);
    assert.ok(report.staleKnownFailures.some((s) => s.includes('deleted.metric')));
    assert.equal(report.staleKnownFailures.some((s) => s.includes('known.still_regressed')), false);
});

test('Phase 4 Re-Audit Regressions (#26-#30): sci-notation rounding, dynamic/computed import, bracket/indirect eval, default+named import & PEP 701 f-strings', () => {
    // #26: roundDigits handles scientific-notation floats (< 1e-6) without NaN
    const tiny = summarizePerfSamples([1e-7, 2e-7, 5e-7]);
    assert.deepEqual(tiny, { p50: 0, p95: 0, n: 3 });
    assert.equal(summarizePerfSamples([1.005]).p50, 1.01);

    // #27 & #28: Non-literal/2nd-arg dynamic import(), bracket ['constructor'], indirect (0, eval), destructured constructor
    const evasions = [
        'const mod = "node:fs";',
        'const a = import(`node:child_process`);',
        'const b = import("node:fs", { with: { type: "json" } });',
        'const c = import(mod);',
        'const d = require("child_" + "process");',
        'const e = (() => {})["constructor"]("return 1")();',
        'const f = (0, eval)("1+1");',
        'const { constructor: F } = () => {};',
    ].join('\n');
    const evRes = lintAgentScriptPreflight(evasions, { allowedImports: ['@demo/kit'] });
    assert.equal(evRes.ok, false);
    assert.ok(evRes.errors.some((f) => f.message.includes('non-literal specifier')));
    assert.ok(evRes.errors.some((f) => f.message.includes('node:fs')));
    assert.ok(evRes.errors.some((f) => f.message.includes("['constructor']")));
    assert.ok(evRes.errors.some((f) => f.message.includes('eval()')));
    assert.ok(evRes.errors.some((f) => f.message.includes('.constructor')));

    // #29: Default + named import + helper `{ kind: "wall" }` before `export default`
    const mixedImport = [
        'import kitDefault, { defineScript, building } from "@demo/kit";',
        'const wallFilter = { kind: "wall" };',
        'export default defineScript({',
        '  kind: "layout",',
        '  run() { building.wals(); return [kitDefault, wallFilter]; }',
        '});',
    ].join('\n');
    const mixRes = lintAgentScriptPreflight(mixedImport, {
        allowedImports: ['@demo/kit'],
        requiredImportFrom: '@demo/kit',
        requiredImportSymbol: 'defineScript',
        allowedKinds: ['layout', 'route'],
        kitModule: '@demo/kit',
        kitNamespaces: { building: ['wall', 'walls'] },
    });
    assert.equal(mixRes.ok, true);
    assert.ok(mixRes.warnings.some((f) => f.rule === 'kit' && f.member === 'wals'));

    // #30: Python 3.12+ PEP 701 multiline single-quoted f-string does not swallow subsequent import
    const pep701 = "x = f'{\n1 + 1\n}'; import cycle_target\n";
    assert.deepEqual(
        extractRuntimeImports(pep701, { language: 'python' }).map((i) => i.specifier),
        ['cycle_target']
    );
});

// ---------------------------------------------------------------------------
// 6. TypeScript .d.ts strict compilation check (INV-LEGO-11)
// ---------------------------------------------------------------------------
test('Strict TypeScript consumer compiles cleanly against harvested MutinyBIM .d.ts declarations', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-mutiny-tsc-'));
    const consumerFile = path.join(tmpDir, 'consumer.ts');
    const typesIndex = path.join(__dirname, 'types', 'index.js');
    try {
        fs.writeFileSync(
            consumerFile,
            [
                `import {`,
                `  DEFAULT_CORE_TOOL_BUDGET,`,
                `  createPackAwareMcpRegistry,`,
                `  registerPackAwareMcpHandlers,`,
                `  extractRuntimeImports,`,
                `  findRuntimeCycleGroups,`,
                `  evaluateLayerRules,`,
                `  evaluateImportRatchet,`,
                `  scanDirectoryImportGraph,`,
                `  suggestClosestNames,`,
                `  lintAgentScriptPreflight,`,
                `  PERF_BUDGET_DEFAULTS,`,
                `  computeNearestRankPercentile,`,
                `  summarizePerfSamples,`,
                `  combinePerfRuns,`,
                `  detectNoisyPerfHost,`,
                `  evaluatePerfRegression,`,
                `  evaluatePerfBudgetGate,`,
                `} from ${JSON.stringify(typesIndex)};`,
                ``,
                `const reg = createPackAwareMcpRegistry({`,
                `  coreTools: [{ name: 'run_script' }],`,
                `  packs: [{ slug: 'elec', tools: [{ name: 'size_feeder' }] }],`,
                `  maxCoreTools: DEFAULT_CORE_TOOL_BUDGET,`,
                `});`,
                `const budget = reg.assertCoreToolBudget();`,
                `const imps = extractRuntimeImports('import { x } from "./y.js";');`,
                `const cycles = findRuntimeCycleGroups(new Map([['a', ['b']], ['b', ['a']]]));`,
                `const layers = evaluateLayerRules({ a: ['b'] }, [{ id: 'r1', from: 'a', to: 'b' }]);`,
                `const ratchet = evaluateImportRatchet({ graph: { a: ['b'] }, rules: [] });`,
                `const near = suggestClosestNames('wals', ['walls', 'wall']);`,
                `const lint = lintAgentScriptPreflight('export default 1;', { allowedImports: [] });`,
                `const p50 = computeNearestRankPercentile([1, 2, 3], 0.5);`,
                `const sum = summarizePerfSamples([1, 2, 3]);`,
                `const comb = combinePerfRuns([{ p50: 1, p95: 2, n: 5 }]);`,
                `const host = detectNoisyPerfHost({ cores: 8, freeMemoryGB: 16, loadAvg1m: 1 });`,
                `const regVerdict = evaluatePerfRegression({ p50: 10, p95: 20, n: 5 }, null, PERF_BUDGET_DEFAULTS.tolerances.ms);`,
                `const gate = evaluatePerfBudgetGate({`,
                `  budgets: { metrics: { m1: { unit: 'ms', p50: 10, p95: 20 } } },`,
                `  useDefaultTolerances: true,`,
                `});`,
                `void [budget, imps, cycles, layers, ratchet, near, lint, p50, sum, comb, host, regVerdict, gate, registerPackAwareMcpHandlers, scanDirectoryImportGraph];`,
            ].join('\n'),
            'utf8'
        );
        const tscBin = path.join(__dirname, 'node_modules', '.bin', 'tsc');
        execFileSync(
            tscBin,
            ['--noEmit', '--strict', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', consumerFile],
            { cwd: __dirname, stdio: 'pipe' }
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('verifyToolkitImportRatchet and krusch-lego ratchet CLI enforce zero-cycle and layer boundaries', async () => {
    const { verifyToolkitImportRatchet } = await import('./scripts/verify-import-ratchet.js');
    const { runCli } = await import('./bin/krusch-lego.js');

    // Live toolkit ratchet passes cleanly
    const toolkitRes = verifyToolkitImportRatchet();
    assert.equal(toolkitRes.ok, true);
    assert.equal(toolkitRes.data.cycleCount, 0);
    assert.ok(toolkitRes.data.filesScanned >= 50);

    // Temp repo with acyclic files passes; adding a cycle fails exitCode=1
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lego-ratchet-cli-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'a.js'), 'import { b } from "./b.js"; export const a = b + 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'b.js'), 'export const b = 41;\n', 'utf8');

        const passOut = await runCli(['ratchet', tmpDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(passOut.exitCode, 0);
        assert.equal(passOut.payload.ok, true);
        assert.equal(passOut.payload.data.cycleCount, 0);

        fs.writeFileSync(path.join(tmpDir, 'b.js'), 'import { a } from "./a.js"; export const b = a;\n', 'utf8');
        const failOut = await runCli(['ratchet', tmpDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(failOut.exitCode, 1);
        assert.equal(failOut.payload.ok, false);
        assert.equal(failOut.payload.error.code, 'IMPORT_RATCHET_FAILED');
        assert.equal(failOut.payload.error.details.cycleCount, 1);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
