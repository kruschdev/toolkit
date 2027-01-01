import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditLog, resolveAuditHmacSecret } from './audit-log.js';

test('INV-LEGO-32: resolveAuditHmacSecret handles explicit, ephemeral, and restart-safe 0o600 keyfiles', () => {
    // 1. Explicit secret passthrough
    assert.equal(resolveAuditHmacSecret('/tmp/ignored.db', '  my-explicit-hmac-secret  '), 'my-explicit-hmac-secret');

    // 2. Ephemeral :memory: / empty secrets are distinct 64-hex keys
    const mem1 = resolveAuditHmacSecret(':memory:');
    const mem2 = resolveAuditHmacSecret('');
    assert.match(mem1, /^[0-9a-f]{64}$/);
    assert.match(mem2, /^[0-9a-f]{64}$/);
    assert.notEqual(mem1, mem2);

    // 3. File-backed DB creates 0o600 sibling .hmac keyfile and preserves chain across reopen
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-audit-hmac-'));
    try {
        const dbPath = path.join(tmpDir, 'ledger.sqlite');
        const secret1 = resolveAuditHmacSecret(dbPath);
        const secret2 = resolveAuditHmacSecret(dbPath);
        assert.match(secret1, /^[0-9a-f]{64}$/);
        assert.equal(secret1, secret2);

        const hmacFile = `${dbPath}.hmac`;
        assert.equal(fs.existsSync(hmacFile), true);
        if (process.platform !== 'win32') {
            const mode = fs.statSync(hmacFile).mode & 0o777;
            assert.equal(mode, 0o600);
        }

        const log1 = createAuditLog({ sqlitePath: dbPath, hmacSecret: secret1 });
        try {
            const a1 = log1.append({ actor: 'verifier', action: 'gate.pass', resource: 'pr:1', outcome: 'SUCCESS' });
            assert.equal(a1.ok, true);
        } finally {
            log1.close();
        }

        // Reopen using resolved secret and verify intact HMAC chain
        const reloadedSecret = resolveAuditHmacSecret(dbPath);
        const log2 = createAuditLog({ sqlitePath: dbPath, hmacSecret: reloadedSecret });
        try {
            const verified = log2.verify();
            assert.equal(verified.ok, true);
            assert.equal(verified.data.verifiedCount, 1);
        } finally {
            log2.close();
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('INV-LEGO-32: resolveAuditHmacSecret handles SQLite URIs, tightens loose keyfiles, and fails closed on corrupt/unwritable keyfiles', () => {
    // 1. Ephemeral SQLite memory URIs return distinct random keys without writing files
    const uriMem1 = resolveAuditHmacSecret('file::memory:');
    const uriMem2 = resolveAuditHmacSecret('file:audit?mode=memory&cache=shared');
    assert.match(uriMem1, /^[0-9a-f]{64}$/);
    assert.match(uriMem2, /^[0-9a-f]{64}$/);
    assert.notEqual(uriMem1, uriMem2);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-audit-hmac-hard-'));
    try {
        // 2. File-backed SQLite URI resolves to the canonical DB sibling regardless of query params
        const uriDbPath = path.join(tmpDir, 'uri-ledger.sqlite');
        const uriSecret = resolveAuditHmacSecret(`file:${uriDbPath}?mode=rwc`);
        assert.equal(fs.existsSync(`${uriDbPath}.hmac`), true);
        assert.equal(resolveAuditHmacSecret(uriDbPath), uriSecret);

        // 3. Restored keyfile with loose 0o644 permissions is tightened to 0o600
        const looseDbPath = path.join(tmpDir, 'loose.sqlite');
        const validHex = 'a'.repeat(64);
        fs.writeFileSync(`${looseDbPath}.hmac`, `${validHex}\n`, { mode: 0o644 });
        if (process.platform !== 'win32') {
            fs.chmodSync(`${looseDbPath}.hmac`, 0o644);
        }
        assert.equal(resolveAuditHmacSecret(looseDbPath), validHex);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(`${looseDbPath}.hmac`).mode & 0o777, 0o600);
        }

        // 4. Truncated / partial 32-char keyfile fails closed by throwing (never returns partial key)
        const partialDbPath = path.join(tmpDir, 'partial.sqlite');
        fs.writeFileSync(`${partialDbPath}.hmac`, 'b'.repeat(32), { mode: 0o600 });
        assert.throws(() => resolveAuditHmacSecret(partialDbPath), /Failed to read valid audit HMAC keyfile/);

        // 5. Empty existing keyfile fails closed by throwing
        const emptyDbPath = path.join(tmpDir, 'empty.sqlite');
        fs.writeFileSync(`${emptyDbPath}.hmac`, '', { mode: 0o600 });
        assert.throws(() => resolveAuditHmacSecret(emptyDbPath), /Failed to read valid audit HMAC keyfile/);

        // 6. Symlink or directory at keyfile path fails closed by throwing
        const dirKeyDbPath = path.join(tmpDir, 'dirkey.sqlite');
        fs.mkdirSync(`${dirKeyDbPath}.hmac`);
        assert.throws(() => resolveAuditHmacSecret(dirKeyDbPath), /regular file/);

        if (process.platform !== 'win32') {
            const symTarget = path.join(tmpDir, 'target.hmac');
            fs.writeFileSync(symTarget, `${validHex}\n`, { mode: 0o600 });
            const symDbPath = path.join(tmpDir, 'sym.sqlite');
            fs.symlinkSync(symTarget, `${symDbPath}.hmac`);
            assert.throws(() => resolveAuditHmacSecret(symDbPath), /regular file/);
        }

        // 7. Unwritable parent path (regular file blocking mkdir) fails closed by throwing
        const blockingFile = path.join(tmpDir, 'not-a-dir');
        fs.writeFileSync(blockingFile, 'x');
        assert.throws(
            () => resolveAuditHmacSecret(path.join(blockingFile, 'ledger.sqlite')),
            /Failed to/
        );

        // 8. Significant whitespace in filename is preserved and matches percent-encoded file: URI
        const spacedPath = path.join(tmpDir, ' spaced.sqlite');
        const plainPath = path.join(tmpDir, 'spaced.sqlite');
        const spacedSecret = resolveAuditHmacSecret(spacedPath);
        const plainSecret = resolveAuditHmacSecret(plainPath);
        assert.notEqual(spacedSecret, plainSecret);
        const spacedUri = `file:${path.join(tmpDir, '%20spaced.sqlite')}`;
        assert.equal(resolveAuditHmacSecret(spacedUri), spacedSecret);

        // 9. Effective final mode query parameter governs ephemeral vs file-backed; trailing space on :memory: is file-backed
        const repeatedModeMem = resolveAuditHmacSecret('file:audit?mode=rwc&mode=memory');
        assert.match(repeatedModeMem, /^[0-9a-f]{64}$/);

        const finalModeRoPath = path.join(tmpDir, 'final-ro.sqlite');
        const finalRo1 = resolveAuditHmacSecret(`file:${finalModeRoPath}?mode=memory&mode=ro`);
        const finalRo2 = resolveAuditHmacSecret(`file:${finalModeRoPath}?mode=memory&mode=ro`);
        assert.equal(finalRo1, finalRo2);
        assert.equal(fs.existsSync(`${finalModeRoPath}.hmac`), true);

        const literalMemFile = path.join(tmpDir, ':memory: ');
        const litSecret1 = resolveAuditHmacSecret(literalMemFile);
        const litSecret2 = resolveAuditHmacSecret(literalMemFile);
        assert.equal(litSecret1, litSecret2);
        assert.equal(fs.existsSync(`${literalMemFile}.hmac`), true);

        // 10. file:/// URIs preserve trailing filename whitespace and percent-encoded separators
        const trailingSpaceDb = path.join(tmpDir, 'audit.db ');
        const tsSecret = resolveAuditHmacSecret(`file://${trailingSpaceDb}?mode=ro`);
        assert.equal(fs.existsSync(`${trailingSpaceDb}.hmac`), true);
        assert.equal(resolveAuditHmacSecret(trailingSpaceDb), tsSecret);

        const encodedSlashTarget = path.join(tmpDir, 'enc.sqlite');
        const encodedUri = `file://${tmpDir}%2Fenc.sqlite`;
        const encSecret = resolveAuditHmacSecret(encodedUri);
        assert.equal(fs.existsSync(`${encodedSlashTarget}.hmac`), true);
        assert.equal(resolveAuditHmacSecret(encodedSlashTarget), encSecret);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
