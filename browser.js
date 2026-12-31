/**
 * @module browser
 * Shared browser automation utility library.
 * Provides stealth-configured headless Chromium integration via Puppeteer,
 * CDP attach bridge for remote/sandboxed browsers (e.g. easi.run),
 * human-in-the-loop takeover lease & bounded input redaction,
 * and Gemini 4 Argon multimodal visual/telemetry page auditing.
 *
 * Usage:
 *   import {
 *     scrapeHtml,
 *     captureScreenshot,
 *     captureResponsiveBreakpoints,
 *     auditPageWithArgon,
 *     connectBrowserOverCdp,
 *     createBrowserControlLease,
 *     createInputRedactor
 *   } from '@krusch/toolkit/browser';
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer';
import { callGeminiMedia, callGeminiMediaJson } from './vision.js';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export const DEFAULT_RESPONSIVE_BREAKPOINTS = [
    { name: 'mobile', width: 375, height: 812 },
    { name: 'tablet', width: 768, height: 1024 },
    { name: 'desktop', width: 1440, height: 900 }
];

export const DEFAULT_REDACTION_MARKER = '[redacted]';
export const DEFAULT_REDACTION_MIN_LENGTH = 4;
export const DEFAULT_REDACTION_MAX_BYTES = 384 * 1024;

const DEFAULT_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-web-security',
    '--disable-features=IsolateOrigins,site-per-process',
    '--disable-blink-features=AutomationControlled',
    '--blink-settings=imagesEnabled=true'
];

const SYSTEM_CHROME_CANDIDATES = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
];

function resolveBrowserExecutable(explicitPath) {
    if (explicitPath) return { executablePath: explicitPath, isSystemChrome: true };
    if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
        return { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, isSystemChrome: true };
    }
    try {
        const bundled = puppeteer.executablePath();
        if (typeof bundled === 'string' && bundled && fs.existsSync(bundled)) {
            return { executablePath: undefined, isSystemChrome: false };
        }
    } catch {
        // Fall through to system Chrome discovery when Puppeteer browser cache was skipped
    }
    for (const candidate of SYSTEM_CHROME_CANDIDATES) {
        if (fs.existsSync(candidate)) {
            return { executablePath: candidate, isSystemChrome: true };
        }
    }
    return { executablePath: undefined, isSystemChrome: false };
}

const DEFAULT_MAX_BROWSER_LIFETIME_MS = 5 * 60 * 1000;
const DEFAULT_BROWSER_CLOSE_GRACE_MS = 5000;
const _activeManagedBrowsers = new Set();
let _browserCleanupHooksInstalled = false;

function _forceKillBrowserProcess(browser) {
    try {
        const proc = typeof browser?.process === 'function' ? browser.process() : null;
        if (proc && !proc.killed && typeof proc.kill === 'function') {
            proc.kill('SIGKILL');
        }
    } catch {
        // Ignore already-exited browser process errors
    }
}

function _installBrowserCleanupHooks() {
    if (_browserCleanupHooksInstalled) return;
    _browserCleanupHooksInstalled = true;
    const reapAll = () => {
        for (const entry of Array.from(_activeManagedBrowsers)) {
            if (entry.timer) clearTimeout(entry.timer);
            _forceKillBrowserProcess(entry.browser);
            _activeManagedBrowsers.delete(entry);
        }
    };
    process.once('exit', reapAll);
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
            reapAll();
            if (process.listenerCount(sig) === 1) {
                process.removeAllListeners(sig);
                try {
                    process.kill(process.pid, sig);
                } catch {
                    process.exit(sig === 'SIGINT' ? 130 : 143);
                }
            }
        });
    }
}

/**
 * Attach deterministic exit cleanup and an unref'd wall-clock TTL watchdog to a Puppeteer browser
 * so abnormal Node exits or hung scripts can never strand headless SwiftShader Chrome processes.
 *
 * @param {import('puppeteer').Browser} browser
 * @param {{ maxLifetimeMs?: number }} [opts={}]
 * @returns {import('puppeteer').Browser}
 */
export function attachBrowserLifecycleGuard(browser, opts = {}) {
    if (!browser || typeof browser !== 'object') return browser;
    _installBrowserCleanupHooks();

    const maxLifetimeMs =
        typeof opts.maxLifetimeMs === 'number' && Number.isFinite(opts.maxLifetimeMs)
            ? opts.maxLifetimeMs
            : DEFAULT_MAX_BROWSER_LIFETIME_MS;
    const closeTimeoutMs =
        typeof opts.closeTimeoutMs === 'number' && Number.isFinite(opts.closeTimeoutMs) && opts.closeTimeoutMs > 0
            ? opts.closeTimeoutMs
            : DEFAULT_BROWSER_CLOSE_GRACE_MS;

    const entry = { browser, timer: null };
    _activeManagedBrowsers.add(entry);

    const clearLifetimeTimer = () => {
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }
    };

    const disarm = () => {
        clearLifetimeTimer();
        _activeManagedBrowsers.delete(entry);
    };

    if (typeof browser.once === 'function') {
        browser.once('disconnected', disarm);
    }

    if (typeof browser.close === 'function') {
        const origClose = browser.close.bind(browser);
        browser.close = async () => {
            clearLifetimeTimer();
            let killTimer = null;
            let settled = false;
            const timeoutPromise = new Promise((resolve) => {
                killTimer = setTimeout(() => {
                    if (!settled) {
                        _forceKillBrowserProcess(browser);
                    }
                    resolve();
                }, closeTimeoutMs);
                if (typeof killTimer.unref === 'function') {
                    killTimer.unref();
                }
            });
            try {
                const closePromise = Promise.resolve().then(() => origClose());
                // Avoid unhandledRejection if force-kill timeout wins the race first
                closePromise.catch(() => {});
                await Promise.race([closePromise, timeoutPromise]);
            } finally {
                settled = true;
                if (killTimer) clearTimeout(killTimer);
                _forceKillBrowserProcess(browser);
                disarm();
            }
        };
    }

    if (maxLifetimeMs > 0) {
        entry.timer = setTimeout(() => {
            clearLifetimeTimer();
            if (typeof browser.close === 'function') {
                Promise.resolve()
                    .then(() => browser.close())
                    .catch(() => _forceKillBrowserProcess(browser))
                    .finally(() => {
                        _forceKillBrowserProcess(browser);
                        disarm();
                    });
            } else {
                _forceKillBrowserProcess(browser);
                disarm();
            }
        }, maxLifetimeMs);
        if (typeof entry.timer.unref === 'function') {
            entry.timer.unref();
        }
    }

    return browser;
}

/**
 * Launch a stealth-configured Puppeteer browser with automatic orphan-process teardown
 * (`exit`/`SIGINT`/`SIGTERM`) and an unref'd wall-clock TTL watchdog (`maxLifetimeMs`, default 5 min).
 *
 * @param {object} [options={}] - Custom puppeteer launch options
 * @param {boolean|string} [options.headless=true] - Headless mode
 * @param {string[]} [options.args] - Overriding CLI args
 * @param {number} [options.maxLifetimeMs=300000] - Hard wall-clock TTL in ms (`0` to disable)
 * @returns {Promise<import('puppeteer').Browser>} Puppeteer Browser instance
 */
export async function launchBrowser(options = {}) {
    const {
        maxLifetimeMs,
        launchFn,
        args: explicitArgs,
        headless: explicitHeadless,
        executablePath: explicitExecutablePath,
        viewport: explicitViewport,
        defaultViewport: explicitDefaultViewport,
        ...puppeteerOpts
    } = options;
    const launchArgs = Array.isArray(explicitArgs) ? explicitArgs : DEFAULT_ARGS;
    const { executablePath, isSystemChrome } = resolveBrowserExecutable(explicitExecutablePath);
    const defaultHeadless = explicitHeadless !== undefined
        ? explicitHeadless
        : (isSystemChrome ? true : 'shell');
    const resolvedViewport = explicitDefaultViewport !== undefined
        ? explicitDefaultViewport
        : (explicitViewport || { width: 1280, height: 800 });

    const launcher = typeof launchFn === 'function' ? launchFn : (opts) => puppeteer.launch(opts);
    const browser = await launcher({
        ...puppeteerOpts,
        headless: defaultHeadless,
        ...(executablePath ? { executablePath } : {}),
        args: launchArgs,
        defaultViewport: resolvedViewport
    });
    return attachBrowserLifecycleGuard(browser, { maxLifetimeMs });
}

/**
 * Run a callback with a lifecycle-guarded Puppeteer browser and guarantee cleanup in `finally`.
 *
 * @template T
 * @param {(browser: import('puppeteer').Browser) => Promise<T>} fn
 * @param {object} [options={}]
 * @returns {Promise<T>}
 */
export async function withBrowser(fn, options = {}) {
    const browser = await launchBrowser(options);
    try {
        return await fn(browser);
    } finally {
        await browser.close().catch(() => _forceKillBrowserProcess(browser));
    }
}

/**
 * Connect Puppeteer to an existing Chrome DevTools Protocol (CDP) endpoint
 * (for example, an SSH-forwarded easi.run session at `http://127.0.0.1:9222`).
 *
 * By default, restricts loopback HTTP/WebSocket targets unless `allowRemote=true`
 * is explicitly passed so CDP control sockets are not exposed over unencrypted LAN.
 *
 * @param {string|object} [endpointOrOptions='http://127.0.0.1:9222'] - CDP URL (`http://...` or `ws://...`) or options object
 * @param {object} [extraOptions={}] - Additional connection options
 * @param {string} [extraOptions.browserURL] - HTTP CDP origin (e.g. `http://127.0.0.1:9222`)
 * @param {string} [extraOptions.browserWSEndpoint] - Direct WebSocket CDP endpoint
 * @param {boolean} [extraOptions.allowRemote=false] - Allow non-loopback CDP endpoints
 * @param {{ width: number, height: number } | null} [extraOptions.defaultViewport=null] - Viewport override (`null` preserves live window dimensions)
 * @param {Function} [extraOptions.connectFn] - Optional injectable connector for deterministic unit tests
 * @returns {Promise<import('puppeteer').Browser>} Connected Puppeteer Browser instance (`disconnect()` detaches without closing the remote Chrome)
 */
export async function connectBrowserOverCdp(endpointOrOptions = 'http://127.0.0.1:9222', extraOptions = {}) {
    const rawOpts = typeof endpointOrOptions === 'string'
        ? { endpoint: endpointOrOptions, ...extraOptions }
        : { ...(endpointOrOptions || {}), ...extraOptions };

    const candidate = String(
        rawOpts.browserWSEndpoint || rawOpts.browserURL || rawOpts.endpoint || 'http://127.0.0.1:9222'
    ).trim();

    let parsed;
    const safeLabel = candidate.replace(/\/\/[^/@\s]+@/, '//[redacted]@');
    try {
        parsed = new URL(candidate);
    } catch {
        throw new Error(`Invalid CDP endpoint URL: ${safeLabel}`);
    }

    const allowedSchemes = new Set(['http:', 'https:', 'ws:', 'wss:']);
    if (!allowedSchemes.has(parsed.protocol)) {
        throw new Error(`Unsupported CDP protocol "${parsed.protocol}" in ${safeLabel}`);
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (!isLoopback && rawOpts.allowRemote !== true) {
        throw new Error(
            `Refusing non-loopback CDP endpoint "${parsed.hostname}" without allowRemote=true (use an SSH local port forward such as 127.0.0.1:9222)`
        );
    }

    const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
    const connectPayload = {
        ...(isWs ? { browserWSEndpoint: candidate } : { browserURL: candidate.replace(/\/+$/, '') }),
        defaultViewport: rawOpts.defaultViewport !== undefined ? rawOpts.defaultViewport : null
    };

    const connector = typeof rawOpts.connectFn === 'function'
        ? rawOpts.connectFn
        : (opts) => puppeteer.connect(opts);

    return connector(connectPayload);
}

/**
 * Resolve a browser handle for a single operation: reuse `options.browser`,
 * attach via CDP when `options.cdpEndpoint` / `options.browserURL` / `options.browserWSEndpoint` is provided,
 * or launch a fresh headless browser.
 *
 * When attached over CDP, cleanup detaches (`browser.disconnect()`) instead of terminating the remote session.
 *
 * @param {object} [options={}]
 * @returns {Promise<{ browser: import('puppeteer').Browser, release: () => Promise<void>, attachedOverCdp: boolean }>}
 */
async function acquireBrowserHandle(options = {}) {
    if (options.browser) {
        return {
            browser: options.browser,
            attachedOverCdp: false,
            release: async () => {}
        };
    }

    const cdpTarget = options.cdpEndpoint || options.browserWSEndpoint || options.browserURL;
    if (cdpTarget) {
        const browser = await connectBrowserOverCdp(cdpTarget, options);
        return {
            browser,
            attachedOverCdp: true,
            release: async () => {
                if (typeof browser.disconnect === 'function') {
                    await browser.disconnect();
                }
            }
        };
    }

    const browser = await launchBrowser(options);
    return {
        browser,
        attachedOverCdp: false,
        release: async () => {
            await browser.close();
        }
    };
}

/**
 * Create a bounded, fail-closed human-input redactor for agent browser observations.
 *
 * Tracks sensitive strings typed or pasted during human takeover (default `minLength = 4`,
 * `maxBytes = 384 KiB`). Once human takeover occurs (`markHumanTakeover()`), `screenshotsAllowed()`
 * becomes permanently `false` for that session, and any recorded string (plus optional sliding
 * `minLength` substrings when `includeSubstrings=true`) is scrubbed from text and structured JSON
 * observations as `[redacted]`. If recorded byte capacity is exceeded, the redactor fails closed
 * (`saturated = true`), withholding all subsequent observations.
 *
 * @param {object} [options={}]
 * @param {number} [options.minLength=4] - Minimum character length to redact
 * @param {number} [options.maxBytes=393216] - Maximum UTF-8 byte budget before fail-closed saturation
 * @param {string} [options.marker='[redacted]'] - Replacement token
 * @returns {object} Stateful input redactor instance
 */
export function createInputRedactor(options = {}) {
    const minLength = Math.max(2, Number(options.minLength ?? DEFAULT_REDACTION_MIN_LENGTH));
    const maxBytes = Math.max(64, Number(options.maxBytes ?? DEFAULT_REDACTION_MAX_BYTES));
    const marker = String(options.marker || DEFAULT_REDACTION_MARKER);

    const entries = new Set();
    let usedBytes = 0;
    let saturated = false;
    let screenshotsBlocked = false;
    let compiledRegex = null;

    function escapeRegExp(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function addCandidate(raw) {
        if (saturated || typeof raw !== 'string') return;
        const trimmed = raw.replace(/^[\r\n]+|[\r\n]+$/g, '');
        if ([...trimmed].length < minLength) return;
        if (entries.has(trimmed)) return;

        const byteLen = Buffer.byteLength(trimmed, 'utf8');
        if (usedBytes + byteLen > maxBytes) {
            saturated = true;
            compiledRegex = null;
            return;
        }
        entries.add(trimmed);
        usedBytes += byteLen;
        compiledRegex = null;
    }

    function recordInput(text, recordOpts = {}) {
        if (typeof text !== 'string' || !text) return stateSnapshot();
        const variants = [text];
        const singleLine = text.replace(/[\r\n]+/g, '');
        if (singleLine.length < text.length) {
            variants.push(singleLine);
        }

        for (const variant of variants) {
            addCandidate(variant);
            if (recordOpts.includeSubstrings === true && !saturated) {
                const chars = [...variant.replace(/^[\r\n]+|[\r\n]+$/g, '')];
                for (let i = 0; i + minLength <= chars.length; i += 1) {
                    addCandidate(chars.slice(i, i + minLength).join(''));
                    if (saturated) break;
                }
            }
        }
        return stateSnapshot();
    }

    function getMatcher() {
        if (saturated || entries.size === 0) return null;
        if (!compiledRegex) {
            const ordered = [...entries].sort((a, b) => b.length - a.length);
            compiledRegex = new RegExp(ordered.map(escapeRegExp).join('|'), 'g');
        }
        return compiledRegex;
    }

    function scrubText(input) {
        if (typeof input !== 'string') return input;
        if (saturated) return marker;
        const matcher = getMatcher();
        if (!matcher) return input;
        return input.replace(matcher, marker);
    }

    function isPasswordFieldNode(node) {
        if (!node || typeof node !== 'object') return false;
        const role = String(node.role || node.type || node.inputType || '').toLowerCase();
        return role === 'password' || role === 'passwordtext' || node.isPassword === true;
    }

    function scrubValue(value) {
        if (saturated) {
            return { ok: false, saturated: true, redacted: true, data: null, summary: 'Observation withheld: input redactor byte budget saturated.' };
        }

        function walk(node) {
            if (typeof node === 'string') return scrubText(node);
            if (Array.isArray(node)) return node.map(walk);
            if (node && typeof node === 'object') {
                const maskPasswordValue = isPasswordFieldNode(node);
                const out = {};
                for (const [k, v] of Object.entries(node)) {
                    if (maskPasswordValue && (k === 'value' || k === 'textValue' || k === 'defaultValue') && typeof v === 'string' && v.length > 0) {
                        out[k] = marker;
                    } else {
                        out[k] = walk(v);
                    }
                }
                return out;
            }
            return node;
        }

        return {
            ok: true,
            saturated: false,
            screenshotsAllowed: !screenshotsBlocked,
            data: walk(value)
        };
    }

    function markHumanTakeover() {
        screenshotsBlocked = true;
        return stateSnapshot();
    }

    function stateSnapshot() {
        return {
            entryCount: entries.size,
            usedBytes,
            maxBytes,
            minLength,
            saturated,
            screenshotsBlocked,
            screenshotsAllowed: !screenshotsBlocked && !saturated
        };
    }

    return {
        recordInput,
        markHumanTakeover,
        scrubText,
        scrubValue,
        screenshotsAllowed: () => !screenshotsBlocked && !saturated,
        getState: stateSnapshot
    };
}

/**
 * Create a cooperative Human-in-the-Loop (HITL) browser control lease.
 *
 * Coordinates exclusive control between an autonomous agent and a human operator
 * (for 2FA, CAPTCHAs, OAuth consent, or credential entry):
 * - `assertAgentCanAct()` throws a structured `HUMAN_CONTROL_ACTIVE` error while a person holds the lease.
 * - `requestHuman(reason, meta)` transitions the session to `needs_human`, notifies `onNeedsHuman`, and pauses agent actions.
 * - `takeover(actor)` grants exclusive control to the human and permanently disables raw agent screenshots on the attached `redactor`.
 * - `releaseToAgent(resolution)` hands control back (`resumed` or `skipped`) and resolves all pending `waitForAgentControl()` callers.
 *
 * @param {object} [options={}]
 * @param {string} [options.sessionId='default'] - Browser session identifier
 * @param {ReturnType<typeof createInputRedactor>} [options.redactor] - Optional attached input redactor
 * @param {(event: object) => void|Promise<void>} [options.onNeedsHuman] - Optional webhook/notification callback when agent requests help
 * @returns {object} Control lease coordinator
 */
export function createBrowserControlLease(options = {}) {
    const sessionId = String(options.sessionId || 'default');
    const redactor = options.redactor || createInputRedactor(options.redactorOptions);
    const onNeedsHuman = typeof options.onNeedsHuman === 'function' ? options.onNeedsHuman : null;

    let holder = 'agent'; // 'agent' | 'human'
    let status = 'agent_active'; // 'agent_active' | 'needs_human' | 'human_active'
    let pendingReason = null;
    let requestedAt = null;
    let lastResolution = null;
    const waiters = new Set();

    function getStatus() {
        return {
            sessionId,
            holder,
            status,
            pendingReason,
            requestedAt,
            lastResolution,
            redaction: redactor.getState()
        };
    }

    function assertAgentCanAct(actionName = 'browser_action') {
        if (holder !== 'agent' || status !== 'agent_active') {
            const err = new Error(
                `Agent cannot run "${actionName}" on session "${sessionId}" while status is "${status}" (holder: ${holder}). Call waitForAgentControl() first.`
            );
            err.code = 'HUMAN_CONTROL_ACTIVE';
            err.sessionStatus = getStatus();
            throw err;
        }
        return true;
    }

    function assertScreenshotAllowed() {
        assertAgentCanAct('screenshot');
        if (!redactor.screenshotsAllowed()) {
            const err = new Error(
                `Screenshots are permanently disabled for session "${sessionId}" after human takeover to protect entered credentials.`
            );
            err.code = 'SCREENSHOTS_BLOCKED_AFTER_TAKEOVER';
            err.sessionStatus = getStatus();
            throw err;
        }
        return true;
    }

    async function requestHuman(reason, meta = {}) {
        const cleanReason = String(reason || 'Human verification required').trim();
        status = 'needs_human';
        pendingReason = cleanReason;
        requestedAt = new Date().toISOString();

        const payload = {
            sessionId,
            status,
            reason: cleanReason,
            requestedAt,
            meta
        };

        if (onNeedsHuman) {
            await onNeedsHuman(payload);
        }
        return payload;
    }

    function takeover(actor = 'human') {
        holder = 'human';
        status = 'human_active';
        redactor.markHumanTakeover();
        return {
            ...getStatus(),
            actor
        };
    }

    function recordHumanInput(text, recordOpts = {}) {
        redactor.markHumanTakeover();
        return redactor.recordInput(text, recordOpts);
    }

    function releaseToAgent(resolution = 'resumed') {
        const normalized = resolution === 'skipped' ? 'skipped' : 'resumed';
        holder = 'agent';
        status = 'agent_active';
        lastResolution = {
            outcome: normalized,
            reason: pendingReason,
            resolvedAt: new Date().toISOString()
        };
        pendingReason = null;
        requestedAt = null;

        for (const waiter of [...waiters]) {
            waiters.delete(waiter);
            waiter.resolve(lastResolution);
        }
        return getStatus();
    }

    function waitForAgentControl({ timeoutMs = 300000, signal } = {}) {
        if (holder === 'agent' && status === 'agent_active') {
            return Promise.resolve(
                lastResolution || { outcome: 'resumed', reason: null, resolvedAt: new Date().toISOString() }
            );
        }

        return new Promise((resolve, reject) => {
            const entry = {
                resolve: (val) => {
                    cleanup();
                    resolve(val);
                },
                reject: (err) => {
                    cleanup();
                    reject(err);
                }
            };

            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    waiters.delete(entry);
                    const err = new Error(`Timed out after ${timeoutMs}ms waiting for human control handoff on session "${sessionId}"`);
                    err.code = 'HUMAN_HANDOFF_TIMEOUT';
                    entry.reject(err);
                }, timeoutMs)
                : null;

            const onAbort = () => {
                waiters.delete(entry);
                const err = new Error(`Aborted while waiting for human control handoff on session "${sessionId}"`);
                err.code = 'ABORT_ERR';
                entry.reject(err);
            };

            function cleanup() {
                if (timer) clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
            }

            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }

            waiters.add(entry);
        });
    }

    async function runGuardedStep(actionName, fn) {
        assertAgentCanAct(actionName);
        const raw = await fn();
        return redactor.scrubValue(raw);
    }

    return {
        redactor,
        getStatus,
        assertAgentCanAct,
        assertScreenshotAllowed,
        requestHuman,
        takeover,
        recordHumanInput,
        releaseToAgent,
        waitForAgentControl,
        runGuardedStep
    };
}

/**
 * Setup default headers, viewport, and stealth patches on a page.
 *
 * @param {import('puppeteer').Page} page - Puppeteer page instance
 * @param {object} [options={}] - Customization options
 */
async function setupPageStealth(page, options = {}) {
    if (options.skipStealthOverrides === true) return;
    const userAgent = options.userAgent || DEFAULT_USER_AGENT;
    await page.setUserAgent(userAgent);
    await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        ...options.headers
    });
}

/**
 * Navigate a page to a URL and wait for specified conditions.
 *
 * @param {import('puppeteer').Page} page - Puppeteer page
 * @param {string} url - Target URL
 * @param {object} [options={}] - Navigation options
 */
async function navigateAndReady(page, url, options = {}) {
    const timeout = options.timeout || 30000;
    const waitUntil = options.waitUntil || 'networkidle2';
    
    await page.goto(url, { waitUntil, timeout });

    if (options.waitForSelector) {
        await page.waitForSelector(options.waitForSelector, { timeout });
    }
}

/**
 * Scrape the fully rendered HTML of a webpage.
 *
 * @param {string} url - Target URL
 * @param {object} [options={}] - Custom scraping options
 * @param {string} [options.waitForSelector] - Optional selector to wait for before extracting HTML
 * @returns {Promise<string>} Fully rendered HTML source
 */
export async function scrapeHtml(url, options = {}) {
    if (options.lease) {
        options.lease.assertAgentCanAct('scrapeHtml');
    }
    const { browser, release, attachedOverCdp } = await acquireBrowserHandle(options);
    let page = null;

    try {
        page = await browser.newPage();
        if (!attachedOverCdp || options.userAgent || options.headers) {
            await setupPageStealth(page, options);
        }
        await navigateAndReady(page, url, options);
        const rawHtml = await page.content();
        if (options.lease) {
            return options.lease.redactor.scrubText(rawHtml);
        }
        if (options.redactor) {
            return options.redactor.scrubText(rawHtml);
        }
        return rawHtml;
    } finally {
        try {
            if (page && typeof page.close === 'function') {
                await page.close().catch(() => {});
            }
        } finally {
            await release().catch(() => {});
        }
    }
}

/**
 * Capture a visual screenshot of a webpage.
 *
 * @param {string} url - Target URL
 * @param {string} outputPath - Local filepath to write screenshot to
 * @param {object} [options={}] - Screenshot options
 * @param {boolean} [options.fullPage=true] - Whether to capture the entire scrollable height
 * @returns {Promise<string>} Absolute path to the saved screenshot
 */
export async function captureScreenshot(url, outputPath, options = {}) {
    if (options.lease) {
        options.lease.assertScreenshotAllowed();
    } else if (options.redactor && !options.redactor.screenshotsAllowed()) {
        const err = new Error('Screenshots are blocked after human takeover to protect entered credentials.');
        err.code = 'SCREENSHOTS_BLOCKED_AFTER_TAKEOVER';
        throw err;
    }

    const { browser, release, attachedOverCdp } = await acquireBrowserHandle(options);
    let page = null;

    try {
        page = await browser.newPage();
        if (!attachedOverCdp || options.userAgent || options.headers) {
            await setupPageStealth(page, options);
        }
        await navigateAndReady(page, url, options);
        
        await page.screenshot({
            path: outputPath,
            fullPage: options.fullPage !== false
        });
        
        return outputPath;
    } finally {
        try {
            if (page && typeof page.close === 'function') {
                await page.close().catch(() => {});
            }
        } finally {
            await release().catch(() => {});
        }
    }
}

/**
 * Execute a single interactive step on a page.
 *
 * @param {import('puppeteer').Page} page - Puppeteer page
 * @param {object} step - The action payload
 * @param {string} step.action - 'click', 'type', or 'wait'
 * @param {string} [step.selector] - Target selector
 * @param {string} [step.text] - Text to type
 * @param {number|string} [step.value] - Milliseconds or selector to wait for
 */
async function executeInteractiveStep(page, step) {
    const timeout = 10000;
    
    switch (step.action) {
        case 'click':
            await page.waitForSelector(step.selector, { timeout });
            await page.click(step.selector);
            break;
        case 'type':
            await page.waitForSelector(step.selector, { timeout });
            await page.type(step.selector, step.text);
            break;
        case 'wait':
            if (typeof step.value === 'number') {
                await new Promise(resolve => setTimeout(resolve, step.value));
            } else {
                await page.waitForSelector(step.value, { timeout });
            }
            break;
        default:
            throw new Error(`Unsupported interactive action: ${step.action}`);
    }
}

/**
 * Perform a list of sequential interactions on a webpage before returning the final HTML.
 *
 * @param {string} url - Target URL
 * @param {object[]} steps - Array of interactive step payloads
 * @param {object} [options={}] - Custom options
 * @param {string} [options.screenshotPath] - Optional path to save a screenshot after interactions
 * @returns {Promise<{ html: string, screenshotPath?: string }>} The HTML (and optional screenshot)
 */
export async function runInteractiveSession(url, steps, options = {}) {
    if (options.lease) {
        options.lease.assertAgentCanAct('runInteractiveSession');
    }
    const { browser, release, attachedOverCdp } = await acquireBrowserHandle(options);
    let page = null;
    const result = {};

    try {
        page = await browser.newPage();
        if (!attachedOverCdp || options.userAgent || options.headers) {
            await setupPageStealth(page, options);
        }
        await navigateAndReady(page, url, options);

        for (const step of steps) {
            if (options.lease) {
                options.lease.assertAgentCanAct(`step:${step.action}`);
            }
            await executeInteractiveStep(page, step);
        }

        const rawHtml = await page.content();
        const activeRedactor = options.lease?.redactor || options.redactor || null;
        result.html = activeRedactor ? activeRedactor.scrubText(rawHtml) : rawHtml;

        if (options.screenshotPath) {
            if (options.lease) {
                options.lease.assertScreenshotAllowed();
            } else if (activeRedactor && !activeRedactor.screenshotsAllowed()) {
                const err = new Error('Screenshots are blocked after human takeover to protect entered credentials.');
                err.code = 'SCREENSHOTS_BLOCKED_AFTER_TAKEOVER';
                throw err;
            }
            await page.screenshot({
                path: options.screenshotPath,
                fullPage: options.fullPage !== false
            });
            result.screenshotPath = options.screenshotPath;
        }

        return result;
    } finally {
        try {
            if (page && typeof page.close === 'function') {
                await page.close().catch(() => {});
            }
        } finally {
            await release().catch(() => {});
        }
    }
}

/**
 * Capture screenshots across responsive Chrome viewports (mobile, tablet, desktop)
 * while recording console errors, uncaught page exceptions, and failed network requests.
 *
 * @param {string} url - Target URL to inspect
 * @param {string} [outputDir='/tmp/krusch-browser-audit'] - Directory to write viewport PNGs
 * @param {object} [options={}] - Capture options
 * @param {Array<{name: string, width: number, height: number}>} [options.breakpoints] - Custom responsive breakpoints
 * @param {Function} [options.captureFn] - Optional hermetic capture implementation for unit tests
 * @returns {Promise<{url: string, title: string, screenshots: Array<{name: string, width: number, height: number, path: string, mimeType: string, base64Data: string}>, consoleErrors: string[], pageErrors: string[], failedRequests: string[]}>}
 */
export async function captureResponsiveBreakpoints(url, outputDir = '/tmp/krusch-browser-audit', options = {}) {
    if (options.lease) {
        options.lease.assertScreenshotAllowed();
    }
    if (typeof options.captureFn === 'function') {
        return await options.captureFn(url, outputDir, options);
    }

    fs.mkdirSync(outputDir, { recursive: true });
    const { browser, release, attachedOverCdp } = await acquireBrowserHandle(options);
    let page = null;

    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];
    const screenshots = [];

    try {
        page = await browser.newPage();
        page.on('console', msg => {
            if (msg.type() === 'error') {
                consoleErrors.push(msg.text());
            }
        });
        page.on('pageerror', err => {
            pageErrors.push(err?.message || String(err));
        });
        page.on('requestfailed', req => {
            failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText || 'failed'})`);
        });

        if (!attachedOverCdp || options.userAgent || options.headers) {
            await setupPageStealth(page, options);
        }
        await navigateAndReady(page, url, options);
        const title = await page.title();
        const breakpoints = options.breakpoints || DEFAULT_RESPONSIVE_BREAKPOINTS;
        const runId = crypto.randomUUID().slice(0, 8);

        for (const bp of breakpoints) {
            await page.setViewport({ width: bp.width, height: bp.height });
            const filePath = path.join(outputDir, `${bp.name}-${bp.width}x${bp.height}-${runId}.png`);
            const shotResult = await page.screenshot({
                path: filePath,
                fullPage: options.fullPage !== false
            });

            let base64Data = '';
            if (Buffer.isBuffer(shotResult)) {
                base64Data = shotResult.toString('base64');
            } else if (typeof shotResult === 'string' && shotResult.length > 0) {
                base64Data = shotResult;
            } else if (fs.existsSync(filePath)) {
                base64Data = fs.readFileSync(filePath).toString('base64');
            }

            screenshots.push({
                name: bp.name,
                width: bp.width,
                height: bp.height,
                path: filePath,
                mimeType: 'image/png',
                base64Data
            });
        }

        return {
            url,
            title,
            screenshots,
            consoleErrors,
            pageErrors,
            failedRequests
        };
    } finally {
        try {
            if (page && typeof page.close === 'function') {
                await page.close().catch(() => {});
            }
        } finally {
            await release().catch(() => {});
        }
    }
}

/**
 * Compute a deterministic telemetry-grounded visual audit fallback when offline or in MOCK_LLM mode.
 *
 * @param {object} captured - Output from captureResponsiveBreakpoints
 * @returns {{ passed: boolean, score: number, findings: Array<object>, summary: string }}
 */
function buildDeterministicAuditFallback(captured) {
    const consoleErrors = captured.consoleErrors || [];
    const pageErrors = captured.pageErrors || [];
    const failedRequests = captured.failedRequests || [];
    const screenshots = captured.screenshots || [];

    const findings = [];
    for (const err of pageErrors) {
        findings.push({
            severity: 'error',
            category: 'runtime-exception',
            breakpoint: 'all',
            description: err,
            recommendation: 'Fix uncaught runtime exception on page load.'
        });
    }
    for (const req of failedRequests) {
        findings.push({
            severity: 'error',
            category: 'network-failure',
            breakpoint: 'all',
            description: req,
            recommendation: 'Ensure static asset or API endpoint resolves cleanly.'
        });
    }
    for (const err of consoleErrors) {
        findings.push({
            severity: 'warning',
            category: 'console-error',
            breakpoint: 'all',
            description: err,
            recommendation: 'Resolve browser console error.'
        });
    }

    const score = Math.max(
        0,
        100 - (pageErrors.length * 25) - (failedRequests.length * 15) - (consoleErrors.length * 5)
    );
    const passed = pageErrors.length === 0 && failedRequests.length === 0 && screenshots.length > 0 && score >= 70;
    const summary = passed
        ? `Captured ${screenshots.length} responsive Chrome viewports cleanly with ${consoleErrors.length} console warnings.`
        : `Detected ${pageErrors.length} runtime exceptions, ${failedRequests.length} failed requests, and ${consoleErrors.length} console errors across ${screenshots.length} viewports.`;

    return { passed, score, findings, summary };
}

/**
 * Audit a web page across responsive Chrome breakpoints using Gemini 4 Argon (`gemini-4-argon`).
 * Combines headless Chrome multi-viewport screenshots + runtime telemetry with multimodal reasoning.
 *
 * @param {string} url - Target URL to audit
 * @param {object} [options={}] - Audit options
 * @param {string} [options.outputDir='/tmp/krusch-browser-audit'] - Directory for viewport screenshots
 * @param {object} [options.preCaptured] - Pre-captured responsive breakpoints payload
 * @param {string} [options.model='gemini-4-argon'] - Multimodal model identifier
 * @param {'low'|'medium'|'high'} [options.thinkingLevel='medium'] - Gemini 4 Argon thinking level
 * @param {string} [options.apiKey] - Gemini API key override
 * @param {boolean} [options.forceLive=false] - Force live Gemini API call even in CI/MOCK_LLM
 * @param {boolean} [options.fallbackOnError=true] - Fall back to deterministic telemetry audit on API failure
 * @returns {Promise<{ok: boolean, url: string, title: string, model: string, passed: boolean, score: number, breakpoints: Array<{name: string, width: number, height: number, path: string}>, telemetry: {consoleErrors: string[], pageErrors: string[], failedRequests: string[]}, findings: Array<object>, summary: string}>}
 */
export async function auditPageWithArgon(url, options = {}) {
    const captured = options.preCaptured || await captureResponsiveBreakpoints(
        url,
        options.outputDir || '/tmp/krusch-browser-audit',
        options
    );

    const model = options.model || 'gemini-4-argon';
    const thinkingLevel = options.thinkingLevel || 'medium';
    const screenshots = captured.screenshots || [];
    const mediaItems = screenshots.map(s => ({
        label: `${s.name} (${s.width}x${s.height})`,
        base64Data: s.base64Data,
        mimeType: s.mimeType || 'image/png'
    }));

    const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
    const shouldCallLive = Boolean(apiKey) && (
        options.forceLive === true ||
        (process.env.MOCK_LLM !== '1' && process.env.CI !== 'true')
    );

    let parsed;
    if (shouldCallLive && mediaItems.length > 0) {
        const prompt = [
            `You are a Principal Frontend & Accessibility Auditor powered by Gemini 4 Argon.`,
            `Audit the attached Chrome responsive viewport screenshots (${screenshots.map(s => `${s.name}:${s.width}x${s.height}`).join(', ')}) for URL: ${url}`,
            `Page title: ${captured.title || '(untitled)'}`,
            `Browser telemetry:`,
            `- Console errors (${(captured.consoleErrors || []).length}): ${JSON.stringify(captured.consoleErrors || [])}`,
            `- Uncaught page errors (${(captured.pageErrors || []).length}): ${JSON.stringify(captured.pageErrors || [])}`,
            `- Failed network requests (${(captured.failedRequests || []).length}): ${JSON.stringify(captured.failedRequests || [])}`,
            `Evaluate responsive layout overflow, visual hierarchy, contrast/accessibility, and broken UI states across viewports.`,
            `Return strict JSON matching:`,
            `{"passed": boolean, "score": number, "findings": [{"severity": "error"|"warning"|"info", "category": string, "breakpoint": string, "description": string, "recommendation": string}], "summary": string}`
        ].join('\n');

        try {
            parsed = await callGeminiMediaJson(prompt, null, 'image/png', {
                apiKey,
                model,
                thinkingLevel,
                mediaItems,
                apiUrl: options.apiUrl,
                maxContinuationHops: options.maxContinuationHops
            });
        } catch (err) {
            if (options.fallbackOnError === false) {
                throw err;
            }
            parsed = buildDeterministicAuditFallback(captured);
        }
    } else {
        parsed = buildDeterministicAuditFallback(captured);
    }

    if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.parseError ||
        typeof parsed.passed !== 'boolean' ||
        typeof parsed.score !== 'number' ||
        !Number.isFinite(parsed.score)
    ) {
        parsed = buildDeterministicAuditFallback(captured);
    }

    return {
        ok: true,
        url,
        title: captured.title || '',
        model,
        passed: parsed.passed,
        score: parsed.score,
        breakpoints: screenshots.map(({ name, width, height, path: p }) => ({
            name,
            width,
            height,
            path: p
        })),
        telemetry: {
            consoleErrors: captured.consoleErrors || [],
            pageErrors: captured.pageErrors || [],
            failedRequests: captured.failedRequests || []
        },
        findings: Array.isArray(parsed.findings) ? parsed.findings : [],
        summary: String(parsed.summary || '')
    };
}

// ============================================================================
// Virtual-Clock Deterministic Video Recording (adapted from open-3d-skills, MIT)
// ============================================================================

const SCROLL_KEY_RE = /^(\d+(?:\.\d+)?|\.\d+)(~?):(\d+(?:\.\d+)?|\.\d+)(px|%|vh)?$/;

function smootherstep(t) {
    const c = Math.min(1, Math.max(0, t));
    return c * c * c * (c * (6 * c - 15) + 10);
}

function softEase(t) {
    const c = Math.min(1, Math.max(0, t));
    return 0.5 * c + 0.5 * smootherstep(c);
}

const HARDWARE_WEBGL_BASE_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run'
];

const WEBGL_CONTEXT_ERROR_RE = /Error creating WebGL context|Failed to create WebGL|Shader Error[^\n]*VALIDATE_STATUS false|WebGLRenderer:\s*Context Lost/i;
const DEFAULT_READY_EXPRESSION = "document.readyState === 'complete'";
const MAX_FFMPEG_STDERR_BYTES = 64 * 1024;
const FF_KILL_WAIT_TIMEOUT_MS = 5000;
const DEFAULT_FF_DRAIN_TIMEOUT_MS = 30000;
const DEFAULT_FF_CLOSE_TIMEOUT_MS = 60000;

/**
 * Derive GPU-accelerated WebGL launch flags for headless Chromium, stripping
 * `--disable-gpu` and selecting the native platform ANGLE backend (`gl-egl` or
 * `vulkan` on Linux, `metal` on macOS).
 *
 * When `baseArgs` is omitted or nullish, starts from minimal clean WebGL flags
 * rather than scraping flags (`--disable-web-security`, site-isolation disables).
 *
 * @param {ReadonlyArray<string> | null | undefined} [baseArgs]
 * @param {string} [platform=process.platform]
 * @param {{ angleBackend?: string }} [options={}]
 * @returns {string[]}
 */
export function buildHardwareWebglArgs(baseArgs, platform = process.platform, options = {}) {
    const sourceArgs = Array.isArray(baseArgs) ? baseArgs : HARDWARE_WEBGL_BASE_ARGS;
    const filtered = [];
    const seen = new Set();
    let featureIdx = -1;
    const enabledFeatures = [];
    const seenFeatures = new Set();
    for (const arg of sourceArgs) {
        if (typeof arg !== 'string') continue;
        if (
            arg === '--disable-gpu' ||
            arg.startsWith('--use-gl=') ||
            arg.startsWith('--use-angle=')
        ) {
            continue;
        }
        if (arg.startsWith('--enable-features=')) {
            if (featureIdx === -1) {
                featureIdx = filtered.length;
                filtered.push('');
            }
            for (const f of arg.slice('--enable-features='.length).split(',').map((s) => s.trim())) {
                if (f && f !== 'Vulkan' && !seenFeatures.has(f)) {
                    seenFeatures.add(f);
                    enabledFeatures.push(f);
                }
            }
            continue;
        }
        if (!seen.has(arg)) {
            seen.add(arg);
            filtered.push(arg);
        }
    }
    const extras = [
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required'
    ];
    const requestedBackend = typeof options?.angleBackend === 'string' && options.angleBackend.trim()
        ? options.angleBackend.trim()
        : '';
    if (platform === 'linux') {
        const backend = requestedBackend || 'gl-egl';
        if (backend === 'vulkan') {
            extras.push('--use-gl=angle', '--use-angle=vulkan');
            if (!seenFeatures.has('Vulkan')) {
                seenFeatures.add('Vulkan');
                enabledFeatures.push('Vulkan');
            }
        } else {
            extras.push('--use-gl=angle', `--use-angle=${backend}`);
        }
    } else if (platform === 'darwin') {
        const backend = requestedBackend || 'metal';
        extras.push(`--use-angle=${backend}`);
    }
    if (featureIdx !== -1) {
        if (enabledFeatures.length > 0) {
            filtered[featureIdx] = `--enable-features=${enabledFeatures.join(',')}`;
        } else {
            filtered.splice(featureIdx, 1);
        }
    } else if (enabledFeatures.length > 0) {
        extras.push(`--enable-features=${enabledFeatures.join(',')}`);
    }
    for (const flag of extras) {
        if (!seen.has(flag)) {
            seen.add(flag);
            filtered.push(flag);
        }
    }
    return filtered;
}

/**
 * Build a pre-navigation script that replaces `performance.now`, `Date.now`,
 * `requestAnimationFrame`, Web Animations timing, and `<video>` playback with a
 * deterministic virtual clock driven by `window.__step(dtMs, scrollY)`.
 *
 * @param {{ killLenis?: boolean }} [options={}]
 * @returns {string}
 */
export function buildVirtualClockInitScript(options = {}) {
    const killLenis = options?.killLenis === true;
    const lenisGuard = killLenis
        ? "Object.defineProperty(window, 'Lenis', { get: () => undefined, set: () => {}, configurable: false });"
        : '';
    return `(() => {
  window.__recording = true;
  ${lenisGuard}
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const vids = new Set();
  const nativePause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.play = function () {
    const cur = Number.isFinite(this.currentTime) ? this.currentTime : 0;
    if (!this.__playing || !vids.has(this)) {
      this.__t0 = vt - cur * 1000;
      vids.add(this);
    }
    this.__playing = true;
    nativePause.call(this);
    this.dispatchEvent(new Event('playing'));
    return Promise.resolve();
  };
  HTMLMediaElement.prototype.pause = function () {
    this.__playing = false;
    nativePause.call(this);
  };
  Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
    get() { return !this.__playing; },
    configurable: true
  });

  const realNow = performance.now.bind(performance);
  let vt = realNow();
  const dateOffset = Date.now() - vt;
  const queue = new Map();
  let nextId = 1;
  performance.now = () => vt;
  Date.now = () => Math.round(dateOffset + vt);
  window.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id) => { queue.delete(id); };

  const adopt = () => {
    document.querySelectorAll('video').forEach((v) => {
      if (!vids.has(v) && (v.autoplay || v.hasAttribute('autoplay'))) {
        const cur = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        v.__t0 = vt - cur * 1000;
        v.__playing = true;
        vids.add(v);
        nativePause.call(v);
      }
    });
  };

  let rec0 = null;
  window.__arm = () => { rec0 = vt; };
  window.__step = async (dtMs, y) => {
    vt += dtMs;
    adopt();
    if (typeof y === 'number' && Number.isFinite(y)) {
      window.scrollTo(0, y);
    }
    if (rec0 !== null && typeof window.__recordFrame === 'function') {
      try {
        window.__recordFrame((vt - rec0) / 1000);
      } catch (e) {
        console.error(e);
      }
    }
    const seeks = [];
    for (const v of vids) {
      if (!v.__playing || !Number.isFinite(v.duration) || v.duration <= 0 || v.readyState < 1) continue;
      let t = (vt - v.__t0) / 1000;
      t = v.loop ? t % v.duration : Math.min(t, v.duration);
      t = Math.min(Math.max(0, t), Math.max(0, v.duration - 0.001));
      if (Math.abs(v.currentTime - t) > 0.002) {
        seeks.push(new Promise((res) => {
          let settled = false;
          let timerId = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (timerId !== null) nativeClearTimeout(timerId);
            v.removeEventListener('seeked', finish);
            res();
          };
          v.addEventListener('seeked', finish, { once: true });
          timerId = nativeSetTimeout(finish, 1500);
        }));
        try { v.currentTime = t; } catch {}
      }
    }
    await Promise.all(seeks);
    const ids = Array.from(queue.keys());
    for (const id of ids) {
      if (!queue.has(id)) continue;
      const cb = queue.get(id);
      queue.delete(id);
      try { cb(vt); } catch (e) { console.error(e); }
    }
    if (typeof document.getAnimations === 'function') {
      for (const a of document.getAnimations()) {
        try {
          if (a.timeline && typeof DocumentTimeline !== 'undefined' && !(a.timeline instanceof DocumentTimeline)) {
            continue;
          }
          if (a.__v0 === undefined) {
            a.__v0 = vt;
            a.__vt0 = typeof a.currentTime === 'number' && Number.isFinite(a.currentTime) ? a.currentTime : 0;
            a.__vPaused = a.playState === 'paused';
            a.__vRate = typeof a.playbackRate === 'number' && Number.isFinite(a.playbackRate) ? a.playbackRate : 1;
            if (!a.__vPaused) a.pause();
          }
          if (a.__vPaused) {
            a.currentTime = a.__vt0;
            continue;
          }
          const animT = a.__vt0 + (vt - a.__v0) * a.__vRate;
          if (!a.effect) {
            a.currentTime = animT;
            continue;
          }
          const end = a.effect.getComputedTiming().endTime;
          if (a.__vRate >= 0 && animT >= end && end !== Infinity) a.finish();
          else if (a.__vRate < 0 && animT <= 0) a.currentTime = 0;
          else a.currentTime = animT;
        } catch {
          // Skip animations that reject synthetic timeline mutation
        }
      }
    }
    return rec0 === null ? 0 : (vt - rec0) / 1000;
  };
})();`;
}

/**
 * Parse whitespace-separated scroll keyframes (`"0:0 2.5:0 9~:100%"`) into
 * sorted pixel coordinates using viewport height `vh` and max scroll `max`.
 *
 * @param {string} spec
 * @param {{ vh?: number, max?: number }} [metrics={}]
 * @returns {Array<{ time: number, y: number, linear: boolean }>}
 */
export function parseScrollKeyframes(spec, metrics = { vh: 1080, max: 0 }) {
    const raw = typeof spec === 'string' ? spec.trim() : '';
    if (!raw) return [];
    const vh = typeof metrics?.vh === 'number' && Number.isFinite(metrics.vh) ? metrics.vh : 1080;
    const max = typeof metrics?.max === 'number' && Number.isFinite(metrics.max) ? metrics.max : 0;
    const keys = [];
    for (const token of raw.split(/\s+/)) {
        const match = SCROLL_KEY_RE.exec(token);
        if (!match) {
            throw new Error(`Invalid scroll keyframe "${token}"; expected seconds:position (e.g. "3:50%" or "4~:1200")`);
        }
        const time = Number(match[1]);
        const linear = Boolean(match[2]);
        const value = Number(match[3]);
        const unit = match[4] || 'px';
        if (!Number.isFinite(time) || !Number.isFinite(value)) {
            throw new Error(`Invalid numeric value in scroll keyframe "${token}"`);
        }
        const y = unit === '%' ? (value * max) / 100 : unit === 'vh' ? value * vh : value;
        keys.push({ time, y, linear });
    }
    keys.sort((a, b) => a.time - b.time);
    return keys;
}

/**
 * Evaluate scroll position in pixels at time `t` seconds across sorted keyframes.
 *
 * @param {ReadonlyArray<{ time: number, y: number, linear: boolean }>} keys
 * @param {number} t
 * @returns {number | null}
 */
export function interpolateScrollAt(keys, t) {
    if (!Array.isArray(keys) || keys.length === 0) return null;
    if (t <= keys[0].time) return keys[0].y;
    for (let i = 0; i < keys.length - 1; i++) {
        const k0 = keys[i];
        const k1 = keys[i + 1];
        if (t <= k1.time) {
            const u = k1.time > k0.time ? (t - k0.time) / (k1.time - k0.time) : 1;
            const eased = k1.linear ? u : softEase(u);
            return k0.y + (k1.y - k0.y) * eased;
        }
    }
    return keys[keys.length - 1].y;
}

/**
 * Compute pointer coordinates at time `t` seconds for `'none'`, `'drift'`, or `'fx,fy'`.
 *
 * @param {string} mode
 * @param {number} t
 * @param {number} width
 * @param {number} height
 * @returns {{ x: number, y: number } | null}
 */
export function interpolatePointerAt(mode, t, width, height) {
    const m = typeof mode === 'string' ? mode.trim() : 'none';
    if (!m || m === 'none') return null;
    if (m === 'drift') {
        return {
            x: width * (0.5 + 0.22 * Math.sin(t * 0.55)),
            y: height * (0.5 + 0.14 * Math.sin(t * 0.41 + 1.1))
        };
    }
    const parts = m.split(',');
    if (parts.length !== 2) {
        throw new Error(`Invalid pointer mode "${mode}"; expected "none", "drift", or "fx,fy"`);
    }
    const s0 = parts[0].trim();
    const s1 = parts[1].trim();
    if (!s0 || !s1) {
        throw new Error(`Invalid pointer fractions in "${mode}"`);
    }
    const fx = Number(s0);
    const fy = Number(s1);
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
        throw new Error(`Invalid pointer fractions in "${mode}"`);
    }
    return { x: width * fx, y: height * fy };
}

function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeStdinBuffer(stream, buffer, { getError, exitListeners, drainTimeoutMs = DEFAULT_FF_DRAIN_TIMEOUT_MS } = {}) {
    if (!stream || stream.destroyed || stream.writableEnded) {
        const cause = typeof getError === 'function' ? getError() : null;
        throw cause || new Error('ffmpeg stdin stream closed unexpectedly');
    }
    const ok = stream.write(buffer);
    if (!ok) {
        await new Promise((resolve, reject) => {
            let settled = false;
            let drainTimer = null;
            const cleanup = () => {
                if (drainTimer) {
                    clearTimeout(drainTimer);
                    drainTimer = null;
                }
                stream.removeListener('drain', onDrain);
                stream.removeListener('error', onError);
                stream.removeListener('close', onClose);
                if (exitListeners) exitListeners.delete(onExit);
            };
            const onDrain = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };
            const onError = (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            };
            const onClose = () => {
                if (settled) return;
                settled = true;
                cleanup();
                const cause = typeof getError === 'function' ? getError() : null;
                reject(cause || new Error('ffmpeg stdin stream closed while waiting to drain'));
            };
            const onExit = (res) => {
                if (settled) return;
                settled = true;
                cleanup();
                const cause = typeof getError === 'function' ? getError() : null;
                reject(cause || new Error(`ffmpeg exited prematurely (code=${res?.code}, signal=${res?.signal})`));
            };
            if (Number.isFinite(drainTimeoutMs) && drainTimeoutMs > 0) {
                drainTimer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new Error(`ffmpeg stdin drain timed out after ${drainTimeoutMs}ms`));
                }, drainTimeoutMs);
            }
            stream.once('drain', onDrain);
            stream.once('error', onError);
            stream.once('close', onClose);
            if (exitListeners) exitListeners.add(onExit);
        });
    }
    const postErr = typeof getError === 'function' ? getError() : null;
    if (postErr) {
        throw postErr;
    }
}

async function captureFrameBuffer(page, retries = 3) {
    const attempts = Math.max(1, Number(retries) || 1);
    let lastError = null;
    for (let i = 0; i < attempts; i++) {
        try {
            return await page.screenshot({ type: 'png' });
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error('Failed to capture screenshot frame');
}

function appendBoundedStderr(chunks, chunk, state) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(buf);
    state.bytes += buf.length;
    while (state.bytes > MAX_FFMPEG_STDERR_BYTES && chunks.length > 1) {
        state.bytes -= chunks.shift().length;
    }
}

function findWebglFatalError(pageErrors, consoleErrors, extraConsoleMessages = []) {
    return [...pageErrors, ...consoleErrors, ...extraConsoleMessages].find((msg) => WEBGL_CONTEXT_ERROR_RE.test(msg)) || null;
}

function assertNoWebglFatalError(pageErrors, consoleErrors, extraConsoleMessages = []) {
    const webglError = findWebglFatalError(pageErrors, consoleErrors, extraConsoleMessages);
    if (webglError) {
        throw new Error(`WebGL context creation failed: ${webglError}`);
    }
}

async function evaluateReadyExpression(page, readyExpression) {
    if (readyExpression === DEFAULT_READY_EXPRESSION) {
        return page.evaluate(() => ({ ok: document.readyState === 'complete', err: null }));
    }
    return page.evaluate((expr) => {
        try {
            return { ok: Boolean((0, eval)(expr)), err: null };
        } catch (err) {
            return { ok: false, err: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
        }
    }, readyExpression);
}

/**
 * Record any web page (Three.js, WebGL, WebGPU, Canvas, CSS, scroll films, `<video>`)
 * to a smooth constant-frame-rate H.264 BT.709 MP4 by stepping a virtual clock one
 * exact frame at a time and piping PNG frames into `ffmpeg`.
 *
 * `options.readyExpression` is evaluated inside the page and must only come from
 * trusted callers. Uses lifecycle-guarded hardware-accelerated Chromium by default
 * and guarantees teardown of both the browser and `ffmpeg` child process on success
 * or failure.
 *
 * @param {string} url
 * @param {string} outputPath
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function recordPageVideo(url, outputPath, options = {}) {
    if (typeof url !== 'string' || !url.trim()) {
        throw new Error('recordPageVideo requires a non-empty url');
    }
    if (typeof outputPath !== 'string' || !outputPath.trim()) {
        throw new Error('recordPageVideo requires a non-empty outputPath');
    }

    const width = Number.isFinite(options.width) ? Math.max(2, Math.round(options.width)) : 1920;
    const height = Number.isFinite(options.height) ? Math.max(2, Math.round(options.height)) : 1080;
    const dpr = Number.isFinite(options.dpr) && options.dpr > 0 ? options.dpr : 1;
    const encodedWidth = Math.floor(Math.round(width * dpr) / 2) * 2;
    const encodedHeight = Math.floor(Math.round(height * dpr) / 2) * 2;
    if (encodedWidth < 2 || encodedHeight < 2) {
        throw new Error(`recordPageVideo scaled output dimensions must be >= 2x2 (got ${encodedWidth}x${encodedHeight})`);
    }
    const fps = Number.isFinite(options.fps) && options.fps > 0 ? options.fps : 60;
    const seconds = Number.isFinite(options.seconds) && options.seconds > 0 ? options.seconds : 10;
    const scroll = typeof options.scroll === 'string' ? options.scroll : '';
    const pointer = typeof options.pointer === 'string' ? options.pointer : 'none';
    const readyExpression = typeof options.readyExpression === 'string' && options.readyExpression.trim()
        ? options.readyExpression.trim()
        : DEFAULT_READY_EXPRESSION;
    const readyTimeoutMs = Number.isFinite(options.readyTimeoutMs) && options.readyTimeoutMs > 0
        ? options.readyTimeoutMs
        : 60000;
    const settleSeconds = Number.isFinite(options.settleSeconds) && options.settleSeconds >= 0
        ? options.settleSeconds
        : 0.5;
    const killLenis = options.killLenis === true;
    const crf = Number.isFinite(options.crf) ? Math.min(51, Math.max(0, Math.round(options.crf))) : 16;
    const preset = typeof options.preset === 'string' ? options.preset.trim() : 'slow';
    if (!preset || preset.startsWith('-')) {
        throw new Error(`Invalid ffmpeg preset "${options.preset}"`);
    }
    const ffmpegBin = typeof options.ffmpegBin === 'string' ? options.ffmpegBin.trim() : 'ffmpeg';
    if (!ffmpegBin || ffmpegBin.startsWith('-')) {
        throw new Error(`Invalid ffmpegBin "${options.ffmpegBin}"`);
    }
    const hardwareGpu = options.hardwareGpu !== false;
    const waitUntil = options.waitUntil || 'load';
    const gotoTimeout = Number.isFinite(options.timeout) && options.timeout >= 0 ? options.timeout : 30000;
    const screenshotRetries = Number.isFinite(options.screenshotRetries) ? options.screenshotRetries : 3;
    const drainTimeoutMs = Number.isFinite(options.drainTimeoutMs) && options.drainTimeoutMs > 0
        ? options.drainTimeoutMs
        : DEFAULT_FF_DRAIN_TIMEOUT_MS;
    const closeTimeoutMs = Number.isFinite(options.closeTimeoutMs) && options.closeTimeoutMs > 0
        ? options.closeTimeoutMs
        : DEFAULT_FF_CLOSE_TIMEOUT_MS;
    const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
    const angleBackendOpt = typeof options.angleBackend === 'string' && options.angleBackend.trim()
        ? options.angleBackend.trim()
        : undefined;

    // Pre-validate choreography syntax before mkdir/browser launch
    parseScrollKeyframes(scroll, { vh: height, max: 0 });
    interpolatePointerAt(pointer, 0, width, height);

    const resolvedOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

    const totalFrames = Math.max(1, Math.round(seconds * fps));
    const dtMs = 1000 / fps;
    const isAttachedBrowser = Boolean(
        options.browser || options.cdpEndpoint || options.browserURL || options.browserWSEndpoint
    );

    const canAutoFallback =
        hardwareGpu &&
        !options.args &&
        !isAttachedBrowser &&
        !angleBackendOpt &&
        process.platform === 'linux';

    const { timeout: _gotoTimeoutOmitted, angleBackend: _angleOmitted, ...browserAcquireOptions } = options;

    const runAttempt = async (selectedBackend) => {
        const resolvedArgs = options.args
            ? options.args
            : hardwareGpu
                ? buildHardwareWebglArgs(undefined, process.platform, selectedBackend ? { angleBackend: selectedBackend } : {})
                : [...HARDWARE_WEBGL_BASE_ARGS, '--disable-gpu'];

        const usedBackend = isAttachedBrowser
            ? 'attached'
            : options.args
                ? 'custom'
                : !hardwareGpu
                    ? 'software'
                    : selectedBackend || (process.platform === 'linux' ? 'gl-egl' : process.platform === 'darwin' ? 'metal' : 'default');

        const { browser, release } = await acquireBrowserHandle({
            ...browserAcquireOptions,
            args: resolvedArgs
        });

        let page = null;
        let ff = null;
        let ffSpawned = false;
        let ffClosed = false;
        let ffError = null;
        let ffSpawnFailed = false;
        let ffFramesWritten = 0;
        let exitPromise = null;
        let ffSucceeded = false;
        const stderrChunks = [];
        const stderrState = { bytes: 0 };
        const consoleErrors = [];
        const webglConsoleMessages = [];
        const pageErrors = [];

        try {
            page = await browser.newPage();
            await page.setViewport({ width, height, deviceScaleFactor: dpr });

            if (typeof page.on === 'function') {
                page.on('pageerror', (err) => {
                    pageErrors.push(err instanceof Error ? err.message : String(err));
                });
                page.on('console', (msg) => {
                    const msgType = typeof msg?.type === 'function' ? msg.type() : '';
                    const msgText = typeof msg?.text === 'function' ? msg.text() : String(msg);
                    if (msgType === 'error') {
                        consoleErrors.push(msgText);
                    }
                    if (WEBGL_CONTEXT_ERROR_RE.test(msgText)) {
                        webglConsoleMessages.push(msgText);
                    }
                });
            }

            await page.evaluateOnNewDocument(buildVirtualClockInitScript({ killLenis }));
            await page.goto(url, { waitUntil, timeout: gotoTimeout });

            const deadline = Date.now() + readyTimeoutMs;
            let lastEvalError = null;
            while (true) {
                const readyRes = await evaluateReadyExpression(page, readyExpression);
                if (readyRes && readyRes.ok) break;
                if (readyRes && readyRes.err) {
                    if (/EvalError/i.test(readyRes.err)) {
                        throw new Error(`readyExpression failed under CSP/eval restriction (${readyExpression}): ${readyRes.err}`);
                    }
                    lastEvalError = readyRes.err;
                }
                assertNoWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);
                if (Date.now() > deadline) {
                    const details = [
                        lastEvalError ? `lastEvalError=${lastEvalError}` : '',
                        pageErrors.length ? `pageErrors=${JSON.stringify(pageErrors.slice(0, 3))}` : '',
                        consoleErrors.length ? `consoleErrors=${JSON.stringify(consoleErrors.slice(0, 3))}` : ''
                    ].filter(Boolean).join('; ');
                    throw new Error(`Page never satisfied readyExpression: ${readyExpression}${details ? ` (${details})` : ''}`);
                }
                await page.evaluate((stepDt, stepY) => window.__step(stepDt, stepY), dtMs, null);
                await delayMs(30);
            }

            assertNoWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);
            await page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true));
            const settleFrames = Math.max(0, Math.round(settleSeconds * fps));
            for (let i = 0; i < settleFrames; i++) {
                await page.evaluate((stepDt, stepY) => window.__step(stepDt, stepY), dtMs, null);
                await delayMs(15);
            }
            assertNoWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);

            await page.evaluate(() => window.__arm());

            const metrics = await page.evaluate(() => ({
                vh: window.innerHeight,
                max: Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
            }));
            const keys = parseScrollKeyframes(scroll, metrics);
            const unseekableVideos = await page.evaluate(() =>
                Array.from(document.querySelectorAll('video'))
                    .filter((v) => Number.isFinite(v.duration) && v.duration > 0.1 && !(v.seekable.length && v.seekable.end(v.seekable.length - 1) > 0.1))
                    .map((v) => v.currentSrc)
            );

            const ffmpegArgs = [
                '-nostdin',
                '-v', 'error', '-y',
                '-f', 'image2pipe',
                '-framerate', String(fps),
                '-c:v', 'png',
                '-i', '-',
                '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv',
                '-c:v', 'libx264',
                '-preset', preset,
                '-crf', String(crf),
                '-pix_fmt', 'yuv420p',
                '-profile:v', 'high',
                '-colorspace', 'bt709',
                '-color_primaries', 'bt709',
                '-color_trc', 'bt709',
                '-r', String(fps),
                '-movflags', '+faststart',
                '-an',
                resolvedOut
            ];

            ff = spawnFn(ffmpegBin, ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
            if (ff.stdin && typeof ff.stdin.on === 'function') {
                ff.stdin.on('error', (err) => {
                    if (!ffError) ffError = err;
                });
            }
            if (ff.stderr && typeof ff.stderr.on === 'function') {
                ff.stderr.on('data', (chunk) => appendBoundedStderr(stderrChunks, chunk, stderrState));
                ff.stderr.on('error', () => {});
            }

            const exitListeners = new Set();
            const notifyExit = (status) => {
                for (const fn of Array.from(exitListeners)) {
                    try { fn(status); } catch {}
                }
                exitListeners.clear();
            };
            exitPromise = new Promise((resolve) => {
                if (typeof ff.once !== 'function') {
                    ffClosed = true;
                    const st = { code: 0, signal: null };
                    notifyExit(st);
                    resolve(st);
                    return;
                }
                ff.once('spawn', () => {
                    ffSpawned = true;
                });
                ff.once('error', (err) => {
                    if (!ffError) ffError = err;
                    // Any error before the 'spawn' event (ENOENT, EACCES, EAGAIN, EMFILE, etc.) means ffmpeg never started.
                    if (!ffSpawned) {
                        ffSpawnFailed = true;
                    }
                    ffClosed = true;
                    const st = { code: null, signal: null };
                    notifyExit(st);
                    resolve(st);
                });
                ff.once('close', (code, signal) => {
                    ffClosed = true;
                    const st = { code: code ?? null, signal: signal ?? null };
                    notifyExit(st);
                    resolve(st);
                });
            });

            for (let n = 0; n < totalFrames; n++) {
                if (ffError) throw ffError;
                const preFrameWebglErr = findWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);
                if (preFrameWebglErr) {
                    return {
                        ok: false,
                        url,
                        outputPath: resolvedOut,
                        error: `WebGL fatal error during capture: ${preFrameWebglErr}`,
                        frames: ffFramesWritten,
                        durationSeconds: ffFramesWritten / fps,
                        fps,
                        width: encodedWidth,
                        height: encodedHeight,
                        angleBackend: usedBackend,
                        consoleErrors,
                        pageErrors,
                        unseekableVideos: Array.isArray(unseekableVideos) ? unseekableVideos : []
                    };
                }
                const t = n / fps;
                const pt = interpolatePointerAt(pointer, t, width, height);
                if (pt && page.mouse && typeof page.mouse.move === 'function') {
                    await page.mouse.move(pt.x, pt.y);
                }
                const y = interpolateScrollAt(keys, t);
                await page.evaluate((stepDt, stepY) => window.__step(stepDt, stepY), n === 0 ? 0 : dtMs, y);
                const png = await captureFrameBuffer(page, screenshotRetries);
                const postFrameWebglErr = findWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);
                if (postFrameWebglErr) {
                    return {
                        ok: false,
                        url,
                        outputPath: resolvedOut,
                        error: `WebGL fatal error during capture: ${postFrameWebglErr}`,
                        frames: ffFramesWritten,
                        durationSeconds: ffFramesWritten / fps,
                        fps,
                        width: encodedWidth,
                        height: encodedHeight,
                        angleBackend: usedBackend,
                        consoleErrors,
                        pageErrors,
                        unseekableVideos: Array.isArray(unseekableVideos) ? unseekableVideos : []
                    };
                }
                await writeStdinBuffer(ff.stdin, png, { getError: () => ffError, exitListeners, drainTimeoutMs });
                ffFramesWritten += 1;
            }

            if (ffError) throw ffError;
            if (ff.stdin && !ff.stdin.destroyed && !ff.stdin.writableEnded) {
                ff.stdin.end();
            }
            let closeTimer = null;
            const exitStatus = await Promise.race([
                exitPromise,
                new Promise((_, reject) => {
                    closeTimer = setTimeout(() => {
                        reject(new Error(`ffmpeg did not exit within ${closeTimeoutMs}ms after stdin end`));
                    }, closeTimeoutMs);
                })
            ]).finally(() => {
                if (closeTimer) clearTimeout(closeTimer);
            });
            if (ffError) throw ffError;
            if (exitStatus.signal || exitStatus.code !== 0) {
                const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
                const reason = exitStatus.signal
                    ? `signal ${exitStatus.signal}`
                    : `code ${exitStatus.code}`;
                throw new Error(`ffmpeg exited with ${reason}${errText ? `: ${errText}` : ''}`);
            }

            const finalWebglErr = findWebglFatalError(pageErrors, consoleErrors, webglConsoleMessages);
            if (finalWebglErr) {
                return {
                    ok: false,
                    url,
                    outputPath: resolvedOut,
                    error: `WebGL fatal error during capture: ${finalWebglErr}`,
                    frames: ffFramesWritten,
                    durationSeconds: ffFramesWritten / fps,
                    fps,
                    width: encodedWidth,
                    height: encodedHeight,
                    angleBackend: usedBackend,
                    consoleErrors,
                    pageErrors,
                    unseekableVideos: Array.isArray(unseekableVideos) ? unseekableVideos : []
                };
            }

            ffSucceeded = true;
            return {
                ok: true,
                url,
                outputPath: resolvedOut,
                frames: totalFrames,
                durationSeconds: totalFrames / fps,
                fps,
                width: encodedWidth,
                height: encodedHeight,
                angleBackend: usedBackend,
                consoleErrors,
                pageErrors,
                unseekableVideos: Array.isArray(unseekableVideos) ? unseekableVideos : []
            };
        } finally {
            if (ff && !ffClosed) {
                try {
                    if (ff.stdin && !ff.stdin.destroyed && !ff.stdin.writableEnded) {
                        ff.stdin.destroy();
                    }
                } catch {
                    // Ignore stream teardown errors
                }
                if (ff.exitCode === null && !ff.killed && typeof ff.kill === 'function') {
                    try {
                        ff.kill('SIGKILL');
                    } catch {
                        // Ignore already-exited ffmpeg process
                    }
                }
                if (exitPromise) {
                    let waitTimer = null;
                    await Promise.race([
                        exitPromise,
                        new Promise((resolve) => {
                            waitTimer = setTimeout(resolve, FF_KILL_WAIT_TIMEOUT_MS);
                            if (typeof waitTimer.unref === 'function') waitTimer.unref();
                        })
                    ]).finally(() => {
                        if (waitTimer) clearTimeout(waitTimer);
                    });
                }
            }
            // Only remove outputPath if ffmpeg actually emitted 'spawn' (or a non-real mock child ran and closed without error).
            // Preserves pre-existing files on pre-spawn/ENOENT/EACCES/EAGAIN/EMFILE errors.
            const mockConfirmedActive = spawnFn !== spawn && Boolean(ff) && !ffError && ffClosed;
            if (!ffSucceeded && !ffSpawnFailed && (ffSpawned || mockConfirmedActive)) {
                try {
                    if (fs.existsSync(resolvedOut)) fs.unlinkSync(resolvedOut);
                } catch {
                    // Ignore partial-output cleanup errors
                }
            }
            if (page && typeof page.close === 'function') {
                await page.close().catch(() => {});
            }
            await release().catch(() => {});
        }
    };

    if (canAutoFallback) {
        try {
            return await runAttempt('gl-egl');
        } catch (err) {
            if (err instanceof Error && WEBGL_CONTEXT_ERROR_RE.test(err.message)) {
                return await runAttempt('vulkan');
            }
            throw err;
        }
    }

    return await runAttempt(angleBackendOpt);
}


