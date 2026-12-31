#!/usr/bin/env node
/**
 * @file verify-import-ratchet.js
 * @description Shrink-only runtime circular-dependency & architectural layer ratchet gate
 * for `@krusch/toolkit` (powered by `@krusch/toolkit/ast`).
 *
 * Enforces:
 *   1. Zero runtime circular dependency groups across production toolkit bricks.
 *   2. `edge-zero-node`: `edge.js` / `edge/*` must stay Web-Standard pure (zero `node:*` or Node-only bricks).
 *   3. `react-zero-node`: `react.js` / `react/*` must never import `node:*` or server-only bricks.
 *   4. `no-barrel-back-import`: individual bricks must never import root `index.js`.
 */

import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDirectoryImportGraph, evaluateImportRatchet } from '../ast.js';
import { okEnvelope, errorEnvelope } from '../http.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOOLKIT_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_TOOLKIT_LAYER_RULES = Object.freeze([
    {
        id: 'edge-zero-node',
        why: 'Edge/Worker brick must stay Web-Standard pure (zero node:* builtins or Node-only bricks)',
        from: ['edge.js', /^edge\//],
        to: [
            /^node:/,
            (target, isRelative) => !isRelative && isBuiltin(target),
            'pg.js',
            'sqlite.js',
            'http.js',
            'mcp-server.js',
            'browser.js'
        ]
    },
    {
        id: 'react-zero-node',
        why: 'Browser React bricks must not import node:* builtins or server-only bricks',
        from: ['react.js', /^react\//],
        to: [
            /^node:/,
            (target, isRelative) => !isRelative && isBuiltin(target),
            'pg.js',
            'sqlite.js',
            'http.js',
            'mcp-server.js',
            'browser.js'
        ]
    },
    {
        id: 'no-barrel-back-import',
        why: 'Individual bricks must not import the root index.js barrel',
        from: (file) => file !== 'index.js',
        to: 'index.js'
    }
]);

export function verifyToolkitImportRatchet({
    rootDir = TOOLKIT_ROOT,
    rules = DEFAULT_TOOLKIT_LAYER_RULES,
    baseline = { runtimeCycleGroups: [], layerViolations: {} },
    strictStale = true
} = {}) {
    if (!rootDir || !fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
        return errorEnvelope(
            'INVALID_ROOT_DIR',
            `Import ratchet root directory does not exist or is not a directory: ${rootDir}`,
            { rootDir, failures: [], stale: [] },
            'verify_import_ratchet'
        );
    }
    let scanned;
    try {
        scanned = scanDirectoryImportGraph({
            rootDir,
            ignoreDirs: ['node_modules', '.git', 'dist', 'build', 'coverage', 'templates', 'types', 'scripts', 'bin', 'examples'],
            extensions: ['.js', '.mjs'],
            includeTests: false
        });
    } catch (err) {
        return errorEnvelope(
            'IMPORT_RATCHET_SCAN_ERROR',
            err instanceof Error ? err.message : String(err),
            { rootDir, failures: [], stale: [] },
            'verify_import_ratchet'
        );
    }
    const report = evaluateImportRatchet({
        graph: scanned.graph,
        relativeEdges: scanned.relativeEdges,
        externalEdges: scanned.externalEdges,
        rules,
        baseline,
        strictStale
    });
    const data = {
        rootDir,
        filesScanned: scanned.files.length,
        cycleCount: report.cycleGroups.length,
        cycleGroups: report.cycleGroups,
        layerViolations: report.layerViolations,
        failures: report.failures,
        stale: report.stale
    };
    if (!report.ok) {
        return errorEnvelope(
            'IMPORT_RATCHET_FAILED',
            `Import ratchet failed (${report.failures.length} regression(s), ${report.stale.length} stale baseline entry(s))`,
            data,
            'verify_import_ratchet'
        );
    }
    return okEnvelope(
        'verify_import_ratchet',
        `Import ratchet clean across ${scanned.files.length} production files (0 cycles, 0 layer violations)`,
        data
    );
}

function parseArgs(argv = process.argv.slice(2)) {
    const opts = { rootDir: TOOLKIT_ROOT, json: false, baselinePath: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--root' && argv[i + 1]) {
            opts.rootDir = path.resolve(argv[++i]);
        } else if (arg.startsWith('--root=')) {
            opts.rootDir = path.resolve(arg.slice('--root='.length));
        } else if (arg === '--baseline' && argv[i + 1]) {
            opts.baselinePath = path.resolve(argv[++i]);
        } else if (arg.startsWith('--baseline=')) {
            opts.baselinePath = path.resolve(arg.slice('--baseline='.length));
        }
    }
    return opts;
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
    const opts = parseArgs();
    const baseline = opts.baselinePath
        ? JSON.parse(fs.readFileSync(opts.baselinePath, 'utf8'))
        : { runtimeCycleGroups: [], layerViolations: {} };
    const result = verifyToolkitImportRatchet({ rootDir: opts.rootDir, baseline });
    if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
        console.log(`PASS: ${result.summary}`);
    } else {
        console.error(`FAIL: ${result.summary}`);
        const details = result.error?.details ?? {};
        for (const f of details.failures ?? []) console.error(`  - ${f}`);
        for (const s of details.stale ?? []) console.error(`  - [stale] ${s}`);
    }
    if (!result.ok) {
        process.exit(1);
    }
}
