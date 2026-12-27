import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import vm from 'node:vm';

import {
    buildHardwareWebglArgs,
    buildVirtualClockInitScript,
    connectBrowserOverCdp,
    interpolatePointerAt,
    interpolateScrollAt,
    launchBrowser,
    parseScrollKeyframes,
    recordPageVideo
} from './browser.js';

test('buildHardwareWebglArgs uses clean defaults, strips --disable-gpu and combined Vulkan, and selects ANGLE backend', () => {
    const cleanLinux = buildHardwareWebglArgs(undefined, 'linux');
    assert.ok(!cleanLinux.includes('--disable-web-security'));
    assert.ok(cleanLinux.includes('--use-gl=angle'));
    assert.ok(cleanLinux.includes('--use-angle=gl-egl'));
    assert.ok(cleanLinux.includes('--enable-webgl'));
    assert.ok(!cleanLinux.includes('--enable-gpu'));

    const vulkanLinux = buildHardwareWebglArgs(undefined, 'linux', { angleBackend: 'vulkan' });
    assert.ok(vulkanLinux.includes('--use-gl=angle'));
    assert.ok(vulkanLinux.includes('--use-angle=vulkan'));
    assert.ok(vulkanLinux.includes('--enable-features=Vulkan'));
    assert.ok(!vulkanLinux.includes('--use-angle=gl-egl'));

    const blankBackend = buildHardwareWebglArgs(undefined, 'linux', { angleBackend: '   ' });
    assert.ok(blankBackend.includes('--use-angle=gl-egl'));

    const base = [
        '--no-sandbox',
        '--disable-gpu',
        '--use-angle=swiftshader-webgl',
        '--use-gl=swiftshader',
        '--enable-features=CustomFeat,Vulkan'
    ];
    const linux = buildHardwareWebglArgs(base, 'linux');
    assert.ok(!linux.includes('--disable-gpu'));
    assert.ok(!linux.includes('--use-angle=swiftshader-webgl'));
    assert.ok(!linux.includes('--use-gl=swiftshader'));
    assert.ok(linux.includes('--enable-features=CustomFeat'));
    assert.ok(!linux.includes('--enable-features=CustomFeat,Vulkan'));
    assert.ok(!linux.includes('--enable-features=Vulkan'));
    assert.ok(linux.includes('--enable-webgl'));
    assert.ok(!linux.includes('--enable-gpu'));
    assert.ok(linux.includes('--ignore-gpu-blocklist'));
    assert.ok(linux.includes('--use-gl=angle'));
    assert.ok(linux.includes('--use-angle=gl-egl'));
    assert.ok(linux.includes('--no-sandbox'));

    const mergedVulkan = buildHardwareWebglArgs(base, 'linux', { angleBackend: 'vulkan' });
    const efFlags = mergedVulkan.filter((a) => a.startsWith('--enable-features='));
    assert.deepEqual(efFlags, ['--enable-features=CustomFeat,Vulkan']);

    const mac = buildHardwareWebglArgs(base, 'darwin');
    assert.ok(mac.includes('--use-angle=metal'));
    assert.ok(!mac.includes('--use-angle=gl-egl'));
});

test('launchBrowser ignores explicit undefined args/headless overrides', async () => {
    let seenOpts = null;
    await launchBrowser({
        args: undefined,
        headless: undefined,
        launchFn: async (opts) => {
            seenOpts = opts;
            return { once() {}, process() { return null; }, async close() {} };
        }
    });
    assert.ok(Array.isArray(seenOpts.args) && seenOpts.args.includes('--no-sandbox'));
    assert.ok(seenOpts.headless === true || seenOpts.headless === 'shell');
});

test('connectBrowserOverCdp redacts embedded credentials in error messages', async () => {
    await assert.rejects(
        () => connectBrowserOverCdp('ftp://user:supersecret@example.com:9222'),
        (err) => {
            assert.match(err.message, /Unsupported CDP protocol/);
            assert.ok(!err.message.includes('supersecret'));
            assert.ok(err.message.includes('[redacted]'));
            return true;
        }
    );
});

test('parseScrollKeyframes and interpolateScrollAt handle units, sorting, linear override, clamping, and multi-dot rejection', () => {
    const keys = parseScrollKeyframes('2:50% 0:0px 4~:1vh', { vh: 1000, max: 2000 });
    assert.deepEqual(keys, [
        { time: 0, y: 0, linear: false },
        { time: 2, y: 1000, linear: false },
        { time: 4, y: 1000, linear: true }
    ]);

    assert.equal(interpolateScrollAt([], 1), null);
    assert.equal(interpolateScrollAt(keys, -1), 0);
    assert.equal(interpolateScrollAt(keys, 0), 0);
    assert.equal(interpolateScrollAt(keys, 1), 500);
    const eased = interpolateScrollAt(keys, 0.5);
    assert.ok(eased > 0 && eased < 250, `Expected soft eased value < 250, got ${eased}`);
    assert.equal(interpolateScrollAt(keys, 10), 1000);

    const linearKeys = parseScrollKeyframes('0:0 4~:400', { vh: 1000, max: 2000 });
    assert.equal(interpolateScrollAt(linearKeys, 1), 100);
    assert.equal(interpolateScrollAt(linearKeys, 3), 300);

    assert.throws(() => parseScrollKeyframes('bad-token'), /Invalid scroll keyframe/);
    assert.throws(() => parseScrollKeyframes('1.2.3:50'), /Invalid scroll keyframe/);
    assert.throws(() => parseScrollKeyframes('0:1.2.3px'), /Invalid scroll keyframe/);
});

test('interpolatePointerAt supports none, drift, fractional coordinates, and rejects empty halves', () => {
    assert.equal(interpolatePointerAt('none', 0, 1000, 500), null);
    assert.equal(interpolatePointerAt('', 0, 1000, 500), null);

    const drift = interpolatePointerAt('drift', 0, 1000, 500);
    assert.ok(drift && drift.x === 500 && drift.y > 0 && drift.y < 500);

    assert.deepEqual(interpolatePointerAt('0.25, 0.75', 0, 1000, 800), { x: 250, y: 600 });
    assert.throws(() => interpolatePointerAt('0.5', 0, 1000, 800), /Invalid pointer mode/);
    assert.throws(() => interpolatePointerAt(',', 0, 1000, 800), /Invalid pointer fractions/);
    assert.throws(() => interpolatePointerAt('0.5,', 0, 1000, 800), /Invalid pointer fractions/);
    assert.throws(() => interpolatePointerAt('foo,bar', 0, 1000, 800), /Invalid pointer fractions/);
});

test('buildVirtualClockInitScript runs safely with Infinity video duration, resume offset, timer cleanup, and non-DocumentTimeline animations', async () => {
    const plain = buildVirtualClockInitScript();
    assert.ok(plain.includes('window.__recording = true'));
    assert.ok(!plain.includes("Object.defineProperty(window, 'Lenis'"));
    const kill = buildVirtualClockInitScript({ killLenis: true });
    assert.ok(kill.includes("Object.defineProperty(window, 'Lenis'"));

    let clearedTimers = 0;
    let nowMs = 1000;
    const seekListeners = new Map();
    const videos = [];
    const makeVideo = (duration, initialTime = 0) => {
        const v = Object.assign(Object.create(HTMLMediaElement.prototype), {
            duration,
            readyState: 2,
            loop: false,
            autoplay: false,
            _currentTime: initialTime,
            hasAttribute() { return false; },
            addEventListener(ev, fn) { if (ev === 'seeked') seekListeners.set(this, fn); },
            removeEventListener(ev, fn) { if (ev === 'seeked' && seekListeners.get(this) === fn) seekListeners.delete(this); },
            dispatchEvent() {}
        });
        Object.defineProperty(v, 'currentTime', {
            get() { return this._currentTime; },
            set(val) {
                this._currentTime = val;
                const fn = seekListeners.get(this);
                if (fn) {
                    seekListeners.delete(this);
                    fn();
                }
            }
        });
        return v;
    };

    const infiniteVideo = makeVideo(Infinity, 0);
    const finiteVideo = makeVideo(10, 2);
    videos.push(infiniteVideo, finiteVideo);

    function DocumentTimeline() {}
    function ScrollTimeline() {}
    let scrollAnimTouched = false;
    let nullEffectFinished = false;
    const animations = [
        { timeline: new ScrollTimeline(), effect: { getComputedTiming: () => ({ endTime: 100 }) }, pause() { scrollAnimTouched = true; }, finish() { scrollAnimTouched = true; } },
        { timeline: new DocumentTimeline(), effect: null, currentTime: 0, pause() {}, finish() { nullEffectFinished = true; } }
    ];

    function HTMLMediaElement() {}
    HTMLMediaElement.prototype.pause = function () {};

    const sandbox = {
        window: null,
        performance: { now: () => nowMs },
        Date: { now: () => 1700000000000 },
        Event: class Event { constructor(t) { this.type = t; } },
        HTMLMediaElement,
        DocumentTimeline,
        document: {
            querySelectorAll: () => videos,
            getAnimations: () => animations
        },
        console,
        setTimeout: () => 42,
        clearTimeout: () => { clearedTimers += 1; }
    };
    sandbox.window = sandbox;
    sandbox.window.scrollTo = () => {};
    sandbox.window.setTimeout = sandbox.setTimeout;
    sandbox.window.clearTimeout = sandbox.clearTimeout;

    vm.runInNewContext(plain, sandbox);
    assert.equal(sandbox.__recording, true);

    await infiniteVideo.play();
    await finiteVideo.play();
    sandbox.__arm();
    await sandbox.__step(1000, 0);
    assert.equal(Number.isNaN(infiniteVideo.currentTime), false);
    assert.ok(Math.abs(finiteVideo.currentTime - 3) < 0.01, `Expected finiteVideo at ~3s, got ${finiteVideo.currentTime}`);
    assert.ok(clearedTimers >= 1, 'Expected seek timer to be cleared on seeked');
    assert.equal(scrollAnimTouched, false, 'Non-DocumentTimeline animation must be skipped');
    assert.equal(nullEffectFinished, false, 'Null-effect animation must not finish immediately');

    // Pause, advance 3s, resume — should continue from 3s, not jump to 6s
    finiteVideo.pause();
    await sandbox.__step(3000, 0);
    await finiteVideo.play();
    await sandbox.__step(500, 0);
    assert.ok(Math.abs(finiteVideo.currentTime - 3.5) < 0.01, `Expected resume at ~3.5s, got ${finiteVideo.currentTime}`);
});

function createMockFfmpeg({
    exitCode = 0,
    exitSignal = null,
    stderrMessage = '',
    autoClose = true,
    spawnError = null,
    backpressureAndClose = false
} = {}) {
    const calls = [];
    const spawnFn = (cmd, args) => {
        const proc = new EventEmitter();
        proc.stdin = new PassThrough();
        proc.stderr = new PassThrough();
        proc.exitCode = null;
        proc.killed = false;
        const chunks = [];
        if (backpressureAndClose) {
            proc.stdin.write = () => {
                setImmediate(() => {
                    proc.exitCode = 1;
                    proc.stdin.destroy(new Error('EPIPE simulated'));
                    proc.emit('close', 1, null);
                });
                return false;
            };
        } else {
            proc.stdin.on('data', (c) => chunks.push(c));
        }
        proc.kill = (sig) => {
            proc.killed = true;
            proc.killSignal = sig;
            proc.exitCode = null;
            proc.emit('close', null, sig);
            return true;
        };
        if (spawnError) {
            setImmediate(() => proc.emit('error', spawnError));
        } else if (autoClose && !backpressureAndClose) {
            proc.stdin.on('finish', () => {
                if (stderrMessage) proc.stderr.write(stderrMessage);
                proc.stderr.end();
                proc.exitCode = exitCode;
                proc.emit('close', exitCode, exitSignal);
            });
        }
        calls.push({ cmd, args, proc, chunks });
        return proc;
    };
    return { spawnFn, calls };
}

function createMockBrowser({ failOnScreenshot = -1, readyAfter = 1, readyThrowOnce = null } = {}) {
    let closed = false;
    let pageClosed = false;
    let readyCalls = 0;
    const stepDts = [];
    let screenshotCalls = 0;
    const moves = [];
    let launchOpts = null;
    const page = {
        async setViewport() {},
        on() {},
        async evaluateOnNewDocument() {},
        async goto() {},
        mouse: {
            async move(x, y) {
                moves.push({ x, y });
            }
        },
        async evaluate(fn, ...args) {
            const src = fn.toString();
            if (src.includes('eval')) {
                readyCalls += 1;
                if (readyThrowOnce && readyCalls === 1) {
                    return { ok: false, err: readyThrowOnce };
                }
                return { ok: readyCalls >= readyAfter, err: null };
            }
            if (src.includes('document.readyState')) {
                return { ok: true, err: null };
            }
            if (src.includes('__step')) {
                stepDts.push(args[0]);
                return stepDts.length;
            }
            if (src.includes('__arm')) {
                return true;
            }
            if (src.includes('scrollHeight')) {
                return { vh: 600, max: 1200 };
            }
            if (src.includes('querySelectorAll')) {
                return [];
            }
            return true;
        },
        async screenshot() {
            screenshotCalls += 1;
            if (failOnScreenshot > 0 && screenshotCalls === failOnScreenshot) {
                throw new Error('simulated screenshot failure');
            }
            return Buffer.from(`png-frame-${screenshotCalls}`);
        },
        async close() {
            pageClosed = true;
        }
    };
    const browser = {
        once() {},
        process() { return null; },
        async newPage() { return page; },
        async close() { closed = true; }
    };
    return {
        launchFn: async (opts) => {
            launchOpts = opts;
            return browser;
        },
        browser,
        state: () => ({ closed, pageClosed, readyCalls, stepDts, screenshotCalls, moves, launchOpts })
    };
}

test('recordPageVideo drives virtual clock with frame-0 dt=0, settleSeconds=0, even dims, and bt709 matrix', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-rec-test-'));
    try {
        const out = path.join(tmpDir, 'out.mp4');
        const mockBrowser = createMockBrowser({ readyAfter: 2, readyThrowOnce: 'ReferenceError: __app is not defined' });
        const mockFf = createMockFfmpeg();

        const res = await recordPageVideo('http://127.0.0.1:9999/', out, {
            seconds: 0.25,
            fps: 12,
            width: 641,
            height: 361,
            settleSeconds: 0,
            pointer: 'drift',
            readyExpression: 'Boolean(window.__app.ready)',
            scroll: '0:0 0.25~:100%',
            launchFn: mockBrowser.launchFn,
            spawnFn: mockFf.spawnFn
        });

        assert.equal(res.ok, true);
        assert.equal(res.frames, 3);
        assert.equal(res.width, 640);
        assert.equal(res.height, 360);
        assert.equal(mockFf.calls.length, 1);
        assert.ok(mockFf.calls[0].args.includes('-nostdin'));
        assert.ok(mockFf.calls[0].args.some((a) => a.includes('out_color_matrix=bt709:out_range=tv')));
        assert.ok(mockFf.calls[0].args.includes('bt709'));

        const st = mockBrowser.state();
        assert.equal(st.closed, true);
        assert.equal(st.pageClosed, true);
        assert.equal(st.screenshotCalls, 3);
        assert.equal(st.moves.length, 3);
        assert.equal(st.stepDts[st.stepDts.length - 3], 0, 'Frame 0 must step with dt=0');
        assert.ok(!st.launchOpts.args.includes('--disable-gpu'));
        assert.ok(st.launchOpts.args.includes('--enable-webgl'));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordPageVideo fails fast on CSP EvalError, handles hardwareGpu:false cleanly, and reports attached browser', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-rec-csp-'));
    try {
        const out = path.join(tmpDir, 'csp.mp4');
        const cspBrowser = createMockBrowser({ readyAfter: 5, readyThrowOnce: 'EvalError: Refused to evaluate' });
        const mockFf = createMockFfmpeg();
        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', out, {
                seconds: 0.1,
                fps: 10,
                readyExpression: 'Boolean(window.__ready)',
                launchFn: cspBrowser.launchFn,
                spawnFn: mockFf.spawnFn
            }),
            /CSP\/eval restriction/
        );
        assert.equal(mockFf.calls.length, 0);

        const swBrowser = createMockBrowser();
        const swRes = await recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'sw.mp4'), {
            seconds: 0.1,
            fps: 10,
            settleSeconds: 0,
            hardwareGpu: false,
            launchFn: swBrowser.launchFn,
            spawnFn: createMockFfmpeg().spawnFn
        });
        assert.equal(swRes.angleBackend, 'software');
        assert.ok(swBrowser.state().launchOpts.args.includes('--disable-gpu'));
        assert.ok(!swBrowser.state().launchOpts.args.includes('--disable-web-security'));

        const attached = createMockBrowser();
        const attRes = await recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'att.mp4'), {
            seconds: 0.1,
            fps: 10,
            settleSeconds: 0,
            browser: attached.browser,
            spawnFn: createMockFfmpeg().spawnFn
        });
        assert.equal(attRes.angleBackend, 'attached');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordPageVideo handles ffmpeg signal kill, spawn ENOENT, early EPIPE drain, and partial output cleanup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-rec-err-'));
    try {
        const failOut = path.join(tmpDir, 'fail.mp4');
        fs.writeFileSync(failOut, 'stale-partial');
        const mockBrowser = createMockBrowser({ failOnScreenshot: 2 });
        const mockFf = createMockFfmpeg({ autoClose: false });

        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', failOut, {
                seconds: 0.3,
                fps: 10,
                settleSeconds: 0,
                screenshotRetries: 1,
                launchFn: mockBrowser.launchFn,
                spawnFn: mockFf.spawnFn
            }),
            /simulated screenshot failure/
        );
        assert.equal(mockFf.calls[0].proc.killed, true);
        assert.equal(mockFf.calls[0].proc.killSignal, 'SIGKILL');
        assert.equal(fs.existsSync(failOut), false, 'Partial output must be removed on failure');

        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'sig.mp4'), {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: createMockBrowser().launchFn,
                spawnFn: createMockFfmpeg({ exitCode: null, exitSignal: 'SIGKILL' }).spawnFn
            }),
            /signal SIGKILL/
        );

        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'enoent.mp4'), {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: createMockBrowser().launchFn,
                spawnFn: createMockFfmpeg({ spawnError: Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }) }).spawnFn
            }),
            /ENOENT/
        );

        await assert.rejects(
            () => recordPageVideo('http://127.0.0.1:9999/', path.join(tmpDir, 'epipe.mp4'), {
                seconds: 0.1,
                fps: 10,
                settleSeconds: 0,
                launchFn: createMockBrowser().launchFn,
                spawnFn: createMockFfmpeg({ backpressureAndClose: true }).spawnFn
            }),
            /EPIPE|closed|exited/
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordPageVideo fails fast on post-ready Shader Error and retries with vulkan on Linux', async (t) => {
    if (process.platform !== 'linux') {
        t.skip('Linux gl-egl -> vulkan auto-fallback test');
        return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-rec-fb-'));
    try {
        const out = path.join(tmpDir, 'fallback.mp4');
        const launchArgsList = [];
        const closedCount = [];
        const mockFf = createMockFfmpeg();

        const launchFn = async (opts) => {
            launchArgsList.push(opts.args);
            const attempt = launchArgsList.length;
            const listeners = {};
            const page = {
                async setViewport() {},
                on(ev, fn) { listeners[ev] = fn; },
                async evaluateOnNewDocument() {},
                async goto() {
                    if (attempt === 1 && listeners.console) {
                        listeners.console({
                            type: () => 'error',
                            text: () => 'THREE.WebGLProgram: Shader Error 1282 - VALIDATE_STATUS false'
                        });
                    }
                },
                mouse: { async move() {} },
                async evaluate(fn) {
                    const src = fn.toString();
                    if (src.includes('eval') || src.includes('document.readyState')) return { ok: true, err: null };
                    if (src.includes('scrollHeight')) return { vh: 480, max: 0 };
                    if (src.includes('querySelectorAll')) return [];
                    return true;
                },
                async screenshot() { return Buffer.from('png'); },
                async close() {}
            };
            return {
                once() {},
                process() { return null; },
                async newPage() { return page; },
                async close() { closedCount.push(attempt); }
            };
        };

        const res = await recordPageVideo('http://127.0.0.1:9999/', out, {
            seconds: 0.1,
            fps: 10,
            settleSeconds: 0,
            readyTimeoutMs: 10000,
            launchFn,
            spawnFn: mockFf.spawnFn
        });

        assert.equal(res.ok, true);
        assert.equal(res.angleBackend, 'vulkan');
        assert.equal(launchArgsList.length, 2);
        assert.ok(launchArgsList[0].includes('--use-angle=gl-egl'));
        assert.ok(launchArgsList[1].includes('--use-angle=vulkan'));
        assert.ok(launchArgsList[1].includes('--enable-features=Vulkan'));
        assert.deepEqual(closedCount, [1, 2]);
        assert.equal(mockFf.calls.length, 1, 'ffmpeg must not spawn on failed first attempt');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
