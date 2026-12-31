import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { extractRuntimeImports, scanDirectoryImportGraph } from './ast.js';
import { runCli } from './bin/krusch-lego.js';
import { extractDiffTouchedFiles, parseDiffOldHunks, evaluateCoChangeRules } from './git-alignment.js';
import { scoreLegoBrickCoverage } from './catalog.js';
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
