import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

import {
    extractRepoAstGraph,
    analyzeBrickBlastRadius,
    verifyTwoHopBlastRadius
} from './brick-exchange/blast-radius.js';
import { createBrickExchangeServer } from './brick-exchange/hub-and-mcp.js';
import {
    createBrickExchangeStore,
    adoptBrickIntoRepo,
    auditRepoBrickLocks
} from './brick-exchange/store-and-matcher.js';
import {
    sealBrick,
    verifyBrickBundle,
    canReceiveBrick
} from './brick-exchange.js';
import {
    generateBrickSigningKeyPair
} from './brick-exchange/seal-and-policy.js';
import { runBrickVerificationGates } from './brick-exchange/sandbox.js';
import {
    compileBrickOntologyGraph,
    traverseBrickOntology,
    synthesizeBrickBinding
} from './brick-exchange/ontology.js';
import { scaffoldProject } from './scaffold.js';
import { verifyToolkitImportRatchet } from './scripts/verify-import-ratchet.js';
import { scanTextForLeaks } from './scripts/verify-zero-leaks.js';
import { extractRuntimeImports, findRuntimeCycleGroups, scanDirectoryImportGraph, evaluateImportRatchet } from './ast.js';
import { runCli } from './bin/krusch-lego.js';
import { extractDiffTouchedFiles, parseDiffOldHunks, evaluateCoChangeRules } from './git-alignment.js';
import { getArchetype, getLegoBrick, scoreLegoBrickCoverage } from './catalog.js';
import { scoutHomelabLegoCandidates } from './lego-scout.js';
import { auditPolyglotSource } from './polyglot-audit.js';

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-lens4-4a-'));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-lens4-4a-'));
    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const SIMPLE_BP = {
    id: 'calc-double',
    name: 'Calc Double',
    summary: 'Doubles a numeric value',
    exportName: 'double',
    inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
    outputSchema: { type: 'object', properties: { doubled: { type: 'number' } }, required: ['doubled'] }
};

const SIMPLE_SRC = `export function double(input) { return { doubled: input.value * 2 }; }\n`;

async function makeSignedBundle(overrides = {}) {
    const kp = generateBrickSigningKeyPair().data;
    const sealed = await sealBrick({
        blueprint: overrides.blueprint || SIMPLE_BP,
        source: overrides.source || SIMPLE_SRC,
        authorId: overrides.authorId || 'alice',
        orgId: overrides.orgId || 'org-alpha',
        privateKeyPem: kp.privateKeyPem,
        positiveChecks: overrides.positiveChecks || [
            { name: 'basic', input: { value: 3 }, expectedOutput: { doubled: 6 } }
        ],
        faultChecks: overrides.faultChecks || [
            { name: 'zero', input: { value: 0 }, expectedOutput: { doubled: 0 } }
        ],
        ...(overrides.ontology ? { ontology: overrides.ontology } : {})
    });
    assert.equal(sealed.ok, true, sealed.error?.message || 'sealBrick should succeed');
    return { bundle: sealed.data.bundle, kp };
}

// 1. blast-radius.js
test('blast-radius: symlink directory cycle does not stack-overflow', () => {
    withTempDir((dir) => {
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'sub', 'a.js'), 'export const a = 1;\n');
        fs.symlinkSync(dir, path.join(dir, 'sub', 'loop'));
        const graph = extractRepoAstGraph(dir);
        assert.deepEqual(graph.files, ['sub/a.js']);
    });
});

test('blast-radius: side-effect import does not bleed default import into next statement', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'boot.js'), 'export const booted = true;\n');
        fs.writeFileSync(path.join(dir, 'util.js'), 'export const x = 1;\n');
        fs.writeFileSync(
            path.join(dir, 'app.js'),
            "import './boot.js';\nimport { x } from './util.js';\nconsole.log(x);\n"
        );
        const graph = extractRepoAstGraph(dir);
        const utilEdge = graph.edges.find((e) => e.from === 'app.js' && e.to === 'util.js');
        assert.ok(utilEdge);
        assert.deepEqual(utilEdge.importedNames, ['x']);
    });
});

test('blast-radius: Gate C resolves transitive export * from barrels', async () => {
    await withTempDirAsync(async (dir) => {
        fs.writeFileSync(path.join(dir, 'base.js'), 'export const foo = 1;\nexport const bar = 2;\n');
        fs.writeFileSync(path.join(dir, 'barrel.js'), "export * from './base.js';\n");
        fs.writeFileSync(path.join(dir, 'consumer.js'), "import { foo } from './barrel.js';\nexport const z = foo;\n");

        // Comment edit in barrel must NOT produce false-positive BROKEN_AST_EXPORT
        const commentEdit = await verifyTwoHopBlastRadius({
            repoDir: dir,
            candidateEdits: { 'barrel.js': "// comment\nexport * from './base.js';\n" }
        });
        assert.equal(commentEdit.ok, true);

        // Deleting foo from base.js MUST fail Gate C for consumer.js -> barrel.js
        const deleteEdit = await verifyTwoHopBlastRadius({
            repoDir: dir,
            candidateEdits: { 'base.js': 'export const bar = 2;\n' }
        });
        assert.equal(deleteEdit.ok, false);
        assert.equal(deleteEdit.error.code, 'BROKEN_AST_EXPORT');
        assert.equal(deleteEdit.error.data?.brokenExports?.[0]?.missingSymbol ?? deleteEdit.error.details?.brokenExports?.[0]?.missingSymbol, 'foo');
    });
});

test('blast-radius: complete hop-1 set collected before hop-2 and impactedProtectedFiles deduplicated', () => {
    withTempDir((dir) => {
        // h0 = a.js; hop1 = b.js and c.js; c.js also imports b.js so naïve traversal puts c.js in both hops
        fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
        fs.writeFileSync(path.join(dir, 'b.js'), "import { a } from './a.js';\nexport const b = a + 1;\n");
        fs.writeFileSync(path.join(dir, 'c.js'), "import { a } from './a.js';\nimport { b } from './b.js';\nexport const c = a + b;\n");
        const res = analyzeBrickBlastRadius({
            repoDir: dir,
            changedFiles: ['a.js'],
            protectedFiles: ['c.js']
        });
        assert.equal(res.ok, true);
        assert.deepEqual(res.data.hop1Dependents, ['b.js', 'c.js']);
        assert.deepEqual(res.data.hop2Dependents, []);
        assert.deepEqual(res.data.impactedProtectedFiles, ['c.js']);
    });
});

test('blast-radius: Gate D fails when invariant script exits non-zero without marker', async () => {
    await withTempDirAsync(async (dir) => {
        fs.writeFileSync(path.join(dir, 'mod.js'), 'export const v = 1;\n');
        const res = await verifyTwoHopBlastRadius({
            repoDir: dir,
            candidateEdits: { 'mod.js': 'export const v = 2;\n' },
            invariantScript: 'process.exit(3);'
        });
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'TWO_HOP_INVARIANT_BROKEN');
    });
});

// 2. hub-and-mcp.js
test('hub-and-mcp: rejects invariantEntryFile over HTTP when allowHttpInvariantScripts !== true', async () => {
    await withTempDirAsync(async (dir) => {
        const store = createBrickExchangeStore({ dbPath: ':memory:' });
        const hub = createBrickExchangeServer({
            store,
            allowedWorkspaceRoot: dir
        });
        await hub.listen(0);
        try {
            const addr = hub.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            const resp = await fetch(`http://127.0.0.1:${port}/api/blast-radius`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    repoDir: dir,
                    candidateEdits: { 'a.js': 'export const x = 1;\n' },
                    invariantEntryFile: 'check.js'
                })
            });
            assert.equal(resp.status, 403);
            const json = await resp.json();
            assert.equal(json.error?.code, 'HTTP_INVARIANT_SCRIPT_FORBIDDEN');
        } finally {
            await hub.close();
            store.close();
        }
    });
});

// 3. store-and-matcher.js & seal-and-policy.js
test('store-and-matcher: adoptBrickIntoRepo rejects dangling symlink and corrupt lockfile before writing', async () => {
    await withTempDirAsync(async (dir) => {
        const { bundle } = await makeSignedBundle();

        // Corrupt lockfile must abort BEFORE writing bricks/calc-double/index.js
        const repoCorrupt = path.join(dir, 'repo-corrupt');
        fs.mkdirSync(repoCorrupt, { recursive: true });
        fs.writeFileSync(path.join(repoCorrupt, '.brick-lock.json'), '{"bricks": "not-an-object"}\n');
        const corruptRes = await adoptBrickIntoRepo({ bundle, targetRepoDir: repoCorrupt });
        assert.equal(corruptRes.ok, false);
        assert.equal(corruptRes.error.code, 'BRICK_LOCKFILE_CORRUPT');
        assert.equal(fs.existsSync(path.join(repoCorrupt, 'bricks', bundle.brickId, 'index.js')), false);

        // Dangling symlink target must be rejected with BRICK_PATH_ESCAPE
        const repoSym = path.join(dir, 'repo-sym');
        const brickSub = path.join(repoSym, 'bricks', bundle.brickId);
        fs.mkdirSync(brickSub, { recursive: true });
        fs.symlinkSync(path.join(dir, 'nonexistent-outside.js'), path.join(brickSub, 'index.js'));
        const symRes = await adoptBrickIntoRepo({ bundle, targetRepoDir: repoSym });
        assert.equal(symRes.ok, false);
        assert.equal(symRes.error.code, 'BRICK_PATH_ESCAPE');
    });
});

test('store-and-matcher: auditRepoBrickLocks catches missing and dangling bundle.seal.json', async () => {
    await withTempDirAsync(async (dir) => {
        const { bundle } = await makeSignedBundle();
        const adopt = await adoptBrickIntoRepo({ bundle, targetRepoDir: dir });
        assert.equal(adopt.ok, true);

        const sealPath = path.join(dir, 'bricks', bundle.brickId, 'bundle.seal.json');
        fs.unlinkSync(sealPath);
        const missingRes = auditRepoBrickLocks(dir);
        assert.equal(missingRes.data.clean, false);
        assert.ok(missingRes.data.findings.some((f) => f.ruleId === 'BRICK_SEAL_MISSING'));

        fs.symlinkSync(path.join(dir, 'dangling-target.json'), sealPath);
        const dangleRes = auditRepoBrickLocks(dir);
        assert.equal(dangleRes.data.clean, false);
        assert.ok(dangleRes.data.findings.some((f) => f.ruleId === 'BRICK_PATH_ESCAPE'));
    });
});

test('seal-and-policy & store-and-matcher: rejects reserved brickIds and supports numeric epoch expiresAt', async () => {
    const kp = generateBrickSigningKeyPair().data;
    const reservedRes = await sealBrick({
        blueprint: { ...SIMPLE_BP, id: 'constructor' },
        source: SIMPLE_SRC,
        authorId: 'alice',
        orgId: 'org-alpha',
        privateKeyPem: kp.privateKeyPem,
        positiveChecks: [{ name: 'ok', input: { value: 2 }, expectedOutput: { doubled: 4 } }],
        faultChecks: [{ name: 'z', input: { value: 0 }, expectedOutput: { doubled: 0 } }]
    });
    assert.equal(reservedRes.ok, false);

    // Numeric epoch-ms expiresAt in canReceiveBrick
    const { bundle } = await makeSignedBundle();
    const futureEpoch = Date.now() + 3_600_000;
    const grant = {
        id: 'g1',
        brickId: bundle.brickId,
        sourceHash: bundle.lineage.sourceHash,
        sourceOrgId: 'org-alpha',
        issuerId: 'alice',
        scope: 'federated',
        reshare: false,
        revoked: false,
        recipients: ['bob'],
        expiresAt: futureEpoch
    };
    const recv = canReceiveBrick({
        bundle,
        sourceOrg: { id: 'org-alpha', peers: ['org-beta'], publishers: ['alice'], exporters: ['alice'] },
        recipientOrg: { id: 'org-beta', peers: ['org-alpha'] },
        recipient: { id: 'bob', orgId: 'org-beta', receiveMode: 'federated' },
        issuer: { id: 'alice', orgId: 'org-alpha', publisher: true, exporter: true },
        grant
    });
    assert.equal(recv.ok, true, recv.error?.message || '');

    // verifyBrickBundle rejects manually constructed reserved brickId
    const badBundle = { ...bundle, brickId: 'constructor' };
    assert.equal(verifyBrickBundle(badBundle).ok, false);
});

// 4. sandbox.js
test('sandbox: expectThrow fault challenge fails on serialization error instead of false-passing', async () => {
    const circularSrc = `
export function run(input) {
    if (input.circular) {
        const a = {};
        a.self = a;
        return a;
    }
    return { ok: true };
}
`;
    const res = await runBrickVerificationGates({
        blueprint: {
            id: 'circ-test',
            name: 'Circular Test',
            exportName: 'run',
            inputSchema: { type: 'object', properties: { circular: { type: 'boolean' } } },
            outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
        },
        source: circularSrc,
        positiveChecks: [{ name: 'normal', input: { circular: false }, expectedOutput: { ok: true } }],
        faultChecks: [{ name: 'unserializable', input: { circular: true }, expectThrow: true }]
    });
    assert.equal(res.ok, false);
    const faultCheck = res.data?.checks?.find((c) => c.name === 'unserializable') ?? res.error?.details?.checks?.find((c) => c.name === 'unserializable');
    assert.equal(faultCheck?.passed, false);
});

// 5. ontology.js
test('ontology: node-esm adapter imports ./index.ts for ts brick, deduplicates nodes, picks earliest retirement deterministically, uses createdDate as validFrom', async () => {
    const { bundle: tsBundle } = await makeSignedBundle({
        blueprint: { ...SIMPLE_BP, language: 'ts' },
        source: 'export function double(input: { value: number }) { return { doubled: input.value * 2 }; }\n'
    });
    const synth = await synthesizeBrickBinding({
        bundle: tsBundle,
        targetStack: 'node-esm',
        fieldMap: { value: 'value' }
    });
    assert.equal(synth.ok, true);
    assert.ok(synth.data.adapterSource.includes('import("./index.ts")'));

    const v1Hash = '1'.repeat(64);
    const v2Hash = '2'.repeat(64);
    const v3Hash = '3'.repeat(64);
    const mkEntry = (brickId, sourceHash, extra = {}) => ({
        brickId,
        sourceHash,
        orgId: 'org-a',
        source: `export const id = '${sourceHash.slice(0, 6)}';\n`,
        lineage: { sourceHash },
        createdAt: extra.createdAt || '2026-01-10T00:00:00Z',
        ontology: {
            stacks: ['node-esm'],
            ...(extra.ontology || {})
        }
    });

    const v1 = mkEntry('sample', v1Hash, { createdAt: '2026-01-01T00:00:00Z' });
    const v2 = mkEntry('sample', v2Hash, {
        createdAt: '2026-03-01T00:00:00Z',
        ontology: { validFrom: '2026-03-01', supersedes: [v1Hash] }
    });
    const v3 = mkEntry('sample', v3Hash, {
        createdAt: '2026-02-01T00:00:00Z',
        ontology: { validFrom: '2026-02-01', supersedes: [v1Hash] }
    });

    // Deduplication + order-independent earliest supersession retirement date
    const gA = compileBrickOntologyGraph({ bricks: [v1, v1, v2, v3] });
    const gB = compileBrickOntologyGraph({ bricks: [v1, v3, v2] });
    assert.equal(gA.ok, true);
    assert.equal(gB.ok, true);
    assert.equal(gA.data.stats.brickCount, 3);
    const v1A = gA.data.nodes.find((n) => n.sourceHash === v1Hash);
    const v1B = gB.data.nodes.find((n) => n.sourceHash === v1Hash);
    assert.equal(v1A.retiredAt, '2026-02-01');
    assert.equal(v1B.retiredAt, '2026-02-01');

    // asOf uses createdDate when explicit validFrom is absent
    const gHist = compileBrickOntologyGraph({
        bricks: [mkEntry('future-brick', '4'.repeat(64), { createdAt: '2026-06-01T00:00:00Z' })]
    });
    const before = traverseBrickOntology(gHist, { asOf: '2026-05-01' });
    assert.equal(before.ok, true, before.error?.message || '');
    assert.equal(before.data.activeBrickCount, 0);
});

// 6. scaffold.js
test('scaffold: rejects symlinked subdirectory escaping target directory', async () => {
    await withTempDirAsync(async (dir) => {
        const target = path.join(dir, 'target');
        const outside = path.join(dir, 'outside');
        fs.mkdirSync(target, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        fs.symlinkSync(outside, path.join(target, 'src'));
        await assert.rejects(
            () => scaffoldProject(target, { archetype: 'node-api-sqlite', quiet: true, force: true }),
            /escapes target directory via symlink/
        );
    });
});

// 7. verify-import-ratchet.js & ast.js
test('ast & verify-import-ratchet: compact ESM, type-as-alias, Python multi-alias, external specifiers, missing root/dirs, and error envelope', () => {
    const jsImports = extractRuntimeImports('import{x}from "./x.js";\nexport*from "./y.js";\nimport { type as alias } from "./t.js";', { language: 'ts' });
    assert.deepEqual(jsImports.map((i) => i.specifier).sort(), ['./t.js', './x.js', './y.js']);

    const pyImports = extractRuntimeImports('import os as operating_system, json as j, sys', { language: 'python' });
    assert.deepEqual(pyImports.map((i) => i.specifier), ['json', 'os', 'sys']);

    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'edge.js'), "import fs from 'node:fs';\nexport const read = () => fs;\n");
        const scanned = scanDirectoryImportGraph({ rootDir: dir });
        assert.ok(scanned.graph.get('edge.js').includes('node:fs'));

        const ratchetRes = verifyToolkitImportRatchet({ rootDir: dir });
        assert.equal(ratchetRes.ok, false);
        assert.equal(ratchetRes.error.code, 'IMPORT_RATCHET_FAILED');
        assert.equal(ratchetRes.tool, 'verify_import_ratchet');
        assert.ok(Array.isArray(ratchetRes.error.details.failures));
        assert.ok(ratchetRes.error.details.failures.some((f) => f.includes('edge-zero-node')));

        assert.throws(() => scanDirectoryImportGraph({ rootDir: path.join(dir, 'missing') }));
        assert.throws(() => scanDirectoryImportGraph({ rootDir: dir, dirs: ['nope'] }));
        assert.throws(() => scanDirectoryImportGraph({ rootDir: dir, dirs: [] }));

        const missingRootRatchet = verifyToolkitImportRatchet({ rootDir: path.join(dir, 'missing') });
        assert.equal(missingRootRatchet.ok, false);
        assert.equal(missingRootRatchet.error.code, 'INVALID_ROOT_DIR');
    });
});

// 8. verify-zero-leaks.js
test('verify-zero-leaks: catches file:./../other and allows file:..extras in strictRelease manifest', () => {
    const bad = scanTextForLeaks('{"dependencies":{"x":"file:./../other"}}', 'package.json', { strictRelease: true });
    assert.ok(bad.some((f) => f.rule === 'PARENT_FILE_DEPENDENCY'));

    const ok = scanTextForLeaks('{"dependencies":{"x":"file:..extras"}}', 'package.json', { strictRelease: true });
    assert.equal(ok.some((f) => f.rule === 'PARENT_FILE_DEPENDENCY'), false);
});

// 9. bin/krusch-lego.js
test('krusch-lego CLI: keygen refuses overwrite without --force, adopt --binding ENOENT, empty = flags, ontology inspect unknown, ratchet default rules', async () => {
    await withTempDirAsync(async (dir) => {
        // Empty flag assignments rejected
        const emptyRuntime = await runCli(['list', '--runtime=', '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(emptyRuntime.exitCode, 1);
        const emptySample = await runCli(['try', 'x.json', '--sample=', '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(emptySample.exitCode, 1);

        // keygen refuses overwrite without --force
        const keyDir = path.join(dir, 'keys');
        const k1 = await runCli(['keygen', '--out', keyDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(k1.exitCode, 0);
        const k2 = await runCli(['keygen', '--out', keyDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(k2.exitCode, 1);
        assert.equal(k2.payload.error.code, 'KEY_FILE_EXISTS');
        const k3 = await runCli(['keygen', '--out', keyDir, '--force', '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(k3.exitCode, 0);

        // adopt --binding missing fails with ENOENT
        const { bundle } = await makeSignedBundle();
        const bundlePath = path.join(dir, 'b.json');
        fs.writeFileSync(bundlePath, JSON.stringify(bundle));
        const adoptMissing = await runCli(['adopt', bundlePath, dir, '--binding', path.join(dir, 'nope.js'), '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(adoptMissing.exitCode, 1);
        assert.equal(adoptMissing.payload.error.code, 'ENOENT');

        // ontology inspect unknown target propagates UNKNOWN_CATALOG_TARGET
        const ontUnknown = await runCli(['ontology', 'inspect', 'no-such-brick-xyz', '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(ontUnknown.exitCode, 1);
        assert.equal(ontUnknown.payload.error.code, 'UNKNOWN_CATALOG_TARGET');

        // ratchet enforces default toolkit layer rules (edge.js -> index.js)
        const ratDir = path.join(dir, 'rat');
        fs.mkdirSync(ratDir, { recursive: true });
        fs.writeFileSync(path.join(ratDir, 'index.js'), 'export const root = 1;\n');
        fs.writeFileSync(path.join(ratDir, 'edge.js'), "import { root } from './index.js';\nexport const e = root;\n");
        const ratRes = await runCli(['ratchet', ratDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(ratRes.exitCode, 1);
        assert.equal(ratRes.payload.error.code, 'IMPORT_RATCHET_FAILED');

        // Missing --key in seal returns structured envelope instead of throwing
        const specPath = path.join(dir, 'spec.json');
        fs.writeFileSync(specPath, JSON.stringify({ blueprint: SIMPLE_BP, source: SIMPLE_SRC }));
        const sealMissingKey = await runCli(['seal', specPath, '--key', path.join(dir, 'missing.pem'), '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(sealMissingKey.exitCode, 1);
        assert.equal(sealMissingKey.payload.error.code, 'ENOENT');
    });
});

// 10. git-alignment.js
test('git-alignment: preserves real a/ and b/ dirs on changedFiles/rename and ignores --- inside hunks', () => {
    const co = evaluateCoChangeRules({
        changedFiles: ['a/foo.js', 'b/bar.js'],
        rules: [{ id: 'R1', whenGlobs: ['a/*.js'], requireGlobs: ['b/*.js'] }]
    });
    assert.equal(co.ok, true);
    assert.deepEqual(co.data.touchedFiles, ['a/foo.js', 'b/bar.js']);

    const diffWithSqlComment = [
        'diff --git a/migrations/001.sql b/migrations/001.sql',
        '--- a/migrations/001.sql',
        '+++ b/migrations/001.sql',
        '@@ -1,2 +1,1 @@',
        '--- old comment that looks like header',
        ' SELECT 1;'
    ].join('\n');
    const touched = extractDiffTouchedFiles(diffWithSqlComment);
    assert.deepEqual(touched, ['migrations/001.sql']);
    const hunks = parseDiffOldHunks(diffWithSqlComment);
    assert.deepEqual(Object.keys(hunks), ['migrations/001.sql']);

    const renameDiff = [
        'diff --git a/a/old.js b/b/new.js',
        'rename from a/old.js',
        'rename to b/new.js'
    ].join('\n');
    const renameTouched = extractDiffTouchedFiles(renameDiff);
    assert.ok(renameTouched.includes('a/old.js'));
    assert.ok(renameTouched.includes('b/new.js'));
});

// 11. catalog.js, lego-scout.js, polyglot-audit.js
test('catalog: does not count quoted string literal as sealed brick import', () => {
    const res = scoreLegoBrickCoverage([
        { filePath: 'src/a.js', code: 'const label = "@krusch/toolkit/pg";\nconsole.log(label);\n' }
    ]);
    assert.equal(res.data.sealedTouchpoints, 0);
    assert.deepEqual(res.data.sealedBrickIds, []);
});

test('lego-scout: detects raw-idempotency-key via scout prefilter', () => {
    withTempDir((dir) => {
        const projDir = path.join(dir, 'sample-proj');
        fs.mkdirSync(projDir, { recursive: true });
        fs.writeFileSync(
            path.join(projDir, 'server.js'),
            'export function handle(req) { return req.headers["idempotency-key"]; }\n'
        );
        const scoutRes = scoutHomelabLegoCandidates(dir, { minProjects: 1 });
        assert.equal(scoutRes.ok, true);
        const proj = scoutRes.data.adoptionFindings?.find((p) => p.project === 'sample-proj');
        assert.ok(proj, 'sample-proj should appear in adoption report');
        assert.ok(proj.rulesTriggered.includes('raw-idempotency-key'));
    });
});

test('polyglot-audit: preserves line content after URL string containing //', () => {
    const findings = auditPolyglotSource(
        'String endpoint = "https://example.com/api"; String q = "SELECT * FROM users";\n',
        'App.java'
    );
    assert.ok(Array.isArray(findings));
    assert.ok(
        findings.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        'should scan code after https:// URL on same line'
    );
});

// ============================================================================
// R02 Lens 4 Regression Tests
// ============================================================================

test('R02 #1 sandbox: expectThrow requires affirmative failureKind === brick_throw', async () => {
    const bp = {
        id: 'neg-check',
        name: 'Neg Check',
        exportName: 'double',
        inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
        outputSchema: { type: 'object', properties: { doubled: { type: 'number' } }, required: ['doubled'] }
    };
    const src = `export function double(input) { if (input.value < 0) throw new Error('negative'); return { doubled: input.value * 2 }; }\n`;
    const pos = [{ name: 'basic', input: { value: 3 }, expectedOutput: { doubled: 6 } }];
    const fault = [{ name: 'neg-throw', input: { value: -1 }, expectThrow: true }];

    const unavailableRes = await runBrickVerificationGates({
        blueprint: bp,
        source: src,
        positiveChecks: pos,
        faultChecks: fault,
        customRunner: async () => ({
            ok: false,
            error: { code: 'WORKER_UNAVAILABLE', message: 'worker pool offline' }
        })
    });
    assert.equal(unavailableRes.ok, false);
    assert.ok(
        unavailableRes.error?.details?.checks?.some((c) => c.name === 'neg-throw' && c.passed === false),
        'WORKER_UNAVAILABLE must fail expectThrow qualification'
    );

    const disconnectedRes = await runBrickVerificationGates({
        blueprint: bp,
        source: src,
        positiveChecks: pos,
        faultChecks: fault,
        customRunner: async () => {
            throw new Error('Runner disconnected');
        }
    });
    assert.equal(disconnectedRes.ok, false);
    assert.ok(
        disconnectedRes.error?.details?.checks?.some((c) => c.name === 'neg-throw' && c.passed === false),
        'thrown customRunner error must fail expectThrow qualification'
    );

    const brickThrowRes = await runBrickVerificationGates({
        blueprint: bp,
        source: src,
        positiveChecks: pos,
        faultChecks: fault,
        customRunner: async ({ input }) => {
            if (input.value < 0) {
                return {
                    ok: false,
                    error: {
                        code: 'SANDBOX_EXECUTION_ERROR',
                        message: 'negative',
                        details: { failureKind: 'brick_throw' }
                    }
                };
            }
            return { doubled: input.value * 2 };
        }
    });
    assert.equal(brickThrowRes.ok, true, brickThrowRes.error?.message || 'brick_throw should pass expectThrow');
});

test('R02 #2 krusch-lego keygen: --force rejects symlink destinations and safely replaces regular files', async () => {
    await withTempDirAsync(async (dir) => {
        const outsideTarget = path.join(dir, 'outside-secret.txt');
        fs.writeFileSync(outsideTarget, 'KEEP_ME');
        const outDir = path.join(dir, 'keys');
        fs.mkdirSync(outDir, { recursive: true });
        fs.symlinkSync(outsideTarget, path.join(outDir, 'brick-signing.key.pem'));

        const symRes = await runCli(['keygen', '--out', outDir, '--force', '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(symRes.exitCode, 1);
        assert.equal(symRes.payload.error.code, 'SYMLINK_REFUSED');
        assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'KEEP_ME');

        // Public key symlink is also refused
        const outDir2 = path.join(dir, 'keys2');
        fs.mkdirSync(outDir2, { recursive: true });
        fs.symlinkSync(outsideTarget, path.join(outDir2, 'brick-signing.pub.pem'));
        const symPubRes = await runCli(['keygen', '--out', outDir2, '--force', '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(symPubRes.exitCode, 1);
        assert.equal(symPubRes.payload.error.code, 'SYMLINK_REFUSED');
        assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'KEEP_ME');

        // Regular files are safely replaced when --force is passed
        const outDir3 = path.join(dir, 'keys3');
        fs.mkdirSync(outDir3, { recursive: true });
        fs.writeFileSync(path.join(outDir3, 'brick-signing.key.pem'), 'OLD_PRIV');
        fs.writeFileSync(path.join(outDir3, 'brick-signing.pub.pem'), 'OLD_PUB');
        const forceRes = await runCli(['keygen', '--out', outDir3, '--force', '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(forceRes.exitCode, 0);
        assert.ok(fs.readFileSync(path.join(outDir3, 'brick-signing.key.pem'), 'utf8').includes('PRIVATE KEY'));
        assert.ok(fs.readFileSync(path.join(outDir3, 'brick-signing.pub.pem'), 'utf8').includes('PUBLIC KEY'));
    });
});

test('R02 #3 ast & blast-radius: extract compact ESM namespace imports/re-exports', () => {
    const compactSrc = [
        'import*as fs from"node:fs";',
        'export*as pathMod from"node:path";',
        'import d,*as utilMod from"./util.js";'
    ].join('\n');
    const astImports = extractRuntimeImports(compactSrc);
    assert.deepEqual(
        astImports.map((i) => i.specifier),
        ['node:fs', 'node:path', './util.js']
    );

    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'a.js'), 'export const x = 1;\n');
        fs.writeFileSync(path.join(dir, 'b.js'), 'export default 2;\nexport const y = 3;\n');
        fs.writeFileSync(path.join(dir, 'c.js'), 'export const z = 4;\n');
        fs.writeFileSync(
            path.join(dir, 'entry.js'),
            'import*as a from"./a.js";\nimport d,*as b from"./b.js";\nexport*as c from"./c.js";\nconsole.log(a, d, b);\n'
        );
        const graph = extractRepoAstGraph(dir);
        const targets = graph.edges.filter((e) => e.from === 'entry.js').map((e) => e.to).sort();
        assert.deepEqual(targets, ['a.js', 'b.js', 'c.js']);
        const bEdge = graph.edges.find((e) => e.from === 'entry.js' && e.to === 'b.js');
        assert.deepEqual(bEdge?.importedNames, ['default']);
        assert.ok(graph.symbolsByFile['entry.js'].exports.includes('c'));
    });
});

test('R02 #4 blast-radius: conflicting export * from marks symbol ambiguous and triggers Gate C BROKEN_AST_EXPORT', async () => {
    await withTempDirAsync(async (dir) => {
        fs.writeFileSync(path.join(dir, 'shared.js'), 'export const s = 1;\n');
        fs.writeFileSync(path.join(dir, 'a.js'), 'export const x = 1;\nexport * from "./shared.js";\n');
        fs.writeFileSync(path.join(dir, 'b.js'), 'export const y = 2;\nexport * from "./shared.js";\n');
        fs.writeFileSync(path.join(dir, 'barrel.js'), 'export * from "./a.js";\nexport * from "./b.js";\n');
        fs.writeFileSync(path.join(dir, 'caller.js'), 'import { x, s } from "./barrel.js";\nexport const out = x + s;\n');

        // Diamond re-export of same origin (`shared.js::s`) is NOT ambiguous
        const beforeGraph = extractRepoAstGraph(dir);
        assert.ok(beforeGraph.symbolsByFile['barrel.js'].exports.includes('x'));
        assert.ok(beforeGraph.symbolsByFile['barrel.js'].exports.includes('s'));
        assert.equal(beforeGraph.symbolsByFile['barrel.js'].ambiguousExports, undefined);

        // Adding conflicting `export const x = 99` in b.js makes `x` ambiguous on barrel.js
        const conflictCheck = await verifyTwoHopBlastRadius({
            repoDir: dir,
            candidateEdits: { 'b.js': 'export const y = 2;\nexport const x = 99;\nexport * from "./shared.js";\n' }
        });
        assert.equal(conflictCheck.ok, false);
        assert.equal(conflictCheck.error.code, 'BROKEN_AST_EXPORT');
        assert.ok(
            conflictCheck.error.details.brokenExports.some(
                (b) => b.changedFile === 'barrel.js' && b.callerFile === 'caller.js' && b.missingSymbol === 'x'
            )
        );

        // Explicit disambiguation in barrel resolves ambiguity
        const disambigCheck = await verifyTwoHopBlastRadius({
            repoDir: dir,
            candidateEdits: {
                'b.js': 'export const y = 2;\nexport const x = 99;\nexport * from "./shared.js";\n',
                'barrel.js': 'export * from "./a.js";\nexport * from "./b.js";\nexport { x } from "./a.js";\n'
            }
        });
        assert.equal(disambigCheck.ok, true, disambigCheck.error?.message || 'disambiguated barrel should pass');
    });
});

test('R02 #5 blast-radius: multi-space and newline `type as kind` remain runtime value imports', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'base.js'), 'export const type = "a";\nexport const kind = "b";\n');
        fs.writeFileSync(
            path.join(dir, 'c1.js'),
            "import { type  as kind } from './base.js';\nconsole.log(kind);\n"
        );
        fs.writeFileSync(
            path.join(dir, 'c2.js'),
            "import { type\nas kind } from './base.js';\nconsole.log(kind);\n"
        );
        const graph = extractRepoAstGraph(dir);
        const e1 = graph.edges.find((e) => e.from === 'c1.js' && e.to === 'base.js');
        const e2 = graph.edges.find((e) => e.from === 'c2.js' && e.to === 'base.js');
        assert.deepEqual(e1?.importedNames, ['type']);
        assert.deepEqual(e2?.importedNames, ['type']);
    });
});

test('R02 #6 & #7 ontology: future bricks excluded from retiredSupersededBricks and supersededBy is order-independent', () => {
    const baseHash = 'a'.repeat(64);
    const succEarlyHash = 'b'.repeat(64);
    const succLateHash = 'c'.repeat(64);
    const futureHash = 'd'.repeat(64);
    const mkEntry = (brickId, sourceHash, extra = {}) => ({
        brickId,
        sourceHash,
        orgId: 'org-a',
        source: `export const id = '${sourceHash.slice(0, 6)}';\n`,
        lineage: { sourceHash },
        createdAt: extra.createdAt || '2025-01-01T00:00:00Z',
        ontology: {
            stacks: ['node-esm'],
            ...(extra.ontology || {})
        }
    });

    const base = mkEntry('base-brick', baseHash, {
        createdAt: '2025-01-01T00:00:00Z',
        ontology: { validFrom: '2025-01-01', retiredAt: '2025-02-01' }
    });
    const succEarly = mkEntry('succ-z-early', succEarlyHash, {
        createdAt: '2025-03-01T00:00:00Z',
        ontology: { validFrom: '2025-03-01', supersedes: [baseHash] }
    });
    const succLate = mkEntry('succ-a-late', succLateHash, {
        createdAt: '2025-06-01T00:00:00Z',
        ontology: { validFrom: '2025-06-01', supersedes: [baseHash] }
    });
    const futureBrick = mkEntry('future-brick', futureHash, {
        createdAt: '2027-01-01T00:00:00Z',
        ontology: { validFrom: '2027-01-01' }
    });

    // Order A: later successor before earlier successor
    const graphA = compileBrickOntologyGraph({
        bricks: [base, succLate, succEarly, futureBrick]
    });
    assert.equal(graphA.ok, true);
    const baseNodeA = graphA.data.nodes.find((n) => n.kind === 'brick' && n.brickId === 'base-brick');

    // Order B: earlier successor before later successor
    const graphB = compileBrickOntologyGraph({
        bricks: [base, succEarly, succLate, futureBrick]
    });
    assert.equal(graphB.ok, true);
    const baseNodeB = graphB.data.nodes.find((n) => n.kind === 'brick' && n.brickId === 'base-brick');

    // Both orders pick the earliest successor (`succ-z-early`, validFrom 2025-03-01) despite earlier explicit retiredAt (2025-02-01)
    assert.equal(baseNodeA.supersededBy, baseNodeB.supersededBy);
    assert.ok(baseNodeA.supersededBy.includes('succ-z-early'));
    assert.equal(baseNodeA.retiredAt, '2025-02-01');

    // Future brick (`2027-01-01`) must NOT appear in retiredSupersededBricks or retiredBrickCount as of `2025-04-01`
    const trav = traverseBrickOntology(graphA, { asOf: '2025-04-01' });
    assert.equal(trav.ok, true);
    const retiredIds = trav.data.retiredSupersededBricks.map((b) => b.brickId);
    assert.ok(retiredIds.includes('base-brick'));
    assert.ok(!retiredIds.includes('future-brick'));
    assert.equal(trav.data.retiredBrickCount, trav.data.retiredSupersededBricks.length);
});

test('R02 #8 verify-import-ratchet: catches bare stream and zlib builtins via node:module isBuiltin', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'edge.js'), "import { Readable } from 'stream';\nexport const r = Readable;\n");
        fs.writeFileSync(path.join(dir, 'react.js'), "import { gzipSync } from 'zlib';\nexport const g = gzipSync;\n");
        const res = verifyToolkitImportRatchet({ rootDir: dir });
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'IMPORT_RATCHET_FAILED');
        assert.ok(res.error.details.failures.some((f) => f.includes('edge-zero-node') && f.includes('edge.js -> stream')));
        assert.ok(res.error.details.failures.some((f) => f.includes('react-zero-node') && f.includes('react.js -> zlib')));
    });
});

test('R02 #9 ast: local decimal.js importing bare package decimal.js creates no false cycle', () => {
    withTempDir((dir) => {
        fs.writeFileSync(
            path.join(dir, 'decimal.js'),
            "import Decimal from 'decimal.js';\nexport const D = Decimal;\n"
        );
        const scanned = scanDirectoryImportGraph({ rootDir: dir });
        assert.ok(scanned.graph.get('decimal.js').includes('decimal.js'));
        assert.ok(scanned.externalEdges.has('decimal.js -> decimal.js'));
        assert.deepEqual(findRuntimeCycleGroups(scanned.graph), []);
        const ratchetRes = verifyToolkitImportRatchet({ rootDir: dir });
        assert.equal(ratchetRes.ok, true, ratchetRes.error?.message || 'bare package name matching filename must not cycle');
    });
});

test('R02 #10 & #11 types: brick-exchange expiresAt inputs accept string|number and git-alignment accepts options', () => {
    withTempDir((dir) => {
        const probe = path.join(dir, 'types-check.ts');
        fs.writeFileSync(
            probe,
            [
                `import { createBrickExchangeStore, canReceiveBrick, type BrickGrant } from '${path.resolve('types/brick-exchange.d.ts').replace(/\.d\.ts$/, '')}';`,
                `import { normalizeDiffRelativePath } from '${path.resolve('types/git-alignment.d.ts').replace(/\.d\.ts$/, '')}';`,
                `const store = createBrickExchangeStore();`,
                `const issued = store.issueGrant({ issuerId: 'a', brickId: 'b', recipients: ['c'], expiresAt: Date.now() + 60000 });`,
                `const expStr: string = issued.ok ? issued.data.grant.expiresAt : '';`,
                `void expStr;`,
                `const norm: string | null = normalizeDiffRelativePath('a/foo.js', { stripDiffPrefix: false });`,
                `void norm;`,
                `type CheckGrantInput = Parameters<typeof canReceiveBrick>[0]['grant'];`,
                `const gNum: CheckGrantInput = { id: 'g', brickId: 'b', sourceHash: 'h', issuerId: 'a', scope: 'federated', recipients: ['c'], expiresAt: Date.now() + 60000, revoked: false, reshare: false };`,
                `const _persisted: BrickGrant['expiresAt'] = '' as string;`,
                `void [gNum, _persisted];`
            ].join('\n')
        );
        const tscBin = path.resolve('node_modules/.bin/tsc');
        execFileSync(
            tscBin,
            ['--noEmit', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--skipLibCheck', probe],
            { stdio: 'pipe' }
        );
    });
});

test('R02 #12 catalog: edge snippet and worker template guard listed.ok === false before iterating keys', () => {
    const edgeBrick = getLegoBrick('edge');
    assert.ok(edgeBrick);
    assert.ok(edgeBrick.snippet.includes('listed?.ok === false'));
    assert.ok(edgeBrick.snippet.includes('fail('));

    const workerBp = getArchetype('cloudflare-worker');
    assert.ok(workerBp, 'cloudflare-worker archetype should exist');
    const rendered = workerBp.renderFiles({ projectName: 'kv-guard-demo', port: 8787 });
    const workerSource = Array.isArray(rendered)
        ? rendered.find((f) => f.path.endsWith('src/worker.js'))?.content
        : rendered['src/worker.js'];
    assert.ok(typeof workerSource === 'string' && workerSource.length > 0, 'cloudflare-worker blueprint should emit src/worker.js');
    assert.ok(workerSource.includes('listed?.ok === false'));
    assert.ok(workerSource.includes('KV_LIST_UNSUPPORTED'));
});

test('R02 #13 catalog: ignores require/import inside string literals when counting sealed bricks', () => {
    const fakeOnly = scoreLegoBrickCoverage([
        {
            filePath: 'src/doc.js',
            code: [
                'const example = "require(\'@krusch/toolkit/pg\')";',
                'const example2 = `import { x } from "@krusch/toolkit/http"`;',
                'console.log(example, example2);'
            ].join('\n')
        }
    ]);
    assert.equal(fakeOnly.data.sealedTouchpoints, 0);
    assert.deepEqual(fakeOnly.data.sealedBrickIds, []);

    const realImport = scoreLegoBrickCoverage([
        {
            filePath: 'src/real.js',
            code: "import { createPgPool } from '@krusch/toolkit/pg';\nexport const pool = createPgPool();\n"
        }
    ]);
    assert.ok(realImport.data.sealedBrickIds.includes('pg'));
});

test('R02 #14 lego-scout: paired limit/page query triggers unsafe-pagination-cursor', () => {
    withTempDir((dir) => {
        const projDir = path.join(dir, 'page-proj');
        fs.mkdirSync(projDir, { recursive: true });
        fs.writeFileSync(
            path.join(projDir, 'api.js'),
            'export function list(req) {\n  const limit = Number(req.query.limit);\n  const page = req.query.page;\n  return { limit, page };\n}\n'
        );
        const scoutRes = scoutHomelabLegoCandidates(dir, { minProjects: 1 });
        assert.equal(scoutRes.ok, true);
        const proj = scoutRes.data.adoptionFindings?.find((p) => p.project === 'page-proj');
        assert.ok(proj, 'page-proj should appear in adoptionFindings');
        assert.ok(proj.rulesTriggered.includes('unsafe-pagination-cursor'));
    });
});

test('R02 #15 polyglot-audit: Rust lifetime annotations do not swallow subsequent code or comments', () => {
    const rustCode = [
        "fn greet(name: &'static str) -> &'static str {",
        '    let q = "SELECT * FROM users";',
        "    let c = '\\''; // SELECT * FROM hidden_in_comment",
        '    let _ = (q, c);',
        '    name',
        '}'
    ].join('\n');
    const findings = auditPolyglotSource(rustCode, 'lib.rs');
    assert.ok(Array.isArray(findings));
    assert.ok(
        findings.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        'should detect SELECT * after Rust &\'static str lifetime'
    );

    const rustCommentOnly = [
        "fn greet(name: &'static str) -> &'static str {",
        "    let c = '\\''; // SELECT * FROM hidden_in_comment",
        '    let _ = c;',
        '    name',
        '}'
    ].join('\n');
    const commentFindings = auditPolyglotSource(rustCommentOnly, 'lib.rs');
    assert.ok(
        !commentFindings.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        'should strip comment after Rust lifetime and escaped char literal'
    );
});

// ============================================================================
// R03 Lens 4 Regression Tests
// ============================================================================

test('R03 #1 krusch-lego keygen --force: rolls back private key if public key rename throws EBUSY and cleans backups on success', async () => {
    await withTempDirAsync(async (dir) => {
        const keyDir = path.join(dir, 'keys');
        const initRes = await runCli(['keygen', '--out', keyDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(initRes.exitCode, 0);
        const privPath = path.join(keyDir, 'brick-signing.key.pem');
        const pubPath = path.join(keyDir, 'brick-signing.pub.pem');
        const origPriv = fs.readFileSync(privPath, 'utf8');
        const origPub = fs.readFileSync(pubPath, 'utf8');

        const origRename = fs.renameSync;
        let renameCount = 0;
        fs.renameSync = function patchedRename(oldPath, newPath) {
            renameCount += 1;
            if (newPath === pubPath) {
                const err = new Error('Resource busy or locked');
                err.code = 'EBUSY';
                throw err;
            }
            return origRename.call(this, oldPath, newPath);
        };

        try {
            const failRes = await runCli(['keygen', '--out', keyDir, '--force', '--json'], {
                stdout: () => {},
                stderr: () => {}
            });
            assert.equal(failRes.exitCode, 1);
            assert.equal(failRes.payload.error.code, 'IO_ERROR');
            assert.equal(renameCount, 3); // privTmp->priv, pubTmp->pub (EBUSY), privBak->priv (rollback)
            // Both keys stay matched and intact
            assert.equal(fs.readFileSync(privPath, 'utf8'), origPriv);
            assert.equal(fs.readFileSync(pubPath, 'utf8'), origPub);
            // No leftover .tmp or .bak files
            assert.deepEqual(fs.readdirSync(keyDir).sort(), ['brick-signing.key.pem', 'brick-signing.pub.pem']);
        } finally {
            fs.renameSync = origRename;
        }

        // Subsequent successful --force replaces both keys and leaves no backup file behind
        const okRes = await runCli(['keygen', '--out', keyDir, '--force', '--json'], {
            stdout: () => {},
            stderr: () => {}
        });
        assert.equal(okRes.exitCode, 0);
        assert.notEqual(fs.readFileSync(privPath, 'utf8'), origPriv);
        assert.notEqual(fs.readFileSync(pubPath, 'utf8'), origPub);
        assert.deepEqual(fs.readdirSync(keyDir).sort(), ['brick-signing.key.pem', 'brick-signing.pub.pem']);
    });
});

test('R03 #2 blast-radius: named re-exports from same canonical origin are not falsely ambiguous when star-exported together', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'shared.js'), 'export const x = 1;\nexport const y = 2;\n');
        fs.writeFileSync(path.join(dir, 'shared2.js'), 'export const z = 3;\n');
        fs.writeFileSync(
            path.join(dir, 'a.js'),
            "export { x } from './shared.js';\nexport { y as aliased } from './shared.js';\nexport { z as conflict } from './shared.js';\n"
        );
        fs.writeFileSync(
            path.join(dir, 'b.js'),
            "export { x } from './shared.js';\nexport { y as aliased } from './shared.js';\nexport { z as conflict } from './shared2.js';\n"
        );
        fs.writeFileSync(path.join(dir, 'barrel.js'), "export * from './a.js';\nexport * from './b.js';\n");

        const graph = extractRepoAstGraph(dir);
        const barrelSym = graph.symbolsByFile['barrel.js'];
        assert.ok(barrelSym.exports.includes('x'));
        assert.ok(barrelSym.exports.includes('aliased'));
        assert.deepEqual(barrelSym.ambiguousExports, ['conflict']);
        assert.equal(barrelSym.exports.includes('conflict'), false);
    });
});

test('R03 #3 blast-radius: 20 cumulative star-export barrels complete quickly via memoization', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'b0.js'), 'export const s0 = 0;\n');
        fs.writeFileSync(path.join(dir, 'b1.js'), "export const s1 = 1;\nexport * from './b0.js';\n");
        for (let i = 2; i <= 20; i += 1) {
            fs.writeFileSync(
                path.join(dir, `b${i}.js`),
                `export const s${i} = ${i};\nexport * from './b${i - 1}.js';\nexport * from './b${i - 2}.js';\n`
            );
        }

        const start = performance.now();
        const graph = extractRepoAstGraph(dir);
        const elapsedMs = performance.now() - start;

        assert.ok(elapsedMs < 2000, `20 cumulative barrels should resolve fast, took ${elapsedMs.toFixed(1)}ms`);
        const topSym = graph.symbolsByFile['b20.js'];
        assert.equal(topSym.ambiguousExports, undefined);
        for (let i = 0; i <= 20; i += 1) {
            assert.ok(topSym.exports.includes(`s${i}`), `b20.js should export s${i}`);
        }
    });
});

test('R03 #4 & #5 types: ast externalEdges and brick-exchange ambiguousExports pass strict tsc', () => {
    withTempDir((dir) => {
        const probe = path.join(dir, 'r03-types-check.ts');
        fs.writeFileSync(
            probe,
            [
                `import { scanDirectoryImportGraph, findRuntimeCycleGroups, evaluateImportRatchet, type ScannedImportGraph } from '${path.resolve('types/ast.d.ts').replace(/\.d\.ts$/, '')}';`,
                `import { extractRepoAstGraph } from '${path.resolve('types/brick-exchange.d.ts').replace(/\.d\.ts$/, '')}';`,
                `const scanned: ScannedImportGraph = scanDirectoryImportGraph({ rootDir: '.' });`,
                `const ext: Set<string> = scanned.externalEdges;`,
                `const extRo: ReadonlySet<string> = ext;`,
                `const cycles1 = findRuntimeCycleGroups(scanned.graph, { externalEdges: ext });`,
                `const cycles2 = findRuntimeCycleGroups(scanned.graph, { externalEdges: extRo });`,
                `const report = evaluateImportRatchet({ graph: scanned.graph, externalEdges: extRo });`,
                `const astGraph = extractRepoAstGraph('.');`,
                `const amb: string[] | undefined = astGraph.symbolsByFile['barrel.js']?.ambiguousExports;`,
                `void [cycles1, cycles2, report, amb];`
            ].join('\n')
        );
        const tscBin = path.resolve('node_modules/.bin/tsc');
        execFileSync(
            tscBin,
            ['--noEmit', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--skipLibCheck', probe],
            { stdio: 'pipe' }
        );
    });
});

test('R03 #6 catalog: backtick inside regex literal does not swallow subsequent require(@krusch/toolkit/pg)', () => {
    const res = scoreLegoBrickCoverage([
        {
            filePath: 'src/re.js',
            code: [
                'const re = /`/g;',
                "const db = require('@krusch/toolkit/pg');",
                'module.exports = { re, db };'
            ].join('\n')
        }
    ]);
    assert.ok(res.data.sealedBrickIds.includes('pg'), `expected pg in ${JSON.stringify(res.data.sealedBrickIds)}`);
    assert.equal(res.data.sealedTouchpoints, 1);

    // A require inside a regex literal body must NOT be counted as a real import
    const fakeRegex = scoreLegoBrickCoverage([
        {
            filePath: 'src/fake.js',
            code: "const re = /require('@krusch\\/toolkit\\/pg')/g;\nmodule.exports = re;\n"
        }
    ]);
    assert.equal(fakeRegex.data.sealedTouchpoints, 0);
    assert.deepEqual(fakeRegex.data.sealedBrickIds, []);
});

test('R03 #7 catalog: generated cloudflare-worker GET /api/items unwraps key?.name ?? key', () => {
    const workerBp = getArchetype('cloudflare-worker');
    assert.ok(workerBp);
    const rendered = workerBp.renderFiles({ projectName: 'kv-unwrap-demo', port: 8787 });
    const workerSource = Array.isArray(rendered)
        ? rendered.find((f) => f.path.endsWith('src/worker.js'))?.content
        : rendered['src/worker.js'];
    assert.ok(typeof workerSource === 'string' && workerSource.length > 0);
    assert.ok(workerSource.includes('store.get(key?.name ?? key)'));
    assert.equal(workerSource.includes('store.get(key)'), false);
});

// ============================================================================
// R04 Lens 4 Regression Tests
// ============================================================================

test('R04 #1 krusch-lego keygen --force: surfaces rollback failure and backup location when private-key restore fails', async () => {
    await withTempDirAsync(async (dir) => {
        const keyDir = path.join(dir, 'keys');
        const initRes = await runCli(['keygen', '--out', keyDir, '--json'], { stdout: () => {}, stderr: () => {} });
        assert.equal(initRes.exitCode, 0);
        const privPath = path.join(keyDir, 'brick-signing.key.pem');
        const pubPath = path.join(keyDir, 'brick-signing.pub.pem');
        const origPriv = fs.readFileSync(privPath, 'utf8');
        const origPub = fs.readFileSync(pubPath, 'utf8');

        const origRename = fs.renameSync;
        fs.renameSync = function patchedRename(oldPath, newPath) {
            if (newPath === pubPath) {
                const err = new Error('Public key locked');
                err.code = 'EBUSY';
                throw err;
            }
            if (typeof oldPath === 'string' && oldPath.endsWith('.bak') && newPath === privPath) {
                const err = new Error('Rollback rename failed');
                err.code = 'EACCES';
                throw err;
            }
            return origRename.call(this, oldPath, newPath);
        };

        try {
            const failRes = await runCli(['keygen', '--out', keyDir, '--force', '--json'], {
                stdout: () => {},
                stderr: () => {}
            });
            assert.equal(failRes.exitCode, 1);
            assert.equal(failRes.payload.error.code, 'IO_ERROR');
            const details = failRes.payload.error.details;
            assert.equal(details.rollbackFailed, true);
            assert.equal(details.incompleteState, true);
            assert.ok(typeof details.backupPath === 'string' && details.backupPath.endsWith('.bak'));
            assert.ok(failRes.payload.error.message.includes('rollback failed'));
            assert.ok(failRes.payload.error.message.includes(details.backupPath));
            // Original private key backup survives with original contents; public key unchanged
            assert.equal(fs.readFileSync(details.backupPath, 'utf8'), origPriv);
            assert.equal(fs.readFileSync(pubPath, 'utf8'), origPub);
        } finally {
            fs.renameSync = origRename;
        }
    });
});

test('R04 #2 krusch-lego keygen --force: cleans up .bak on backup chmod/write failures and fails non-zero when unlink fails after replacement', async () => {
    await withTempDirAsync(async (dir) => {
        // (a) chmodSync failure after creating .bak cleans up .bak
        const keyDirA = path.join(dir, 'keys-a');
        assert.equal((await runCli(['keygen', '--out', keyDirA, '--json'], { stdout: () => {}, stderr: () => {} })).exitCode, 0);
        const privA = path.join(keyDirA, 'brick-signing.key.pem');
        fs.chmodSync(privA, 0o640);
        const origChmod = fs.chmodSync;
        fs.chmodSync = function patchedChmod(p, mode) {
            if (typeof p === 'string' && p.endsWith('.bak')) {
                const err = new Error('chmod denied');
                err.code = 'EPERM';
                throw err;
            }
            return origChmod.call(this, p, mode);
        };
        try {
            const resA = await runCli(['keygen', '--out', keyDirA, '--force', '--json'], { stdout: () => {}, stderr: () => {} });
            assert.equal(resA.exitCode, 1);
            assert.deepEqual(fs.readdirSync(keyDirA).sort(), ['brick-signing.key.pem', 'brick-signing.pub.pem']);
        } finally {
            fs.chmodSync = origChmod;
        }

        // (b) writeFileSync partially creates .bak then throws ENOSPC -> .bak cleaned up
        const keyDirB = path.join(dir, 'keys-b');
        assert.equal((await runCli(['keygen', '--out', keyDirB, '--json'], { stdout: () => {}, stderr: () => {} })).exitCode, 0);
        const origWrite = fs.writeFileSync;
        fs.writeFileSync = function patchedWrite(p, data, opts) {
            if (typeof p === 'string' && p.endsWith('.bak')) {
                origWrite.call(this, p, Buffer.from('PARTIAL'), opts);
                const err = new Error('No space left on device');
                err.code = 'ENOSPC';
                throw err;
            }
            return origWrite.call(this, p, data, opts);
        };
        try {
            const resB = await runCli(['keygen', '--out', keyDirB, '--force', '--json'], { stdout: () => {}, stderr: () => {} });
            assert.equal(resB.exitCode, 1);
            assert.deepEqual(fs.readdirSync(keyDirB).sort(), ['brick-signing.key.pem', 'brick-signing.pub.pem']);
        } finally {
            fs.writeFileSync = origWrite;
        }

        // (c) unlinkSync failure on .bak after replacement exits non-zero and reports surviving backup
        const keyDirC = path.join(dir, 'keys-c');
        assert.equal((await runCli(['keygen', '--out', keyDirC, '--json'], { stdout: () => {}, stderr: () => {} })).exitCode, 0);
        const privC = path.join(keyDirC, 'brick-signing.key.pem');
        const origPrivC = fs.readFileSync(privC, 'utf8');
        const origUnlink = fs.unlinkSync;
        fs.unlinkSync = function patchedUnlink(p) {
            if (typeof p === 'string' && p.endsWith('.bak')) {
                const err = new Error('Permission denied');
                err.code = 'EPERM';
                throw err;
            }
            return origUnlink.call(this, p);
        };
        try {
            const resC = await runCli(['keygen', '--out', keyDirC, '--force', '--json'], { stdout: () => {}, stderr: () => {} });
            assert.equal(resC.exitCode, 1);
            assert.equal(resC.payload.error.code, 'IO_ERROR');
            assert.equal(resC.payload.error.details.keysReplaced, true);
            assert.equal(resC.payload.error.details.backupCleanupFailed, true);
            assert.ok(resC.payload.error.details.backupPath.endsWith('.bak'));
            assert.ok(resC.payload.error.message.includes(resC.payload.error.details.backupPath));
            // Both new keys were replaced and original backup remains
            assert.notEqual(fs.readFileSync(privC, 'utf8'), origPrivC);
            assert.equal(fs.readFileSync(resC.payload.error.details.backupPath, 'utf8'), origPrivC);
        } finally {
            fs.unlinkSync = origUnlink;
        }
    });
});

test('R04 #3 blast-radius: local export aliases canonicalize to the same original local binding', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'shared.js'), 'export const x = 42;\nexport { x as alias };\n');
        fs.writeFileSync(path.join(dir, 'b1.js'), "export { x } from './shared.js';\n");
        fs.writeFileSync(path.join(dir, 'b2.js'), "export { alias as x } from './shared.js';\n");
        fs.writeFileSync(path.join(dir, 'parent.js'), "export * from './b1.js';\nexport * from './b2.js';\n");

        const graph = extractRepoAstGraph(dir);
        const parentSym = graph.symbolsByFile['parent.js'];
        assert.ok(parentSym.exports.includes('x'), `expected x in ${JSON.stringify(parentSym.exports)}`);
        assert.equal(parentSym.ambiguousExports, undefined);
    });
});

test('R04 #4 blast-radius: cyclic named re-exports resolve without fabricating synthetic origins', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'shared.js'), 'export const x = 1;\n');
        fs.writeFileSync(path.join(dir, 'a.js'), "export { x } from './shared.js';\nexport { y } from './b.js';\n");
        fs.writeFileSync(path.join(dir, 'b.js'), "export { x as y } from './a.js';\n");
        fs.writeFileSync(path.join(dir, 'c.js'), "export { x as y } from './shared.js';\n");
        fs.writeFileSync(path.join(dir, 'combined.js'), "export * from './a.js';\nexport * from './c.js';\n");

        // Pure unresolvable named cycle should not fabricate origins
        fs.writeFileSync(path.join(dir, 'p.js'), "export { ghost } from './q.js';\n");
        fs.writeFileSync(path.join(dir, 'q.js'), "export { ghost } from './p.js';\n");
        fs.writeFileSync(path.join(dir, 'r.js'), "export * from './p.js';\nexport * from './q.js';\n");

        const graph = extractRepoAstGraph(dir);
        const combinedSym = graph.symbolsByFile['combined.js'];
        assert.ok(combinedSym.exports.includes('x'));
        assert.ok(combinedSym.exports.includes('y'));
        assert.equal(combinedSym.ambiguousExports, undefined);

        const rSym = graph.symbolsByFile['r.js'];
        assert.equal(rSym.exports.includes('ghost'), false);
        assert.equal(rSym.ambiguousExports, undefined);
    });
});

test('R04 #5 blast-radius: overlapping Fibonacci barrels above a cycle stay linear via SCC memoization', () => {
    const buildAndMeasure = (depth) =>
        withTempDir((dir) => {
            fs.writeFileSync(path.join(dir, 'c1.js'), "export const cyc1 = 1;\nexport * from './c2.js';\n");
            fs.writeFileSync(path.join(dir, 'c2.js'), "export const cyc2 = 2;\nexport * from './c1.js';\n");
            fs.writeFileSync(path.join(dir, 'b0.js'), "export const s0 = 0;\nexport * from './c1.js';\n");
            fs.writeFileSync(path.join(dir, 'b1.js'), "export const s1 = 1;\nexport * from './b0.js';\n");
            for (let i = 2; i <= depth; i += 1) {
                fs.writeFileSync(
                    path.join(dir, `b${i}.js`),
                    `export const s${i} = ${i};\nexport * from './b${i - 1}.js';\nexport * from './b${i - 2}.js';\n`
                );
            }
            const t0 = performance.now();
            const graph = extractRepoAstGraph(dir);
            const elapsedMs = performance.now() - t0;
            return { graph, elapsedMs };
        });

    const run24 = buildAndMeasure(24);
    assert.ok(run24.elapsedMs < 250, `24 overlapping cyclic barrels should finish fast, took ${run24.elapsedMs.toFixed(1)}ms`);
    const topSym = run24.graph.symbolsByFile['b24.js'];
    assert.equal(topSym.ambiguousExports, undefined);
    assert.ok(topSym.exports.includes('cyc1'));
    assert.ok(topSym.exports.includes('cyc2'));
    for (let i = 0; i <= 24; i += 1) {
        assert.ok(topSym.exports.includes(`s${i}`), `b24.js should export s${i}`);
    }
    const b0Sym = run24.graph.symbolsByFile['b0.js'];
    assert.equal(b0Sym.ambiguousExports, undefined);
    assert.deepEqual(b0Sym.exports, ['cyc1', 'cyc2', 's0']);
});

test('R04 #6 ast: cross-realm Set and iterable ReadonlySet externalEdges filter cycles properly', () => {
    const graph = {
        'a.js': ['b.js'],
        'b.js': ['a.js']
    };
    const crossRealmSet = vm.runInNewContext("new Set(['a.js -> b.js'])");
    assert.equal(crossRealmSet instanceof Set, false);

    assert.deepEqual(findRuntimeCycleGroups(graph, { externalEdges: crossRealmSet }), []);
    const ratchetCross = evaluateImportRatchet({ graph, externalEdges: crossRealmSet });
    assert.equal(ratchetCross.ok, true);
    assert.deepEqual(ratchetCross.cycleGroups, []);

    const customIterableSet = {
        has: (v) => v === 'a.js -> b.js',
        [Symbol.iterator]: function* () {
            yield 'a.js -> b.js';
        }
    };
    assert.deepEqual(findRuntimeCycleGroups(graph, { externalEdges: customIterableSet }), []);
    const ratchetIter = evaluateImportRatchet({ graph, externalEdges: customIterableSet });
    assert.equal(ratchetIter.ok, true);
    assert.deepEqual(ratchetIter.cycleGroups, []);
});

test('R04 #7 catalog: control-flow parens, block braces, and postfix ++/-- classify slash accurately', () => {
    const cases = [
        {
            name: 'if-condition regex with backtick',
            code: "if (ok) /`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'block-closing brace regex with backtick',
            code: "if (x) { a(); }\n/`/g.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'while-condition regex with backtick',
            code: "while (ok) /`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'arrow block-closing brace regex with backtick',
            code: "const f = () => {}\n/`/g.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'postfix increment division before require',
            code: "let n = 4;\nconst v = n++ / require('@krusch/toolkit/pg').count;\nconsole.log(v);\n",
            expectPg: true
        },
        {
            name: 'postfix decrement division before require',
            code: "let n = 4;\nconst v = n-- / require('@krusch/toolkit/pg').count;\nconsole.log(v);\n",
            expectPg: true
        },
        {
            name: 'obj.return property division before require',
            code: "const v = obj.return / require('@krusch/toolkit/pg').count;\nconsole.log(v);\n",
            expectPg: true
        },
        {
            name: 'assignment regex containing require must stay excluded',
            code: "const re = /require('@krusch\\/toolkit\\/pg')/g;\nmodule.exports = re;\n",
            expectPg: false
        }
    ];

    for (const tc of cases) {
        const res = scoreLegoBrickCoverage([{ filePath: 'src/case.js', code: tc.code }]);
        assert.equal(
            res.data.sealedBrickIds.includes('pg'),
            tc.expectPg,
            `${tc.name}: expected pg=${tc.expectPg}, got ${JSON.stringify(res.data.sealedBrickIds)}`
        );
    }
});

// ============================================================================
// R05 Lens 4 Regression Tests
// ============================================================================

test('R05 #1 blast-radius: named default function/class declarations canonicalize to the same local binding', () => {
    withTempDir((dir) => {
        fs.writeFileSync(
            path.join(dir, 'shared-fn.js'),
            'export default function x() {}\nexport { x, x as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'fn-b1.js'), "export { default as x } from './shared-fn.js';\n");
        fs.writeFileSync(path.join(dir, 'fn-b2.js'), "export { alias as x } from './shared-fn.js';\n");
        fs.writeFileSync(path.join(dir, 'fn-barrel.js'), "export * from './fn-b1.js';\nexport * from './fn-b2.js';\n");

        fs.writeFileSync(
            path.join(dir, 'shared-cls.js'),
            'export default class Widget {}\nexport { Widget, Widget as aliasWidget };\n'
        );
        fs.writeFileSync(path.join(dir, 'cls-b1.js'), "export { default as Widget } from './shared-cls.js';\n");
        fs.writeFileSync(path.join(dir, 'cls-b2.js'), "export { aliasWidget as Widget } from './shared-cls.js';\n");
        fs.writeFileSync(path.join(dir, 'cls-barrel.js'), "export * from './cls-b1.js';\nexport * from './cls-b2.js';\n");

        // `export default class extends Base {}` must NOT alias `default` to `extends`
        fs.writeFileSync(path.join(dir, 'base.js'), 'export class Base {}\nexport const extendsVal = 1;\n');
        fs.writeFileSync(
            path.join(dir, 'anon-sub.js'),
            "import { Base } from './base.js';\nexport default class extends Base {}\n"
        );

        const graph = extractRepoAstGraph(dir);
        assert.deepEqual(graph.symbolsByFile['fn-barrel.js'].exports, ['x']);
        assert.equal(graph.symbolsByFile['fn-barrel.js'].ambiguousExports, undefined);

        assert.deepEqual(graph.symbolsByFile['cls-barrel.js'].exports, ['Widget']);
        assert.equal(graph.symbolsByFile['cls-barrel.js'].ambiguousExports, undefined);

        assert.equal(graph.symbolsByFile['anon-sub.js'].hasDefaultExport, true);
        assert.ok(graph.symbolsByFile['anon-sub.js'].exports.includes('default'));
    });
});

test('R05 #2 blast-radius: pure named cycles clear exports and hasDefaultExport on both cycle members', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'p.js'), "export { ghost } from './q.js';\n");
        fs.writeFileSync(path.join(dir, 'q.js'), "export { ghost } from './p.js';\n");

        fs.writeFileSync(path.join(dir, 'd1.js'), "export { default } from './d2.js';\n");
        fs.writeFileSync(path.join(dir, 'd2.js'), "export { default } from './d1.js';\n");

        // Non-cyclic named re-export must retain exports and hasDefaultExport
        fs.writeFileSync(path.join(dir, 'real.js'), 'export default function ok() {}\nexport const val = 1;\n');
        fs.writeFileSync(path.join(dir, 'reexp.js'), "export { default, val } from './real.js';\n");

        const graph = extractRepoAstGraph(dir);
        assert.deepEqual(graph.symbolsByFile['p.js'].exports, []);
        assert.deepEqual(graph.symbolsByFile['q.js'].exports, []);
        assert.equal(graph.symbolsByFile['p.js'].hasDefaultExport, false);
        assert.equal(graph.symbolsByFile['q.js'].hasDefaultExport, false);

        assert.deepEqual(graph.symbolsByFile['d1.js'].exports, []);
        assert.deepEqual(graph.symbolsByFile['d2.js'].exports, []);
        assert.equal(graph.symbolsByFile['d1.js'].hasDefaultExport, false);
        assert.equal(graph.symbolsByFile['d2.js'].hasDefaultExport, false);

        assert.deepEqual(graph.symbolsByFile['reexp.js'].exports, ['default', 'val']);
        assert.equal(graph.symbolsByFile['reexp.js'].hasDefaultExport, true);
    });
});

test('R05 #3 blast-radius: star intermediaries preserve unresolved-cycle provenance downstream', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'p.js'), "export { ghost } from './q.js';\n");
        fs.writeFileSync(path.join(dir, 'q.js'), "export { ghost } from './p.js';\n");
        fs.writeFileSync(path.join(dir, 'r.js'), "export * from './p.js';\n");
        fs.writeFileSync(path.join(dir, 's.js'), "export { ghost } from './r.js';\n");
        fs.writeFileSync(path.join(dir, 't.js'), "export * from './s.js';\n");

        fs.writeFileSync(path.join(dir, 'genuine.js'), 'export const ghost = 42;\n');
        fs.writeFileSync(path.join(dir, 'combined.js'), "export * from './s.js';\nexport * from './genuine.js';\n");

        // Same-SCC variant where cycle member also star-exports intermediary chain
        fs.writeFileSync(path.join(dir, 'sp.js'), "export { ghost } from './sq.js';\nexport * from './ss.js';\n");
        fs.writeFileSync(path.join(dir, 'sq.js'), "export { ghost } from './sp.js';\n");
        fs.writeFileSync(path.join(dir, 'sr.js'), "export * from './sp.js';\n");
        fs.writeFileSync(path.join(dir, 'ss.js'), "export { ghost } from './sr.js';\n");
        fs.writeFileSync(path.join(dir, 'st.js'), "export * from './ss.js';\n");

        const graph = extractRepoAstGraph(dir);
        for (const f of ['p.js', 'q.js', 'r.js', 's.js', 't.js', 'sp.js', 'sq.js', 'sr.js', 'ss.js', 'st.js']) {
            assert.deepEqual(graph.symbolsByFile[f].exports, [], `${f} should not expose unresolved ghost`);
            assert.equal(graph.symbolsByFile[f].ambiguousExports, undefined, `${f} should not be ambiguous`);
        }
        assert.deepEqual(graph.symbolsByFile['combined.js'].exports, ['ghost']);
        assert.equal(graph.symbolsByFile['combined.js'].ambiguousExports, undefined);
    });
});

test('R05 #4-#7 catalog: pendingPropAccess, update-op braces, statement blocks, and function/class expressions', () => {
    const cases = [
        // #4 pendingPropAccess across newline, spaces, comments, and .if()
        {
            name: 'obj.<newline>return division',
            code: "const v = obj.\nreturn / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'obj . return division',
            code: "const v = obj . return / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'obj./* comment */return division',
            code: "const v = obj./* c */return / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'obj.<newline>if(ok) division',
            code: "const n = obj.\n  if(ok) / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        // #5 isExprBrace omits !lastWasUpdateOp
        {
            name: 'postfix ++ before block then regex with backtick',
            code: "n++\n{ a(); }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'postfix -- before block then regex with backtick',
            code: "n--\n{ a(); }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        // #6 statement blocks vs object expressions
        {
            name: 'else empty block then regex with backtick',
            code: "if (ok) {} else {} /`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'standalone leading block then regex with backtick',
            code: "{ a(); }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'labeled block then regex with backtick',
            code: "lbl: { a(); }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'switch case/default blocks then regex with backtick',
            code: "switch (x) { case 1: { a(); } /`/.test(s); break; default: { b(); } /`/.test(s); }\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'finally block then regex with backtick',
            code: "try {} finally {} /`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'object literal nested object division',
            code: "const o = { a: { valueOf() { return 1; } } / require('@krusch/toolkit/pg').count };\n",
            expectPg: true
        },
        {
            name: 'ternary object literal division',
            code: "const o = cond ? a : { valueOf() { return 1; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'optional chain and nullish before ternary object division',
            code: "const v = (a?.b ?? c) ? d : { valueOf() { return 1; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'nested object inside ternary preserves outer ternary',
            code: "const v = cond ? { x: 1 } : { valueOf() { return 2; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        // #7 function and class expression bodies vs declarations
        {
            name: 'class expression body division',
            code: "const n = class {\n  static valueOf() { return 12; }\n} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'named class expression with extends ternary object',
            code: "const n = class Foo extends (a ? {} : Base) { static valueOf() { return 12; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'unparenthesized function expression body division',
            code: "const n = function() { return 12; } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'async generator function expression with default param object',
            code: "const n = async function*(a = {}) { return 12; } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'arrow returning function expression body division',
            code: "const f = () => function() { return 12; } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'function declaration followed by regex with backtick',
            code: "function foo() { return 12; }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'async function declaration followed by regex with backtick',
            code: "async function foo() { return 12; }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'class declaration followed by regex with backtick',
            code: "class Foo { static valueOf() { return 12; } }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'export default function declaration followed by regex with backtick',
            code: "export default function foo() { return 12; }\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        // Negative controls: require inside regex literal must still be ignored
        {
            name: 'require inside regex after class declaration stays excluded',
            code: "class Foo {}\n/require('@krusch\\/toolkit\\/pg')/g.test(s);\n",
            expectPg: false
        },
        {
            name: 'require inside regex after standalone block stays excluded',
            code: "{ a(); }\n/require('@krusch\\/toolkit\\/pg')/g.test(s);\n",
            expectPg: false
        }
    ];

    for (const tc of cases) {
        const res = scoreLegoBrickCoverage([{ filePath: 'src/case.js', code: tc.code }]);
        assert.equal(
            res.data.sealedBrickIds.includes('pg'),
            tc.expectPg,
            `${tc.name}: expected pg=${tc.expectPg}, got ${JSON.stringify(res.data.sealedBrickIds)}`
        );
    }
});

// ============================================================================
// R06 Lens 4 Regression Tests
// ============================================================================

test('R06 #1-#2 blast-radius: default declaration masking (comments, strings, templates), generator*x, and Unicode identifiers', () => {
    withTempDir((dir) => {
        // Generator without space after `*`
        fs.writeFileSync(
            path.join(dir, 'gen.js'),
            'export default function*x(){}\nexport { x as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'gen-b1.js'), "export { default as out } from './gen.js';\n");
        fs.writeFileSync(path.join(dir, 'gen-b2.js'), "export { alias as out } from './gen.js';\n");
        fs.writeFileSync(path.join(dir, 'gen-barrel.js'), "export * from './gen-b1.js';\nexport * from './gen-b2.js';\n");

        // Comment between `function` and name must become spaces to preserve token boundary
        fs.writeFileSync(
            path.join(dir, 'cmt.js'),
            'export default function/*c*/y(){}\nexport { y as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'cmt-b1.js'), "export { default as out } from './cmt.js';\n");
        fs.writeFileSync(path.join(dir, 'cmt-b2.js'), "export { alias as out } from './cmt.js';\n");
        fs.writeFileSync(path.join(dir, 'cmt-barrel.js'), "export * from './cmt-b1.js';\nexport * from './cmt-b2.js';\n");

        // Unicode identifiers for function and class default exports
        fs.writeFileSync(
            path.join(dir, 'uni-fn.js'),
            'export default function café(){}\nexport { café as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'uni-fn-b1.js'), "export { default as out } from './uni-fn.js';\n");
        fs.writeFileSync(path.join(dir, 'uni-fn-b2.js'), "export { alias as out } from './uni-fn.js';\n");
        fs.writeFileSync(path.join(dir, 'uni-fn-barrel.js'), "export * from './uni-fn-b1.js';\nexport * from './uni-fn-b2.js';\n");

        fs.writeFileSync(
            path.join(dir, 'uni-cls.js'),
            'export default class Café {}\nexport { Café as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'uni-cls-b1.js'), "export { default as out } from './uni-cls.js';\n");
        fs.writeFileSync(path.join(dir, 'uni-cls-b2.js'), "export { alias as out } from './uni-cls.js';\n");
        fs.writeFileSync(path.join(dir, 'uni-cls-barrel.js'), "export * from './uni-cls-b1.js';\nexport * from './uni-cls-b2.js';\n");

        // String and template literals containing decoy `export default function other() {}`
        fs.writeFileSync(
            path.join(dir, 'str-decoy.js'),
            'const example="export default function other() {}";\nexport default function x(){}\nexport { x as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'str-b1.js'), "export { default as out } from './str-decoy.js';\n");
        fs.writeFileSync(path.join(dir, 'str-b2.js'), "export { alias as out } from './str-decoy.js';\n");
        fs.writeFileSync(path.join(dir, 'str-barrel.js'), "export * from './str-b1.js';\nexport * from './str-b2.js';\n");

        fs.writeFileSync(
            path.join(dir, 'tpl-decoy.js'),
            'const example=`export default function other() {}`;\nexport default function x(){}\nexport { x as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'tpl-b1.js'), "export { default as out } from './tpl-decoy.js';\n");
        fs.writeFileSync(path.join(dir, 'tpl-b2.js'), "export { alias as out } from './tpl-decoy.js';\n");
        fs.writeFileSync(path.join(dir, 'tpl-barrel.js'), "export * from './tpl-b1.js';\nexport * from './tpl-b2.js';\n");

        fs.writeFileSync(
            path.join(dir, 'nested-tpl.js'),
            'const s = `a ${`export default function fake() {}`} b`;\nexport default class Real {}\nexport { Real as alias };\n'
        );
        fs.writeFileSync(path.join(dir, 'nt-b1.js'), "export { default as out } from './nested-tpl.js';\n");
        fs.writeFileSync(path.join(dir, 'nt-b2.js'), "export { alias as out } from './nested-tpl.js';\n");
        fs.writeFileSync(path.join(dir, 'nt-barrel.js'), "export * from './nt-b1.js';\nexport * from './nt-b2.js';\n");

        // Anonymous subclass with comment before `extends` must not alias `default` to `extends`
        fs.writeFileSync(path.join(dir, 'base.js'), 'export class Base {}\nexport const extendsVal = 1;\n');
        fs.writeFileSync(
            path.join(dir, 'anon-cmt.js'),
            "import { Base } from './base.js';\nexport default class/*c*/extends Base {}\n"
        );

        const graph = extractRepoAstGraph(dir);
        for (const barrel of [
            'gen-barrel.js',
            'cmt-barrel.js',
            'uni-fn-barrel.js',
            'uni-cls-barrel.js',
            'str-barrel.js',
            'tpl-barrel.js',
            'nt-barrel.js'
        ]) {
            assert.deepEqual(graph.symbolsByFile[barrel].exports, ['out'], `${barrel} should export out`);
            assert.equal(graph.symbolsByFile[barrel].ambiguousExports, undefined, `${barrel} should not be ambiguous`);
        }
        assert.equal(graph.symbolsByFile['anon-cmt.js'].hasDefaultExport, true);
        assert.ok(graph.symbolsByFile['anon-cmt.js'].exports.includes('default'));
    });
});

test('R06 #3 blast-radius: default-cycle provenance suppressed through star intermediaries', () => {
    withTempDir((dir) => {
        fs.writeFileSync(path.join(dir, 'a.js'), "export { default } from './b.js';\n");
        fs.writeFileSync(path.join(dir, 'b.js'), "export { default } from './a.js';\n");
        fs.writeFileSync(path.join(dir, 'c.js'), "export * from './a.js';\n");
        fs.writeFileSync(path.join(dir, 'c2.js'), "export * from './c.js';\n");
        fs.writeFileSync(path.join(dir, 'd.js'), "export { default } from './c2.js';\n");
        fs.writeFileSync(path.join(dir, 'e.js'), "export { default } from './d.js';\n");

        // Positive control: star barrel that also declares its own real default export
        fs.writeFileSync(path.join(dir, 'c-real.js'), "export * from './a.js';\nexport default function real() {}\n");
        fs.writeFileSync(path.join(dir, 'd-real.js'), "export { default } from './c-real.js';\n");

        const graph = extractRepoAstGraph(dir);
        for (const f of ['a.js', 'b.js', 'c.js', 'c2.js', 'd.js', 'e.js']) {
            assert.deepEqual(graph.symbolsByFile[f].exports, [], `${f} should not synthesize default`);
            assert.equal(graph.symbolsByFile[f].hasDefaultExport, false, `${f}.hasDefaultExport should be false`);
            assert.equal(graph.symbolsByFile[f].ambiguousExports, undefined, `${f} should not be ambiguous`);
        }
        assert.deepEqual(graph.symbolsByFile['d-real.js'].exports, ['default']);
        assert.equal(graph.symbolsByFile['d-real.js'].hasDefaultExport, true);
    });
});

test('R06 #4-#9 catalog: decimal ternary, expr prefixes, spread, template interpolation, nested fn/class stack, and restricted newlines', () => {
    const cases = [
        // #4 Decimal ternary vs optional chaining
        {
            name: 'decimal ternary ?.5:{} division',
            code: "const z = flag?.5:{} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'decimal ternary ?.05:function(){} division',
            code: "const z = flag?.05:function(){} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'decimal ternary ?.5:class{} division',
            code: "const z = flag?.5:class{} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        // #5 + Carbon P1-2 Missing expression prefixes
        {
            name: 'division before object literal division',
            code: "const z = 1 / {} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'case object literal division',
            code: "switch (x) { case {} / require('@krusch/toolkit/pg').count: break; }\n",
            expectPg: true
        },
        {
            name: 'case newline object literal division',
            code: "switch (x) { case\n{} / require('@krusch/toolkit/pg').count: break; }\n",
            expectPg: true
        },
        {
            name: 'new function expression division',
            code: "const n = new function() { return 12; } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'new class expression division',
            code: "const n = new class { valueOf() { return 12; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'new newline function expression division',
            code: "const n = new\nfunction() { return 12; } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        // #6 Spread `...`
        {
            name: 'spread function expression division',
            code: "const z = { ...function(){} / require('@krusch/toolkit/pg').count };\n",
            expectPg: true
        },
        {
            name: 'spread object literal division',
            code: "const z = { ...{} / require('@krusch/toolkit/pg').count };\n",
            expectPg: true
        },
        {
            name: 'spread class expression division',
            code: "const z = { ...class{} / require('@krusch/toolkit/pg').count };\n",
            expectPg: true
        },
        {
            name: 'spread async function expression division',
            code: "const z = { ...async function(){} / require('@krusch/toolkit/pg').count };\n",
            expectPg: true
        },
        // #7 Template interpolation expression context
        {
            name: 'template interpolation object division',
            code: "const z = `x${{} / require('@krusch/toolkit/pg').count}`;\n",
            expectPg: true
        },
        {
            name: 'template interpolation function division',
            code: "const z = `x${function(){} / require('@krusch/toolkit/pg').count}`;\n",
            expectPg: true
        },
        {
            name: 'template interpolation class division',
            code: "const z = `x${class{} / require('@krusch/toolkit/pg').count}`;\n",
            expectPg: true
        },
        {
            name: 'template interpolation async function division',
            code: "const z = `x${async function(){} / require('@krusch/toolkit/pg').count}`;\n",
            expectPg: true
        },
        // #8 + Carbon P1-1 Nested function/class expression stack
        {
            name: 'nested function expression in default param',
            code: "const z = function(a=function(){}){} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'nested class expression in extends ternary',
            code: "const n = class extends (a ? class {} : Base) { static valueOf() { return 12; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'triple nested function/class expression',
            code: "const z = function(a = function(b = class {}){}) {} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'class expression with computed extends class',
            code: "const n = class Outer extends Bar[class {}] { static valueOf() { return 12; } } / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        // #9 Line terminators invalidating async/return/yield expression context
        {
            name: 'async newline function declaration then regex with backtick',
            code: "const a = async\nfunction f(){}\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'return newline empty block then regex with backtick',
            code: "if (ok) return\n{}\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'async multiline comment function declaration then regex with backtick',
            code: "const a = async /* multi\nline */ function f(){}\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'return multiline comment block then regex with backtick',
            code: "if (ok) return /* multi\nline */ {}\n/`/.test(s);\nrequire('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'yield newline block then regex with backtick',
            code: "function* g() { yield\n{}\n/`/.test(s);\nrequire('@krusch/toolkit/pg'); }\n",
            expectPg: true
        },
        {
            name: 'return newline function declaration then regex with backtick',
            code: "function f() { return\nfunction inner(){}\n/`/.test(s);\nrequire('@krusch/toolkit/pg'); }\n",
            expectPg: true
        },
        // Positive control: same-line comment preserves async function expression
        {
            name: 'async single-line comment function expression division',
            code: "const a = async /* same line */ function(){} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        }
    ];

    for (const tc of cases) {
        const res = scoreLegoBrickCoverage([{ filePath: 'src/case.js', code: tc.code }]);
        assert.equal(
            res.data.sealedBrickIds.includes('pg'),
            tc.expectPg,
            `${tc.name}: expected pg=${tc.expectPg}, got ${JSON.stringify(res.data.sealedBrickIds)}`
        );
    }
});

test('R07 blast-radius: nested template comments, regex literals, async newline, external star barrel, and Unicode line terminators', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-blast-r07-'));
    try {
        // 1. Nested template interpolation comments must not create phantom defaults or hide real exports
        fs.writeFileSync(
            path.join(tmp, 'tpl.js'),
            'const s = `a ${1 /* export default function fake(){} */} b`;\n' +
            'const u = `prefix ${`https://example.test`} suffix`;\n' +
            'export const real = 1;\n',
            'utf8'
        );
        // 2. Regex literal containing quote must not mask real default declaration
        fs.writeFileSync(
            path.join(tmp, 're.js'),
            "const re=/'/; export default function real(){} export {real as alias};\n",
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 're_barrel.js'),
            "export {default as out} from './re.js';\nexport {alias as out} from './re.js';\n",
            'utf8'
        );
        // 3. Restricted newline between async and function must not alias default to real
        fs.writeFileSync(
            path.join(tmp, 'async_nl.js'),
            'const async = 1;\nexport default async\nfunction real() {}\nexport { real as alias };\n',
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 'async_barrel.js'),
            "export {default as out} from './async_nl.js';\nexport {alias as out} from './async_nl.js';\n",
            'utf8'
        );
        // 4. External star re-export must not synthesize default
        fs.writeFileSync(path.join(tmp, 'ext_mid.js'), "export * from 'node:fs';\n", 'utf8');
        fs.writeFileSync(path.join(tmp, 'ext_end.js'), "export {default} from './ext_mid.js';\n", 'utf8');
        // 5. U+2028 / U+2029 terminate line comments
        fs.writeFileSync(
            path.join(tmp, 'ls.js'),
            '// comment\u2028export default function afterLs() {}\n// comment\u2029export const afterPs = 1;\n',
            'utf8'
        );

        const g = extractRepoAstGraph(tmp);
        const syms = g.symbolsByFile;
        assert.equal(syms['tpl.js'].hasDefaultExport, false);
        assert.equal(syms['tpl.js'].exports.includes('real'), true);
        assert.equal(syms['re.js'].hasDefaultExport, true);
        assert.equal((syms['re_barrel.js'].ambiguousExports || []).includes('out'), false);
        assert.equal((syms['async_barrel.js'].ambiguousExports || []).includes('out'), true);
        assert.equal(syms['ext_end.js'].hasDefaultExport, false);
        assert.equal(syms['ext_end.js'].exports.includes('default'), false);
        assert.equal(syms['ls.js'].hasDefaultExport, true);
        assert.equal(syms['ls.js'].exports.includes('afterPs'), true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R07 catalog: new object literal, comment spacing, spread require, nested template/class heritage, and Unicode line terminators', () => {
    const cases = [
        {
            name: 'new object literal expression brace',
            code: "new { C: class {}, n: {} / require('@krusch/toolkit/pg').count }.C;\n",
            expectPg: true
        },
        {
            name: 'same-line comment separates new and function',
            code: "const x = new/**/function(){} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'same-line comment separates async and function',
            code: "const x = async/**/function(){} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'directly spread require',
            code: "const x = {...require('@krusch/toolkit/pg')};\n",
            expectPg: true
        },
        {
            name: 'template interpolation inside class heritage does not consume outer class',
            code: "const x = class extends mixin`${{}}` {} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'unparenthesized nested class extends class',
            code: "const x = class extends class {} {} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'unparenthesized nested class extends function',
            code: "const x = class extends function() {} {} / require('@krusch/toolkit/pg').count;\n",
            expectPg: true
        },
        {
            name: 'line comment terminated by U+2028',
            code: "// comment\u2028function f(){}; require('@krusch/toolkit/pg');\n",
            expectPg: true
        },
        {
            name: 'line comment terminated by U+2029',
            code: "// comment\u2029function f(){}; require('@krusch/toolkit/pg');\n",
            expectPg: true
        }
    ];

    for (const tc of cases) {
        const res = scoreLegoBrickCoverage([{ filePath: 'src/r07.js', code: tc.code }]);
        assert.equal(
            res.data.sealedBrickIds.includes('pg'),
            tc.expectPg,
            `${tc.name}: expected pg=${tc.expectPg}, got ${JSON.stringify(res.data.sealedBrickIds)}`
        );
    }
});

test('R08 blast-radius: regex prefix guards for export default, if(), property return, and postfix update ops', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-blast-r08-'));
    try {
        fs.writeFileSync(path.join(tmp, 'parse.js'), 'export function parse() {}\n', 'utf8');
        fs.writeFileSync(
            path.join(tmp, 'def_re.js'),
            "export default /[/*]/;\nexport { parse } from './parse.js';\n",
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 'if_re.js'),
            'if (ok) /[/*]/;\nexport const real = 1;\n',
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 'prop_ret.js'),
            'obj.return / 2; export default function real(){}; const y = 1 / 2;\n',
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 'upd_op.js'),
            'i++ / 2; export default function real(){}; const y = 1 / 2;\n',
            'utf8'
        );

        const g = extractRepoAstGraph(tmp);
        const syms = g.symbolsByFile;
        assert.equal(syms['def_re.js'].exports.includes('parse'), true);
        assert.equal(syms['def_re.js'].hasDefaultExport, true);
        assert.equal(syms['if_re.js'].exports.includes('real'), true);
        assert.equal(syms['prop_ret.js'].hasDefaultExport, true);
        assert.equal(syms['prop_ret.js'].exports.includes('default'), true);
        assert.equal(syms['upd_op.js'].hasDefaultExport, true);
        assert.equal(syms['upd_op.js'].exports.includes('default'), true);

        // R09 Carbon P1s: nested parens inside control header & bare await (x) / 2
        fs.writeFileSync(
            path.join(tmp, 'nested_if.js'),
            'if ((a) / 2) {} export default function real(){}; const y = 1 / 2;\n',
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmp, 'await_div.js'),
            'async function g(){ await (x) / 2; } export default function real(){}; const y = 1 / 2;\n',
            'utf8'
        );
        const g2 = extractRepoAstGraph(tmp);
        assert.equal(g2.symbolsByFile['nested_if.js'].hasDefaultExport, true);
        assert.equal(g2.symbolsByFile['await_div.js'].hasDefaultExport, true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
