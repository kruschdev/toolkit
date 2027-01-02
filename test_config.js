import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadJsonConfig, envOr, envInt, envBool, validateRequired, selectPreferredNicEndpoint } from './config.js';

test('loadJsonConfig returns empty object for missing file and parses valid JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krusch-lib-cfg-'));
    try {
        assert.deepEqual(loadJsonConfig(join(dir, 'nonexistent.json')), {});
        const validPath = join(dir, 'config.json');
        writeFileSync(validPath, JSON.stringify({ port: 4000, debug: true }), 'utf-8');
        assert.deepEqual(loadJsonConfig(validPath), { port: 4000, debug: true });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('loadJsonConfig throws descriptive error on malformed JSON config file (BUG-01)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krusch-lib-cfg-err-'));
    try {
        const badPath = join(dir, 'bad-config.json');
        writeFileSync(badPath, '{ invalid json ', 'utf-8');
        assert.throws(
            () => loadJsonConfig(badPath),
            /Failed to load config/
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('envOr, envInt, and envBool resolve fallback hierarchy', () => {
    assert.equal(envOr('__NONEXISTENT_KEY_XYZ__', 'file-val', 'default-val'), 'file-val');
    assert.equal(envInt('__NONEXISTENT_KEY_XYZ__', 42, 10), 42);
    assert.equal(Number.isNaN(envInt('__NONEXISTENT_KEY_XYZ__')), true);
    assert.equal(envBool('__NONEXISTENT_KEY_XYZ__', true, false), true);
});

test('envInt guards against NaN/malformed env values and preserves zero/negative integers (Jean BUG-01)', () => {
    const key = '__KRUSCH_TEST_ENV_INT__';
    const prev = process.env[key];
    try {
        process.env[key] = 'not-a-number';
        assert.equal(envInt(key, 42, 10), 42);
        assert.equal(envInt(key, 'also-bad', 10), 10);

        process.env[key] = '8080px';
        assert.equal(envInt(key, undefined, 3000), 3000);

        process.env[key] = '';
        assert.equal(envInt(key, undefined, 5432), 5432);

        process.env[key] = '0';
        assert.equal(envInt(key, 42, 10), 0);

        process.env[key] = '-7';
        assert.equal(envInt(key, 42, 10), -7);
    } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
    }
});

test('selectPreferredNicEndpoint prefers physical NIC subnets over loopback and virtual overlays', () => {
    assert.equal(selectPreferredNicEndpoint(''), '');
    assert.equal(selectPreferredNicEndpoint('http://127.0.0.1:18080'), 'http://127.0.0.1:18080');
    const mockIfaces = () => ({
        eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.10', netmask: '255.255.255.0' }],
        wg0: [{ family: 'IPv4', internal: false, address: '198.51.100.10', netmask: '255.255.255.0' }]
    });
    const list = 'http://198.51.100.25:18080, http://127.0.0.1:18080, http://192.0.2.42:18080';
    assert.equal(selectPreferredNicEndpoint(list, { networkInterfacesFn: mockIfaces }), 'http://192.0.2.42:18080');
    assert.equal(
        selectPreferredNicEndpoint(list, { networkInterfacesFn: () => { throw new Error('no ifaces'); } }),
        'http://198.51.100.25:18080'
    );
});

test('validateRequired returns true when required keys exist and throws Error when missing (Pass 4 BUG-01)', () => {
    assert.equal(
        validateRequired({ gemini: { apiKey: 'test-key' }, port: 3000 }, ['gemini.apiKey', 'port']),
        true
    );
    assert.throws(
        () => validateRequired({ gemini: {} }, ['gemini.apiKey', 'db.url']),
        /Missing required config: gemini\.apiKey, db\.url/
    );
    assert.equal(
        validateRequired({ gemini: {} }, ['gemini.apiKey'], { throwOnMissing: false }),
        false
    );
});

test('createMcpServer logs error, closes server, and rethrows when transport connection fails (Pass 5 BUG-01)', async () => {
    const { createMcpServer } = await import('./mcp-server.js');
    let closed = false;
    const mockServer = {
        setRequestHandler() {},
        async connect() {
            throw new Error('simulated transport failure');
        },
        async close() {
            closed = true;
        },
    };
    await assert.rejects(
        () => createMcpServer('test-mcp', '1.0.0', [], async () => ({}), { server: mockServer, transport: {} }),
        /simulated transport failure/
    );
    assert.equal(closed, true);
});
