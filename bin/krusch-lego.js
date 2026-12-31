#!/usr/bin/env node
/**
 * @module krusch-lego
 * Zero-LLM CLI for discovering `@krusch/toolkit` & `krusch_toolkit` Lego bricks,
 * stamping frozen project archetypes, and auditing hand-rolled boilerplate.
 *
 * Commands:
 *   krusch-lego list [--runtime <node|python|react|edge>] [--json]
 *   krusch-lego inspect <brickOrArchetypeId> [--json]
 *   krusch-lego stamp <archetype> [targetDir] [--name <projectName>] [--port <port>] [--force] [--dry-run] [--json]
 *   krusch-lego audit <fileOrDir> [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    listLegoBricks,
    getLegoBrick,
    listArchetypes,
    getArchetype,
    auditBoilerplateText,
    scoreLegoBrickCoverage
} from '../catalog.js';
import { attachGracefulShutdown } from '../http.js';
import { scanDirectoryImportGraph, evaluateImportRatchet } from '../ast.js';
import { DEFAULT_TOOLKIT_LAYER_RULES } from '../scripts/verify-import-ratchet.js';
import { scaffoldProject } from '../scaffold.js';
import { scoutHomelabLegoCandidates } from '../lego-scout.js';
import {
    generateBrickSigningKeyPair,
    sealBrick,
    verifyBrickBundle,
    createBrickExchangeStore,
    tryBrickLocally,
    adoptBrickIntoRepo,
    auditRepoBrickLocks,
    createBrickExchangeServer,
    createBrickExchangeMcpServer,
    analyzeBrickBlastRadius,
    planAgentFanOut,
    ONTOLOGY_STACKS,
    ONTOLOGY_DATA_PORTS,
    ONTOLOGY_CHANNELS,
    ONTOLOGY_MOE_PROFILES,
    CROSS_STACK_BRICK_EQUIVALENTS,
    resolveCrossStackCatalogEquivalents,
    checkOntologyCompatibility,
    synthesizeBrickBinding
} from '../brick-exchange.js';

const TOOL_NAME = 'krusch-lego';
const VALID_RUNTIMES = new Set(['node', 'python', 'react', 'edge']);
const SCAN_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.ts', '.tsx', '.py']);
const SKIP_DIRECTORIES = new Set([
    'node_modules',
    '.git',
    '.venv',
    'venv',
    'env',
    'site-packages',
    '__pycache__',
    'dist',
    'build',
    '.next',
    'coverage',
    'out',
    'tests',
    'test',
    '__tests__',
    'benchmarks',
    'benchmark',
    'vendor',
    'third_party',
    'archive',
    '_archive',
    'archive_scratch',
    'scratch'
]);
const EXEMPT_TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|^test[_-])/i;

function resolveRealPath(targetPath) {
    try {
        return fs.realpathSync(targetPath);
    } catch {
        return path.resolve(targetPath);
    }
}

const TOOLKIT_JS_ROOT = resolveRealPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const TOOLKIT_PY_STANDALONE_ROOT = resolveRealPath(path.resolve(TOOLKIT_JS_ROOT, 'python'));
const TOOLKIT_PY_ROOT = resolveRealPath(path.resolve(TOOLKIT_JS_ROOT, '..', 'lib-py'));
const KRUSCH_STACK_ROOT = resolveRealPath(path.resolve(TOOLKIT_JS_ROOT, '..', 'projects', 'krusch-stack'));
const DEFAULT_PROJECTS_ROOT = path.resolve(TOOLKIT_JS_ROOT, '..', 'projects');
const EXEMPT_AUDIT_ROOTS = [TOOLKIT_JS_ROOT, TOOLKIT_PY_STANDALONE_ROOT, TOOLKIT_PY_ROOT, KRUSCH_STACK_ROOT];

function isPathInsideRoot(candidateAbs, rootAbs) {
    return candidateAbs === rootAbs || candidateAbs.startsWith(`${rootAbs}${path.sep}`);
}

function isExemptAuditPath(targetPath, { isDirectory = false } = {}) {
    const resolved = resolveRealPath(targetPath);
    if (EXEMPT_AUDIT_ROOTS.some((root) => isPathInsideRoot(resolved, root))) {
        return true;
    }
    const segments = resolved.split(path.sep).filter(Boolean);
    if (segments.some((seg) => SKIP_DIRECTORIES.has(seg))) {
        return true;
    }
    let cursorDir = isDirectory ? resolved : path.dirname(resolved);
    for (let depth = 0; depth < 8; depth++) {
        if (fs.existsSync(path.join(cursorDir, 'pyvenv.cfg'))) {
            return true;
        }
        const parent = path.dirname(cursorDir);
        if (parent === cursorDir) break;
        cursorDir = parent;
    }
    if (!isDirectory && EXEMPT_TEST_FILE_RE.test(path.basename(resolved))) {
        return true;
    }
    return false;
}

function okOut(summary, data = {}) {
    return {
        ok: true,
        tool: TOOL_NAME,
        summary,
        data
    };
}

function errOut(code, message, details = null) {
    return {
        ok: false,
        tool: TOOL_NAME,
        summary: message,
        error: {
            code,
            message,
            ...(details !== null ? { details } : {})
        }
    };
}

function parseCliArgs(argv = []) {
    const positionals = [];
    const flags = {
        json: false,
        force: false,
        dryRun: false,
        help: false,
        portable: false,
        strictStale: false,
        runtime: '',
        name: '',
        port: undefined,
        minProjects: undefined,
        out: '',
        key: '',
        pubKey: '',
        input: '',
        binding: '',
        grant: '',
        by: '',
        db: '',
        actor: '',
        issuer: '',
        to: '',
        hash: '',
        expiresDays: undefined,
        viewer: '',
        query: '',
        repo: '',
        repoRoot: '',
        stack: '',
        channel: '',
        ports: '',
        asOf: '',
        sample: '',
        baseline: '',
        dirs: '',
        authTokens: [],
        corsOrigins: [],
        unknownFlags: [],
        missingValueFlags: []
    };

    const stringFlagMap = {
        '--out': 'out',
        '--key': 'key',
        '--pub-key': 'pubKey',
        '--input': 'input',
        '--binding': 'binding',
        '--grant': 'grant',
        '--by': 'by',
        '--db': 'db',
        '--actor': 'actor',
        '--issuer': 'issuer',
        '--to': 'to',
        '--hash': 'hash',
        '--viewer': 'viewer',
        '--query': 'query',
        '--repo': 'repo',
        '--repo-root': 'repoRoot',
        '--stack': 'stack',
        '--channel': 'channel',
        '--ports': 'ports',
        '--as-of': 'asOf',
        '--sample': 'sample',
        '--baseline': 'baseline',
        '--dirs': 'dirs'
    };

    const consumeNextArgValue = (flagToken, idx) => {
        if (idx + 1 >= argv.length) {
            flags.missingValueFlags.push(flagToken);
            return { nextIdx: idx, value: '' };
        }
        const nextRaw = String(argv[idx + 1] ?? '');
        if (
            nextRaw.startsWith('--') ||
            (nextRaw.startsWith('-') && nextRaw.length > 1 && !/^-\d/.test(nextRaw) && !nextRaw.startsWith('-{') && !nextRaw.startsWith('-['))
        ) {
            flags.missingValueFlags.push(flagToken);
            return { nextIdx: idx, value: '' };
        }
        const val = nextRaw.trim();
        if (!val) {
            flags.missingValueFlags.push(flagToken);
            return { nextIdx: idx + 1, value: '' };
        }
        return { nextIdx: idx + 1, value: val };
    };

    for (let i = 0; i < argv.length; i++) {
        const token = String(argv[i] ?? '');
        if (!token.startsWith('-')) {
            positionals.push(token);
            continue;
        }

        if (token === '--json') {
            flags.json = true;
        } else if (token === '--force' || token === '-f') {
            flags.force = true;
        } else if (token === '--dry-run') {
            flags.dryRun = true;
        } else if (token === '--portable') {
            flags.portable = true;
        } else if (token === '--strict-stale') {
            flags.strictStale = true;
        } else if (token === '--help' || token === '-h') {
            flags.help = true;
        } else if (token === '--runtime') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            flags.runtime = c.value;
        } else if (token.startsWith('--runtime=')) {
            const val = token.slice('--runtime='.length).trim();
            if (!val) flags.missingValueFlags.push('--runtime');
            else flags.runtime = val;
        } else if (token === '--name') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            flags.name = c.value;
        } else if (token.startsWith('--name=')) {
            const val = token.slice('--name='.length).trim();
            if (!val) flags.missingValueFlags.push('--name');
            else flags.name = val;
        } else if (token === '--port') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            if (c.value) flags.port = Number(c.value);
        } else if (token.startsWith('--port=')) {
            const rawVal = token.slice('--port='.length).trim();
            if (!rawVal) flags.missingValueFlags.push('--port');
            else flags.port = Number(rawVal);
        } else if (token === '--min-projects') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            if (c.value) flags.minProjects = Number(c.value);
        } else if (token.startsWith('--min-projects=')) {
            const rawVal = token.slice('--min-projects='.length).trim();
            if (!rawVal) flags.missingValueFlags.push('--min-projects');
            else flags.minProjects = Number(rawVal);
        } else if (token === '--expires-days') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            if (c.value) flags.expiresDays = Number(c.value);
        } else if (token.startsWith('--expires-days=')) {
            const rawVal = token.slice('--expires-days='.length).trim();
            if (!rawVal) flags.missingValueFlags.push('--expires-days');
            else flags.expiresDays = Number(rawVal);
        } else if (token === '--auth-token') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            if (c.value) flags.authTokens.push(c.value);
        } else if (token.startsWith('--auth-token=')) {
            const tok = token.slice('--auth-token='.length).trim();
            if (!tok) flags.missingValueFlags.push('--auth-token');
            else flags.authTokens.push(tok);
        } else if (token === '--cors-origin') {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            if (c.value) flags.corsOrigins.push(c.value);
        } else if (token.startsWith('--cors-origin=')) {
            const orig = token.slice('--cors-origin='.length).trim();
            if (!orig) flags.missingValueFlags.push('--cors-origin');
            else flags.corsOrigins.push(orig);
        } else if (Object.hasOwn(stringFlagMap, token)) {
            const c = consumeNextArgValue(token, i);
            i = c.nextIdx;
            flags[stringFlagMap[token]] = c.value;
        } else {
            const eqIdx = token.indexOf('=');
            if (eqIdx > 0) {
                const prefix = token.slice(0, eqIdx);
                if (Object.hasOwn(stringFlagMap, prefix)) {
                    const val = token.slice(eqIdx + 1).trim();
                    if (!val) {
                        flags.missingValueFlags.push(prefix);
                    } else {
                        flags[stringFlagMap[prefix]] = val;
                    }
                    continue;
                }
            }
            flags.unknownFlags.push(token);
        }
    }

    return { positionals, flags };
}

function readJsonFileOrInline(rawValue, { allowInline = false, label = 'JSON input' } = {}) {
    const clean = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!clean) {
        return { ok: false, code: 'MISSING_JSON_INPUT', message: `${label} is required` };
    }
    const candidateAbs = path.resolve(clean);
    let stat = null;
    try {
        stat = fs.statSync(candidateAbs);
    } catch {
        stat = null;
    }
    if (stat) {
        if (!stat.isFile()) {
            return { ok: false, code: 'INVALID_FILE_PATH', message: `${label} path is not a regular file: ${candidateAbs}` };
        }
        try {
            const text = fs.readFileSync(candidateAbs, 'utf8');
            return { ok: true, value: JSON.parse(text) };
        } catch (err) {
            return { ok: false, code: 'INVALID_JSON', message: `Failed to parse ${label} file "${candidateAbs}": ${err.message}` };
        }
    }
    if (allowInline && (clean.startsWith('{') || clean.startsWith('[') || clean.startsWith('"') || clean === 'null' || clean === 'true' || clean === 'false' || /^-?\d/.test(clean))) {
        try {
            return { ok: true, value: JSON.parse(clean) };
        } catch (err) {
            return { ok: false, code: 'INVALID_JSON', message: `Failed to parse inline ${label}: ${err.message}` };
        }
    }
    return { ok: false, code: 'ENOENT', message: `${label} file not found: ${candidateAbs}` };
}

function collectAuditFiles(targetPath) {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
        if (isExemptAuditPath(targetPath, { isDirectory: false })) {
            return [];
        }
        return [targetPath];
    }
    if (!stat.isDirectory()) {
        return [];
    }
    if (isExemptAuditPath(targetPath, { isDirectory: true })) {
        return [];
    }

    const discovered = [];
    const walk = (dirPath) => {
        const entries = fs
            .readdirSync(dirPath, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        if (entries.some((d) => d.name === 'pyvenv.cfg')) {
            return;
        }

        for (const entry of entries) {
            if (entry.isDirectory()) {
                const childAbs = path.resolve(dirPath, entry.name);
                if (SKIP_DIRECTORIES.has(entry.name) || isExemptAuditPath(childAbs, { isDirectory: true })) {
                    continue;
                }
                walk(childAbs);
                continue;
            }
            if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                const fileAbs = path.join(dirPath, entry.name);
                if (SCAN_EXTENSIONS.has(ext) && !isExemptAuditPath(fileAbs, { isDirectory: false })) {
                    discovered.push(fileAbs);
                }
            }
        }
    };

    walk(targetPath);
    return discovered;
}

function serializeArchetype(arch) {
    const files = Object.keys(arch.renderFiles({ projectName: 'sample-app', port: 3000 }));
    return {
        id: arch.id,
        title: arch.title,
        runtime: arch.runtime,
        description: arch.description,
        bricks: [...arch.bricks],
        files
    };
}

function emitResponse(payload, jsonMode, humanLines = [], writeOut = console.log, writeErr = console.error) {
    if (jsonMode) {
        writeOut(JSON.stringify(payload, null, 2));
        return payload;
    }

    if (!payload.ok) {
        writeErr(`Error [${payload.error.code}]: ${payload.error.message}`);
        return payload;
    }

    for (const line of humanLines) {
        writeOut(line);
    }
    return payload;
}

/**
 * Execute the `krusch-lego` CLI against `argv`.
 *
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {{ stdout?: Function, stderr?: Function }} [io={}]
 * @returns {Promise<{ exitCode: number, payload: object }>}
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
    const writeOut = io.stdout || ((line) => console.log(line));
    const writeErr = io.stderr || ((line) => console.error(line));
    const { positionals, flags } = parseCliArgs(argv);
    const command = positionals[0] || (flags.help ? 'help' : '');

    if (!command || command === 'help' || flags.help) {
        const helpLines = [
            'krusch-lego - Sovereign Toolkit Brick & Archetype CLI',
            '',
            'Usage:',
            '  krusch-lego list [--runtime <node|python|react|edge>] [--json]',
            '  krusch-lego inspect <brickOrArchetypeId> [--json]',
            '  krusch-lego stamp <archetype> [targetDir] [--name <projectName>] [--port <port>] [--force] [--dry-run] [--json]',
            '  krusch-lego audit <fileOrDir> [--json]',
            '  krusch-lego scout [projectsDir] [--min-projects <n>] [--portable] [--json]',
            '  krusch-lego keygen [--out <dir>] [--json]',
            '  krusch-lego seal <specJsonPath> [--out <bundlePath>] [--key <privateKeyPemPath>] [--db <sqlitePath>] [--json]',
            '  krusch-lego verify <bundlePath> [--pub-key <publicKeyPemPath>] [--json]',
            '  krusch-lego try <bundlePath> --input <jsonOrFile> [--binding <jsonFile>] [--json]',
            '  krusch-lego adopt <bundlePath> [targetRepoDir] [--binding <file>] [--stack <stackSlug>] [--sample <jsonFile>] [--grant <grantId>] [--by <memberId>] [--db <sqlitePath>] [--json]',
            '  krusch-lego suggest <brickId> --db <sqlitePath> --actor <memberId> [--repo-root <dir>] [--json]',
            '  krusch-lego share <brickId> --db <sqlitePath> --issuer <memberId> --to <csvRecipients> [--hash <sourceHash>] [--expires-days <n>] [--json]',
            '  krusch-lego revoke <grantId> --db <sqlitePath> --actor <memberId> [--json]',
            '  krusch-lego inbox --db <sqlitePath> --viewer <memberId> [--query <q>] [--json]',
            '  krusch-lego hub [--db <sqlitePath>] [--port <port>] [--repo <dir>] [--auth-token <token>] [--cors-origin <origin>] [--json]',
            '  krusch-lego mcp [--db <sqlitePath>]',
            '  krusch-lego blast-radius <changedFileCsv> [repoDir] [--json]',
            '  krusch-lego fanout <tasksJsonPath> [repoDir] [--json]',
            '  krusch-lego ontology <inspect|check|compose|bind> [args] [--stack <stackSlug>] [--channel <channelId>] [--ports <csvPorts>] [--sample <jsonPath>] [--json]',
            '  krusch-lego ratchet [targetDir] [--dirs <csv>] [--baseline <jsonPath>] [--strict-stale] [--json]'
        ];
        const payload = okOut('Displayed krusch-lego usage', {
            commands: [
                'list',
                'inspect',
                'stamp',
                'audit',
                'scout',
                'keygen',
                'seal',
                'verify',
                'try',
                'adopt',
                'suggest',
                'share',
                'revoke',
                'inbox',
                'hub',
                'mcp',
                'blast-radius',
                'fanout',
                'ontology',
                'ratchet'
            ],
            runtimes: [...VALID_RUNTIMES]
        });
        emitResponse(payload, flags.json, helpLines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (flags.missingValueFlags.length > 0) {
        const payload = errOut(
            'MISSING_FLAG_VALUE',
            `Missing argument value for flag(s): ${flags.missingValueFlags.join(', ')}`,
            { flags: flags.missingValueFlags }
        );
        emitResponse(payload, flags.json, [], writeOut, writeErr);
        return { exitCode: 1, payload };
    }

    if (flags.unknownFlags.length > 0) {
        const payload = errOut(
            'UNKNOWN_FLAG',
            `Unknown CLI flag(s): ${flags.unknownFlags.join(', ')}`,
            { flags: flags.unknownFlags }
        );
        emitResponse(payload, flags.json, [], writeOut, writeErr);
        return { exitCode: 1, payload };
    }

    if (command === 'list') {
        if (flags.runtime && !VALID_RUNTIMES.has(flags.runtime.toLowerCase())) {
            const payload = errOut(
                'INVALID_RUNTIME',
                `Invalid --runtime "${flags.runtime}". Valid runtimes: ${[...VALID_RUNTIMES].join(', ')}`
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        const bricks = listLegoBricks({ runtime: flags.runtime });
        const archetypes = listArchetypes({ runtime: flags.runtime }).map(serializeArchetype);
        const summary = `Listed ${bricks.length} Lego brick(s) and ${archetypes.length} project archetype(s)`;
        const payload = okOut(summary, {
            runtime: flags.runtime ? flags.runtime.toLowerCase() : null,
            bricks,
            archetypes
        });

        const lines = [
            `=== Runtime Bricks (${bricks.length}) ===`,
            ...bricks.map(
                (b) => `  - ${b.id.padEnd(15)} [${b.runtime.padEnd(6)}] ${b.importPath} :: ${b.summary}`
            ),
            '',
            `=== Project Archetypes (${archetypes.length}) ===`,
            ...archetypes.map(
                (a) => `  - ${a.id.padEnd(23)} [${a.runtime.padEnd(6)}] ${a.title} (${a.files.length} files)`
            )
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'inspect') {
        const targetId = positionals[1] || '';
        if (!targetId) {
            const payload = errOut('MISSING_ID', 'Usage: krusch-lego inspect <brickOrArchetypeId> [--json]');
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        const brick = getLegoBrick(targetId);
        if (brick) {
            const payload = okOut(`Inspected Lego brick "${brick.id}"`, {
                kind: 'brick',
                brick
            });
            const lines = [
                `Brick:        ${brick.id} (${brick.runtime})`,
                `Import Path:  ${brick.importPath}`,
                `Exports:      ${brick.exports.join(', ')}`,
                `Summary:      ${brick.summary}`,
                `Replaces:     ${brick.antiPatternDescription}`,
                '',
                'Snippet:',
                brick.snippet
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        }

        const archetype = getArchetype(targetId);
        if (archetype) {
            const serialized = serializeArchetype(archetype);
            const payload = okOut(`Inspected project archetype "${archetype.id}"`, {
                kind: 'archetype',
                archetype: serialized
            });
            const lines = [
                `Archetype:    ${serialized.id} (${serialized.runtime})`,
                `Title:        ${serialized.title}`,
                `Description:  ${serialized.description}`,
                `Bricks:       ${serialized.bricks.join(', ')}`,
                `Files (${serialized.files.length}):`,
                ...serialized.files.map((f) => `  - ${f}`)
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        }

        const validBricks = listLegoBricks().map((b) => b.id);
        const validArchetypes = listArchetypes().map((a) => a.id);
        const payload = errOut(
            'NOT_FOUND',
            `Unknown brick or archetype "${targetId}". Bricks: [${validBricks.join(', ')}]; Archetypes: [${validArchetypes.join(', ')}]`,
            { validBricks, validArchetypes }
        );
        emitResponse(payload, flags.json, [], writeOut, writeErr);
        return { exitCode: 1, payload };
    }

    if (command === 'stamp') {
        const archetypeId = positionals[1] || '';
        const targetDir = positionals[2] || process.cwd();
        if (!archetypeId) {
            const payload = errOut(
                'MISSING_ARCHETYPE',
                'Usage: krusch-lego stamp <archetype> [targetDir] [--name <projectName>] [--port <port>] [--force] [--dry-run] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        try {
            const result = await scaffoldProject(targetDir, {
                archetype: archetypeId,
                projectName: flags.name,
                port: flags.port ?? 3000,
                force: flags.force,
                dryRun: flags.dryRun,
                quiet: true
            });
            const payload = okOut(result.summary, result.data);
            const lines = [
                result.summary,
                `Target: ${result.data.targetDir}`,
                ...(result.data.createdFiles.length > 0
                    ? [`Created (${result.data.createdFiles.length}): ${result.data.createdFiles.join(', ')}`]
                    : []),
                ...(result.data.skippedFiles.length > 0
                    ? [`Skipped (${result.data.skippedFiles.length}): ${result.data.skippedFiles.join(', ')}`]
                    : [])
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        } catch (err) {
            const payload = errOut('STAMP_ERROR', err.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
    }

    if (command === 'audit') {
        const rawTarget = positionals[1] || process.cwd();
        const resolvedTarget = path.resolve(rawTarget);
        if (!fs.existsSync(resolvedTarget)) {
            const payload = errOut('ENOENT', `Audit target does not exist: ${resolvedTarget}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        const files = collectAuditFiles(resolvedTarget);
        const fileEntries = files.map((filePath) => ({
            filePath,
            code: fs.readFileSync(filePath, 'utf-8').slice(0, 1_048_576)
        }));
        const coverage = scoreLegoBrickCoverage(fileEntries);
        const {
            flaggedFiles: flaggedFileCount,
            findings,
            sealedFiles,
            sealedBrickIds,
            sealedTouchpoints,
            recommendedBrickIds,
            sealedCoverageRatio,
            breakerTripped,
            estimatedAuditTokensSaved
        } = coverage.data;

        const lockAudit = fs.statSync(resolvedTarget).isDirectory()
            ? auditRepoBrickLocks(resolvedTarget)
            : { ok: true, data: { lockfilePresent: false, lockedBrickCount: 0, clean: true, findings: [] } };
        const brickLockFindings = Array.isArray(lockAudit.data?.findings)
            ? lockAudit.data.findings.map((lf) => ({
                  filePath: lf.filePath || path.join(resolvedTarget, lf.relativePath || '.brick-lock.json'),
                  ruleId: lf.ruleId || lf.code || 'BRICK_LOCK_DRIFT',
                  brickId: lf.brickId || 'brick-exchange',
                  importPath: '@krusch/toolkit/brick-exchange',
                  severity: 'error',
                  message: lf.message || 'Vendored sealed brick drifted from .brick-lock.json attestation'
              }))
            : [];

        const allFindings = [...findings, ...brickLockFindings];
        const clean = allFindings.length === 0;
        const summary = clean
            ? `Audited ${files.length} file(s): zero hand-rolled boilerplate findings`
            : `Audited ${files.length} file(s): found ${allFindings.length} finding(s) (${findings.length} boilerplate, ${brickLockFindings.length} brick-lock drift)`;

        const payload = okOut(summary, {
            target: resolvedTarget,
            scannedFiles: files.length,
            flaggedFiles: flaggedFileCount + brickLockFindings.length,
            clean,
            sealedFiles,
            sealedBrickIds,
            sealedTouchpoints,
            recommendedBrickIds,
            sealedCoverageRatio,
            breakerTripped: breakerTripped || brickLockFindings.length > 0,
            estimatedAuditTokensSaved,
            brickLockStatus: lockAudit.data,
            findings: allFindings
        });

        const lines = [
            summary,
            ...allFindings.map(
                (f) => `  - [${f.ruleId}] ${f.filePath} -> use ${f.importPath}: ${f.message}`
            )
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'scout') {
        const rawProjectsRoot = positionals[1] || DEFAULT_PROJECTS_ROOT;
        const resolvedProjectsRoot = path.resolve(rawProjectsRoot);
        if (flags.minProjects !== undefined && (!Number.isInteger(flags.minProjects) || flags.minProjects < 1)) {
            const payload = errOut(
                'INVALID_MIN_PROJECTS',
                `Invalid --min-projects "${flags.minProjects}". Expected a positive integer >= 1.`
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        const scoutRes = scoutHomelabLegoCandidates(resolvedProjectsRoot, {
            minProjects: flags.minProjects ?? 3,
            portablePaths: flags.portable
        });

        if (!scoutRes.ok) {
            const payload = errOut(
                scoutRes.error?.code || 'SCOUT_FAILED',
                scoutRes.error?.message || 'Failed to scout Lego candidates',
                scoutRes.error?.details ?? null
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }

        const payload = okOut(scoutRes.summary, scoutRes.data);
        const { adoptionFindings, candidateClusters, ruleOfThreeThreshold } = scoutRes.data;
        const lines = [
            scoutRes.summary,
            '',
            `=== Existing Lego Adoption Opportunities (${adoptionFindings.length} project(s)) ===`,
            ...adoptionFindings.slice(0, 15).map(
                (f) => `  - [LEGO-ADOPT] ${f.project} (${f.findingCount} hit(s)) -> ${f.recommendedBricks.join(', ')}`
            ),
            '',
            `=== Cross-Repo Candidate Clusters (Rule-of-${ruleOfThreeThreshold}) ===`,
            ...candidateClusters.map(
                (c) => `  - [${c.status}] ${c.id} (${c.projectCount} project(s): ${c.projects.slice(0, 5).join(', ')}${c.projects.length > 5 ? '...' : ''}) -> ${c.proposedBrickImport}`
            )
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'keygen') {
        const keyRes = generateBrickSigningKeyPair();
        if (!keyRes.ok) {
            emitResponse(keyRes, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload: keyRes };
        }
        let savedPaths = null;
        if (flags.out) {
            const outDir = path.resolve(flags.out);
            const privPath = path.join(outDir, 'brick-signing.key.pem');
            const pubPath = path.join(outDir, 'brick-signing.pub.pem');
            const inspectDest = (p) => {
                try {
                    const st = fs.lstatSync(p);
                    return { exists: true, isSymlink: st.isSymbolicLink(), isFile: st.isFile(), error: null };
                } catch (err) {
                    if (err?.code === 'ENOENT') {
                        return { exists: false, isSymlink: false, isFile: false, error: null };
                    }
                    return { exists: true, isSymlink: false, isFile: false, error: err };
                }
            };
            const privStat = inspectDest(privPath);
            const pubStat = inspectDest(pubPath);
            if (privStat.error || pubStat.error) {
                const firstErr = privStat.error || pubStat.error;
                const payload = errOut(
                    'IO_ERROR',
                    `Failed to inspect signing key destination(s) in ${outDir}: ${firstErr.message}`,
                    { privateKeyPath: privPath, publicKeyPath: pubPath }
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            if (privStat.isSymlink || pubStat.isSymlink) {
                const payload = errOut(
                    'SYMLINK_REFUSED',
                    `Refusing to write signing key file(s) to symbolic link destination in ${outDir}`,
                    { privateKeyPath: privPath, publicKeyPath: pubPath }
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            if ((privStat.exists && !privStat.isFile) || (pubStat.exists && !pubStat.isFile)) {
                const payload = errOut(
                    'IO_ERROR',
                    `Refusing to overwrite non-regular signing key destination in ${outDir}`,
                    { privateKeyPath: privPath, publicKeyPath: pubPath }
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            if (!flags.force && (privStat.exists || pubStat.exists)) {
                const payload = errOut(
                    'KEY_FILE_EXISTS',
                    `Refusing to overwrite existing signing key file(s) in ${outDir} (pass --force to overwrite)`,
                    { privateKeyPath: privPath, publicKeyPath: pubPath }
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            let wrotePriv = false;
            const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
            const privTmp = `${privPath}.${nonce}.tmp`;
            const pubTmp = `${pubPath}.${nonce}.tmp`;
            const privBak = `${privPath}.${nonce}.bak`;
            let wrotePrivTmp = false;
            let wrotePubTmp = false;
            let backedUpPriv = false;
            let privExistedBefore = false;
            let renamedPriv = false;
            let replacedBothKeys = false;
            let backupCleanupErr = null;
            try {
                fs.mkdirSync(outDir, { recursive: true });
                if (flags.force) {
                    fs.writeFileSync(privTmp, keyRes.data.privateKeyPem, { mode: 0o600, flag: 'wx' });
                    wrotePrivTmp = true;
                    fs.writeFileSync(pubTmp, keyRes.data.publicKeyPem, { encoding: 'utf8', flag: 'wx' });
                    wrotePubTmp = true;
                    const recheckPriv = inspectDest(privPath);
                    const recheckPub = inspectDest(pubPath);
                    if (recheckPriv.isSymlink || recheckPub.isSymlink) {
                        const symErr = new Error('Destination became a symbolic link during key generation');
                        symErr.code = 'SYMLINK_REFUSED';
                        throw symErr;
                    }
                    if (recheckPriv.exists) {
                        const oldPrivStat = fs.lstatSync(privPath);
                        if (oldPrivStat.isSymbolicLink()) {
                            const symErr = new Error('Destination became a symbolic link during key generation');
                            symErr.code = 'SYMLINK_REFUSED';
                            throw symErr;
                        }
                        const oldPrivBytes = fs.readFileSync(privPath);
                        const oldPrivMode = oldPrivStat.mode & 0o777;
                        try {
                            fs.writeFileSync(privBak, oldPrivBytes, { mode: 0o600, flag: 'wx' });
                            backedUpPriv = true;
                            if (oldPrivMode && oldPrivMode !== 0o600) {
                                fs.chmodSync(privBak, oldPrivMode);
                            }
                            privExistedBefore = true;
                        } catch (bakErr) {
                            // If writeFileSync created a partial backup before throwing (anything other than EEXIST),
                            // mark it for cleanup in the catch block.
                            if (bakErr?.code !== 'EEXIST') {
                                backedUpPriv = true;
                            }
                            throw bakErr;
                        }
                    }
                    fs.renameSync(privTmp, privPath);
                    wrotePrivTmp = false;
                    renamedPriv = true;
                    fs.renameSync(pubTmp, pubPath);
                    wrotePubTmp = false;
                    replacedBothKeys = true;
                    if (backedUpPriv) {
                        try {
                            fs.unlinkSync(privBak);
                            backedUpPriv = false;
                        } catch (cleanupErr) {
                            backupCleanupErr = cleanupErr;
                            throw cleanupErr;
                        }
                    }
                } else {
                    fs.writeFileSync(privPath, keyRes.data.privateKeyPem, { mode: 0o600, flag: 'wx' });
                    wrotePriv = true;
                    fs.writeFileSync(pubPath, keyRes.data.publicKeyPem, { encoding: 'utf8', flag: 'wx' });
                }
            } catch (err) {
                let rollbackFailed = false;
                let rollbackErr = null;
                if (replacedBothKeys && backupCleanupErr) {
                    const payload = errOut(
                        'IO_ERROR',
                        `Signing keys were replaced, but failed to remove private-key backup ${privBak}: ${backupCleanupErr.message}`,
                        {
                            privateKeyPath: privPath,
                            publicKeyPath: pubPath,
                            backupPath: privBak,
                            keysReplaced: true,
                            backupCleanupFailed: true,
                            backupCleanupError: backupCleanupErr.message
                        }
                    );
                    emitResponse(payload, flags.json, [], writeOut, writeErr);
                    return { exitCode: 1, payload };
                }
                if (renamedPriv && !replacedBothKeys) {
                    if (backedUpPriv) {
                        try {
                            fs.renameSync(privBak, privPath);
                            backedUpPriv = false;
                        } catch (rbErr) {
                            rollbackFailed = true;
                            rollbackErr = rbErr;
                        }
                    } else if (!privExistedBefore) {
                        try {
                            fs.unlinkSync(privPath);
                        } catch (rbErr) {
                            rollbackFailed = true;
                            rollbackErr = rbErr;
                        }
                    }
                }
                if (backedUpPriv && !renamedPriv) {
                    try {
                        fs.unlinkSync(privBak);
                        backedUpPriv = false;
                    } catch (bkErr) {
                        if (bkErr?.code === 'ENOENT') {
                            backedUpPriv = false;
                        } else {
                            backupCleanupErr = bkErr;
                        }
                    }
                }
                if (wrotePrivTmp) {
                    try {
                        fs.unlinkSync(privTmp);
                    } catch {}
                }
                if (wrotePubTmp) {
                    try {
                        fs.unlinkSync(pubTmp);
                    } catch {}
                }
                if (wrotePriv && !flags.force) {
                    try {
                        fs.unlinkSync(privPath);
                    } catch {}
                }
                const details = { privateKeyPath: privPath, publicKeyPath: pubPath };
                let message = `Failed to write signing key files: ${err.message}`;
                if (rollbackFailed) {
                    details.rollbackFailed = true;
                    details.rollbackError = rollbackErr?.message || String(rollbackErr);
                    details.incompleteState = true;
                    if (backedUpPriv) {
                        details.backupPath = privBak;
                        message = `Failed to write signing key files (${err.message}); rollback failed (${details.rollbackError}). Key pair is in an incomplete/mismatched state; original private-key backup remains at ${privBak}`;
                    } else {
                        message = `Failed to write signing key files (${err.message}); rollback failed (${details.rollbackError}). Key pair is in an incomplete state at ${privPath}`;
                    }
                } else if (backupCleanupErr) {
                    details.backupCleanupFailed = true;
                    details.backupCleanupError = backupCleanupErr?.message || String(backupCleanupErr);
                    details.backupPath = privBak;
                    message = `Failed to write signing key files (${err.message}); failed to remove private-key backup ${privBak}: ${details.backupCleanupError}`;
                }
                const payload = errOut(
                    err?.code === 'EEXIST'
                        ? 'KEY_FILE_EXISTS'
                        : err?.code === 'SYMLINK_REFUSED'
                          ? 'SYMLINK_REFUSED'
                          : 'IO_ERROR',
                    message,
                    details
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            savedPaths = { privateKeyPath: privPath, publicKeyPath: pubPath };
        }
        const payload = okOut(keyRes.summary, {
            ...keyRes.data,
            ...(savedPaths ? savedPaths : {})
        });
        const lines = [
            keyRes.summary,
            `Key ID: ${keyRes.data.keyId}`,
            ...(savedPaths ? [`Saved:  ${savedPaths.privateKeyPath}, ${savedPaths.publicKeyPath}`] : [])
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'seal') {
        const specPathRaw = positionals[1] || '';
        if (!specPathRaw) {
            const payload = errOut(
                'MISSING_SPEC',
                'Usage: krusch-lego seal <specJsonPath> [--out <bundlePath>] [--key <privateKeyPemPath>] [--db <sqlitePath>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const specAbs = path.resolve(specPathRaw);
        if (!fs.existsSync(specAbs)) {
            const payload = errOut('ENOENT', `Spec file not found: ${specAbs}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let specObj;
        try {
            specObj = JSON.parse(fs.readFileSync(specAbs, 'utf8'));
        } catch (err) {
            const payload = errOut('INVALID_JSON', `Failed to parse spec JSON: ${err.message}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let source = '';
        let privateKeyPem = '';
        try {
            source =
                typeof specObj.source === 'string'
                    ? specObj.source
                    : specObj.sourceFile
                      ? fs.readFileSync(path.resolve(path.dirname(specAbs), specObj.sourceFile), 'utf8')
                      : '';
        } catch (err) {
            const payload = errOut(err?.code === 'ENOENT' ? 'ENOENT' : 'IO_ERROR', `Failed to read spec sourceFile: ${err.message}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        try {
            privateKeyPem = flags.key
                ? fs.readFileSync(path.resolve(flags.key), 'utf8')
                : specObj.privateKeyPem || '';
        } catch (err) {
            const payload = errOut(err?.code === 'ENOENT' ? 'ENOENT' : 'IO_ERROR', `Failed to read signing key file: ${err.message}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const sealRes = await sealBrick({
            ...specObj,
            source,
            privateKeyPem
        });
        if (!sealRes.ok) {
            const payload = errOut(
                sealRes.error?.code || 'SEAL_FAILED',
                sealRes.error?.message || 'Brick failed verification gates',
                sealRes.error?.details ?? null
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let outPath = null;
        if (flags.out) {
            outPath = path.resolve(flags.out);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, JSON.stringify(sealRes.data.bundle, null, 2) + '\n', 'utf8');
        }
        let published = null;
        if (flags.db) {
            const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
            try {
                published = store.publishSealedBrick(sealRes.data.bundle, {
                    actorId: flags.actor || sealRes.data.bundle.authorId
                });
            } finally {
                store.close();
            }
            if (published && !published.ok) {
                const payload = errOut(
                    published.error?.code || 'PUBLISH_FAILED',
                    published.error?.message || 'Failed to publish sealed brick into --db store',
                    published.error?.details ?? null
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
        }
        const payload = okOut(sealRes.summary, {
            ...sealRes.data,
            ...(outPath ? { outPath } : {}),
            ...(published ? { published } : {})
        });
        const lines = [
            sealRes.summary,
            `Source Hash: ${sealRes.data.bundle.lineage.sourceHash}`,
            `Key ID:      ${sealRes.data.bundle.attestation.keyId}`,
            ...(outPath ? [`Bundle File: ${outPath}`] : [])
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'verify') {
        const bundlePathRaw = positionals[1] || '';
        if (!bundlePathRaw) {
            const payload = errOut(
                'MISSING_BUNDLE',
                'Usage: krusch-lego verify <bundlePath> [--pub-key <publicKeyPemPath>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const bundleParsed = readJsonFileOrInline(bundlePathRaw, { allowInline: false, label: 'Bundle' });
        if (!bundleParsed.ok) {
            const payload = errOut(bundleParsed.code, bundleParsed.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const bundle = bundleParsed.value;
        let trustedPublicKeyPem = null;
        if (flags.pubKey) {
            try {
                trustedPublicKeyPem = fs.readFileSync(path.resolve(flags.pubKey), 'utf8');
            } catch (err) {
                const payload = errOut(
                    err?.code === 'ENOENT' ? 'ENOENT' : 'IO_ERROR',
                    `Failed to read public key file: ${err.message}`
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
        }
        const verifyRes = verifyBrickBundle(bundle, { trustedPublicKeyPem });
        if (!verifyRes.ok) {
            const payload = errOut(
                verifyRes.error?.code || 'VERIFY_FAILED',
                verifyRes.error?.message || 'Bundle verification failed',
                verifyRes.error?.details ?? null
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const payload = okOut(verifyRes.summary, verifyRes.data);
        const lines = [
            verifyRes.summary,
            `Brick ID:    ${verifyRes.data.brickId}`,
            `Source Hash: ${verifyRes.data.sourceHash}`,
            `Key ID:      ${verifyRes.data.keyId}`
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'try') {
        const bundlePathRaw = positionals[1] || '';
        if (!bundlePathRaw || !flags.input) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego try <bundlePath> --input <jsonOrFile> [--binding <jsonFile>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const bundleParsed = readJsonFileOrInline(bundlePathRaw, { allowInline: false, label: 'Bundle' });
        if (!bundleParsed.ok) {
            const payload = errOut(bundleParsed.code, bundleParsed.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const inputParsed = readJsonFileOrInline(flags.input, { allowInline: true, label: '--input' });
        if (!inputParsed.ok) {
            const payload = errOut(inputParsed.code, inputParsed.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let binding = {};
        if (flags.binding) {
            const bindingParsed = readJsonFileOrInline(flags.binding, { allowInline: true, label: '--binding' });
            if (!bindingParsed.ok) {
                const payload = errOut(bindingParsed.code, bindingParsed.message);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            binding = bindingParsed.value;
        }
        const bundle = bundleParsed.value;
        const sampleInput = inputParsed.value;
        const tryRes = await tryBrickLocally({ bundle, binding, sampleInput });
        if (!tryRes.ok) {
            const payload = errOut(
                tryRes.error?.code || 'TRY_FAILED',
                tryRes.error?.message || 'Local sandbox verification failed',
                tryRes.error?.details ?? null
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const payload = okOut(tryRes.summary, tryRes.data);
        const lines = [
            tryRes.summary,
            `Duration: ${tryRes.data.durationMs} ms`,
            `Output:   ${JSON.stringify(tryRes.data.output)}`
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'adopt') {
        const bundlePathRaw = positionals[1] || '';
        const targetRepoDir = positionals[2] || process.cwd();
        if (!bundlePathRaw) {
            const payload = errOut(
                'MISSING_BUNDLE',
                'Usage: krusch-lego adopt <bundlePath> [targetRepoDir] [--binding <file>] [--stack <stackSlug>] [--sample <jsonFile>] [--grant <grantId>] [--by <memberId>] [--db <sqlitePath>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const bundleParsed = readJsonFileOrInline(bundlePathRaw, { allowInline: false, label: 'Bundle' });
        if (!bundleParsed.ok) {
            const payload = errOut(bundleParsed.code, bundleParsed.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const bundle = bundleParsed.value;
        let bindingSource = null;
        if (flags.binding) {
            const bindingAbs = path.resolve(flags.binding);
            let bindingStat = null;
            try {
                bindingStat = fs.statSync(bindingAbs);
            } catch {
                bindingStat = null;
            }
            if (!bindingStat || !bindingStat.isFile()) {
                const payload = errOut(
                    'ENOENT',
                    `Binding file not found or not a regular file: ${bindingAbs}`
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            try {
                bindingSource = fs.readFileSync(bindingAbs, 'utf8');
            } catch (err) {
                const payload = errOut(
                    err?.code === 'ENOENT' ? 'ENOENT' : 'IO_ERROR',
                    `Failed to read binding file: ${err.message}`
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
        }
        let localSample = undefined;
        if (flags.sample) {
            const sampleParsed = readJsonFileOrInline(flags.sample, { allowInline: true, label: '--sample' });
            if (!sampleParsed.ok) {
                const payload = errOut('INVALID_SAMPLE_JSON', sampleParsed.message);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            localSample = sampleParsed.value;
        }
        if (flags.db && flags.by) {
            const preStore = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
            try {
                const preVis = preStore.getVisibleBrick({
                    viewerId: flags.by,
                    brickId: bundle.brickId,
                    sourceHash: bundle.lineage?.sourceHash || null
                });
                if (!preVis.ok) {
                    const payload = errOut(
                        preVis.error?.code || 'ACCESS_DENIED',
                        preVis.error?.message || 'Brick access denied in --db store',
                        preVis.error?.details ?? null
                    );
                    emitResponse(payload, flags.json, [], writeOut, writeErr);
                    return { exitCode: 1, payload };
                }
            } finally {
                preStore.close();
            }
        }
        const adoptRes = await adoptBrickIntoRepo({
            bundle,
            targetRepoDir: path.resolve(targetRepoDir),
            bindingSource,
            targetStack: flags.stack || null,
            ...(localSample !== undefined ? { localSample } : {}),
            grantId: flags.grant || null,
            adoptedBy: flags.by || 'cli-dev'
        });
        if (!adoptRes.ok) {
            const payload = errOut(
                adoptRes.error?.code || 'ADOPT_FAILED',
                adoptRes.error?.message || 'Failed to adopt brick into repository',
                adoptRes.error?.details ?? null
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let ledgerRecord = null;
        if (flags.db && flags.by) {
            const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
            try {
                ledgerRecord = await store.recordAdoption({
                    userId: flags.by,
                    brickId: bundle.brickId,
                    sourceHash: bundle.lineage.sourceHash,
                    grantId: flags.grant || null,
                    bindingHash: adoptRes.data.bindingHash || '',
                    localChecksPassed: true
                });
            } finally {
                store.close();
            }
            if (ledgerRecord && !ledgerRecord.ok) {
                const payload = errOut(
                    ledgerRecord.error?.code || 'RECORD_ADOPTION_FAILED',
                    ledgerRecord.error?.message || 'Failed to record adoption in --db store',
                    ledgerRecord.error?.details ?? null
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
        }
        const payload = okOut(adoptRes.summary, {
            ...adoptRes.data,
            ...(ledgerRecord ? { ledgerRecord } : {})
        });
        const lines = [
            adoptRes.summary,
            `Entry:    ${adoptRes.data.entryPath}`,
            `Binding:  ${adoptRes.data.bindingPath}`,
            `Lockfile: ${adoptRes.data.lockfilePath}`
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'suggest') {
        const brickId = positionals[1] || '';
        if (!brickId || !flags.db || !flags.actor) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego suggest <brickId> --db <sqlitePath> --actor <memberId> [--repo-root <dir>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
        try {
            const res = await store.suggestRecipients({
                actorId: flags.actor,
                brickId,
                sourceHash: flags.hash || null,
                repoRoot: flags.repoRoot ? path.resolve(flags.repoRoot) : null
            });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'SUGGEST_FAILED', res.error?.message || 'Suggest failed');
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut(res.summary, res.data);
            const lines = [
                res.summary,
                ...res.data.suggestions.map(
                    (s) => `  - ${s.memberId} (${s.orgId}) [${s.deliveryChannel}] score=${s.score}: ${s.reason}`
                )
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        } finally {
            store.close();
        }
    }

    if (command === 'share') {
        const brickId = positionals[1] || '';
        const recipients = flags.to
            ? flags.to
                  .split(',')
                  .map((x) => x.trim())
                  .filter(Boolean)
            : [];
        if (!brickId || !flags.db || !flags.issuer || recipients.length === 0) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego share <brickId> --db <sqlitePath> --issuer <memberId> --to <csvRecipients> [--hash <sourceHash>] [--expires-days <n>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
        try {
            let sourceHash = flags.hash;
            if (!sourceHash) {
                const visible = store.getVisibleBrick({ viewerId: flags.issuer, brickId });
                if (visible.ok) {
                    sourceHash = visible.data.bundle.lineage.sourceHash;
                }
            }
            const days = Number.isFinite(flags.expiresDays) && flags.expiresDays > 0 ? flags.expiresDays : 30;
            const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
            const res = store.issueGrant({
                issuerId: flags.issuer,
                brickId,
                sourceHash,
                scope: 'federated',
                recipients,
                expiresAt
            });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'SHARE_FAILED', res.error?.message || 'Grant failed');
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut(res.summary, res.data);
            const lines = [
                res.summary,
                `Grant ID:   ${res.data.grant.id}`,
                `Recipients: ${res.data.grant.recipients.join(', ')}`,
                `Expires:    ${res.data.grant.expiresAt}`
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        } finally {
            store.close();
        }
    }

    if (command === 'revoke') {
        const grantId = positionals[1] || '';
        if (!grantId || !flags.db || !flags.actor) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego revoke <grantId> --db <sqlitePath> --actor <memberId> [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
        try {
            const res = store.revokeGrant({ actorId: flags.actor, grantId });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'REVOKE_FAILED', res.error?.message || 'Revoke failed');
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut(res.summary, res.data);
            emitResponse(payload, flags.json, [res.summary], writeOut, writeErr);
            return { exitCode: 0, payload };
        } finally {
            store.close();
        }
    }

    if (command === 'inbox') {
        if (!flags.db || !flags.viewer) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego inbox --db <sqlitePath> --viewer <memberId> [--query <q>] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
        try {
            const res = store.listVisibleBricks({ viewerId: flags.viewer, query: flags.query || '' });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'INBOX_FAILED', res.error?.message || 'Inbox failed');
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut(res.summary, res.data);
            const lines = [
                res.summary,
                ...res.data.bricks.map(
                    (b) =>
                        `  - ${b.brickId}@${String(b.lineage?.sourceHash || b.sourceHash || '').slice(0, 8)} (${b.orgId}) [${b.access?.mode || b.accessMode || 'authorized'}]`
                )
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        } finally {
            store.close();
        }
    }

    if (command === 'hub') {
        const dbPath = flags.db ? path.resolve(flags.db) : ':memory:';
        const listenPort = Number.isInteger(flags.port) && flags.port >= 0 ? flags.port : 4318;
        const allowedWorkspaceRoot = path.resolve(flags.repo || flags.repoRoot || process.cwd());
        const corsOrigins = flags.corsOrigins.length > 0 ? flags.corsOrigins : [];
        const authTokens = flags.authTokens.length > 0 ? flags.authTokens : null;
        const store = createBrickExchangeStore({ dbPath });
        const server = createBrickExchangeServer({
            store,
            allowedWorkspaceRoot,
            corsOrigins,
            authTokens
        });
        attachGracefulShutdown(server, [() => store.close()]);
        await new Promise((resolve) => server.listen(listenPort, '127.0.0.1', resolve));
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
        const payload = okOut(`Brick Exchange Hub listening on http://127.0.0.1:${actualPort}`, {
            port: actualPort,
            dbPath,
            consoleUrl: `http://127.0.0.1:${actualPort}/`
        });
        emitResponse(payload, flags.json, [payload.summary], writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'mcp') {
        const dbPath = flags.db ? path.resolve(flags.db) : ':memory:';
        const store = createBrickExchangeStore({ dbPath });
        await createBrickExchangeMcpServer({ store, connect: true });
        return { exitCode: 0, payload: okOut('Brick Exchange MCP server connected over stdio', { dbPath }) };
    }

    if (command === 'blast-radius') {
        const changedCsv = positionals[1] || '';
        const repoDir = positionals[2] || process.cwd();
        if (!changedCsv) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego blast-radius <changedFileCsv> [repoDir] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const changedFiles = changedCsv
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const res = analyzeBrickBlastRadius({ repoDir: path.resolve(repoDir), changedFiles });
        if (!res.ok) {
            const payload = errOut(res.error?.code || 'BLAST_RADIUS_FAILED', res.error?.message || 'Blast radius failed');
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const payload = okOut(res.summary, res.data);
        const lines = [
            res.summary,
            `Hop-1 Callers: ${res.data.hop1Dependents.join(', ') || '(none)'}`,
            `Hop-2 Callers: ${res.data.hop2Dependents.join(', ') || '(none)'}`,
            ...res.data.hopPaths.map((p) => `  Path: ${p}`)
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'fanout') {
        const tasksJsonPath = positionals[1] || '';
        const repoDir = positionals[2] || process.cwd();
        if (!tasksJsonPath) {
            const payload = errOut(
                'MISSING_ARGS',
                'Usage: krusch-lego fanout <tasksJsonPath> [repoDir] [--json]'
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const tasksParsed = readJsonFileOrInline(tasksJsonPath, { allowInline: false, label: 'Tasks JSON' });
        if (!tasksParsed.ok) {
            const payload = errOut(tasksParsed.code, tasksParsed.message);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const parsed = tasksParsed.value;
        const tasks = Array.isArray(parsed) ? parsed : parsed.tasks || [];
        const protectedFiles = Array.isArray(parsed?.protectedFiles) ? parsed.protectedFiles : [];
        const res = planAgentFanOut({
            repoDir: path.resolve(repoDir),
            tasks,
            protectedFiles
        });
        if (!res.ok) {
            const payload = errOut(res.error?.code || 'FANOUT_FAILED', res.error?.message || 'Fan-out plan failed', res.error?.details ?? null);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const payload = okOut(res.summary, res.data);
        const lines = [
            res.summary,
            ...res.data.waves.map(
                (w) => `  Wave ${w.wave} (${w.parallelizable ? 'parallel' : 'serial'}): ${w.taskIds.join(', ')}`
            )
        ];
        emitResponse(payload, flags.json, lines, writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    if (command === 'ontology') {
        const sub = (positionals[1] || 'inspect').toLowerCase();
        if (sub === 'inspect') {
            const filter = positionals[2] || flags.runtime || flags.query || '';
            const eqRes = resolveCrossStackCatalogEquivalents(filter);
            if (filter && !eqRes.ok) {
                const payload = errOut(
                    eqRes.error?.code || 'UNKNOWN_CATALOG_TARGET',
                    eqRes.error?.message || `Unknown catalog target "${filter}"`,
                    eqRes.error?.details ?? null
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut('Inspected 4-axis Brick Exchange ontology and cross-stack catalog', {
                stacks: ONTOLOGY_STACKS,
                ports: ONTOLOGY_DATA_PORTS,
                channels: ONTOLOGY_CHANNELS,
                moeProfiles: ONTOLOGY_MOE_PROFILES,
                crossStackEquivalents: CROSS_STACK_BRICK_EQUIVALENTS,
                catalogCoverage: eqRes.ok ? eqRes.data : null
            });
            const lines = [
                payload.summary,
                `Stacks (${Object.keys(ONTOLOGY_STACKS).length}): ${Object.keys(ONTOLOGY_STACKS).join(', ')}`,
                `Ports (${Object.keys(ONTOLOGY_DATA_PORTS).length}): ${Object.keys(ONTOLOGY_DATA_PORTS).join(', ')}`,
                `Channels (${Object.keys(ONTOLOGY_CHANNELS).length}): ${Object.keys(ONTOLOGY_CHANNELS).join(', ')}`,
                `MoE Profiles (${Object.keys(ONTOLOGY_MOE_PROFILES).length}): ${Object.keys(ONTOLOGY_MOE_PROFILES).join(', ')}`
            ];
            emitResponse(payload, flags.json, lines, writeOut, writeErr);
            return { exitCode: 0, payload };
        }

        if (sub === 'check') {
            const bundlePathRaw = positionals[2] || '';
            if (!bundlePathRaw) {
                const payload = errOut(
                    'MISSING_BUNDLE',
                    'Usage: krusch-lego ontology check <bundlePath> [--stack <stackSlug>] [--channel <channelId>] [--sample <jsonPathOrInline>] [--json]'
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const bundleParsed = readJsonFileOrInline(bundlePathRaw, { allowInline: false, label: 'Bundle' });
            if (!bundleParsed.ok) {
                const payload = errOut(bundleParsed.code, bundleParsed.message);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            let sampleData = undefined;
            if (flags.sample) {
                const sampleParsed = readJsonFileOrInline(flags.sample, { allowInline: true, label: '--sample' });
                if (!sampleParsed.ok) {
                    const payload = errOut(sampleParsed.code, sampleParsed.message);
                    emitResponse(payload, flags.json, [], writeOut, writeErr);
                    return { exitCode: 1, payload };
                }
                sampleData = sampleParsed.value;
            }
            const bundle = bundleParsed.value;
            const res = checkOntologyCompatibility({
                bundle,
                targetStack: flags.stack || 'node-esm',
                targetChannel: flags.channel || null,
                sampleData
            });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'ONTOLOGY_CHECK_FAILED', res.error?.message || 'Check failed', res.error?.details ?? null);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const payload = okOut(res.summary, res.data);
            emitResponse(payload, flags.json, [res.summary, `Bridge Mode: ${res.data.bridgeMode}`], writeOut, writeErr);
            return { exitCode: 0, payload };
        }

        if (sub === 'compose') {
            if (!flags.db || !flags.viewer) {
                const payload = errOut(
                    'MISSING_ARGS',
                    'Usage: krusch-lego ontology compose --db <sqlitePath> --viewer <memberId> [--stack <stackSlug>] [--channel <channelId>] [--ports <csvPorts>] [--as-of <YYYY-MM-DD>] [--json]'
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const requiredPorts = flags.ports
                ? flags.ports.split(',').map((s) => s.trim()).filter(Boolean)
                : [];
            const store = createBrickExchangeStore({ dbPath: path.resolve(flags.db) });
            try {
                const res = await store.planCrossStackComposition({
                    viewerId: flags.viewer,
                    targetStack: flags.stack || null,
                    targetChannel: flags.channel || null,
                    requiredPorts,
                    asOf: flags.asOf || null
                });
                if (!res.ok) {
                    const payload = errOut(res.error?.code || 'ONTOLOGY_COMPOSE_FAILED', res.error?.message || 'Compose failed', res.error?.details ?? null);
                    emitResponse(payload, flags.json, [], writeOut, writeErr);
                    return { exitCode: 1, payload };
                }
                const payload = okOut(res.summary, res.data);
                const lines = [
                    res.summary,
                    `Direct Matches: ${res.data.directMatches.length}`,
                    `2-Hop Chains:   ${res.data.compositions.length}`,
                    `Retired (SUPERSEDES): ${res.data.retiredSupersededBricks.length}`
                ];
                emitResponse(payload, flags.json, lines, writeOut, writeErr);
                return { exitCode: 0, payload };
            } finally {
                store.close();
            }
        }

        if (sub === 'bind') {
            const bundlePathRaw = positionals[2] || '';
            if (!bundlePathRaw) {
                const payload = errOut(
                    'MISSING_BUNDLE',
                    'Usage: krusch-lego ontology bind <bundlePath> [--stack <stackSlug>] [--sample <jsonPathOrInline>] [--out <adapterPath>] [--json]'
                );
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const bundleParsed = readJsonFileOrInline(bundlePathRaw, { allowInline: false, label: 'Bundle' });
            if (!bundleParsed.ok) {
                const payload = errOut(bundleParsed.code, bundleParsed.message);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            const sampleRaw = flags.sample || flags.input || '';
            let localSample = undefined;
            if (sampleRaw) {
                const sampleParsed = readJsonFileOrInline(sampleRaw, { allowInline: true, label: '--sample' });
                if (!sampleParsed.ok) {
                    const payload = errOut(sampleParsed.code, sampleParsed.message);
                    emitResponse(payload, flags.json, [], writeOut, writeErr);
                    return { exitCode: 1, payload };
                }
                localSample = sampleParsed.value;
            }
            const bundle = bundleParsed.value;
            const res = await synthesizeBrickBinding({
                bundle,
                targetStack: flags.stack || 'node-esm',
                localSample
            });
            if (!res.ok) {
                const payload = errOut(res.error?.code || 'ONTOLOGY_BIND_FAILED', res.error?.message || 'Bind failed', res.error?.details ?? null);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            if (flags.out) {
                const outAbs = path.resolve(flags.out);
                fs.mkdirSync(path.dirname(outAbs), { recursive: true });
                fs.writeFileSync(outAbs, res.data.adapterSource, 'utf8');
            }
            const payload = okOut(res.summary, res.data);
            emitResponse(
                payload,
                flags.json,
                [res.summary, `Adapter: ${res.data.adapterFileName} (${res.data.cascadeTierUsed})`],
                writeOut,
                writeErr
            );
            return { exitCode: 0, payload };
        }

        const payload = errOut(
            'UNKNOWN_ONTOLOGY_SUBCOMMAND',
            `Unknown ontology subcommand "${sub}". Expected: inspect, check, compose, bind`
        );
        emitResponse(payload, flags.json, [], writeOut, writeErr);
        return { exitCode: 1, payload };
    }

    if (command === 'ratchet') {
        const targetDir = path.resolve(positionals[1] || process.cwd());
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
            const payload = errOut('INVALID_TARGET_DIR', `Target directory does not exist: ${targetDir}`);
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        let baseline = { runtimeCycleGroups: [], layerViolations: {} };
        if (flags.baseline) {
            const parsedBaseline = readJsonFileOrInline(flags.baseline, { allowInline: false, label: '--baseline' });
            if (!parsedBaseline.ok) {
                const payload = errOut(parsedBaseline.code, parsedBaseline.message);
                emitResponse(payload, flags.json, [], writeOut, writeErr);
                return { exitCode: 1, payload };
            }
            baseline = parsedBaseline.value;
        }
        const dirs = flags.dirs
            ? flags.dirs.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;
        let scanned;
        let report;
        try {
            scanned = scanDirectoryImportGraph({
                rootDir: targetDir,
                ...(dirs ? { dirs } : {}),
                includeTests: false
            });
            report = evaluateImportRatchet({
                graph: scanned.graph,
                relativeEdges: scanned.relativeEdges,
                externalEdges: scanned.externalEdges,
                rules: DEFAULT_TOOLKIT_LAYER_RULES,
                baseline,
                strictStale: flags.strictStale
            });
        } catch (err) {
            const payload = errOut(
                'IMPORT_RATCHET_ERROR',
                `Import ratchet failed in ${targetDir}: ${err instanceof Error ? err.message : String(err)}`
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const data = {
            rootDir: targetDir,
            filesScanned: scanned.files.length,
            cycleCount: report.cycleGroups.length,
            cycleGroups: report.cycleGroups,
            layerViolations: report.layerViolations,
            failures: report.failures,
            stale: report.stale
        };
        if (!report.ok) {
            const payload = errOut(
                'IMPORT_RATCHET_FAILED',
                `Import ratchet failed in ${targetDir}: ${report.failures.length} regression(s), ${report.stale.length} stale entry(s)`,
                data
            );
            emitResponse(payload, flags.json, [], writeOut, writeErr);
            return { exitCode: 1, payload };
        }
        const summary = `Import ratchet clean across ${scanned.files.length} production files (${report.cycleGroups.length} cycle group(s))`;
        const payload = okOut(summary, data);
        emitResponse(payload, flags.json, [summary], writeOut, writeErr);
        return { exitCode: 0, payload };
    }

    const payload = errOut(
        'UNKNOWN_COMMAND',
        `Unknown command "${command}". Expected one of: list, inspect, stamp, audit, scout, keygen, seal, verify, try, adopt, suggest, share, revoke, inbox, hub, mcp, blast-radius, fanout, ontology, ratchet`
    );
    emitResponse(payload, flags.json, [], writeOut, writeErr);
    return { exitCode: 1, payload };
}

const isMain =
    Boolean(process.argv[1]) &&
    resolveRealPath(fileURLToPath(import.meta.url)) === resolveRealPath(process.argv[1]);
if (isMain) {
    try {
        const { exitCode } = await runCli(process.argv.slice(2));
        if (exitCode !== 0) {
            process.exitCode = exitCode;
        }
    } catch (err) {
        const rawArgs = process.argv.slice(2);
        const payload = errOut(
            err?.code === 'ENOENT' ? 'ENOENT' : 'CLI_ERROR',
            err instanceof Error ? err.message : String(err)
        );
        emitResponse(payload, rawArgs.includes('--json'), []);
        process.exitCode = 1;
    }
}

