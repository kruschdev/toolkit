import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import vm from 'node:vm';

import {
    attachBrowserLifecycleGuard,
    auditPageWithArgon,
    buildVirtualClockInitScript,
    captureResponsiveBreakpoints,
    captureScreenshot,
    launchBrowser,
    recordPageVideo,
    runInteractiveSession,
    scrapeHtml
} from './browser.js';
import {
    callEasiMcpTool,
    createEasiClient,
    detectResumableChunkIndex,
    streamContentEditableChunks,
    uploadFileViaChooser
} from './easi.js';
import { createImageGenerator } from './imagen.js';
import { synthesizeSpeechAudio, encodeWavPcm16 } from './audio.js';
import { callGeminiMediaJson } from './vision.js';

function createFakeFfmpegChild({
    neverDrain = false,
    neverCloseAfterEnd = false,
    spawnError = null,
    autoClose = true
} = {}) {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.killSignal = null;
    proc.exitCode = null;
    proc.stdin.on('error', () => {});
    if (neverDrain) {
        proc.stdin.write = () => false;
    }
    proc.kill = (sig) => {
        proc.killed = true;
        proc.killSignal = sig;
        proc.exitCode = null;
        setImmediate(() => proc.emit('close', null, sig));
        return true;
    };
    if (spawnError) {
        setImmediate(() => proc.emit('error', spawnError));
    } else if (autoClose && !neverCloseAfterEnd) {
        proc.stdin.on('finish', () => {
            proc.stderr.end();
            proc.exitCode = 0;
            proc.emit('close', 0, null);
        });
    }
    return proc;
}

function createFakeRecordingBrowser({
    failGoto = false,
    consoleErrorOnFrame = null,
    consoleErrorAfterEnd = null,
    pageRef = null
} = {}) {
    const listeners = {};
    let stepCalls = 0;
    let frameIndex = 0;
    let closed = false;
    const page = {
        async setViewport() {},
        on(ev, fn) {
            listeners[ev] = fn;
        },
        async evaluateOnNewDocument() {},
        async goto() {
            if (failGoto) throw new Error('navigation failed');
        },
        mouse: { async move() {} },
        async evaluate(fn) {
            const src = fn.toString();
            if (src.includes('eval') || src.includes('document.readyState')) {
                return { ok: true, err: null };
            }
            if (src.includes('__step')) {
                stepCalls += 1;
                return stepCalls;
            }
            if (src.includes('__arm')) {
                return true;
            }
            if (src.includes('scrollHeight')) {
                return { vh: 480, max: 0 };
            }
            if (src.includes('querySelectorAll')) {
                return [];
            }
            return true;
        },
        async screenshot() {
            frameIndex += 1;
            if (consoleErrorOnFrame && frameIndex === consoleErrorOnFrame.frame && listeners.console) {
                listeners.console({ type: () => 'error', text: () => consoleErrorOnFrame.text });
            }
            return Buffer.from(`png-${frameIndex}`);
        },
        async close() {}
    };
    if (pageRef) pageRef.emitConsole = (text) => listeners.console?.({ type: () => 'error', text: () => text });
    if (pageRef) pageRef.afterEndMsg = consoleErrorAfterEnd;
    const browser = {
        once() {},
        process() { return null; },
        async newPage() { return page; },
        async close() { closed = true; }
    };
    return {
        launchFn: async () => browser,
        state: () => ({ stepCalls, frameIndex, closed })
    };
}

// ============================================================================
// browser.js regressions
// ============================================================================

test('browser: recordPageVideo preserves pre-existing outputPath when ffmpeg never spawned or fails ENOENT', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-prespawn-'));
    try {
        const out = path.join(tmpDir, 'existing.mp4');
        fs.writeFileSync(out, 'precious-existing-video');

        let spawnCalls = 0;
        const gotoFailBrowser = createFakeRecordingBrowser({ failGoto: true });
        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', out, {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: gotoFailBrowser.launchFn,
                spawnFn: () => {
                    spawnCalls += 1;
                    return createFakeFfmpegChild();
                }
            }),
            /navigation failed/
        );
        assert.equal(spawnCalls, 0);
        assert.equal(fs.readFileSync(out, 'utf8'), 'precious-existing-video');

        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', out, {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: createFakeRecordingBrowser().launchFn,
                spawnFn: () => createFakeFfmpegChild({
                    spawnError: Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })
                })
            }),
            /ENOENT/
        );
        assert.equal(fs.readFileSync(out, 'utf8'), 'precious-existing-video');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: attachBrowserLifecycleGuard force-kills a hanging close() on TTL watchdog', async () => {
    let killSignal = null;
    const fakeProc = {
        killed: false,
        kill(sig) {
            killSignal = sig;
            fakeProc.killed = true;
        }
    };
    const browser = attachBrowserLifecycleGuard(
        {
            process: () => fakeProc,
            once() {},
            close: () => new Promise(() => {}) // hangs forever
        },
        { maxLifetimeMs: 25, closeTimeoutMs: 40 }
    );
    assert.ok(browser);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(killSignal, 'SIGKILL');
    assert.equal(fakeProc.killed, true);
});

test('browser: scrapeHtml, captureScreenshot, runInteractiveSession, captureResponsiveBreakpoints release on newPage/close throws', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-release-'));
    try {
        const makeHandle = (newPageThrows) => {
            let released = 0;
            const page = {
                async setUserAgent() {},
                async setExtraHTTPHeaders() {},
                async setViewport() {},
                on() {},
                async goto() {},
                async title() { return 'T'; },
                async content() { return '<p>ok</p>'; },
                async screenshot() { return Buffer.from('png'); },
                async close() { throw new Error('close boom'); }
            };
            const browser = {
                async newPage() {
                    if (newPageThrows) throw new Error('newPage boom');
                    return page;
                },
                async disconnect() { released += 1; },
                async close() { released += 1; }
            };
            return {
                opts: {
                    cdpEndpoint: 'http://127.0.0.1:9222',
                    connectFn: async () => browser
                },
                released: () => released
            };
        };

        for (const newPageThrows of [true, false]) {
            const h1 = makeHandle(newPageThrows);
            if (newPageThrows) {
                await assert.rejects(() => scrapeHtml('https://example.com', h1.opts), /newPage boom/);
            } else {
                const html = await scrapeHtml('https://example.com', h1.opts);
                assert.equal(html, '<p>ok</p>');
            }
            assert.equal(h1.released(), 1);

            const h2 = makeHandle(newPageThrows);
            if (newPageThrows) {
                await assert.rejects(
                    () => captureScreenshot('https://example.com', path.join(tmpDir, 'a.png'), h2.opts),
                    /newPage boom/
                );
            } else {
                await captureScreenshot('https://example.com', path.join(tmpDir, 'a.png'), h2.opts);
            }
            assert.equal(h2.released(), 1);

            const h3 = makeHandle(newPageThrows);
            if (newPageThrows) {
                await assert.rejects(
                    () => runInteractiveSession('https://example.com', [], h3.opts),
                    /newPage boom/
                );
            } else {
                const res = await runInteractiveSession('https://example.com', [], h3.opts);
                assert.equal(res.html, '<p>ok</p>');
            }
            assert.equal(h3.released(), 1);

            const h4 = makeHandle(newPageThrows);
            if (newPageThrows) {
                await assert.rejects(
                    () => captureResponsiveBreakpoints('https://example.com', tmpDir, {
                        ...h4.opts,
                        breakpoints: [{ name: 'mobile', width: 375, height: 812 }]
                    }),
                    /newPage boom/
                );
            } else {
                const res = await captureResponsiveBreakpoints('https://example.com', tmpDir, {
                    ...h4.opts,
                    breakpoints: [{ name: 'mobile', width: 375, height: 812 }]
                });
                assert.equal(res.screenshots.length, 1);
            }
            assert.equal(h4.released(), 1);
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: captureResponsiveBreakpoints isolates concurrent filenames and reads returned bytes directly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-bp-'));
    try {
        const makeOpts = (label) => ({
            cdpEndpoint: 'http://127.0.0.1:9222',
            breakpoints: [{ name: 'desktop', width: 1440, height: 900 }],
            connectFn: async () => ({
                async disconnect() {},
                async newPage() {
                    return {
                        async setUserAgent() {},
                        async setExtraHTTPHeaders() {},
                        async setViewport() {},
                        on() {},
                        async goto() {},
                        async title() { return label; },
                        async screenshot({ path: p }) {
                            // Intentionally write stale bytes to disk while returning fresh bytes directly
                            fs.writeFileSync(p, `disk-stale-${label}`);
                            return Buffer.from(`direct-${label}`);
                        },
                        async close() {}
                    };
                }
            })
        });

        const [r1, r2] = await Promise.all([
            captureResponsiveBreakpoints('https://example.com/1', tmpDir, makeOpts('A')),
            captureResponsiveBreakpoints('https://example.com/2', tmpDir, makeOpts('B'))
        ]);

        assert.notEqual(r1.screenshots[0].path, r2.screenshots[0].path);
        assert.equal(Buffer.from(r1.screenshots[0].base64Data, 'base64').toString('utf8'), 'direct-A');
        assert.equal(Buffer.from(r2.screenshots[0].base64Data, 'base64').toString('utf8'), 'direct-B');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: recordPageVideo enforces bounded drain and encoder-close deadlines', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-ffdead-'));
    try {
        let drainProc = null;
        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'drain.mp4'), {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                drainTimeoutMs: 50,
                launchFn: createFakeRecordingBrowser().launchFn,
                spawnFn: () => {
                    drainProc = createFakeFfmpegChild({ neverDrain: true, autoClose: false });
                    return drainProc;
                }
            }),
            /drain timed out/
        );
        assert.equal(drainProc.killed, true);
        assert.equal(drainProc.killSignal, 'SIGKILL');

        let closeProc = null;
        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'close.mp4'), {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                closeTimeoutMs: 50,
                launchFn: createFakeRecordingBrowser().launchFn,
                spawnFn: () => {
                    closeProc = createFakeFfmpegChild({ neverCloseAfterEnd: true, autoClose: false });
                    return closeProc;
                }
            }),
            /did not exit within 50ms/
        );
        assert.equal(closeProc.killed, true);
        assert.equal(closeProc.killSignal, 'SIGKILL');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: recordPageVideo computes settle frames from configured fps', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-settle-'));
    try {
        const b = createFakeRecordingBrowser();
        const res = await recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'settle.mp4'), {
            seconds: 0.1,
            fps: 10,
            settleSeconds: 0.5, // 0.5 * 10 = 5 settle frames + 1 capture frame = 6 (old code did 0.5 * 20 = 10 + 1 = 11)
            launchFn: b.launchFn,
            spawnFn: () => createFakeFfmpegChild()
        });
        assert.equal(res.ok, true);
        assert.equal(res.frames, 1);
        assert.equal(b.state().stepCalls, 6);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: recordPageVideo returns ok:false when WebGL context is lost during capture or before success', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-webgl-'));
    try {
        const out1 = path.join(tmpDir, 'lost-mid.mp4');
        fs.writeFileSync(out1, 'partial');
        const midBrowser = createFakeRecordingBrowser({
            consoleErrorOnFrame: { frame: 1, text: 'THREE.WebGLRenderer: Context Lost.' }
        });
        const res1 = await recordPageVideo('http://127.0.0.1:9999/', out1, {
            seconds: 0.3,
            fps: 10,
            settleSeconds: 0,
            launchFn: midBrowser.launchFn,
            spawnFn: () => createFakeFfmpegChild({ autoClose: false })
        });
        assert.equal(res1.ok, false);
        assert.match(res1.error, /Context Lost/i);
        assert.equal(fs.existsSync(out1), false);

        const out2 = path.join(tmpDir, 'lost-end.mp4');
        const pageRef = {};
        const endBrowser = createFakeRecordingBrowser({ pageRef });
        const res2 = await recordPageVideo('http://127.0.0.1:9999/', out2, {
            seconds: 0.1,
            fps: 10,
            settleSeconds: 0,
            launchFn: endBrowser.launchFn,
            spawnFn: () => {
                const p = createFakeFfmpegChild({ autoClose: false });
                p.stdin.on('finish', () => {
                    pageRef.emitConsole('WebGLRenderer: Context Lost');
                    p.exitCode = 0;
                    p.emit('close', 0, null);
                });
                return p;
            }
        });
        assert.equal(res2.ok, false);
        assert.match(res2.error, /Context Lost/i);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('browser: virtual clock preserves Web Animation initial time, paused state, playbackRate, and rAF cancel semantics', async () => {
    const runningAnim = {
        currentTime: 250,
        playState: 'running',
        playbackRate: 2,
        pausedCalls: 0,
        finished: false,
        effect: { getComputedTiming: () => ({ endTime: 2000 }) },
        pause() { this.pausedCalls += 1; this.playState = 'paused'; },
        finish() { this.finished = true; }
    };
    const pausedAnim = {
        currentTime: 400,
        playState: 'paused',
        playbackRate: 1,
        pausedCalls: 0,
        effect: { getComputedTiming: () => ({ endTime: 2000 }) },
        pause() { this.pausedCalls += 1; },
        finish() {}
    };
    let tNow = 1000;
    const windowObj = {
        setTimeout,
        clearTimeout,
        scrollTo() {},
        performance: { now: () => tNow },
        Date: { now: () => 1700000000000 + tNow },
        HTMLMediaElement: { prototype: { pause() {} } },
        document: {
            querySelectorAll: () => [],
            getAnimations: () => [runningAnim, pausedAnim]
        }
    };
    windowObj.window = windowObj;
    const ctx = vm.createContext(windowObj);
    vm.runInContext(buildVirtualClockInitScript(), ctx);

    // rAF cancellation during same frame: A cancels B so B must NOT run
    const ran = [];
    let idB = null;
    windowObj.requestAnimationFrame(() => {
        ran.push('A');
        windowObj.cancelAnimationFrame(idB);
    });
    idB = windowObj.requestAnimationFrame(() => {
        ran.push('B');
    });

    await windowObj.__step(100, null);
    assert.deepEqual(ran, ['A']);
    assert.equal(runningAnim.currentTime, 250); // adopted at vt0=250
    assert.equal(pausedAnim.currentTime, 400); // stays paused at 400
    assert.equal(pausedAnim.pausedCalls, 0);

    await windowObj.__step(150, null);
    // 250 + (150 * 2) = 550
    assert.equal(runningAnim.currentTime, 550);
    assert.equal(pausedAnim.currentTime, 400);
});

test('browser: launchBrowser preserves explicit headless boolean true/false', async () => {
    let seen = null;
    await launchBrowser({
        headless: true,
        launchFn: async (opts) => {
            seen = opts;
            return { once() {}, process() { return null; }, async close() {} };
        }
    });
    assert.equal(seen.headless, true);

    await launchBrowser({
        headless: false,
        launchFn: async (opts) => {
            seen = opts;
            return { once() {}, process() { return null; }, async close() {} };
        }
    });
    assert.equal(seen.headless, false);
});

test('browser: auditPageWithArgon rejects string "false" passed and non-finite score', async () => {
    const preCaptured = {
        title: 'Test Page',
        screenshots: [{
            name: 'desktop',
            width: 1440,
            height: 900,
            path: '/tmp/d.png',
            mimeType: 'image/png',
            base64Data: 'AAAA'
        }],
        consoleErrors: [],
        pageErrors: ['Uncaught Boom'],
        failedRequests: []
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            candidates: [{
                content: {
                    role: 'model',
                    parts: [{ text: JSON.stringify({ passed: 'false', score: 'not-a-number', findings: [], summary: 'bad' }) }]
                },
                finishReason: 'STOP'
            }],
            usageMetadata: {}
        })
    });
    try {
        const res = await auditPageWithArgon('https://example.com', {
            preCaptured,
            apiKey: 'test-key',
            forceLive: true
        });
        // Must fall back to deterministic telemetry audit (1 pageError -> passed: false, score: 75)
        assert.equal(res.passed, false);
        assert.equal(res.score, 75);
    } finally {
        globalThis.fetch = origFetch;
    }
});

// ============================================================================
// easi.js regressions
// ============================================================================

test('easi: callEasiMcpTool and persistent createEasiClient handle stdin EPIPE without crashing', async () => {
    const makeEpipeChild = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.stdin.write = () => {
            setImmediate(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
            return false;
        };
        child.kill = () => true;
        return child;
    };

    const oneShot = await callEasiMcpTool('list_sessions', {}, {
        autoMock: false,
        command: 'fake-easi',
        spawnFn: makeEpipeChild
    });
    assert.equal(oneShot.ok, false);
    assert.match(oneShot.error, /EPIPE/);

    const client = createEasiClient({
        autoMock: false,
        command: 'fake-easi',
        persistent: true,
        spawnFn: makeEpipeChild
    });
    const persistentOut = await client.call('list_sessions', {});
    assert.equal(persistentOut.ok, false);
    assert.match(persistentOut.error, /EPIPE/);
});

test('easi: callEasiMcpTool and persistent createEasiClient decode split multi-byte UTF-8 stdout chunks cleanly', async () => {
    const text = 'hello 🚀 café';
    const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text }], isError: false }
    }) + '\n';
    const buf = Buffer.from(payload, 'utf8');
    // Find the first byte of the 4-byte rocket emoji (0xF0) and split right inside it
    const rocketIdx = buf.indexOf(0xf0);
    assert.ok(rocketIdx > 0);
    const part1 = buf.subarray(0, rocketIdx + 2);
    const part2 = buf.subarray(rocketIdx + 2);

    const oneShot = await callEasiMcpTool('list_sessions', {}, {
        autoMock: false,
        command: 'fake-easi',
        spawnFn: () => {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.stdin = new PassThrough();
            child.kill = () => true;
            setImmediate(() => {
                child.stdout.write(part1);
                setImmediate(() => {
                    child.stdout.write(part2);
                    child.stdout.end();
                    child.emit('close', 0, null);
                });
            });
            return child;
        }
    });
    assert.equal(oneShot.ok, true);
    assert.equal(oneShot.text, text);
    assert.ok(!oneShot.text.includes('\uFFFD'));

    const client = createEasiClient({
        autoMock: false,
        command: 'fake-easi',
        persistent: true,
        spawnFn: () => {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.stdin = new PassThrough();
            child.kill = () => true;
            child.stdin.on('data', (chunk) => {
                const lines = chunk.toString('utf8').split('\n').filter(Boolean);
                for (const line of lines) {
                    const msg = JSON.parse(line);
                    if (msg.method === 'initialize') {
                        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
                    } else if (msg.method === 'tools/call') {
                        const callBuf = Buffer.from(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: msg.id,
                                result: { content: [{ type: 'text', text }], isError: false }
                            }) + '\n',
                            'utf8'
                        );
                        const idx = callBuf.indexOf(0xf0);
                        child.stdout.write(callBuf.subarray(0, idx + 1));
                        setImmediate(() => child.stdout.write(callBuf.subarray(idx + 1)));
                    }
                }
            });
            return child;
        }
    });
    const out = await client.call('list_sessions', {});
    assert.equal(out.ok, true);
    assert.equal(out.text, text);
    assert.ok(!out.text.includes('\uFFFD'));
});

test('easi: delayed close/stdout from replaced child does not corrupt replacement child RPCs', async () => {
    const children = [];
    const client = createEasiClient({
        autoMock: false,
        command: 'fake-easi',
        persistent: true,
        spawnFn: () => {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.stdin = new PassThrough();
            child.kill = () => true;
            const gen = children.length;
            children.push(child);
            child.stdin.on('data', (chunk) => {
                const lines = chunk.toString('utf8').split('\n').filter(Boolean);
                for (const line of lines) {
                    const msg = JSON.parse(line);
                    if (msg.method === 'initialize') {
                        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
                    } else if (msg.method === 'tools/call') {
                        if (gen === 0) {
                            // Emit error on child 0 so client replaces it, while child 0's close arrives later
                            child.emit('error', new Error('child-0 transient error'));
                        } else {
                            setTimeout(() => {
                                // Delayed junk stdout + close from old child 0 MUST NOT disturb child 1
                                children[0].stdout.write('{"partial":');
                                children[0].emit('close', 1, null);
                                setImmediate(() => {
                                    child.stdout.write(
                                        JSON.stringify({
                                            jsonrpc: '2.0',
                                            id: msg.id,
                                            result: { content: [{ type: 'text', text: 'gen-1-ok' }], isError: false }
                                        }) + '\n'
                                    );
                                });
                            }, 20);
                        }
                    }
                }
            });
            return child;
        }
    });

    const r1 = await client.call('list_sessions', {});
    assert.equal(r1.ok, false);
    const r2 = await client.call('list_sessions', {});
    assert.equal(r2.ok, true);
    assert.equal(r2.text, 'gen-1-ok');
    assert.equal(children.length, 2);
});

test('easi: uploadFileViaChooser diffs pre/post inventories when PUT omits file id', async () => {
    // Case 1: Only pre-existing file with same byte size exists -> must fail instead of picking existing id 11
    let callCount = 0;
    const staleClient = createEasiClient({
        caller: async (toolName) => {
            if (toolName === 'list_files') {
                callCount += 1;
                return {
                    ok: true,
                    structured: {
                        permissions: { transfers: 'allow' },
                        files: [{ id: 11, name: 'old.png', size: 4 }]
                    }
                };
            }
            if (toolName === 'send_file') {
                return { ok: true, structured: { url: 'https://localhost:9443/upload/t1' } };
            }
            return { ok: true, structured: {} };
        }
    });
    await assert.rejects(
        () => uploadFileViaChooser(staleClient, {
            session: 's1',
            fileBytes: Buffer.from('test'),
            fileName: 'new.png',
            pollIntervalMs: 0,
            sleepFn: async () => {},
            putFn: async () => ''
        }),
        /no unambiguous newly added file id/
    );
    assert.equal(callCount, 2);

    // Case 2: Newly added file 22 appears alongside pre-existing same-size file 11 -> picks 22
    let listIdx = 0;
    let chosen = null;
    const diffClient = createEasiClient({
        caller: async (toolName, toolArgs) => {
            if (toolName === 'list_files') {
                listIdx += 1;
                const files = listIdx === 1
                    ? [{ id: 11, name: 'old.png', size: 4 }]
                    : [{ id: 11, name: 'old.png', size: 4 }, { id: 22, name: 'new.png', size: 4 }];
                return {
                    ok: true,
                    structured: {
                        permissions: { transfers: 'allow' },
                        files,
                        chooser: listIdx >= 3 ? { request: 'req-22' } : null
                    }
                };
            }
            if (toolName === 'send_file') {
                return { ok: true, structured: { url: 'https://localhost:9443/upload/t2' } };
            }
            if (toolName === 'choose_files') {
                chosen = toolArgs.arguments;
                return { ok: true, structured: {} };
            }
            return { ok: true, structured: {} };
        }
    });
    const okRes = await uploadFileViaChooser(diffClient, {
        session: 's1',
        fileBytes: Buffer.from('test'),
        fileName: 'new.png',
        pollIntervalMs: 0,
        sleepFn: async () => {},
        putFn: async () => ''
    });
    assert.equal(okRes.fileId, 22);
    assert.deepEqual(chosen, { request: 'req-22', files: [22] });
});

test('easi: detectResumableChunkIndex enforces ordered progress on shared suffixes', () => {
    const shared = 'end of section marker for verification.';
    const chunks = [
        `Alpha intro paragraph ${shared}`,
        'Beta middle paragraph with completely unique content.',
        'Gamma third paragraph with other unique content.',
        `Delta final paragraph ${shared}`
    ];
    // Only chunk 0 present -> must return 1, NOT 4!
    assert.equal(detectResumableChunkIndex(`Alpha intro paragraph ${shared}`, chunks, { probeLength: 24 }), 1);
    // Only ambiguous shared suffix present -> must return 1, NOT 4!
    assert.equal(detectResumableChunkIndex(shared, chunks, { probeLength: 24 }), 1);
    // Chunks 0 and 1 present -> must return 2, NOT 4!
    assert.equal(
        detectResumableChunkIndex(`Alpha intro paragraph ${shared} ${chunks[1]}`, chunks, { probeLength: 24 }),
        2
    );
    // All 4 chunks present in order -> returns 4
    assert.equal(detectResumableChunkIndex(chunks.join(' '), chunks, { probeLength: 24 }), 4);
});

test('easi: streamContentEditableChunks distinguishes newly appended text from previous matching tail', async () => {
    const shared = 'verified terminal sentence for chunk ending.';
    const chunk0 = `First section ${shared}`;
    const chunk1 = `Second section ${shared}`;

    let inspectCalls = 0;
    const client = createEasiClient({
        caller: async (toolName) => {
            if (toolName === 'type_text') {
                return { ok: true, structured: {} };
            }
            if (toolName === 'inspect_page') {
                inspectCalls += 1;
                if (inspectCalls === 1) {
                    // pre-type snapshot: chunk 0 already in DOM with same shared tail
                    return { ok: true, structured: { url: 'https://example.com', elements: [{ tag: 'p', text: chunk0 }] } };
                }
                if (inspectCalls === 2) {
                    // stale poll: chunk 1 has NOT landed yet
                    return { ok: true, structured: { url: 'https://example.com', elements: [{ tag: 'p', text: chunk0 }] } };
                }
                // poll 2 & final tail: chunk 1 has landed
                return { ok: true, structured: { url: 'https://example.com', elements: [{ tag: 'p', text: chunk0 }, { tag: 'p', text: chunk1 }] } };
            }
            return { ok: true, structured: {} };
        }
    });

    const res = await streamContentEditableChunks(client, {
        session: 's1',
        pid: 1,
        windowId: 1,
        chunks: [chunk0, chunk1],
        startChunkIndex: 1,
        probeLength: 24,
        initialWaitMs: 0,
        pollIntervalMs: 0,
        maxPolls: 4,
        sleepFn: async () => {}
    });
    assert.equal(res.chunksTyped, 1);
    assert.ok(inspectCalls >= 3, `Expected stale poll to be rejected and retried, got ${inspectCalls} calls`);
});

// ============================================================================
// imagen.js regressions
// ============================================================================

test('imagen: isolates clients per instance, saves all numberOfImages>1, and avoids concurrent overwrite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-img-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    const seenKeys = [];
    try {
        Date.now = () => 1700000000000;
        globalThis.fetch = async (_url, init) => {
            const headers = init?.headers;
            const key = headers?.get ? headers.get('x-goog-api-key') : headers?.['x-goog-api-key'];
            seenKeys.push(key);
            return new Response(
                JSON.stringify({
                    predictions: [
                        { bytesBase64Encoded: Buffer.from(`img1-${key}`).toString('base64') },
                        { bytesBase64Encoded: Buffer.from(`img2-${key}`).toString('base64') }
                    ]
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
        };

        const genA = createImageGenerator({ apiKey: 'key-alpha', outputDir: tmpDir });
        const genB = createImageGenerator({ apiKey: 'key-beta', outputDir: tmpDir });

        const [resA, resB] = await Promise.all([
            genA.generate('prompt A', { prefix: 'same', numberOfImages: 2 }),
            genB.generate('prompt B', { prefix: 'same', numberOfImages: 2 })
        ]);

        assert.deepEqual(seenKeys.sort(), ['key-alpha', 'key-beta']);
        assert.equal(resA.images.length, 2);
        assert.equal(resB.images.length, 2);
        assert.equal(resA.files.length, 2);
        assert.equal(resB.files.length, 2);

        const allFiles = [...resA.files, ...resB.files];
        assert.equal(new Set(allFiles).size, 4, 'Concurrent same-ms writes must produce 4 distinct files');
        assert.equal(fs.readFileSync(resA.files[0], 'utf8'), 'img1-key-alpha');
        assert.equal(fs.readFileSync(resA.files[1], 'utf8'), 'img2-key-alpha');
        assert.equal(fs.readFileSync(resB.files[0], 'utf8'), 'img1-key-beta');
        assert.equal(fs.readFileSync(resB.files[1], 'utf8'), 'img2-key-beta');
    } finally {
        Date.now = origDateNow;
        globalThis.fetch = origFetch;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

// ============================================================================
// audio.js regressions
// ============================================================================

test('audio: synthesizeSpeechAudio rejects non-audio MIME types and validates octet-stream magic bytes', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const wavBytes = encodeWavPcm16(new Int16Array([0, 100, -100, 0]), { sampleRate: 16000, channels: 1 });

    // image/png -> rejected
    const rPng = await synthesizeSpeechAudio('hello', {
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } })
    });
    assert.equal(rPng.ok, false);
    assert.equal(rPng.error.code, 'AUDIO_UPSTREAM_ERROR');

    // application/octet-stream with PNG bytes -> rejected
    const rOctetBad = await synthesizeSpeechAudio('hello', {
        fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    });
    assert.equal(rOctetBad.ok, false);
    assert.equal(rOctetBad.error.code, 'AUDIO_UPSTREAM_ERROR');

    // application/octet-stream with valid WAV magic bytes -> accepted
    const rOctetWav = await synthesizeSpeechAudio('hello', {
        fetchImpl: async () => new Response(wavBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    });
    assert.equal(rOctetWav.ok, true);
    assert.equal(rOctetWav.data.mimeType, 'audio/wav');

    // application/octet-stream with allowOctetStream: true -> accepted
    const rOctetAllow = await synthesizeSpeechAudio('hello', {
        allowOctetStream: true,
        fetchImpl: async () => new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' }
        })
    });
    assert.equal(rOctetAllow.ok, true);

    // application/ogg -> accepted
    const rOgg = await synthesizeSpeechAudio('hello', {
        fetchImpl: async () => new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
            status: 200,
            headers: { 'Content-Type': 'application/ogg' }
        })
    });
    assert.equal(rOgg.ok, true);
    assert.equal(rOgg.data.mimeType, 'application/ogg');
});

// ============================================================================
// vision.js regressions
// ============================================================================

test('vision: callGeminiMediaJson parses direct valid JSON before stripping embedded markdown fences', async () => {
    const fencedSnippet = 'Here is code:\n```js\nconst x = 1;\n```\nDone.';
    const payload = JSON.stringify({ ok: true, snippet: fencedSnippet });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            candidates: [{
                content: { role: 'model', parts: [{ text: `  \n${payload}\n  ` }] },
                finishReason: 'STOP'
            }],
            usageMetadata: {}
        })
    });
    try {
        const parsed = await callGeminiMediaJson('Describe', 'AAAA', 'image/png', {
            apiKey: 'test-vision-key'
        });
        assert.equal(parsed.ok, true);
        assert.equal(parsed.snippet, fencedSnippet);
    } finally {
        globalThis.fetch = origFetch;
    }
});

// ============================================================================
// R02 Lens 2 Regressions (browser.js & easi.js)
// ============================================================================

test('R02 browser: async EAGAIN/EMFILE spawn errors preserve pre-existing outputPath; post-spawn failure cleans up', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-spawn-'));
    try {
        const out = path.join(tmpDir, 'existing.mp4');
        fs.writeFileSync(out, 'keep-me-safe');

        for (const code of ['EAGAIN', 'EMFILE']) {
            await assert.rejects(
                () => recordPageVideo('http://127.0.0.1:9999/', out, {
                    seconds: 0.1,
                    fps: 10,
                    settleSeconds: 0,
                    launchFn: createFakeRecordingBrowser().launchFn,
                    spawnFn: () => createFakeFfmpegChild({
                        spawnError: Object.assign(new Error(`spawn ffmpeg ${code}`), { code })
                    })
                }),
                new RegExp(code)
            );
            assert.equal(fs.readFileSync(out, 'utf8'), 'keep-me-safe', `Must preserve outputPath on ${code}`);
        }

        // Child that emits 'spawn' and then fails MUST delete partial output
        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', out, {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: createFakeRecordingBrowser().launchFn,
                spawnFn: () => {
                    const proc = createFakeFfmpegChild({ autoClose: false });
                    setImmediate(() => {
                        proc.emit('spawn');
                        setImmediate(() => {
                            proc.emit('error', new Error('mid-encode failure'));
                        });
                    });
                    return proc;
                }
            }),
            /mid-encode failure/
        );
        assert.equal(fs.existsSync(out), false, 'Post-spawn failure must remove partial output');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('R02 browser: catches fatal WebGL context loss across warn/log/info console levels without polluting consoleErrors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-webgl-levels-'));
    try {
        for (const level of ['warn', 'log', 'info']) {
            const pageRef = {};
            const listeners = {};
            let stepCount = 0;
            const fakePage = {
                async setViewport() {},
                on(ev, fn) { listeners[ev] = fn; },
                async evaluateOnNewDocument() {},
                async goto() {},
                async evaluate(fn) {
                    const src = String(fn);
                    if (src.includes('document.readyState')) return { ok: true, err: null };
                    if (src.includes('window.__step')) {
                        stepCount += 1;
                        if (stepCount === 1 && listeners.console) {
                            listeners.console({
                                type: () => level,
                                text: () => 'THREE.WebGLRenderer: Context Lost.'
                            });
                        }
                        return undefined;
                    }
                    if (src.includes('window.innerHeight')) return { vh: 1080, max: 0 };
                    if (src.includes('querySelectorAll')) return [];
                    return true;
                },
                async screenshot() { return Buffer.from('fake-png'); },
                async close() {}
            };
            pageRef.page = fakePage;
            const res = await recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, `${level}.mp4`), {
                seconds: 0.2,
                fps: 10,
                settleSeconds: 0,
                launchFn: async () => ({
                    newPage: async () => fakePage,
                    close: async () => {},
                    process: () => null
                }),
                spawnFn: () => createFakeFfmpegChild()
            });
            assert.equal(res.ok, false, `Expected failure for console.${level} WebGL context loss`);
            assert.match(res.error, /Context Lost/i);
            assert.deepEqual(res.consoleErrors, [], `console.${level} must not pollute consoleErrors`);
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('R02 easi: uploadFileViaChooser rejects disagreeing filenames in size-only fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-upload-'));
    try {
        const filePath = path.join(tmpDir, 'report.png');
        const payload = Buffer.from('1234567890');
        fs.writeFileSync(filePath, payload);

        // Newly added file has same size but different name -> must NOT match
        const wrongNameClient = createEasiClient({
            caller: async (toolName) => {
                if (toolName === 'list_files') {
                    return wrongNameCalls++ === 0
                        ? { ok: true, structured: { files: [] } }
                        : { ok: true, structured: { files: [{ id: 99, name: 'other.png', size: payload.length }] } };
                }
                if (toolName === 'send_file') {
                    return { ok: true, structured: { url: 'http://127.0.0.1:9999/put' } };
                }
                return { ok: true, structured: {} };
            }
        });
        let wrongNameCalls = 0;
        await assert.rejects(
            () => uploadFileViaChooser(wrongNameClient, {
                session: 's1',
                filePath,
                putFn: async () => 'OK',
                pollIntervalMs: 0,
                sleepFn: async () => {}
            }),
            /no unambiguous newly added file id/i
        );

        // Same size with missing filename metadata -> allowed
        let noNameCalls = 0;
        const noNameClient = createEasiClient({
            caller: async (toolName) => {
                if (toolName === 'list_files') {
                    noNameCalls += 1;
                    if (noNameCalls === 1) return { ok: true, structured: { files: [] } };
                    if (noNameCalls === 2) return { ok: true, structured: { files: [{ id: 42, size: payload.length }] } };
                    return { ok: true, structured: { files: [{ id: 42, size: payload.length }], chooser: { request: 'req-42' } } };
                }
                if (toolName === 'send_file') {
                    return { ok: true, structured: { url: 'http://127.0.0.1:9999/put' } };
                }
                return { ok: true, structured: {} };
            }
        });
        const okRes = await uploadFileViaChooser(noNameClient, {
            session: 's1',
            filePath,
            putFn: async () => 'OK',
            pollIntervalMs: 0,
            sleepFn: async () => {}
        });
        assert.equal(okRes.fileId, 42);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('R02 easi: detectResumableChunkIndex prevents later probes inside an already matched chunk from advancing progress', () => {
    const chunks = [
        'Agenda: Budget discussion. Next steps.',
        'Minutes and attendance.',
        'Budget discussion.',
        'Next steps.'
    ];
    assert.equal(detectResumableChunkIndex('Agenda: Budget discussion. Next steps.', chunks), 1);
    assert.equal(detectResumableChunkIndex(chunks.join(' '), chunks), 4);
});

test('R02 easi: streamContentEditableChunks fails cleanly when preflight baseline inspection times out', async () => {
    const existingText = 'Pre-existing text that already ends with the exact target chunk tail.';
    let inspectCalls = 0;
    let typeCalls = 0;
    const client = createEasiClient({
        caller: async (toolName) => {
            if (toolName === 'type_text') {
                typeCalls += 1;
                return { ok: true, structured: {} };
            }
            if (toolName === 'inspect_page') {
                inspectCalls += 1;
                if (inspectCalls === 1) {
                    return { ok: false, error: 'inspect_page timed out waiting for renderer' };
                }
                return {
                    ok: true,
                    structured: { url: 'https://example.com', elements: [{ tag: 'p', text: existingText }] }
                };
            }
            return { ok: true, structured: {} };
        }
    });

    await assert.rejects(
        () => streamContentEditableChunks(client, {
            session: 's1',
            pid: 1,
            windowId: 1,
            chunks: [existingText],
            initialWaitMs: 0,
            pollIntervalMs: 0,
            maxPolls: 2,
            sleepFn: async () => {}
        }),
        /preflight editor baseline/i
    );
    assert.equal(typeCalls, 0);
});

test('R03 easi: uploadFileViaChooser uses first non-empty trimmed alias and rejects contradicting filename aliases', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-upload-'));
    try {
        const filePath = path.join(tmpDir, 'report.png');
        const payload = Buffer.from('0123456789');
        fs.writeFileSync(filePath, payload);

        const makeClient = (entry) => {
            let calls = 0;
            return createEasiClient({
                caller: async (toolName) => {
                    if (toolName === 'list_files') {
                        calls += 1;
                        if (calls === 1) return { ok: true, structured: { files: [] } };
                        if (calls === 2) return { ok: true, structured: { files: [entry] } };
                        return { ok: true, structured: { files: [entry], chooser: { request: 'req-ok' } } };
                    }
                    if (toolName === 'send_file') {
                        return { ok: true, structured: { url: 'http://127.0.0.1:9999/put' } };
                    }
                    return { ok: true, structured: {} };
                }
            });
        };

        // First non-empty trimmed alias matches uploaded fileName
        const okClient = makeClient({ id: 51, name: '   ', filename: ' report.png ', size: payload.length });
        const okRes = await uploadFileViaChooser(okClient, {
            session: 's1',
            filePath,
            putFn: async () => 'OK',
            pollIntervalMs: 0,
            sleepFn: async () => {}
        });
        assert.equal(okRes.fileId, 51);

        // Contradicting aliases must be rejected even if the first alias matches fileName
        const conflictEntries = [
            { id: 52, name: 'report.png', filename: 'other.png', size: payload.length },
            { id: 53, name: '', filename: 'report.png', fileName: 'other.png', size: payload.length },
            { id: 54, name: 'other.png', fileName: 'other.png', size: payload.length }
        ];
        for (const badEntry of conflictEntries) {
            await assert.rejects(
                () => uploadFileViaChooser(makeClient(badEntry), {
                    session: 's1',
                    filePath,
                    putFn: async () => 'OK',
                    pollIntervalMs: 0,
                    sleepFn: async () => {}
                }),
                /no unambiguous newly added file id/i
            );
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('R03 easi: detectResumableChunkIndex ranks full exact matches ahead of weaker earlier partial suffix matches', () => {
    const sharedSuffix = 'Shared tail paragraph that exceeds the fifty-five character probe window easily.';
    const chunks = [
        `First. ${sharedSuffix}`,
        'Middle.',
        `Last. ${sharedSuffix}`
    ];
    assert.equal(detectResumableChunkIndex(`Last. ${sharedSuffix}`, chunks), 3);
    assert.equal(detectResumableChunkIndex(`First. ${sharedSuffix}`, chunks), 1);
    assert.equal(detectResumableChunkIndex(chunks.join(' '), chunks), 3);
});

test('R04 easi: detectResumableChunkIndex preserves stronger consecutive run over overlapping singleton match', () => {
    const sharedSuffix = 'Shared tail paragraph that exceeds the fifty-five character probe window easily.';
    const chunks = [
        `First. ${sharedSuffix}`,
        'Middle.',
        `Last. ${sharedSuffix}`
    ];
    assert.equal(detectResumableChunkIndex(`${sharedSuffix} Middle.`, chunks), 2);
});

test('R05 easi: detectResumableChunkIndex does not let overlapping evidence inflate run strength', () => {
    const sharedSuffix = 'Shared tail paragraph that exceeds the fifty-five character probe window easily.';
    const whole = `First. ${sharedSuffix}`;
    assert.equal(detectResumableChunkIndex(whole, [whole, 'First.', `Other. ${whole}`]), 1);
});

test('R06 easi: detectResumableChunkIndex preserves full-match priority over disjoint partial multi-chunk candidate', () => {
    const sharedSuffix = 'Shared tail paragraph that exceeds the fifty-five character probe window easily.';
    const chunks = [
        `Plan A ${sharedSuffix}`,
        'Intro.',
        `Other. ${sharedSuffix}`
    ];
    const tail = `Intro. ${sharedSuffix} Plan A ${sharedSuffix}`;
    assert.equal(detectResumableChunkIndex(tail, chunks), 1);
});
