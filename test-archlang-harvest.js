import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    createDeterministicStepMeter,
    evaluateSnapshotUpdateCommand,
    inspectRecursiveDeleteSymlinks,
} from './grounded-harness.js';

describe('ChanMeng666/archlang Harvest — 1. evaluateSnapshotUpdateCommand', () => {
    it('allows empty or non-string commands safely', () => {
        for (const candidate of ['', '   ', null, undefined, 42]) {
            const res = evaluateSnapshotUpdateCommand(candidate);
            assert.equal(res.allowed, true);
            assert.equal(res.code, null);
            assert.equal(res.runner, null);
            assert.equal(res.filter, null);
            assert.deepEqual(res.files, []);
            assert.equal(res.reason, null);
            assert.equal(res.correctivePrompt, null);
        }
    });

    it('blocks filtered snapshot updates across vitest, jest, and pytest wrappers', () => {
        const cases = [
            {
                cmd: 'vitest -u -t "renders floorplan"',
                runner: 'vitest',
                filter: 'renders floorplan',
                files: [],
            },
            {
                cmd: 'npx vitest run --update --testNamePattern="svg header" src/render.test.ts',
                runner: 'vitest',
                filter: 'svg header',
                files: ['src/render.test.ts'],
            },
            {
                cmd: 'bunx vitest --update=true -t=polygon tests/poly.spec.ts',
                runner: 'vitest',
                filter: 'polygon',
                files: ['tests/poly.spec.ts'],
            },
            {
                cmd: 'npm test -- -u -t "wall snap"',
                runner: 'vitest',
                filter: 'wall snap',
                files: [],
            },
            {
                cmd: 'npm --prefix packages/compiler run test -- --update -t lexer src/lexer.test.ts',
                runner: 'vitest',
                filter: 'lexer',
                files: ['src/lexer.test.ts'],
            },
            {
                cmd: 'pnpm --filter @arch/ui vitest -u -t modal',
                runner: 'vitest',
                filter: 'modal',
                files: [],
            },
            {
                cmd: 'npx jest --updateSnapshot --testNamePattern "auth token" src/auth.test.js',
                runner: 'jest',
                filter: 'auth token',
                files: ['src/auth.test.js'],
            },
            {
                cmd: 'pytest --snapshot-update -k "test_room_bounds" tests/test_room.py',
                runner: 'pytest',
                filter: 'test_room_bounds',
                files: ['tests/test_room.py'],
            },
            {
                cmd: 'python3 -m pytest --snapshot-update -k=test_door',
                runner: 'pytest',
                filter: 'test_door',
                files: [],
            },
            {
                cmd: 'uv run pytest --snapshot-update -ktest_window tests/test_win.py',
                runner: 'pytest',
                filter: 'test_window',
                files: ['tests/test_win.py'],
            },
        ];

        for (const tc of cases) {
            const res = evaluateSnapshotUpdateCommand(tc.cmd);
            assert.equal(res.allowed, false, `Expected blocked for: ${tc.cmd}`);
            assert.equal(res.code, 'SNAPSHOT_FILTERED_UPDATE');
            assert.equal(res.runner, tc.runner);
            assert.equal(res.filter, tc.filter);
            assert.deepEqual(res.files, tc.files);
            assert.equal(typeof res.reason, 'string');
            assert.ok(res.reason.length > 0);
            assert.equal(typeof res.correctivePrompt, 'string');
            assert.ok(res.correctivePrompt.length > 0);
        }
    });

    it('allows unfiltered updates, non-updating filters, and --update=false', () => {
        const unfiltered = evaluateSnapshotUpdateCommand('npx vitest run -u src/a.test.ts');
        assert.equal(unfiltered.allowed, true);
        assert.equal(unfiltered.runner, 'vitest');
        assert.equal(unfiltered.filter, null);
        assert.deepEqual(unfiltered.files, ['src/a.test.ts']);

        const filterOnly = evaluateSnapshotUpdateCommand('pytest -k "test_ wall" tests/test_wall.py');
        assert.equal(filterOnly.allowed, true);
        assert.equal(filterOnly.runner, 'pytest');
        assert.equal(filterOnly.filter, 'test_ wall');

        const explicitFalse = evaluateSnapshotUpdateCommand('vitest --update=false -t "wall"');
        assert.equal(explicitFalse.allowed, true);
        assert.equal(explicitFalse.runner, 'vitest');
        assert.equal(explicitFalse.filter, 'wall');
    });

    it('ignores mentions inside echo/git commit quotes, comments, and heredocs', () => {
        assert.equal(
            evaluateSnapshotUpdateCommand('echo "vitest -u -t foo"').allowed,
            true
        );
        assert.equal(
            evaluateSnapshotUpdateCommand('git commit -m "test: avoid vitest -u -t foo"').allowed,
            true
        );
        assert.equal(
            evaluateSnapshotUpdateCommand('vitest -u src/a.test.ts # -t commented_out').allowed,
            true
        );

        const heredocCmd = [
            'cat <<\'EOF\' > notes.md',
            'npx vitest -u -t "inside heredoc"',
            'pytest --snapshot-update -k "also inside heredoc"',
            'EOF',
            'npx vitest -u src/real.test.ts',
        ].join('\n');
        const heredocRes = evaluateSnapshotUpdateCommand(heredocCmd);
        assert.equal(heredocRes.allowed, true);
        assert.equal(heredocRes.runner, 'vitest');
        assert.deepEqual(heredocRes.files, ['src/real.test.ts']);

        // Preserves `#` inside quoted filter pattern
        const hashInPattern = evaluateSnapshotUpdateCommand('vitest -u -t "issue #42"');
        assert.equal(hashInPattern.allowed, false);
        assert.equal(hashInPattern.filter, 'issue #42');
    });

    it('detects violations inside pipelines, subshells, and bash -c', () => {
        assert.equal(
            evaluateSnapshotUpdateCommand('npm run build && npx vitest -u -t "partial"').allowed,
            false
        );
        assert.equal(
            evaluateSnapshotUpdateCommand('(cd packages/core && vitest -u -t "partial")').allowed,
            false
        );
        assert.equal(
            evaluateSnapshotUpdateCommand('bash -lc "pytest --snapshot-update -k test_one"').allowed,
            false
        );
    });

    it('consumes vitest/jest value-taking flags without polluting target files and enforces allowedScopedUpdates', () => {
        const cmd = 'npx vitest -c vitest.custom.ts --project unit --reporter dot --pool threads --exclude e2e -u -t "exact case" src/target.test.ts';
        const blocked = evaluateSnapshotUpdateCommand(cmd);
        assert.equal(blocked.allowed, false);
        assert.deepEqual(blocked.files, ['src/target.test.ts']);

        const scopedAllowed = evaluateSnapshotUpdateCommand(cmd, {
            allowedScopedUpdates: [
                { fileSubstring: 'src/target.test.ts', filter: 'exact case' },
            ],
        });
        assert.equal(scopedAllowed.allowed, true);
        assert.deepEqual(scopedAllowed.files, ['src/target.test.ts']);

        // Fails if a second unapproved file is included
        const mixedFiles = evaluateSnapshotUpdateCommand(`${cmd} src/other.test.ts`, {
            allowedScopedUpdates: [
                { fileSubstring: 'src/target.test.ts', filter: 'exact case' },
            ],
        });
        assert.equal(mixedFiles.allowed, false);

        // Never vacuously passes when files list is empty
        const suiteWide = evaluateSnapshotUpdateCommand('npx vitest -u -t "exact case"', {
            allowedScopedUpdates: [
                { fileSubstring: 'src/target.test.ts', filter: 'exact case' },
            ],
        });
        assert.equal(suiteWide.allowed, false);

        // WS1-O3: path traversal normalization prevents spoofing allowedScopedUpdates
        const spoofedTraversal = evaluateSnapshotUpdateCommand(
            'npx vitest -u -t "exact case" src/target.test.ts/../../src/other.test.ts',
            {
                allowedScopedUpdates: [
                    { fileSubstring: 'src/target.test.ts', filter: 'exact case' },
                ],
            }
        );
        assert.equal(spoofedTraversal.allowed, false);

        // WS1-C1: snake_case option keys and null/invalid options validation
        const snakeScoped = evaluateSnapshotUpdateCommand('npx vitest -u -t "exact case" src/target.test.ts', {
            allowed_scoped_updates: [
                { file_substring: 'src/target.test.ts', filter: 'exact case' },
            ],
        });
        assert.equal(snakeScoped.allowed, true);
        assert.equal(evaluateSnapshotUpdateCommand('vitest -u src/a.test.ts', null).allowed, true);
        assert.throws(() => evaluateSnapshotUpdateCommand('vitest -u', []), TypeError);
        assert.throws(() => evaluateSnapshotUpdateCommand('vitest -u', 'bash'), TypeError);
    });

    it('WS1-B1: detects command substitutions inside double quotes and escaped inner backticks', () => {
        const dblDollar = evaluateSnapshotUpdateCommand('OUT="$(vitest -u -t "issue #42")"');
        assert.equal(dblDollar.allowed, false);
        assert.equal(dblDollar.runner, 'vitest');
        assert.equal(dblDollar.filter, 'issue #42');

        const dblBacktick = evaluateSnapshotUpdateCommand('OUT="`vitest -u -t \\"foo\\"`"');
        assert.equal(dblBacktick.allowed, false);
        assert.equal(dblBacktick.runner, 'vitest');
        assert.equal(dblBacktick.filter, 'foo');

        const nestedBacktick = evaluateSnapshotUpdateCommand('X=`echo \\`vitest -u -t nested_bt\\``');
        assert.equal(nestedBacktick.allowed, false);
        assert.equal(nestedBacktick.filter, 'nested_bt');

        const pwshDollar = evaluateSnapshotUpdateCommand('$out = "$(vitest -u -t pwsh_sub)"', {
            shell: 'powershell',
        });
        assert.equal(pwshDollar.allowed, false);
        assert.equal(pwshDollar.filter, 'pwsh_sub');

        // Escaped literal \$(...) inside double quotes is not executed
        assert.equal(
            evaluateSnapshotUpdateCommand('echo "\\$(vitest -u -t literal)"').allowed,
            true
        );
    });

    it('WS1-B2: handles short-flag clusters, attached -t, runner-specific -w, and bare value-flag guards', () => {
        const cases = [
            { cmd: 'vitest -u -tfoo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest -ut foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest -utfoo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest -tu foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest -wu -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest -w -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'jest -iu -t foo', runner: 'jest', filter: 'foo' },
            { cmd: 'jest -w 4 -u -t foo', runner: 'jest', filter: 'foo' },
            { cmd: 'vitest --update-snapshots --test-name-pattern="bar"', runner: 'vitest', filter: 'bar' },
            { cmd: 'vitest --update-snapshots=true --test-name-pattern bar', runner: 'vitest', filter: 'bar' },
            { cmd: 'vitest --update-snapshot -t bar', runner: 'vitest', filter: 'bar' },
            { cmd: 'pytest --cov --snapshot-update -k foo', runner: 'pytest', filter: 'foo' },
            { cmd: 'pytest -vk test_alpha --snapshot-update', runner: 'pytest', filter: 'test_alpha' },
            { cmd: 'pytest -xvktest_beta --snapshot-update', runner: 'pytest', filter: 'test_beta' },
        ];

        for (const tc of cases) {
            const res = evaluateSnapshotUpdateCommand(tc.cmd);
            assert.equal(res.allowed, false, `Expected blocked for: ${tc.cmd}`);
            assert.equal(res.runner, tc.runner, `Runner mismatch for: ${tc.cmd}`);
            assert.equal(res.filter, tc.filter, `Filter mismatch for: ${tc.cmd}`);
            assert.deepEqual(res.files, [], `Unexpected files for: ${tc.cmd}`);
        }
    });

    it('WS1-B3: supports bun runner, @version specs, npm/pnpm post-script flags, and timeout/nice/command/bash/eval wrappers', () => {
        const blockedCmds = [
            { cmd: 'bun test -u -t foo', runner: 'bun', filter: 'foo' },
            { cmd: 'bun test --update-snapshots -t foo', runner: 'bun', filter: 'foo' },
            { cmd: 'bun run test -- -u -t foo', runner: 'bun', filter: 'foo' },
            { cmd: 'bun x vitest -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'npx vitest@latest -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm dlx jest@29.7.0 -u -t foo', runner: 'jest', filter: 'foo' },
            { cmd: 'npm test --silent -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'npm test -w @arch/ui -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm run --filter @arch/ui test -u -t modal', runner: 'vitest', filter: 'modal' },
            { cmd: 'timeout -k 5s --signal TERM --preserve-status 30s vitest -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'nice -n 10 command -p time -p nohup vitest -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'bash -o pipefail -c "vitest -u -t foo"', runner: 'vitest', filter: 'foo' },
            { cmd: 'bash -cl "vitest -u -t foo"', runner: 'vitest', filter: 'foo' },
            { cmd: 'sh -ce "pytest --snapshot-update -k test_eval"', runner: 'pytest', filter: 'test_eval' },
            { cmd: 'eval "vitest -u -t eval_case"', runner: 'vitest', filter: 'eval_case' },
        ];

        for (const tc of blockedCmds) {
            const res = evaluateSnapshotUpdateCommand(tc.cmd);
            assert.equal(res.allowed, false, `Expected blocked for: ${tc.cmd}`);
            assert.equal(res.runner, tc.runner, `Runner mismatch for: ${tc.cmd}`);
            assert.equal(res.filter, tc.filter, `Filter mismatch for: ${tc.cmd}`);
        }

        // `command -v` only queries PATH and does not execute
        assert.equal(evaluateSnapshotUpdateCommand('command -v vitest').allowed, true);
    });

    it('Phase-4 Delta (Items 1 & 3): handles nested $() in quotes, backticks in $(), multiline $() # comments, pnpm -r/-w, sudo long flags, and --snapshot-update=1', () => {
        const multilineQuoteBalancedBlocked = [
            'OUT="$(',
            '  echo \'"\' # \' ) unmatched quote inside comment',
            ')" && vitest -u -t after_multiline',
        ].join('\n');
        const mlBlocked = evaluateSnapshotUpdateCommand(multilineQuoteBalancedBlocked);
        assert.equal(mlBlocked.allowed, false);
        assert.equal(mlBlocked.runner, 'vitest');
        assert.equal(mlBlocked.filter, 'after_multiline');

        const multilineSafe = [
            'OUT="$(',
            '  echo \'"\' # \' )',
            ')" && vitest -u src/clean.test.ts',
        ].join('\n');
        assert.equal(evaluateSnapshotUpdateCommand(multilineSafe).allowed, true);

        const blockedCases = [
            { cmd: 'OUT="$(echo "$(vitest -u -t "nested dq")")"', runner: 'vitest', filter: 'nested dq' },
            { cmd: 'OUT="$(echo `echo ")"` && vitest -u -t bt_in_dp)"', runner: 'vitest', filter: 'bt_in_dp' },
            { cmd: 'OUT="$(echo "`echo \\"a)b\\"`" && vitest -u -t bt_dq)"', runner: 'vitest', filter: 'bt_dq' },
            { cmd: 'pnpm -r test -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm -r vitest -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm -w test -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm run -w test -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pnpm --workspace-root test -- -u -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'bun -r ./preload.ts test -u -t foo', runner: 'bun', filter: 'foo' },
            { cmd: 'node -r ts-node/register ./node_modules/.bin/jest -u -t foo', runner: 'jest', filter: 'foo' },
            { cmd: 'jest --updateSnapshots -t foo', runner: 'jest', filter: 'foo' },
            { cmd: 'vitest --updateSnapshots=true -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'vitest --updateSnapshots=1 -t foo', runner: 'vitest', filter: 'foo' },
            { cmd: 'pytest --snapshot-update=true -k foo', runner: 'pytest', filter: 'foo' },
            { cmd: 'pytest --snapshot-update=1 -k foo', runner: 'pytest', filter: 'foo' },
            { cmd: 'npm test -- --snapshot-update=1 -k foo', runner: 'pytest', filter: 'foo' },
            { cmd: 'npm test -- --updateSnapshots=1 -t foo', runner: 'jest', filter: 'foo' },
            {
                cmd: 'sudo --user root --group=wheel --command-timeout 30 --chdir packages/ui vitest -u -t sudo_long',
                runner: 'vitest',
                filter: 'sudo_long',
            },
        ];

        for (const tc of blockedCases) {
            const res = evaluateSnapshotUpdateCommand(tc.cmd);
            assert.equal(res.allowed, false, `Expected blocked for: ${tc.cmd}`);
            assert.equal(res.runner, tc.runner, `Runner mismatch for: ${tc.cmd}`);
            assert.equal(res.filter, tc.filter, `Filter mismatch for: ${tc.cmd}`);
        }

        assert.equal(evaluateSnapshotUpdateCommand('pytest --snapshot-update=0 -k foo').allowed, true);
        assert.equal(evaluateSnapshotUpdateCommand('vitest --updateSnapshots=0 -t foo').allowed, true);
    });
});

describe('ChanMeng666/archlang Harvest — 2. inspectRecursiveDeleteSymlinks', () => {
    it('passes clean directory trees and flags direct, trailing-slash, nested, and broken symlinks without following them', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archlang-rm-guard-'));
        try {
            const externalSecretDir = path.join(tmpRoot, 'external_secret');
            fs.mkdirSync(externalSecretDir, { recursive: true });
            fs.writeFileSync(path.join(externalSecretDir, 'keep.txt'), 'protected');

            const cleanDir = path.join(tmpRoot, 'clean_dir');
            fs.mkdirSync(path.join(cleanDir, 'sub'), { recursive: true });
            fs.writeFileSync(path.join(cleanDir, 'sub', 'a.txt'), 'ok');

            const cleanRes = inspectRecursiveDeleteSymlinks('rm -rf clean_dir', { cwd: tmpRoot });
            assert.equal(cleanRes.safe, true);
            assert.equal(cleanRes.code, null);
            assert.deepEqual(cleanRes.targetsChecked, [cleanDir]);
            assert.deepEqual(cleanRes.linksFound, []);
            assert.equal(cleanRes.truncatedScan, false);

            // Direct symlink + trailing slash
            const directSym = path.join(tmpRoot, 'sym_to_secret');
            fs.symlinkSync(externalSecretDir, directSym);

            const directRes = inspectRecursiveDeleteSymlinks('rm -rf sym_to_secret/', { cwd: tmpRoot });
            assert.equal(directRes.safe, false);
            assert.equal(directRes.code, 'RECURSIVE_DELETE_THROUGH_SYMLINK');
            assert.deepEqual(directRes.linksFound, [directSym]);
            assert.ok(directRes.reason && directRes.correctivePrompt);

            // Nested symlink + broken symlink + cycle symlink
            const treeWithLinks = path.join(tmpRoot, 'tree_with_links');
            fs.mkdirSync(path.join(treeWithLinks, 'nested'), { recursive: true });
            const nestedLink = path.join(treeWithLinks, 'nested', 'ext_link');
            const brokenLink = path.join(treeWithLinks, 'nested', 'broken_link');
            const cycleLink = path.join(treeWithLinks, 'nested', 'cycle_link');
            fs.symlinkSync(externalSecretDir, nestedLink);
            fs.symlinkSync(path.join(tmpRoot, 'does_not_exist'), brokenLink);
            fs.symlinkSync(treeWithLinks, cycleLink);

            const nestedRes = inspectRecursiveDeleteSymlinks([treeWithLinks], { cwd: tmpRoot });
            assert.equal(nestedRes.safe, false);
            assert.equal(nestedRes.code, 'RECURSIVE_DELETE_THROUGH_SYMLINK');
            assert.deepEqual(nestedRes.linksFound.sort(), [brokenLink, cycleLink, nestedLink].sort());
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('detects git worktree remove, git -C, PowerShell Remove-Item/rd, basename globs, and skips dynamic $VAR tokens', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archlang-rm-shells-'));
        try {
            const extTarget = path.join(tmpRoot, 'ext');
            fs.mkdirSync(extTarget);

            const subRepo = path.join(tmpRoot, 'repo');
            const worktreeDir = path.join(subRepo, 'wt1');
            fs.mkdirSync(worktreeDir, { recursive: true });
            const wtLink = path.join(worktreeDir, 'node_modules');
            fs.symlinkSync(extTarget, wtLink);

            const gitRes = inspectRecursiveDeleteSymlinks('git -C repo worktree remove --force wt1', {
                cwd: tmpRoot,
            });
            assert.equal(gitRes.safe, false);
            assert.deepEqual(gitRes.targetsChecked, [worktreeDir]);
            assert.deepEqual(gitRes.linksFound, [wtLink]);

            const pwshRes = inspectRecursiveDeleteSymlinks('Remove-Item -Recurse -Force repo/wt1', {
                cwd: tmpRoot,
                shell: 'powershell',
            });
            assert.equal(pwshRes.safe, false);
            assert.deepEqual(pwshRes.linksFound, [wtLink]);

            const rdRes = inspectRecursiveDeleteSymlinks('rd -r repo/wt1', {
                cwd: tmpRoot,
                shell: 'powershell',
            });
            assert.equal(rdRes.safe, false);

            // Glob expansion + dynamic $VAR skip
            const globParent = path.join(tmpRoot, 'glob_box');
            fs.mkdirSync(globParent);
            const gLink = path.join(globParent, 'pkg-a');
            fs.symlinkSync(extTarget, gLink);

            const globRes = inspectRecursiveDeleteSymlinks('rm -rf "$DYNAMIC_BUILD_DIR" `echo skip` glob_box/pkg-*', {
                cwd: tmpRoot,
            });
            assert.equal(globRes.safe, false);
            assert.deepEqual(globRes.linksFound, [gLink]);

            // Non-recursive rm and quoted echo are ignored
            const safeNonRec = inspectRecursiveDeleteSymlinks('rm -f plain.txt && echo "rm -rf repo/wt1"', {
                cwd: tmpRoot,
            });
            assert.equal(safeNonRec.safe, true);
            assert.deepEqual(safeNonRec.targetsChecked, []);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('enforces breadth-first ordering, maxDepth/maxEntries truncation, and option validation', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archlang-rm-bfs-'));
        try {
            // a_deep has many nested files; z_shallow_link is at depth 1 and MUST be visited first by BFS!
            const rootDir = path.join(tmpRoot, 'bfs_root');
            fs.mkdirSync(path.join(rootDir, 'a_deep', 'lvl2', 'lvl3'), { recursive: true });
            for (let i = 0; i < 10; i += 1) {
                fs.writeFileSync(path.join(rootDir, 'a_deep', 'lvl2', `f${i}.txt`), 'x');
            }
            const zShallowLink = path.join(rootDir, 'z_shallow_link');
            fs.symlinkSync(tmpRoot, zShallowLink);

            const bfsRes = inspectRecursiveDeleteSymlinks([rootDir], {
                cwd: tmpRoot,
                maxEntries: 4,
            });
            assert.equal(bfsRes.safe, false);
            assert.deepEqual(bfsRes.linksFound, [zShallowLink]);
            assert.equal(bfsRes.truncatedScan, true);

            // Clean deep tree triggers truncatedScan when deeper than maxDepth
            const cleanDeep = path.join(tmpRoot, 'clean_deep');
            fs.mkdirSync(path.join(cleanDeep, 'd1', 'd2'), { recursive: true });
            fs.writeFileSync(path.join(cleanDeep, 'd1', 'd2', 'leaf.txt'), 'leaf');
            const depthRes = inspectRecursiveDeleteSymlinks([cleanDeep], {
                cwd: tmpRoot,
                maxDepth: 1,
            });
            assert.equal(depthRes.safe, true);
            assert.equal(depthRes.truncatedScan, true);

            assert.throws(() => inspectRecursiveDeleteSymlinks([], { maxDepth: -1 }), RangeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { maxDepth: true }), RangeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { maxEntries: 0 }), RangeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { maxEntries: false }), RangeError);
            assert.equal(inspectRecursiveDeleteSymlinks([], null).safe, true);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], []), TypeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], 'bad'), TypeError);

            // WS1-O2: maxDepth: 0 uses opendirSync non-empty check without false-flagging empty dirs
            const emptyAtZero = path.join(tmpRoot, 'empty_zero');
            fs.mkdirSync(emptyAtZero);
            const emptyZeroRes = inspectRecursiveDeleteSymlinks([emptyAtZero], {
                cwd: tmpRoot,
                maxDepth: 0,
            });
            assert.equal(emptyZeroRes.safe, true);
            assert.equal(emptyZeroRes.truncatedScan, false);

            const nonEmptyZeroRes = inspectRecursiveDeleteSymlinks([cleanDeep], {
                cwd: tmpRoot,
                maxDepth: 0,
            });
            assert.equal(nonEmptyZeroRes.safe, true);
            assert.equal(nonEmptyZeroRes.truncatedScan, true);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('WS1-B1/B4/B5: catches double-quoted $() rm, ancestor links outside cwd, cd/env -C, find -delete/-exec, literal $slug, and PowerShell flags', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archlang-rm-ws1-'));
        try {
            const secretDir = path.join(tmpRoot, 'secret');
            fs.mkdirSync(path.join(secretDir, 'subdir'), { recursive: true });
            const workDir = path.join(tmpRoot, 'work');
            fs.mkdirSync(workDir, { recursive: true });
            const linkToSecret = path.join(workDir, 'link_to_secret');
            fs.symlinkSync(secretDir, linkToSecret);

            // WS1-B1: command substitution inside double-quoted echo
            const echoSub = inspectRecursiveDeleteSymlinks('echo "$(rm -rf work/link_to_secret)"', {
                cwd: tmpRoot,
            });
            assert.equal(echoSub.safe, false);
            assert.deepEqual(echoSub.linksFound, [linkToSecret]);

            // WS1-B4 (1): ancestor symlink outside unrelated cwd (/var/empty -> /tmp/.../work/link_to_secret/subdir)
            const outsideCwdTarget = path.join(linkToSecret, 'subdir');
            const outsideRes = inspectRecursiveDeleteSymlinks(`rm -rf ${JSON.stringify(outsideCwdTarget)}`, {
                cwd: '/var/empty',
            });
            assert.equal(outsideRes.safe, false);
            assert.deepEqual(outsideRes.linksFound, [linkToSecret]);

            // WS1-B4 (2): multi-segment cd, pushd, Set-Location / sl, and env -C / env --chdir
            const cdRes = inspectRecursiveDeleteSymlinks('cd work && rm -rf link_to_secret', {
                cwd: tmpRoot,
            });
            assert.equal(cdRes.safe, false);
            assert.deepEqual(cdRes.linksFound, [linkToSecret]);

            const pushdRes = inspectRecursiveDeleteSymlinks('pushd work; rm -rf link_to_secret', {
                cwd: tmpRoot,
            });
            assert.equal(pushdRes.safe, false);

            const pwshSlRes = inspectRecursiveDeleteSymlinks('sl work; Remove-Item -Recurse link_to_secret', {
                cwd: tmpRoot,
                shell: 'powershell',
            });
            assert.equal(pwshSlRes.safe, false);

            const envChdirRes = inspectRecursiveDeleteSymlinks('env -C work rm -rf link_to_secret', {
                cwd: tmpRoot,
            });
            assert.equal(envChdirRes.safe, false);
            assert.deepEqual(envChdirRes.linksFound, [linkToSecret]);

            const envLongChdirRes = inspectRecursiveDeleteSymlinks('env --chdir=work rm -rf link_to_secret', {
                cwd: tmpRoot,
            });
            assert.equal(envLongChdirRes.safe, false);

            // WS1-B4 (3): find ... -delete, find -delete (default '.'), and find ... -exec rm -rf
            const findDeleteRes = inspectRecursiveDeleteSymlinks('find work -name "*" -delete', {
                cwd: tmpRoot,
            });
            assert.equal(findDeleteRes.safe, false);
            assert.deepEqual(findDeleteRes.linksFound, [linkToSecret]);

            const findDefaultDot = inspectRecursiveDeleteSymlinks('find -delete', {
                cwd: workDir,
            });
            assert.equal(findDefaultDot.safe, false);
            assert.deepEqual(findDefaultDot.linksFound, [linkToSecret]);

            const findExecRm = inspectRecursiveDeleteSymlinks('find work \\( -type d -o -type l \\) -exec rm -rf {} +', {
                cwd: tmpRoot,
            });
            assert.equal(findExecRm.safe, false);
            assert.deepEqual(findExecRm.linksFound, [linkToSecret]);

            const findNonRecRm = inspectRecursiveDeleteSymlinks('find work -name "*.tmp" -exec rm -f {} \\;', {
                cwd: tmpRoot,
            });
            assert.equal(findNonRecRm.safe, true);

            // WS1-B5: literal `$slug` in array/Set mode and escaped/single-quoted `$slug` in shell mode
            const routesDir = path.join(tmpRoot, 'src', 'routes', '$slug');
            fs.mkdirSync(routesDir, { recursive: true });
            const slugLink = path.join(routesDir, 'sym');
            fs.symlinkSync(secretDir, slugLink);

            const arrayDollarRes = inspectRecursiveDeleteSymlinks([routesDir], { cwd: tmpRoot });
            assert.equal(arrayDollarRes.safe, false);
            assert.deepEqual(arrayDollarRes.linksFound, [slugLink]);

            const setDollarRes = inspectRecursiveDeleteSymlinks(new Set([routesDir]), { cwd: tmpRoot });
            assert.equal(setDollarRes.safe, false);
            assert.deepEqual(setDollarRes.linksFound, [slugLink]);

            const escapedDollarShell = inspectRecursiveDeleteSymlinks('rm -rf src/routes/\\$slug', { cwd: tmpRoot });
            assert.equal(escapedDollarShell.safe, false);
            assert.deepEqual(escapedDollarShell.linksFound, [slugLink]);

            const singleQuotedDollarShell = inspectRecursiveDeleteSymlinks("rm -rf 'src/routes/$slug'", { cwd: tmpRoot });
            assert.equal(singleQuotedDollarShell.safe, false);
            assert.deepEqual(singleQuotedDollarShell.linksFound, [slugLink]);

            // WS1-B5: PowerShell `\` normalization, `/s/q` & `/q/s`, and `rm -Force` non-recursive
            const rdSlashSq = inspectRecursiveDeleteSymlinks('rd /s/q work\\link_to_secret', {
                cwd: tmpRoot,
                shell: 'powershell',
            });
            assert.equal(rdSlashSq.safe, false);
            assert.deepEqual(rdSlashSq.linksFound, [linkToSecret]);

            const rmdirSlashQs = inspectRecursiveDeleteSymlinks('rmdir /q/s work\\link_to_secret', {
                cwd: tmpRoot,
            });
            assert.equal(rmdirSlashQs.safe, false);
            assert.deepEqual(rmdirSlashQs.linksFound, [linkToSecret]);

            const pwshRmForceNonRec = inspectRecursiveDeleteSymlinks('rm -Force -Confirm:$false work\\link_to_secret', {
                cwd: tmpRoot,
                shell: 'powershell',
            });
            assert.equal(pwshRmForceNonRec.safe, true);
            assert.deepEqual(pwshRmForceNonRec.targetsChecked, []);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('Phase-4 Delta (Items 1, 2, 3, 4, 6, 7): subshell cwd isolation, pushd/popd/Push-Location, sudo/env/git -C quotes, find -L/-H/trailing-slash, glob parent symlink, EACCES truncatedScan, and TypeError parity', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archlang-rm-phase4-'));
        let lockedDir = null;
        try {
            const secretDir = path.join(tmpRoot, 'secret');
            fs.mkdirSync(path.join(secretDir, 'subdir'), { recursive: true });
            const emptyExtDir = path.join(tmpRoot, 'empty_ext');
            fs.mkdirSync(emptyExtDir, { recursive: true });

            const workDir = path.join(tmpRoot, 'work');
            fs.mkdirSync(workDir, { recursive: true });
            const linkToSecret = path.join(workDir, 'link_to_secret');
            fs.symlinkSync(secretDir, linkToSecret);

            const linkInRoot = path.join(tmpRoot, 'link_in_root');
            fs.symlinkSync(emptyExtDir, linkInRoot);

            // Item 1: Multiline $() with # comment + nested $() inside quotes
            const multilineRm = [
                'OUT="$(',
                '  echo \'"\' # \' )',
                ')" && rm -rf link_in_root',
            ].join('\n');
            assert.equal(inspectRecursiveDeleteSymlinks(multilineRm, { cwd: tmpRoot }).safe, false);
            assert.equal(
                inspectRecursiveDeleteSymlinks('echo "$(echo "$(rm -rf link_in_root)")"', { cwd: tmpRoot }).safe,
                false
            );

            // Item 2: Subshell (...) & $(...) cwd isolation + pushd . / bare pushd / Push-Location / Pop-Location
            const subshellCd = inspectRecursiveDeleteSymlinks('(cd work && echo ok) && rm -rf link_in_root', {
                cwd: tmpRoot,
            });
            assert.equal(subshellCd.safe, false);
            assert.deepEqual(subshellCd.linksFound, [linkInRoot]);

            const substCd = inspectRecursiveDeleteSymlinks('echo "$(cd work && echo ok)" && rm -rf link_in_root', {
                cwd: tmpRoot,
            });
            assert.equal(substCd.safe, false);
            assert.deepEqual(substCd.linksFound, [linkInRoot]);

            const pushdDot = inspectRecursiveDeleteSymlinks('pushd . && cd work && popd && rm -rf link_in_root', {
                cwd: tmpRoot,
            });
            assert.equal(pushdDot.safe, false);
            assert.deepEqual(pushdDot.linksFound, [linkInRoot]);

            const barePushdSwap = inspectRecursiveDeleteSymlinks('pushd work && pushd && rm -rf link_in_root', {
                cwd: tmpRoot,
            });
            assert.equal(barePushdSwap.safe, false);
            assert.deepEqual(barePushdSwap.linksFound, [linkInRoot]);

            const pwshPushPop = inspectRecursiveDeleteSymlinks(
                'Push-Location; Set-Location work; Pop-Location; Remove-Item -Recurse link_in_root',
                { cwd: tmpRoot, shell: 'powershell' }
            );
            assert.equal(pwshPushPop.safe, false);
            assert.deepEqual(pwshPushPop.linksFound, [linkInRoot]);

            const pwshPushArgPop = inspectRecursiveDeleteSymlinks(
                'Push-Location work; Pop-Location; Remove-Item -Recurse link_in_root',
                { cwd: tmpRoot, shell: 'powershell' }
            );
            assert.equal(pwshPushArgPop.safe, false);
            assert.deepEqual(pwshPushArgPop.linksFound, [linkInRoot]);

            // Item 3: sudo -D / --chdir + attached quoted/escaped $slug on env -C / git -C / sudo -D
            const slugRepoDir = path.join(tmpRoot, 'src', 'routes', '$slug');
            const slugWtDir = path.join(slugRepoDir, 'wt_sym');
            fs.mkdirSync(slugWtDir, { recursive: true });
            const slugLink = path.join(slugWtDir, 'sym');
            fs.symlinkSync(secretDir, slugLink);

            for (const cmd of [
                'sudo -D work rm -rf link_to_secret',
                'sudo -Dwork rm -rf link_to_secret',
                'sudo --user root --chdir work rm -rf link_to_secret',
                'sudo --user=root --chdir=work rm -rf link_to_secret',
                "env -C'src/routes/$slug' rm -rf wt_sym",
                'env -Csrc/routes/\\$slug rm -rf wt_sym',
                "git -C'src/routes/$slug' worktree remove --force wt_sym",
                'git -Csrc/routes/\\$slug worktree remove --force wt_sym',
                "sudo -D'src/routes/$slug' rm -rf wt_sym",
                "sudo --chdir='src/routes/$slug' rm -rf wt_sym",
            ]) {
                const res = inspectRecursiveDeleteSymlinks(cmd, { cwd: tmpRoot });
                assert.equal(res.safe, false, `Expected unsafe for: ${cmd}`);
            }

            // Item 4: find -L / -H / -follow / trailing-slash symlink deref & glob parent symlink check
            for (const findCmd of [
                'find -L work -type f -exec rm -f {} +',
                'find work -follow -type f -exec unlink {} \\;',
                'find -H work/link_to_secret -type f -exec rm -f {} +',
                'find work/link_to_secret/ -type f -exec rm -f {} +',
                'find work/link_to_secret/subdir -type f -exec rm -f {} +',
            ]) {
                const res = inspectRecursiveDeleteSymlinks(findCmd, { cwd: tmpRoot });
                assert.equal(res.safe, false, `Expected unsafe for: ${findCmd}`);
            }

            // Glob parent `sym_to_empty/*` points to an empty directory; still caught via lstat BEFORE readdir!
            const globSymParent = inspectRecursiveDeleteSymlinks('rm -rf link_in_root/*', { cwd: tmpRoot });
            assert.equal(globSymParent.safe, false);
            assert.deepEqual(globSymParent.linksFound, [linkInRoot]);

            const globAncestorSym = inspectRecursiveDeleteSymlinks('rm -rf work/link_to_secret/subdir/*', {
                cwd: tmpRoot,
            });
            assert.equal(globAncestorSym.safe, false);
            assert.deepEqual(globAncestorSym.linksFound, [linkToSecret]);

            // Item 6: EACCES / EPERM surfaces truncatedScan = true (both direct & glob parent)
            const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
            if (!isRoot) {
                lockedDir = path.join(tmpRoot, 'locked_dir');
                fs.mkdirSync(path.join(lockedDir, 'inner'), { recursive: true });
                fs.chmodSync(lockedDir, 0o000);

                const directLocked = inspectRecursiveDeleteSymlinks([lockedDir], { cwd: tmpRoot });
                assert.equal(directLocked.safe, true);
                assert.equal(directLocked.truncatedScan, true);

                const globLocked = inspectRecursiveDeleteSymlinks('rm -rf locked_dir/*', { cwd: tmpRoot });
                assert.equal(globLocked.safe, true);
                assert.equal(globLocked.truncatedScan, true);

                const zeroDepthLocked = inspectRecursiveDeleteSymlinks([lockedDir], {
                    cwd: tmpRoot,
                    maxDepth: 0,
                });
                assert.equal(zeroDepthLocked.safe, true);
                assert.equal(zeroDepthLocked.truncatedScan, true);
            }

            // Item 7: 1:1 TypeError validation parity with Python
            for (const badInput of [
                null,
                undefined,
                42,
                true,
                Buffer.from('rm -rf work'),
                { a: 'b' },
                [42],
                new Set([42]),
            ]) {
                assert.throws(
                    () => inspectRecursiveDeleteSymlinks(badInput),
                    TypeError,
                    `Expected TypeError for commandOrPaths=${String(badInput)}`
                );
            }
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { cwd: 123 }), TypeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { cwd: true }), TypeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { shell: 123 }), TypeError);
            assert.throws(() => inspectRecursiveDeleteSymlinks([], { shell: false }), TypeError);
        } finally {
            if (lockedDir) {
                try {
                    fs.chmodSync(lockedDir, 0o755);
                } catch {
                    // Ignore cleanup error
                }
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe('ChanMeng666/archlang Harvest — 3. createDeterministicStepMeter', () => {
    it('initializes canonical defaults and charges steps/output pre-allocation with first-breach latching', () => {
        const defaults = createDeterministicStepMeter();
        const initSnap = defaults.snapshot();
        assert.deepEqual(initSnap, {
            ok: true,
            stepsUsed: 0,
            stepLimit: 1_000_000,
            outputUsed: 0,
            outputLimit: 100_000,
            coordinateLimit: 33_554_432,
            diagnostics: [],
        });

        const meter = createDeterministicStepMeter({
            stepLimit: 5,
            outputLimit: 3,
            coordinateLimit: 100,
        });

        assert.deepEqual(meter.chargeSteps(3, 'parse'), {
            ok: true,
            diagnostic: null,
            remainingSteps: 2,
        });
        assert.deepEqual(meter.chargeSteps(2, 'bind'), {
            ok: true,
            diagnostic: null,
            remainingSteps: 0,
        });

        // Pre-allocation overflow: 5 + 2 = 7 > 5 -> stepsUsed stays 5 and latches first diagnostic
        const stepFail = meter.chargeSteps(2, 'expand_macro');
        assert.equal(stepFail.ok, false);
        assert.equal(stepFail.diagnostic.code, 'E_STEP_LIMIT');
        assert.equal(stepFail.diagnostic.limit, 5);
        assert.equal(stepFail.diagnostic.attempted, 7);
        assert.equal(stepFail.diagnostic.context, 'expand_macro');

        // Subsequent chargeSteps(0) remains latched with the first diagnostic
        const stepAfterLatch = meter.chargeSteps(0, 'after_latch');
        assert.equal(stepAfterLatch.ok, false);
        assert.equal(stepAfterLatch.diagnostic.context, 'expand_macro');

        // Output budget pre-allocation & latching
        assert.deepEqual(meter.chargeOutput(2, 'wall_svg'), {
            ok: true,
            diagnostic: null,
            remainingOutput: 1,
        });
        const outFail = meter.chargeOutput(2, 'grid_svg');
        assert.equal(outFail.ok, false);
        assert.equal(outFail.diagnostic.code, 'E_DRAWING_LIMIT');
        assert.equal(outFail.diagnostic.limit, 3);
        assert.equal(outFail.diagnostic.attempted, 4);
        assert.equal(outFail.diagnostic.context, 'grid_svg');

        const snap = meter.snapshot();
        assert.equal(snap.ok, false);
        assert.equal(snap.stepsUsed, 5);
        assert.equal(snap.outputUsed, 2);
        assert.equal(snap.diagnostics.length, 2);
    });

    it('validates coordinates against ±coordinateLimit and rejects booleans, NaN, Infinity, and invalid budgets', () => {
        const meter = createDeterministicStepMeter({ coordinateLimit: 1024 });
        assert.deepEqual(meter.checkCoordinate(0), { ok: true, diagnostic: null });
        assert.deepEqual(meter.checkCoordinate(-1024), { ok: true, diagnostic: null });
        assert.deepEqual(meter.checkCoordinate(1024), { ok: true, diagnostic: null });

        for (const badCoord of [1024.5, -2000, Number.NaN, Number.POSITIVE_INFINITY, true, false, '50']) {
            const res = meter.checkCoordinate(badCoord, 'vertex.x');
            assert.equal(res.ok, false);
            assert.equal(res.diagnostic.code, 'E_OUT_OF_RANGE');
            assert.equal(res.diagnostic.limit, 1024);
            assert.equal(res.diagnostic.context, 'vertex.x');
        }
        assert.equal(meter.snapshot().ok, false);

        // Defensive copy check
        const snap = meter.snapshot();
        snap.diagnostics.length = 0;
        assert.ok(meter.snapshot().diagnostics.length > 0);

        // Argument & constructor validation
        assert.throws(() => meter.chargeSteps(-1), RangeError);
        assert.throws(() => meter.chargeSteps(Number.NaN), RangeError);
        assert.throws(() => meter.chargeSteps(true), RangeError);
        assert.throws(() => meter.chargeOutput(-0.1), RangeError);
        assert.throws(() => meter.chargeOutput(false), RangeError);

        assert.throws(() => createDeterministicStepMeter({ stepLimit: 0 }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ stepLimit: 1.5 }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ stepLimit: true }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ stepLimit: Number.MAX_SAFE_INTEGER + 1 }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ outputLimit: -5 }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ outputLimit: Number.MAX_SAFE_INTEGER + 1 }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ coordinateLimit: Number.NaN }), RangeError);
        assert.throws(() => createDeterministicStepMeter({ coordinateLimit: false }), RangeError);

        // WS1-C1: null options accepted, invalid non-object/array rejected
        assert.equal(createDeterministicStepMeter(null).snapshot().stepLimit, 1_000_000);
        assert.equal(createDeterministicStepMeter({ step_limit: 42 }).snapshot().stepLimit, 42);
        assert.throws(() => createDeterministicStepMeter([]), TypeError);
        assert.throws(() => createDeterministicStepMeter('invalid'), TypeError);
    });

    it('WS1-O1: prevents sub-ULP float absorption and MAX_SAFE_INTEGER precision bypasses', () => {
        // Post-exhaustion sub-ULP bypass (10 + 1e-16 === 10 in IEEE-754) MUST fail
        const m1 = createDeterministicStepMeter({ stepLimit: 10, outputLimit: 10 });
        assert.equal(m1.chargeSteps(10).ok, true);
        const postExhaustStep = m1.chargeSteps(1e-16, 'tiny_step');
        assert.equal(postExhaustStep.ok, false);
        assert.equal(postExhaustStep.diagnostic.code, 'E_STEP_LIMIT');

        assert.equal(m1.chargeOutput(10).ok, true);
        const postExhaustOut = m1.chargeOutput(1e-16, 'tiny_out');
        assert.equal(postExhaustOut.ok, false);
        assert.equal(postExhaustOut.diagnostic.code, 'E_DRAWING_LIMIT');

        // Large safe integer boundary: (2^53 - 2) + 0.5 after exhausting 2^53 - 2 MUST fail
        const bigLim = Number.MAX_SAFE_INTEGER - 1; // 2^53 - 2 (even)
        const mBig = createDeterministicStepMeter({ stepLimit: bigLim });
        assert.equal(mBig.chargeSteps(bigLim).ok, true);
        assert.equal(mBig.chargeSteps(0.5, 'half_step').ok, false);

        // Pre-exhaustion sub-ULP charge advances stepsUsed monotonically
        const mSub = createDeterministicStepMeter({ stepLimit: 20 });
        assert.equal(mSub.chargeSteps(10).ok, true);
        const before = mSub.snapshot().stepsUsed;
        assert.equal(mSub.chargeSteps(1e-16).ok, true);
        assert.ok(mSub.snapshot().stepsUsed > before);

        // Phase-4 Delta (Item 5): Exact IEEE-754 Knuth 2Sum pre-allocation budget checks
        const mMaxSafe = createDeterministicStepMeter({
            stepLimit: Number.MAX_SAFE_INTEGER,
            outputLimit: Number.MAX_SAFE_INTEGER,
        });
        assert.equal(mMaxSafe.chargeSteps(1.5).ok, true);
        const maxSafeStepBreach = mMaxSafe.chargeSteps(9007199254740990, 'knuth_max_safe');
        assert.equal(maxSafeStepBreach.ok, false);
        assert.equal(maxSafeStepBreach.diagnostic.code, 'E_STEP_LIMIT');

        assert.equal(mMaxSafe.chargeOutput(1.5).ok, true);
        const maxSafeOutBreach = mMaxSafe.chargeOutput(9007199254740990, 'knuth_max_safe_out');
        assert.equal(maxSafeOutBreach.ok, false);
        assert.equal(maxSafeOutBreach.diagnostic.code, 'E_DRAWING_LIMIT');

        // Even limit (2^53 - 2): 0.5 + (2^53 - 2) rounds to s === limit with err === 0.5 > 0 -> MUST breach!
        const mEvenBig = createDeterministicStepMeter({ stepLimit: 9007199254740990 });
        assert.equal(mEvenBig.chargeSteps(0.5).ok, true);
        assert.equal(mEvenBig.chargeSteps(9007199254740990).ok, false);

        // Tiny initial delta followed by full limit: s === 10, err === 1e-16 > 0 -> MUST breach!
        const mTinyFirst = createDeterministicStepMeter({ stepLimit: 10, outputLimit: 10 });
        assert.equal(mTinyFirst.chargeSteps(1e-16).ok, true);
        const tinyFirstStepBreach = mTinyFirst.chargeSteps(10, 'full_after_tiny');
        assert.equal(tinyFirstStepBreach.ok, false);
        assert.equal(tinyFirstStepBreach.diagnostic.code, 'E_STEP_LIMIT');

        assert.equal(mTinyFirst.chargeOutput(1e-16).ok, true);
        const tinyFirstOutBreach = mTinyFirst.chargeOutput(10, 'full_out_after_tiny');
        assert.equal(tinyFirstOutBreach.ok, false);
        assert.equal(tinyFirstOutBreach.diagnostic.code, 'E_DRAWING_LIMIT');

        // Sub-ULP charge at mid-budget advances 1 ULP via nextUp(5), so subsequent +5 breaches limit 10!
        const mMidUlp = createDeterministicStepMeter({ stepLimit: 10 });
        assert.equal(mMidUlp.chargeSteps(5).ok, true);
        assert.equal(mMidUlp.chargeSteps(1e-30).ok, true);
        assert.equal(mMidUlp.chargeSteps(5).ok, false);
    });
});
