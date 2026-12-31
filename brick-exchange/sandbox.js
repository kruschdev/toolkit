/**
 * @module @krusch/toolkit/brick-exchange/sandbox
 * @description Hermetic Zero-Trust Verification Sandbox and 3-Gate Pre-Seal Runner (`INV-LEGO-35`).
 *
 * Provides:
 * - Deterministic SHA-256 canonical hashing (`canonicalBrickHash`)
 * - Static zero-ambient-I/O and zero-leak source scanner (`scanBrickSourceSafety`)
 * - TypeScript-stripping ESM-to-CommonJS transpiler (`transpileBrickSourceToCjs`)
 * - Node 22 `--permission` subprocess and locked `vm` capability-port sandbox (`executeInBrickSandbox`)
 * - 3-gate pre-seal contract + positive + adversarial fault-injection verifier (`runBrickVerificationGates`)
 */

import { spawn } from 'node:child_process';
import * as nodeModule from 'node:module';
import { okEnvelope, errorEnvelope } from '../http.js';
import { validateSchema, toJsonSchema } from '../schema.js';
import { canonicalizeAuditPayload } from '../audit-log.js';
import { scrubSensitiveText, DEFAULT_SCRUB_MARKERS } from '../security.js';
import {
    FORBIDDEN_KEYS as FORBIDDEN_PROTO_KEYS,
    NODE_HOST_BARE_MODULES as BANNED_HOST_MODULES,
    isPlainObject,
    canonicalBrickHash,
    stripJsCommentsPreservingLiterals,
    maskStringAndTemplateBodies,
    decodeJsStringSpecifier,
} from './source-lexer.js';

export { canonicalBrickHash };

export const DEFAULT_SANDBOX_TIMEOUT_MS = 800;
export const DEFAULT_SANDBOX_MAX_MEMORY_MB = 32;
export const MAX_BRICK_SOURCE_BYTES = 65536;
export const MAX_BRICK_CHECKS = 64;

const MAX_STDIN_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_STREAM_BYTES = 2 * 1024 * 1024;
const MAX_PORT_RPC_CALLS = 1024;

const REGEX_PRECEDING_KEYWORDS = new Set([
    'return',
    'throw',
    'case',
    'delete',
    'void',
    'typeof',
    'yield',
    'await',
    'in',
    'instanceof',
    'of',
    'new',
    'else',
    'do',
]);

const CONTROL_HEADER_KEYWORDS = new Set([
    'if',
    'while',
    'for',
    'with',
    'catch',
    'switch',
]);

// Constructed dynamically so repository-wide Zero-Leak scanners never match pattern definitions.
const SECRET_PREFIX_LEAK_RE = new RegExp(
    `(?:AIzaSy[A-Za-z0-9_-]{4,}|\\bsk-[A-Za-z0-9_-]{6,}|\\bgh[pousr]_[A-Za-z0-9]{6,}|\\bgithub_pat_[A-Za-z0-9_]{6,}|\\bxox[baprs]-[A-Za-z0-9-]{6,}|-----${'BEGIN'}\\s+(?:[A-Z0-9 ]+\\s+)?PRIVATE\\s+KEY)`
);
const LOCAL_FS_DIR_LEAK_RE = new RegExp(
    `(?<![A-Za-z0-9._-])\\/(?:${'ho' + 'me'}|${'Us' + 'ers'}|${'m' + 'nt'})\\/(?:[A-Za-z0-9._-]+)?`
);
const PRIVATE_IPV4_LEAK_RE = new RegExp(
    `\\b(?:192\\.168\\.\\d{1,3}\\.\\d{1,3}|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3})\\b`
);

/**
 * Shared inner-realm bootstrap evaluated inside `vm.createContext(Object.create(null), ...)`
 * so zero outer-realm constructors, functions, objects, or prototypes are ever reachable
 * from untrusted brick code (`SEC-01`).
 */
const INNER_REALM_SETUP_SCRIPT = String.raw`(function (__hostBridge) {
    'use strict';

    globalThis.fetch = undefined;
    globalThis.process = undefined;
    globalThis.require = undefined;
    globalThis.WebSocket = undefined;
    globalThis.setTimeout = undefined;
    globalThis.setInterval = undefined;
    globalThis.clearTimeout = undefined;
    globalThis.clearInterval = undefined;
    globalThis.setImmediate = undefined;
    globalThis.clearImmediate = undefined;

    class TextEncoder {
        get encoding() {
            return 'utf-8';
        }
        encode(input = '') {
            const bytes = JSON.parse(__hostBridge.encodeUtf8(String(input)));
            return new Uint8Array(bytes);
        }
        encodeInto(src, dest) {
            if (!(dest instanceof Uint8Array)) {
                throw new TypeError('The "dest" argument must be an instance of Uint8Array');
            }
            const str = String(src);
            const bytes = JSON.parse(__hostBridge.encodeUtf8(str));
            const written = Math.min(bytes.length, dest.length);
            for (let i = 0; i < written; i += 1) {
                dest[i] = bytes[i];
            }
            return { read: str.length, written };
        }
    }

    class TextDecoder {
        constructor(label = 'utf-8', options = {}) {
            const opts = options && typeof options === 'object' ? options : {};
            this.encoding = String(label || 'utf-8').trim().toLowerCase();
            this.fatal = Boolean(opts.fatal);
            this.ignoreBOM = Boolean(opts.ignoreBOM);
            const check = JSON.parse(__hostBridge.checkDecoder(this.encoding, this.fatal, this.ignoreBOM));
            if (!check.ok) {
                throw new RangeError(String(check.message || 'Unsupported encoding'));
            }
            this.encoding = String(check.encoding || this.encoding);
        }
        decode(input) {
            if (input === undefined) return '';
            let u8;
            if (input instanceof Uint8Array) {
                u8 = input;
            } else if (input instanceof ArrayBuffer) {
                u8 = new Uint8Array(input);
            } else if (ArrayBuffer.isView(input)) {
                u8 = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            } else {
                throw new TypeError('The "input" argument must be an ArrayBuffer or ArrayBufferView');
            }
            const arr = new Array(u8.length);
            for (let i = 0; i < u8.length; i += 1) arr[i] = u8[i];
            const res = JSON.parse(
                __hostBridge.decodeBytes(JSON.stringify(arr), this.encoding, this.fatal, this.ignoreBOM)
            );
            if (!res.ok) {
                throw new TypeError(String(res.message || 'Failed to decode bytes'));
            }
            return String(res.text);
        }
    }

    class URLSearchParams {
        #pairs = [];
        constructor(init = '') {
            if (init instanceof URLSearchParams) {
                for (const [k, v] of init.entries()) this.#pairs.push([k, v]);
            } else if (typeof init === 'string') {
                const parsed = JSON.parse(__hostBridge.parseSearchParams(init));
                for (let i = 0; i < parsed.length; i += 1) {
                    this.#pairs.push([String(parsed[i][0]), String(parsed[i][1])]);
                }
            } else if (Array.isArray(init)) {
                for (const pair of init) {
                    if (!Array.isArray(pair) || pair.length !== 2) {
                        throw new TypeError('Each query pair must be a 2-tuple');
                    }
                    this.#pairs.push([String(pair[0]), String(pair[1])]);
                }
            } else if (init && typeof init === 'object') {
                for (const k of Object.keys(init)) {
                    this.#pairs.push([String(k), String(init[k])]);
                }
            }
        }
        append(name, value) {
            this.#pairs.push([String(name), String(value)]);
        }
        delete(name, value) {
            const key = String(name);
            const hasVal = arguments.length >= 2 && value !== undefined;
            const targetVal = hasVal ? String(value) : '';
            this.#pairs = this.#pairs.filter(([k, v]) => !(k === key && (!hasVal || v === targetVal)));
        }
        get(name) {
            const key = String(name);
            const hit = this.#pairs.find(([k]) => k === key);
            return hit ? hit[1] : null;
        }
        getAll(name) {
            const key = String(name);
            return this.#pairs.filter(([k]) => k === key).map(([, v]) => v);
        }
        has(name, value) {
            const key = String(name);
            const hasVal = arguments.length >= 2 && value !== undefined;
            const targetVal = hasVal ? String(value) : '';
            return this.#pairs.some(([k, v]) => k === key && (!hasVal || v === targetVal));
        }
        set(name, value) {
            const key = String(name);
            const val = String(value);
            let replaced = false;
            const next = [];
            for (const pair of this.#pairs) {
                if (pair[0] === key) {
                    if (!replaced) {
                        next.push([key, val]);
                        replaced = true;
                    }
                } else {
                    next.push(pair);
                }
            }
            if (!replaced) next.push([key, val]);
            this.#pairs = next;
        }
        sort() {
            this.#pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        }
        get size() {
            return this.#pairs.length;
        }
        *entries() {
            for (const pair of this.#pairs) yield [pair[0], pair[1]];
        }
        *keys() {
            for (const pair of this.#pairs) yield pair[0];
        }
        *values() {
            for (const pair of this.#pairs) yield pair[1];
        }
        [Symbol.iterator]() {
            return this.entries();
        }
        forEach(cb, thisArg) {
            for (const [k, v] of this.#pairs) {
                cb.call(thisArg, v, k, this);
            }
        }
        toString() {
            return String(__hostBridge.stringifySearchParams(JSON.stringify(this.#pairs)));
        }
    }

    class URL {
        constructor(url, base) {
            const res = JSON.parse(
                __hostBridge.parseUrl(String(url), base === undefined ? null : String(base))
            );
            if (!res.ok) {
                throw new TypeError(String(res.message || 'Invalid URL'));
            }
            this.href = String(res.href);
            this.origin = String(res.origin);
            this.protocol = String(res.protocol);
            this.username = String(res.username);
            this.password = String(res.password);
            this.host = String(res.host);
            this.hostname = String(res.hostname);
            this.port = String(res.port);
            this.pathname = String(res.pathname);
            this.search = String(res.search);
            this.hash = String(res.hash);
            this.searchParams = new URLSearchParams(this.search);
        }
        toString() {
            return this.href;
        }
        toJSON() {
            return this.href;
        }
    }

    function structuredClone(value) {
        const seen = new WeakMap();
        function cloneInner(val) {
            if (val === null || typeof val !== 'object') {
                if (typeof val === 'function' || typeof val === 'symbol') {
                    throw new Error('Value could not be cloned');
                }
                return val;
            }
            if (typeof val === 'function') {
                throw new Error('Function could not be cloned');
            }
            if (seen.has(val)) return seen.get(val);
            if (val instanceof Date) return new Date(val.getTime());
            if (val instanceof RegExp) return new RegExp(val.source, val.flags);
            if (val instanceof ArrayBuffer) {
                const copy = val.slice(0);
                seen.set(val, copy);
                return copy;
            }
            if (ArrayBuffer.isView(val)) {
                const bufCopy = val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
                const Ctor = val.constructor;
                const viewCopy = new Ctor(bufCopy);
                seen.set(val, viewCopy);
                return viewCopy;
            }
            if (Array.isArray(val)) {
                const outArr = new Array(val.length);
                seen.set(val, outArr);
                for (let i = 0; i < val.length; i += 1) {
                    outArr[i] = cloneInner(val[i]);
                }
                return outArr;
            }
            if (val instanceof Map) {
                const outMap = new Map();
                seen.set(val, outMap);
                for (const [k, v] of val.entries()) {
                    outMap.set(cloneInner(k), cloneInner(v));
                }
                return outMap;
            }
            if (val instanceof Set) {
                const outSet = new Set();
                seen.set(val, outSet);
                for (const item of val.values()) {
                    outSet.add(cloneInner(item));
                }
                return outSet;
            }
            const outObj = {};
            seen.set(val, outObj);
            for (const key of Object.keys(val)) {
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                Object.defineProperty(outObj, key, {
                    value: cloneInner(val[key]),
                    enumerable: true,
                    writable: true,
                    configurable: true,
                });
            }
            return outObj;
        }
        return cloneInner(value);
    }

    globalThis.TextEncoder = TextEncoder;
    globalThis.TextDecoder = TextDecoder;
    globalThis.URL = URL;
    globalThis.URLSearchParams = URLSearchParams;
    globalThis.structuredClone = structuredClone;

    const asyncPending = new Map();

    function reviveBinding(node) {
        if (node === null || typeof node !== 'object') return node;
        if (Array.isArray(node)) {
            return node.map((item) => reviveBinding(item));
        }
        if (typeof node.__brickPortRef === 'string') {
            const portId = node.__brickPortRef;
            return function capabilityPort(...args) {
                const undefIndices = [];
                const cleanArgs = new Array(args.length);
                for (let i = 0; i < args.length; i += 1) {
                    if (args[i] === undefined) {
                        undefIndices.push(i);
                        cleanArgs[i] = null;
                    } else {
                        cleanArgs[i] = args[i];
                    }
                }
                let rawResp;
                try {
                    rawResp = __hostBridge.callPort(
                        portId,
                        JSON.stringify({ args: cleanArgs, undefIndices })
                    );
                } catch (err) {
                    throw new Error(err && err.message ? String(err.message) : 'Capability port invocation failed');
                }
                const resp = JSON.parse(String(rawResp));
                if (resp.kind === 'throw') {
                    throw new Error(String(resp.message || 'Capability port rejected'));
                }
                if (resp.kind === 'sync') {
                    return resp.hasUndefined ? undefined : resp.value;
                }
                if (resp.kind === 'async') {
                    const callId = Number(resp.callId);
                    return new Promise((resolve, reject) => {
                        asyncPending.set(callId, { resolve, reject });
                    });
                }
                throw new Error('Unsupported capability port bridge response');
            };
        }
        const out = {};
        for (const k of Object.keys(node)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            Object.defineProperty(out, k, {
                value: reviveBinding(node[k]),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return out;
    }

    function prepareExecution(exportNameJson, hasUndefinedInput, inputJson, bindingJson) {
        globalThis.__exportName = JSON.parse(String(exportNameJson));
        globalThis.__input = hasUndefinedInput ? undefined : JSON.parse(String(inputJson));
        globalThis.__binding = reviveBinding(JSON.parse(String(bindingJson)));
    }

    function settleAsyncCall(callId, ok, hasUndefined, valueJson, errMessage) {
        const entry = asyncPending.get(Number(callId));
        if (!entry) return;
        asyncPending.delete(Number(callId));
        if (ok) {
            entry.resolve(hasUndefined ? undefined : JSON.parse(String(valueJson)));
        } else {
            entry.reject(new Error(String(errMessage || 'Capability port failed')));
        }
    }

    return { prepareExecution, settleAsyncCall };
})`;

/**
 * Shared child-side helper source implementing `__hostBridge` primitives inside the
 * isolated `node --permission --disallow-code-generation-from-strings` subprocess.
 */
const CHILD_HOST_BRIDGE_HELPERS = String.raw`
const OuterTextEncoder = TextEncoder;
const OuterTextDecoder = TextDecoder;
const OuterURL = URL;
const OuterURLSearchParams = URLSearchParams;

function createHostBridge(callPortImpl) {
    return Object.freeze({
        encodeUtf8(str) {
            const u8 = new OuterTextEncoder().encode(String(str));
            return JSON.stringify(Array.from(u8));
        },
        checkDecoder(label, fatal, ignoreBOM) {
            try {
                const dec = new OuterTextDecoder(String(label), {
                    fatal: Boolean(fatal),
                    ignoreBOM: Boolean(ignoreBOM),
                });
                return JSON.stringify({ ok: true, encoding: dec.encoding });
            } catch (err) {
                return JSON.stringify({
                    ok: false,
                    message: err && err.message ? String(err.message) : 'Invalid encoding',
                });
            }
        },
        decodeBytes(bytesJson, label, fatal, ignoreBOM) {
            try {
                const dec = new OuterTextDecoder(String(label), {
                    fatal: Boolean(fatal),
                    ignoreBOM: Boolean(ignoreBOM),
                });
                const u8 = Uint8Array.from(JSON.parse(String(bytesJson)));
                return JSON.stringify({ ok: true, text: dec.decode(u8) });
            } catch (err) {
                return JSON.stringify({
                    ok: false,
                    message: err && err.message ? String(err.message) : 'Decode failed',
                });
            }
        },
        parseSearchParams(raw) {
            const sp = new OuterURLSearchParams(String(raw));
            const pairs = [];
            for (const [k, v] of sp.entries()) pairs.push([k, v]);
            return JSON.stringify(pairs);
        },
        stringifySearchParams(pairsJson) {
            const sp = new OuterURLSearchParams(JSON.parse(String(pairsJson)));
            return sp.toString();
        },
        parseUrl(urlStr, baseStr) {
            try {
                const parsed = baseStr === null ? new OuterURL(String(urlStr)) : new OuterURL(String(urlStr), String(baseStr));
                return JSON.stringify({
                    ok: true,
                    href: parsed.href,
                    origin: parsed.origin,
                    protocol: parsed.protocol,
                    username: parsed.username,
                    password: parsed.password,
                    host: parsed.host,
                    hostname: parsed.hostname,
                    port: parsed.port,
                    pathname: parsed.pathname,
                    search: parsed.search,
                    hash: parsed.hash,
                });
            } catch (err) {
                return JSON.stringify({
                    ok: false,
                    message: err && err.message ? String(err.message) : 'Invalid URL',
                });
            }
        },
        callPort(portId, payloadJson) {
            if (typeof callPortImpl !== 'function') {
                return JSON.stringify({ kind: 'throw', message: 'Capability ports are disabled in pure data mode' });
            }
            return callPortImpl(String(portId), String(payloadJson));
        },
    });
}
`;

/**
 * Bootstrap script executed inside the hermetic `node --permission --disallow-code-generation-from-strings`
 * child process for pure data bindings (`subprocess-permission`).
 */
const WORKER_BOOTSTRAP_CODE = `
'use strict';
const vm = require('node:vm');
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const realStdoutWrite = process.stdout.write.bind(process.stdout);
const realExit = process.exit.bind(process);
${CHILD_HOST_BRIDGE_HELPERS}

try { delete globalThis.fetch; } catch {}
try { delete globalThis.WebSocket; } catch {}

function writeResultAndExit(payload) {
    let serialized;
    try {
        serialized = JSON.stringify(payload);
    } catch (err) {
        serialized = JSON.stringify({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'serialization',
            message: 'Brick output is not JSON-serializable: ' + (err && err.message ? err.message : String(err))
        });
    }
    realStdoutWrite(serialized + '\\n', () => realExit(0));
}

let chunks = [];
let totalBytes = 0;
const maxBytes = ${MAX_STDIN_PAYLOAD_BYTES};

process.stdin.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
        writeResultAndExit({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'transport',
            message: 'Sandbox stdin payload exceeded limit'
        });
        return;
    }
    chunks.push(chunk);
});

process.stdin.on('end', async () => {
    let req;
    try {
        req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        chunks = null;
    } catch {
        writeResultAndExit({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'serialization',
            message: 'Malformed sandbox request payload'
        });
        return;
    }

    const vmTimeoutMs = Math.max(5, Number(req.vmTimeoutMs) || ${DEFAULT_SANDBOX_TIMEOUT_MS});
    const exportName = String(req.exportName || 'default');
    const cjsCode = String(req.cjsCode || '');

    const ctx = vm.createContext(Object.create(null), {
        codeGeneration: { strings: false, wasm: false },
    });

    const runnerSource =
        '(function () {\\n' +
        '  const module = { exports: {} };\\n' +
        '  const exports = module.exports;\\n' +
        cjsCode + '\\n;\\n' +
        '  const __modOut = module.exports;\\n' +
        '  let __fn = undefined;\\n' +
        '  if (__exportName === "default") {\\n' +
        '    if (typeof __modOut === "function") { __fn = __modOut; }\\n' +
        '    else if (__modOut && (typeof __modOut === "object" || typeof __modOut === "function") && typeof __modOut.default === "function") { __fn = __modOut.default; }\\n' +
        '  } else if (__modOut && (typeof __modOut === "object" || typeof __modOut === "function") && typeof __modOut[__exportName] === "function") {\\n' +
        '    __fn = __modOut[__exportName];\\n' +
        '  }\\n' +
        '  if (typeof __fn !== "function") {\\n' +
        '    throw new TypeError("Export " + __exportName + " is not a function on brick module");\\n' +
        '  }\\n' +
        '  return __fn(__input, __binding);\\n' +
        '})()';

    let timer = null;
    let inBrickExecution = false;
    try {
        const initFn = new vm.Script(${JSON.stringify(INNER_REALM_SETUP_SCRIPT)}, {
            filename: 'brick.realm-init.cjs',
        }).runInContext(ctx, { timeout: vmTimeoutMs });
        const realmHooks = initFn(createHostBridge(null));
        realmHooks.prepareExecution(
            JSON.stringify(exportName),
            Boolean(req.hasUndefinedInput),
            JSON.stringify(req.hasUndefinedInput ? null : req.input),
            JSON.stringify(req.bindingData ?? {})
        );

        const script = new vm.Script(runnerSource, { filename: 'brick.sandbox.cjs' });
        inBrickExecution = true;
        const rawOut = script.runInContext(ctx, { timeout: vmTimeoutMs });

        if (rawOut !== null && (typeof rawOut === 'object' || typeof rawOut === 'function') && typeof rawOut.then === 'function') {
            const timeoutPromise = new Promise((_, reject) => {
                timer = realSetTimeout(() => {
                    const err = new Error('Async brick execution timed out after ' + vmTimeoutMs + 'ms');
                    err.code = 'ERR_SCRIPT_EXECUTION_TIMEOUT';
                    reject(err);
                }, vmTimeoutMs);
            });
            const awaited = await Promise.race([rawOut, timeoutPromise]);
            inBrickExecution = false;
            if (timer) realClearTimeout(timer);
            writeResultAndExit({
                ok: true,
                hasUndefined: awaited === undefined,
                output: awaited === undefined ? null : awaited,
            });
            return;
        }

        inBrickExecution = false;
        writeResultAndExit({
            ok: true,
            hasUndefined: rawOut === undefined,
            output: rawOut === undefined ? null : rawOut,
        });
    } catch (err) {
        if (timer) realClearTimeout(timer);
        const msg = err && err.message ? String(err.message) : String(err);
        const code = err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /Script execution timed out/i.test(msg)
            ? 'SANDBOX_TIMEOUT'
            : 'SANDBOX_EXECUTION_ERROR';
        const failureKind = code === 'SANDBOX_TIMEOUT' ? 'timeout' : (inBrickExecution ? 'brick_throw' : 'runner');
        writeResultAndExit({ ok: false, code, failureKind, message: msg });
    }
});
`;

/**
 * Bootstrap script executed inside the hermetic `node --permission --disallow-code-generation-from-strings`
 * child process when capability-port functions are injected (`subprocess-port-bridge`, `SEC-01`).
 * Uses fd 3 (`writeSync`) + fd 4 (`readSync`) for synchronous port handshake and IPC (`process.on('message')`)
 * for non-blocking async Promise resolution.
 */
const PORT_BRIDGE_BOOTSTRAP_CODE = `
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const realStdoutWrite = process.stdout.write.bind(process.stdout);
const realExit = process.exit.bind(process);
${CHILD_HOST_BRIDGE_HELPERS}

try { delete globalThis.fetch; } catch {}
try { delete globalThis.WebSocket; } catch {}

let finished = false;
function writeResultAndExit(payload) {
    if (finished) return;
    finished = true;
    try {
        if (typeof process.disconnect === 'function' && process.connected) {
            process.disconnect();
        }
    } catch {}
    let serialized;
    try {
        serialized = JSON.stringify(payload);
    } catch (err) {
        serialized = JSON.stringify({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'serialization',
            message: 'Brick output is not JSON-serializable: ' + (err && err.message ? err.message : String(err))
        });
    }
    realStdoutWrite(serialized + '\\n', () => realExit(0));
}

const maxStreamBytes = ${MAX_CHILD_STREAM_BYTES};
const maxPortCalls = ${MAX_PORT_RPC_CALLS};
let portCallSeq = 0;
let fd4Carry = '';
const syncReadBuf = Buffer.alloc(16384);

function readSyncRpcLine() {
    while (true) {
        const nlIdx = fd4Carry.indexOf('\\n');
        if (nlIdx !== -1) {
            const line = fd4Carry.slice(0, nlIdx);
            fd4Carry = fd4Carry.slice(nlIdx + 1);
            return line;
        }
        const bytesRead = fs.readSync(4, syncReadBuf, 0, syncReadBuf.length, null);
        if (bytesRead <= 0) {
            throw new Error('Capability port channel closed unexpectedly');
        }
        fd4Carry += syncReadBuf.subarray(0, bytesRead).toString('utf8');
        if (Buffer.byteLength(fd4Carry, 'utf8') > maxStreamBytes) {
            throw new Error('Capability port response exceeded stream limit');
        }
    }
}

function invokeParentPort(portId, payloadJson) {
    portCallSeq += 1;
    if (portCallSeq > maxPortCalls) {
        return JSON.stringify({
            kind: 'throw',
            message: 'Exceeded maximum capability-port calls (' + maxPortCalls + ')'
        });
    }
    const parsedPayload = JSON.parse(payloadJson);
    const reqLine = JSON.stringify({
        callId: portCallSeq,
        portId,
        args: parsedPayload.args,
        undefIndices: parsedPayload.undefIndices
    }) + '\\n';
    const reqBuf = Buffer.from(reqLine, 'utf8');
    let offset = 0;
    while (offset < reqBuf.length) {
        offset += fs.writeSync(3, reqBuf, offset, reqBuf.length - offset, null);
    }
    return readSyncRpcLine();
}

let chunks = [];
let totalBytes = 0;
const maxBytes = ${MAX_STDIN_PAYLOAD_BYTES};

process.stdin.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
        writeResultAndExit({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'transport',
            message: 'Sandbox stdin payload exceeded limit'
        });
        return;
    }
    chunks.push(chunk);
});

process.stdin.on('end', async () => {
    let req;
    try {
        req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        chunks = null;
    } catch {
        writeResultAndExit({
            ok: false,
            code: 'SANDBOX_EXECUTION_ERROR',
            failureKind: 'serialization',
            message: 'Malformed sandbox request payload'
        });
        return;
    }

    const vmTimeoutMs = Math.max(5, Number(req.vmTimeoutMs) || ${DEFAULT_SANDBOX_TIMEOUT_MS});
    const exportName = String(req.exportName || 'default');
    const cjsCode = String(req.cjsCode || '');

    const ctx = vm.createContext(Object.create(null), {
        codeGeneration: { strings: false, wasm: false },
    });

    const runnerSource =
        '(function () {\\n' +
        '  const module = { exports: {} };\\n' +
        '  const exports = module.exports;\\n' +
        cjsCode + '\\n;\\n' +
        '  const __modOut = module.exports;\\n' +
        '  let __fn = undefined;\\n' +
        '  if (__exportName === "default") {\\n' +
        '    if (typeof __modOut === "function") { __fn = __modOut; }\\n' +
        '    else if (__modOut && (typeof __modOut === "object" || typeof __modOut === "function") && typeof __modOut.default === "function") { __fn = __modOut.default; }\\n' +
        '  } else if (__modOut && (typeof __modOut === "object" || typeof __modOut === "function") && typeof __modOut[__exportName] === "function") {\\n' +
        '    __fn = __modOut[__exportName];\\n' +
        '  }\\n' +
        '  if (typeof __fn !== "function") {\\n' +
        '    throw new TypeError("Export " + __exportName + " is not a function on brick module");\\n' +
        '  }\\n' +
        '  return __fn(__input, __binding);\\n' +
        '})()';

    let timer = null;
    let onIpcMessage = null;
    let inBrickExecution = false;
    try {
        const initFn = new vm.Script(${JSON.stringify(INNER_REALM_SETUP_SCRIPT)}, {
            filename: 'brick.realm-init.cjs',
        }).runInContext(ctx, { timeout: vmTimeoutMs });
        const realmHooks = initFn(createHostBridge(invokeParentPort));
        realmHooks.prepareExecution(
            JSON.stringify(exportName),
            Boolean(req.hasUndefinedInput),
            JSON.stringify(req.hasUndefinedInput ? null : req.input),
            JSON.stringify(req.bindingTree ?? {})
        );

        onIpcMessage = (msg) => {
            if (!msg || typeof msg !== 'object' || msg.type !== 'async_settle') return;
            try {
                realmHooks.settleAsyncCall(
                    msg.callId,
                    Boolean(msg.ok),
                    Boolean(msg.hasUndefined),
                    String(msg.valueJson ?? 'null'),
                    String(msg.message ?? '')
                );
            } catch {}
        };
        process.on('message', onIpcMessage);

        const script = new vm.Script(runnerSource, { filename: 'brick.port-bridge.cjs' });
        inBrickExecution = true;
        const rawOut = script.runInContext(ctx, { timeout: vmTimeoutMs });

        if (rawOut !== null && (typeof rawOut === 'object' || typeof rawOut === 'function') && typeof rawOut.then === 'function') {
            const timeoutPromise = new Promise((_, reject) => {
                timer = realSetTimeout(() => {
                    const err = new Error('Async brick execution timed out after ' + vmTimeoutMs + 'ms');
                    err.code = 'ERR_SCRIPT_EXECUTION_TIMEOUT';
                    reject(err);
                }, vmTimeoutMs);
            });
            const awaited = await Promise.race([rawOut, timeoutPromise]);
            inBrickExecution = false;
            if (timer) realClearTimeout(timer);
            if (onIpcMessage) process.off('message', onIpcMessage);
            writeResultAndExit({
                ok: true,
                hasUndefined: awaited === undefined,
                output: awaited === undefined ? null : awaited,
            });
            return;
        }

        inBrickExecution = false;
        if (onIpcMessage) process.off('message', onIpcMessage);
        writeResultAndExit({
            ok: true,
            hasUndefined: rawOut === undefined,
            output: rawOut === undefined ? null : rawOut,
        });
    } catch (err) {
        if (timer) realClearTimeout(timer);
        if (onIpcMessage) process.off('message', onIpcMessage);
        const msg = err && err.message ? String(err.message) : String(err);
        const code = err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /Script execution timed out/i.test(msg)
            ? 'SANDBOX_TIMEOUT'
            : 'SANDBOX_EXECUTION_ERROR';
        const failureKind = code === 'SANDBOX_TIMEOUT' ? 'timeout' : (inBrickExecution ? 'brick_throw' : 'runner');
        writeResultAndExit({ ok: false, code, failureKind, message: msg });
    }
});
`;

function isIdentStart(code) {
    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95 ||
        code === 36 ||
        code >= 128
    );
}

function isIdentPart(code) {
    return isIdentStart(code) || (code >= 48 && code <= 57);
}

function consumeTemplateBody(source, startIdx, out, templateBraceStack, currentBraceDepth) {
    const len = source.length;
    let i = startIdx;
    while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
            out.push(c, source[i + 1]);
            i += 2;
            continue;
        }
        if (c === '`') {
            out.push(c);
            i += 1;
            return i;
        }
        if (c === '$' && source[i + 1] === '{') {
            out.push('$', '{');
            templateBraceStack.push(currentBraceDepth);
            return i + 2;
        }
        out.push(c);
        i += 1;
    }
    return i;
}

/**
 * Remove TypeScript `import type ...` and `export type ...` declarations prior to ambient import checks.
 *
 * @param {string} commentStrippedSource
 * @returns {string}
 */
function stripTypeOnlyDeclarationsForScan(commentStrippedSource) {
    if (typeof nodeModule.stripTypeScriptTypes === 'function') {
        try {
            return nodeModule.stripTypeScriptTypes(commentStrippedSource, { mode: 'strip' });
        } catch {
            // Fall back to explicit semicolon-bounded regex stripping if source contains syntax errors
        }
    }
    return commentStrippedSource
        .replace(
            /\bimport\s+type\s+(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^;]*?\}|[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*(['"`])(?:\\.|(?!\1)[\s\S])*?\1\s*;?/g,
            ' '
        )
        .replace(
            /\bexport\s+type\s+\{[^;]*?\}(?:\s+from\s*(['"`])(?:\\.|(?!\1)[\s\S])*?\1)?\s*;?/g,
            ' '
        )
        .replace(/\bexport\s+type\s+[A-Za-z_$][A-Za-z0-9_$]*[^;]*;/g, ' ');
}

function normalizeSpecifierModuleName(specifier) {
    const trimmed = String(specifier || '').trim();
    if (trimmed.startsWith('node:')) {
        return trimmed.slice(5);
    }
    return trimmed;
}

function isPureRelativeSpecifier(specifier) {
    const trimmed = String(specifier || '').trim();
    if (!(trimmed.startsWith('./') || trimmed.startsWith('../'))) {
        return false;
    }
    const bare = normalizeSpecifierModuleName(trimmed);
    const rootMod = bare.split('/')[0];
    return !BANNED_HOST_MODULES.has(bare) && !BANNED_HOST_MODULES.has(rootMod);
}

/**
 * Collect runtime `import` and `require` findings after comments and TypeScript `import type`
 * declarations have been stripped. Decodes `\xHH` / `\uHHHH` / `\u{...}` escapes (`SEC-08`).
 *
 * @param {string} runtimeCode
 * @param {boolean} allowPureRelativeImports
 * @returns {Array<{ ruleId: string, message: string }>}
 */
function scanAmbientImports(runtimeCode, allowPureRelativeImports) {
    const findings = [];
    const seenMessages = new Set();

    const pushFinding = (message) => {
        if (seenMessages.has(message)) return;
        seenMessages.add(message);
        findings.push({ ruleId: 'AMBIENT_IMPORT_FORBIDDEN', message });
    };

    const checkSpecifier = (rawSpecifier, quoteChar, syntaxKind) => {
        if (quoteChar === '`' && String(rawSpecifier || '').includes('${')) {
            pushFinding(`Computed template ${syntaxKind} expression is forbidden in sealed bricks`);
            return;
        }
        const { decoded, hasInvalidEscape } = decodeJsStringSpecifier(String(rawSpecifier ?? ''));
        if (hasInvalidEscape) {
            pushFinding(`Invalid backslash escape in ${syntaxKind} specifier is forbidden in sealed bricks`);
            return;
        }
        const clean = decoded.trim();
        const bare = normalizeSpecifierModuleName(clean);
        const rootMod = bare.split('/')[0];
        if (
            clean.startsWith('node:') ||
            clean.startsWith('bun:') ||
            clean.startsWith('deno:') ||
            BANNED_HOST_MODULES.has(bare) ||
            BANNED_HOST_MODULES.has(rootMod)
        ) {
            pushFinding(`Forbidden host capability ${syntaxKind} of "${clean}"; inject ports via binding instead`);
            return;
        }
        if (!allowPureRelativeImports || !isPureRelativeSpecifier(clean)) {
            pushFinding(`External runtime ${syntaxKind} of "${clean}" is forbidden in sealed bricks`);
        }
    };

    // Static `import ... from '...'`
    const staticFromRe = /\bimport\s+(?!type\b)[^;'"`]*?\bfrom\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    let m;
    while ((m = staticFromRe.exec(runtimeCode)) !== null) {
        checkSpecifier(m[2], m[1], 'import');
    }

    // Bare side-effect `import '...'`
    const sideEffectImportRe = /\bimport\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((m = sideEffectImportRe.exec(runtimeCode)) !== null) {
        checkSpecifier(m[2], m[1], 'import');
    }

    // Re-exports `export ... from '...'`
    const reExportRe =
        /\bexport\s+(?!type\b)(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^;]*?\})\s*from\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((m = reExportRe.exec(runtimeCode)) !== null) {
        checkSpecifier(m[2], m[1], 're-export');
    }

    // Dynamic `import(...)`
    const dynamicImportRe =
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\bimport\s*\(\s*(?:(['"`])((?:\\.|(?!\1)[\s\S])*?)\1\s*(?=[,)]))?/g;
    while ((m = dynamicImportRe.exec(runtimeCode)) !== null) {
        if (m[2] !== undefined) {
            checkSpecifier(m[2], m[1], 'dynamic import()');
        } else {
            pushFinding('Computed dynamic import() expression is forbidden in sealed bricks');
        }
    }

    // CommonJS `require(...)` and `createRequire(...)`
    const requireCallRe =
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\brequire\s*\(\s*(?:(['"`])((?:\\.|(?!\1)[\s\S])*?)\1\s*(?=[,)]))?/g;
    while ((m = requireCallRe.exec(runtimeCode)) !== null) {
        if (m[2] !== undefined) {
            checkSpecifier(m[2], m[1], 'require()');
        } else {
            pushFinding('Dynamic require() call is forbidden in sealed bricks');
        }
    }

    const codeOnly = maskStringAndTemplateBodies(runtimeCode);
    if (/(?<!(?:\.\s*|\?\.\s*|function\s+))\bcreateRequire\s*\(/.test(codeOnly)) {
        pushFinding('createRequire() is forbidden in sealed bricks');
    }

    return findings;
}

/**
 * Scan brick source code for zero-ambient-I/O safety and Zero-Leak compliance (`INV-LEGO-35`, `INV-LEGO-26`).
 *
 * @param {string} source - Candidate JS/TS brick source text
 * @param {{ maxBytes?: number, allowPureRelativeImports?: boolean }} [options={}]
 * @returns {{ ok: boolean, tool: string, summary: string, data?: { clean: true, findings: [], byteLength: number }, error?: { code: string, message: string, details: { clean: false, findings: Array<{ ruleId: string, message: string }> } } }}
 */
export function scanBrickSourceSafety(source, options = {}) {
    const tool = 'brick-exchange.safety';
    const opts = options && typeof options === 'object' ? options : {};
    const maxBytes =
        Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
            ? Math.trunc(Number(opts.maxBytes))
            : MAX_BRICK_SOURCE_BYTES;
    const allowPureRelativeImports = opts.allowPureRelativeImports === true;

    if (typeof source !== 'string' || source.trim().length === 0) {
        const findings = [
            {
                ruleId: 'INVALID_BRICK_SOURCE',
                message: 'Brick source must be a non-empty UTF-8 string',
            },
        ];
        return errorEnvelope(
            'BRICK_SAFETY_FAILED',
            findings[0].message,
            { clean: false, findings },
            tool
        );
    }

    const byteLength = Buffer.byteLength(source, 'utf8');
    if (byteLength > maxBytes) {
        const findings = [
            {
                ruleId: 'SOURCE_TOO_LARGE',
                message: `Brick source (${byteLength} bytes) exceeds maximum size (${maxBytes} bytes)`,
            },
        ];
        return errorEnvelope(
            'BRICK_SAFETY_FAILED',
            findings[0].message,
            { clean: false, findings },
            tool
        );
    }

    const findings = [];
    const pushFinding = (ruleId, message) => {
        if (!findings.some((f) => f.ruleId === ruleId && f.message === message)) {
            findings.push({ ruleId, message });
        }
    };

    const commentStripped = stripJsCommentsPreservingLiterals(source);
    const runtimeCode = stripTypeOnlyDeclarationsForScan(commentStripped);
    const codeOnly = maskStringAndTemplateBodies(runtimeCode);

    for (const impFinding of scanAmbientImports(runtimeCode, allowPureRelativeImports)) {
        pushFinding(impFinding.ruleId, impFinding.message);
    }

    // Inspect decoded string-literal bracket indexing (`['constructor']`, `['\x63onstructor']`, `['process']`, `['fetch']`, etc.)
    const bracketLiteralRe = /\[\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1\s*\]/g;
    let bMatch;
    while ((bMatch = bracketLiteralRe.exec(runtimeCode)) !== null) {
        if (bMatch[1] === '`' && bMatch[2].includes('${')) continue;
        const { decoded } = decodeJsStringSpecifier(bMatch[2]);
        const key = decoded.trim();
        if (key === 'constructor' || key === '__proto__' || key === 'prototype') {
            pushFinding(
                'DYNAMIC_CODE_FORBIDDEN',
                `Bracket prototype/constructor access (["${key}"]) is forbidden inside sealed bricks`
            );
        } else if (
            key === 'process' ||
            key === 'Deno' ||
            key === 'Bun' ||
            key === 'mainModule' ||
            key === 'dlopen'
        ) {
            pushFinding(
                'AMBIENT_PROCESS_FORBIDDEN',
                `Direct host process/runtime access (["${key}"]) is forbidden; inject configuration via binding`
            );
        } else if (key === 'fetch' || key === 'WebSocket' || key === 'XMLHttpRequest') {
            pushFinding(
                'AMBIENT_NETWORK_FORBIDDEN',
                `Ambient network I/O (["${key}"]) is forbidden; inject network capability ports via binding`
            );
        } else if (key === 'eval' || key === 'Function') {
            pushFinding(
                'DYNAMIC_CODE_FORBIDDEN',
                `Dynamic code evaluation (["${key}"]) is forbidden inside sealed bricks`
            );
        }
    }

    // Direct `process`, `Deno`, and `Bun` host escape vectors (bare, destructured, or member `.process`)
    if (
        /(?<!(?:function\s+|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+))\bprocess\b(?!\s*:)/.test(
            codeOnly
        ) ||
        /(?:\.\s*|\?\.\s*)process\b/.test(codeOnly) ||
        /\b(?:const|let|var)\s*\{[^}]*\bprocess\b[^}]*\}\s*=/.test(codeOnly) ||
        /(?<!(?:function\s+|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+))\b(?:Deno|Bun)\b(?!\s*:)/.test(
            codeOnly
        ) ||
        /(?:\.\s*|\?\.\s*)(?:Deno|Bun)\b/.test(codeOnly) ||
        /\b(?:const|let|var)\s*\{[^}]*\b(?:Deno|Bun)\b[^}]*\}\s*=/.test(codeOnly)
    ) {
        pushFinding(
            'AMBIENT_PROCESS_FORBIDDEN',
            'Direct host runtime access (process, Deno, Bun) is forbidden; inject configuration via binding'
        );
    }

    // Ambient network globals (`globalThis.fetch`, bare `fetch(`, `XMLHttpRequest`, `WebSocket`)
    if (
        /\b(?:globalThis|global|window|self)\s*(?:\?\.)?\s*\.\s*fetch\b/.test(codeOnly) ||
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\bfetch\s*\(/.test(codeOnly) ||
        /\bXMLHttpRequest\b/.test(codeOnly) ||
        /\b(?:globalThis|global|window|self)\s*(?:\?\.)?\s*\.\s*WebSocket\b/.test(codeOnly) ||
        /(?<!(?:\.\s*|\?\.\s*|function\s+|class\s+))\bWebSocket\b/.test(codeOnly)
    ) {
        pushFinding(
            'AMBIENT_NETWORK_FORBIDDEN',
            'Ambient network I/O (fetch, XMLHttpRequest, WebSocket) is forbidden; inject network capability ports via binding'
        );
    }

    // Dynamic code generation (`eval(`, `new Function(`, `Function(`, 1-hop `.constructor`, destructured `{ constructor }`, global bracket indexing)
    if (
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\beval\s*\(/.test(codeOnly) ||
        /\b(?:globalThis|global|window|self)\s*(?:\?\.)?\s*\.\s*eval\b/.test(codeOnly) ||
        /\(\s*0\s*,\s*eval\s*\)/.test(codeOnly) ||
        /\bnew\s+Function\s*\(/.test(codeOnly) ||
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\bFunction\s*\(/.test(codeOnly) ||
        /(?:\.\s*|\?\.\s*)constructor\b/.test(codeOnly) ||
        /(?:\.\s*|\?\.\s*)__proto__\b/.test(codeOnly) ||
        /\{[^};=]*\bconstructor\b[^};=]*\}\s*=/.test(codeOnly) ||
        /\b(?:globalThis|global|window|self|TextEncoder|TextDecoder|URL|URLSearchParams|Function|Object|Reflect)\s*(?:\?\.)?\s*\[/.test(
            codeOnly
        ) ||
        /\bReflect\s*\.\s*(?:get|getOwnPropertyDescriptor|getPrototypeOf)\s*\(/.test(codeOnly) ||
        /\bObject\s*\.\s*(?:getPrototypeOf|getOwnPropertyDescriptor)\s*\(/.test(codeOnly)
    ) {
        pushFinding(
            'DYNAMIC_CODE_FORBIDDEN',
            'Dynamic code evaluation or constructor/prototype escape (eval, Function, .constructor, globalThis[...]) is forbidden inside sealed bricks'
        );
    }

    // Zero-Leak check on full raw `source` (including comments and string literals)
    const scrubbed = scrubSensitiveText(source, {
        redactEmails: false,
        redactPaths: true,
        redactPrivateNetwork: true,
    });
    if (scrubbed !== source) {
        if (
            scrubbed.includes(DEFAULT_SCRUB_MARKERS.secret) ||
            scrubbed.includes(DEFAULT_SCRUB_MARKERS.token) ||
            scrubbed.includes(DEFAULT_SCRUB_MARKERS.credentials)
        ) {
            pushFinding(
                'ZERO_LEAK_VIOLATION',
                'Source contains embedded secret key, token, or credential material'
            );
        }
        if (scrubbed.includes(DEFAULT_SCRUB_MARKERS.localPath)) {
            pushFinding(
                'ZERO_LEAK_VIOLATION',
                'Source contains hardcoded host user or mount filesystem path'
            );
        }
        if (
            scrubbed.includes(DEFAULT_SCRUB_MARKERS.privateUrl) ||
            scrubbed.includes(DEFAULT_SCRUB_MARKERS.privateHost)
        ) {
            pushFinding(
                'ZERO_LEAK_VIOLATION',
                'Source contains hardcoded private, loopback, or internal network host/IP'
            );
        }
        if (!findings.some((f) => f.ruleId === 'ZERO_LEAK_VIOLATION')) {
            pushFinding('ZERO_LEAK_VIOLATION', 'Source failed Zero-Leak sensitive text scan');
        }
    }

    if (SECRET_PREFIX_LEAK_RE.test(source)) {
        pushFinding(
            'ZERO_LEAK_VIOLATION',
            'Source contains secret API key prefix or private key header'
        );
    }
    if (LOCAL_FS_DIR_LEAK_RE.test(source)) {
        pushFinding(
            'ZERO_LEAK_VIOLATION',
            'Source contains hardcoded host user or mount filesystem path'
        );
    }
    if (PRIVATE_IPV4_LEAK_RE.test(source)) {
        pushFinding(
            'ZERO_LEAK_VIOLATION',
            'Source contains hardcoded RFC1918 or CGNAT private IPv4 literal'
        );
    }

    if (findings.length > 0) {
        return errorEnvelope(
            'BRICK_SAFETY_FAILED',
            `Brick source failed safety scan (${findings.length} finding(s)): ${findings[0].message}`,
            { clean: false, findings },
            tool
        );
    }

    return okEnvelope(
        tool,
        'Brick source passed zero-ambient-I/O and zero-leak safety scan',
        { clean: true, findings: [], byteLength }
    );
}

/**
 * Advance past whitespace and JS comments starting at `startIdx`.
 *
 * @param {string} code
 * @param {number} startIdx
 * @returns {number}
 */
function skipWhitespaceAndComments(code, startIdx) {
    const len = code.length;
    let i = startIdx;
    while (i < len) {
        const ch = code[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
            i += 1;
            continue;
        }
        if (ch === '/' && code[i + 1] === '/') {
            i += 2;
            while (i < len && code[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && code[i + 1] === '*') {
            i += 2;
            while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
            i = Math.min(len, i + 2);
            continue;
        }
        break;
    }
    return i;
}

function readIdentifierAt(code, idx) {
    if (idx >= code.length || !isIdentStart(code.charCodeAt(idx))) {
        return null;
    }
    let end = idx + 1;
    while (end < code.length && isIdentPart(code.charCodeAt(end))) {
        end += 1;
    }
    return { name: code.slice(idx, end), end };
}

/**
 * Extract bound variable names from a `const` / `let` / `var` declaration list starting right after
 * the declaration keyword (`const`, `let`, `var`).
 *
 * @param {string} code
 * @param {number} startIdx
 * @returns {string[]}
 */
function extractDeclaredBindingNames(code, startIdx) {
    const names = [];
    const len = code.length;
    let i = skipWhitespaceAndComments(code, startIdx);

    const skipBalancedOrLiteral = (idx) => {
        const ch = code[idx];
        if (ch === "'" || ch === '"') {
            let p = idx + 1;
            while (p < len) {
                if (code[p] === '\\') {
                    p += 2;
                    continue;
                }
                if (code[p] === ch) return p + 1;
                p += 1;
            }
            return len;
        }
        if (ch === '`') {
            let p = idx + 1;
            let depth = 0;
            while (p < len) {
                if (code[p] === '\\') {
                    p += 2;
                    continue;
                }
                if (code[p] === '`' && depth === 0) return p + 1;
                if (code[p] === '$' && code[p + 1] === '{') {
                    depth += 1;
                    p += 2;
                    continue;
                }
                if (code[p] === '{' && depth > 0) depth += 1;
                else if (code[p] === '}' && depth > 0) depth -= 1;
                p += 1;
            }
            return len;
        }
        return idx + 1;
    };

    const collectPatternIds = (fromIdx) => {
        let p = skipWhitespaceAndComments(code, fromIdx);
        if (p >= len) return p;
        if (code[p] === '{') {
            p += 1;
            while (p < len) {
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === '}') return p + 1;
                if (code.slice(p, p + 3) === '...') {
                    p = collectPatternIds(p + 3);
                    continue;
                }
                const keyIdent = readIdentifierAt(code, p);
                if (!keyIdent) {
                    p = skipBalancedOrLiteral(p);
                    continue;
                }
                p = skipWhitespaceAndComments(code, keyIdent.end);
                if (code[p] === ':') {
                    p = collectPatternIds(p + 1);
                } else {
                    names.push(keyIdent.name);
                }
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === '=') {
                    p = skipInitializerExpression(p + 1, true);
                }
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === ',') p += 1;
            }
            return p;
        }
        if (code[p] === '[') {
            p += 1;
            while (p < len) {
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === ']') return p + 1;
                if (code[p] === ',') {
                    p += 1;
                    continue;
                }
                if (code.slice(p, p + 3) === '...') {
                    p = collectPatternIds(p + 3);
                    continue;
                }
                p = collectPatternIds(p);
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === '=') {
                    p = skipInitializerExpression(p + 1, true);
                }
                p = skipWhitespaceAndComments(code, p);
                if (code[p] === ',') p += 1;
            }
            return p;
        }
        const id = readIdentifierAt(code, p);
        if (id) {
            names.push(id.name);
            return id.end;
        }
        return p;
    };

    const skipInitializerExpression = (fromIdx, insidePattern) => {
        let p = fromIdx;
        let depth = 0;
        while (p < len) {
            p = skipWhitespaceAndComments(code, p);
            if (p >= len) break;
            const ch = code[p];
            if (ch === "'" || ch === '"' || ch === '`') {
                p = skipBalancedOrLiteral(p);
                continue;
            }
            if (ch === '(' || ch === '{' || ch === '[') {
                depth += 1;
                p += 1;
                continue;
            }
            if (ch === ')' || ch === '}' || ch === ']') {
                if (depth === 0) return p;
                depth -= 1;
                p += 1;
                continue;
            }
            if (depth === 0 && (ch === ',' || (!insidePattern && ch === ';'))) {
                return p;
            }
            if (depth === 0 && !insidePattern && ch === '\n') {
                const nextTok = skipWhitespaceAndComments(code, p + 1);
                const nextWord = readIdentifierAt(code, nextTok);
                if (
                    nextWord &&
                    (nextWord.name === 'export' ||
                        nextWord.name === 'const' ||
                        nextWord.name === 'let' ||
                        nextWord.name === 'var' ||
                        nextWord.name === 'function' ||
                        nextWord.name === 'async' ||
                        nextWord.name === 'class' ||
                        nextWord.name === 'return')
                ) {
                    return p;
                }
            }
            p += 1;
        }
        return p;
    };

    while (i < len) {
        i = collectPatternIds(i);
        i = skipWhitespaceAndComments(code, i);
        if (code[i] === '=') {
            i = skipInitializerExpression(i + 1, false);
        }
        i = skipWhitespaceAndComments(code, i);
        if (code[i] === ',') {
            i += 1;
            i = skipWhitespaceAndComments(code, i);
            continue;
        }
        break;
    }

    return names;
}

/**
 * Strip TypeScript types (`node:module` `stripTypeScriptTypes`) and convert ESM `export` declarations
 * into CommonJS `module.exports` / `exports` assignments so brick code runs inside a hermetic `vm.Script`.
 *
 * @param {string} source - JS or TS brick source text
 * @returns {string} CommonJS source code
 */
export function transpileBrickSourceToCjs(source) {
    let code = String(source ?? '');
    if (typeof nodeModule.stripTypeScriptTypes === 'function') {
        code = nodeModule.stripTypeScriptTypes(code, { mode: 'strip' });
    }

    const len = code.length;
    const edits = [];
    const exportedBindings = [];

    let i = 0;
    let canStartRegex = true;
    let prevWasDot = false;
    let pendingControlParen = false;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    const parenStack = [];
    const templateBraceStack = [];

    while (i < len) {
        const ch = code[i];
        const next = i + 1 < len ? code[i + 1] : '';

        if (ch === '/' && next === '/') {
            i += 2;
            while (i < len && code[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
            i = Math.min(len, i + 2);
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
            i += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            const q = ch;
            i += 1;
            while (i < len) {
                if (code[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (code[i] === q) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            canStartRegex = false;
            prevWasDot = false;
            pendingControlParen = false;
            continue;
        }
        if (ch === '`') {
            const dummy = [];
            const beforeLen = templateBraceStack.length;
            i = consumeTemplateBody(code, i + 1, dummy, templateBraceStack, braceDepth);
            canStartRegex = templateBraceStack.length > beforeLen;
            prevWasDot = false;
            pendingControlParen = false;
            continue;
        }
        if (ch === '}' && templateBraceStack.length > 0 && braceDepth === templateBraceStack[templateBraceStack.length - 1]) {
            templateBraceStack.pop();
            const dummy = [];
            const beforeLen = templateBraceStack.length;
            i = consumeTemplateBody(code, i + 1, dummy, templateBraceStack, braceDepth);
            canStartRegex = templateBraceStack.length > beforeLen;
            prevWasDot = false;
            pendingControlParen = false;
            continue;
        }
        if (ch === '/' && canStartRegex && next !== '/' && next !== '*') {
            i += 1;
            let inCharClass = false;
            while (i < len) {
                const c = code[i];
                i += 1;
                if (c === '\\') {
                    i += 1;
                    continue;
                }
                if (c === '[') inCharClass = true;
                else if (c === ']') inCharClass = false;
                else if (c === '/' && !inCharClass) {
                    while (i < len && isIdentPart(code.charCodeAt(i))) i += 1;
                    break;
                } else if (c === '\n' || c === '\r') {
                    break;
                }
            }
            canStartRegex = false;
            prevWasDot = false;
            pendingControlParen = false;
            continue;
        }

        if (isIdentStart(ch.charCodeAt(0))) {
            const start = i;
            while (i < len && isIdentPart(code.charCodeAt(i))) i += 1;
            const word = code.slice(start, i);
            const isMember = prevWasDot;
            prevWasDot = false;

            // Transform top-level `export` statements
            if (
                word === 'export' &&
                !isMember &&
                braceDepth === 0 &&
                parenDepth === 0 &&
                bracketDepth === 0 &&
                templateBraceStack.length === 0
            ) {
                const afterExport = skipWhitespaceAndComments(code, i);
                if (code[afterExport] === '{') {
                    let closeBrace = afterExport + 1;
                    while (closeBrace < len && code[closeBrace] !== '}') closeBrace += 1;
                    if (closeBrace < len) {
                        const rawSpecifiers = stripJsCommentsPreservingLiterals(
                            code.slice(afterExport + 1, closeBrace)
                        );
                        for (const rawPart of rawSpecifiers.split(',')) {
                            const part = rawPart.trim();
                            if (!part || part.startsWith('type ')) continue;
                            const specMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*|default))?$/.exec(part);
                            if (specMatch) {
                                exportedBindings.push({
                                    local: specMatch[1],
                                    exported: specMatch[2] || specMatch[1],
                                });
                            }
                        }
                        let stmtEnd = skipWhitespaceAndComments(code, closeBrace + 1);
                        if (code[stmtEnd] === ';') stmtEnd += 1;
                        edits.push({ start, end: stmtEnd, replacement: '' });
                        i = stmtEnd;
                        canStartRegex = true;
                        pendingControlParen = false;
                        continue;
                    }
                } else {
                    const kw = readIdentifierAt(code, afterExport);
                    if (kw?.name === 'default') {
                        const afterDefault = skipWhitespaceAndComments(code, kw.end);
                        const nextId = readIdentifierAt(code, afterDefault);
                        let namedDecl = null;

                        if (nextId?.name === 'async') {
                            const afterAsync = skipWhitespaceAndComments(code, nextId.end);
                            const fnKw = readIdentifierAt(code, afterAsync);
                            if (fnKw?.name === 'function') {
                                let afterFn = skipWhitespaceAndComments(code, fnKw.end);
                                if (code[afterFn] === '*') afterFn = skipWhitespaceAndComments(code, afterFn + 1);
                                const fnName = readIdentifierAt(code, afterFn);
                                if (fnName) namedDecl = fnName.name;
                            }
                        } else if (nextId?.name === 'function') {
                            let afterFn = skipWhitespaceAndComments(code, nextId.end);
                            if (code[afterFn] === '*') afterFn = skipWhitespaceAndComments(code, afterFn + 1);
                            const fnName = readIdentifierAt(code, afterFn);
                            if (fnName) namedDecl = fnName.name;
                        } else if (nextId?.name === 'class') {
                            const afterClass = skipWhitespaceAndComments(code, nextId.end);
                            const clsName = readIdentifierAt(code, afterClass);
                            if (clsName && clsName.name !== 'extends') namedDecl = clsName.name;
                        }

                        if (namedDecl) {
                            edits.push({ start, end: afterDefault, replacement: '' });
                            exportedBindings.push({ local: namedDecl, exported: 'default' });
                        } else {
                            edits.push({
                                start,
                                end: kw.end,
                                replacement: '__brickCjsTarget.default =',
                            });
                        }
                        i = kw.end;
                        canStartRegex = true;
                        pendingControlParen = false;
                        continue;
                    }

                    if (kw?.name === 'async') {
                        const afterAsync = skipWhitespaceAndComments(code, kw.end);
                        const fnKw = readIdentifierAt(code, afterAsync);
                        if (fnKw?.name === 'function') {
                            let afterFn = skipWhitespaceAndComments(code, fnKw.end);
                            if (code[afterFn] === '*') afterFn = skipWhitespaceAndComments(code, afterFn + 1);
                            const fnName = readIdentifierAt(code, afterFn);
                            if (fnName) {
                                edits.push({ start, end: afterExport, replacement: '' });
                                exportedBindings.push({ local: fnName.name, exported: fnName.name });
                            }
                        }
                    } else if (kw?.name === 'function') {
                        let afterFn = skipWhitespaceAndComments(code, kw.end);
                        if (code[afterFn] === '*') afterFn = skipWhitespaceAndComments(code, afterFn + 1);
                        const fnName = readIdentifierAt(code, afterFn);
                        if (fnName) {
                            edits.push({ start, end: afterExport, replacement: '' });
                            exportedBindings.push({ local: fnName.name, exported: fnName.name });
                        }
                    } else if (kw?.name === 'class') {
                        const afterClass = skipWhitespaceAndComments(code, kw.end);
                        const clsName = readIdentifierAt(code, afterClass);
                        if (clsName) {
                            edits.push({ start, end: afterExport, replacement: '' });
                            exportedBindings.push({ local: clsName.name, exported: clsName.name });
                        }
                    } else if (kw?.name === 'const' || kw?.name === 'let' || kw?.name === 'var') {
                        const boundNames = extractDeclaredBindingNames(code, kw.end);
                        edits.push({ start, end: afterExport, replacement: '' });
                        for (const bName of boundNames) {
                            exportedBindings.push({ local: bName, exported: bName });
                        }
                    }
                }
            }

            if (isMember) {
                canStartRegex = false;
                pendingControlParen = false;
            } else {
                if (CONTROL_HEADER_KEYWORDS.has(word)) {
                    pendingControlParen = true;
                } else if (word === 'await' && pendingControlParen) {
                    pendingControlParen = true;
                } else {
                    pendingControlParen = false;
                }
                canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
            }
            continue;
        }

        if (ch >= '0' && ch <= '9') {
            while (i < len && (isIdentPart(code.charCodeAt(i)) || code[i] === '.')) i += 1;
            canStartRegex = false;
            prevWasDot = false;
            pendingControlParen = false;
            continue;
        }

        if (ch === '?' && next === '.' && !(code[i + 2] >= '0' && code[i + 2] <= '9')) {
            i += 2;
            canStartRegex = false;
            prevWasDot = true;
            pendingControlParen = false;
            continue;
        }

        if (ch === '.') {
            if (next === '.' && code[i + 2] === '.') {
                i += 3;
                canStartRegex = true;
                prevWasDot = false;
                pendingControlParen = false;
                continue;
            }
            if (next >= '0' && next <= '9') {
                i += 1;
                while (i < len && isIdentPart(code.charCodeAt(i))) i += 1;
                canStartRegex = false;
                prevWasDot = false;
                pendingControlParen = false;
                continue;
            }
            i += 1;
            canStartRegex = false;
            prevWasDot = true;
            pendingControlParen = false;
            continue;
        }

        prevWasDot = false;
        if (ch === '{') {
            braceDepth += 1;
            canStartRegex = true;
            pendingControlParen = false;
        } else if (ch === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
            canStartRegex = false;
            pendingControlParen = false;
        } else if (ch === '(') {
            parenDepth += 1;
            parenStack.push(pendingControlParen ? 'control-header' : 'expr');
            pendingControlParen = false;
            canStartRegex = true;
        } else if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            const pFrame = parenStack.length > 0 ? parenStack.pop() : 'expr';
            pendingControlParen = false;
            canStartRegex = pFrame === 'control-header';
        } else if (ch === '[') {
            bracketDepth += 1;
            canStartRegex = true;
            pendingControlParen = false;
        } else if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
            canStartRegex = false;
            pendingControlParen = false;
        } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
            i += 2;
            canStartRegex = false;
            pendingControlParen = false;
            continue;
        } else {
            canStartRegex = true;
            pendingControlParen = false;
        }

        i += 1;
    }

    if (edits.length === 0 && exportedBindings.length === 0) {
        return code;
    }

    let cursor = 0;
    const chunks = [
        'const __brickCjsTarget = typeof module !== "undefined" && module && typeof module.exports === "object" ? module.exports : exports;\n',
    ];
    for (const edit of edits) {
        if (edit.start >= cursor) {
            chunks.push(code.slice(cursor, edit.start));
            chunks.push(edit.replacement);
            cursor = edit.end;
        }
    }
    chunks.push(code.slice(cursor));
    chunks.push('\n');
    for (const item of exportedBindings) {
        chunks.push(`__brickCjsTarget[${JSON.stringify(item.exported)}] = ${item.local};\n`);
    }

    return chunks.join('');
}

function hasFunctionValues(value, seen = new WeakSet()) {
    if (typeof value === 'function') return true;
    if (value === null || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
        return value.some((item) => hasFunctionValues(item, seen));
    }
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
        if (hasFunctionValues(value[key], seen)) return true;
    }
    return false;
}

function isMemoryExhaustionSignal(stderrText, exitCode, signal) {
    if (
        /heap out of memory|Fatal process out of memory|Allocation failed|zone out of memory|ArrayBuffer allocation failed/i.test(
            stderrText
        )
    ) {
        return true;
    }
    if (signal === 'SIGABRT' || exitCode === 134) {
        return true;
    }
    return false;
}

function executeInPermissionSubprocess({
    cjsCode,
    exportName,
    input,
    binding,
    safeTimeoutMs,
    safeMaxMemoryMb,
    startNs,
}) {
    const tool = 'brick-exchange.sandbox';
    const isolationMode = 'subprocess-permission';

    let stdinPayload;
    try {
        stdinPayload = JSON.stringify({
            cjsCode,
            exportName,
            hasUndefinedInput: input === undefined,
            input: input === undefined ? null : input,
            bindingData: binding ?? {},
            vmTimeoutMs: safeTimeoutMs,
        });
    } catch (err) {
        return Promise.resolve(
            errorEnvelope(
                'SANDBOX_EXECUTION_ERROR',
                `Sandbox input/binding must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
                { isolationMode, failureKind: 'serialization' },
                tool
            )
        );
    }

    const payloadBytes = Buffer.byteLength(stdinPayload, 'utf8');
    if (payloadBytes > MAX_STDIN_PAYLOAD_BYTES) {
        return Promise.resolve(
            errorEnvelope(
                'SANDBOX_EXECUTION_ERROR',
                `Sandbox stdin payload (${payloadBytes} bytes) exceeds ${MAX_STDIN_PAYLOAD_BYTES} byte limit`,
                { byteLength: payloadBytes, maxBytes: MAX_STDIN_PAYLOAD_BYTES, isolationMode, failureKind: 'transport' },
                tool
            )
        );
    }

    return new Promise((resolve) => {
        let settled = false;
        let killedByWallClock = false;
        let streamOverflow = false;
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;

        const child = spawn(
            process.execPath,
            [
                '--no-warnings',
                '--permission',
                '--disallow-code-generation-from-strings',
                `--max-old-space-size=${safeMaxMemoryMb}`,
                '-e',
                WORKER_BOOTSTRAP_CODE,
            ],
            {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { PATH: '' },
            }
        );

        const wallClockLimitMs = safeTimeoutMs + 250;
        const killTimer = setTimeout(() => {
            killedByWallClock = true;
            try {
                child.kill('SIGKILL');
            } catch {
                // Ignore if already exited
            }
        }, wallClockLimitMs);
        killTimer.unref?.();

        const finish = (envelope) => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            resolve(envelope);
        };

        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_CHILD_STREAM_BYTES) {
                streamOverflow = true;
                try {
                    child.kill('SIGKILL');
                } catch {
                    // Ignore
                }
                return;
            }
            stdoutChunks.push(chunk);
        });

        child.stderr.on('data', (chunk) => {
            stderrBytes += chunk.length;
            if (stderrBytes <= MAX_CHILD_STREAM_BYTES) {
                stderrChunks.push(chunk);
            }
        });

        child.on('error', (err) => {
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            finish(
                errorEnvelope(
                    'SANDBOX_EXECUTION_ERROR',
                    `Failed to spawn permission sandbox: ${err?.message || String(err)}`,
                    { durationMs, isolationMode, failureKind: 'transport' },
                    tool
                )
            );
        });

        child.on('close', (exitCode, signal) => {
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
            const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim();

            if (streamOverflow) {
                finish(
                    errorEnvelope(
                        'SANDBOX_MEMORY_LIMIT',
                        `Sandbox output exceeded ${MAX_CHILD_STREAM_BYTES} byte limit`,
                        { durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (isMemoryExhaustionSignal(stderrText, exitCode, signal)) {
                finish(
                    errorEnvelope(
                        'SANDBOX_MEMORY_LIMIT',
                        `Brick execution exceeded memory limit (${safeMaxMemoryMb}MB)`,
                        { maxMemoryMb: safeMaxMemoryMb, durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (killedByWallClock) {
                finish(
                    errorEnvelope(
                        'SANDBOX_TIMEOUT',
                        `Brick execution exceeded sandbox wall-clock timeout (${safeTimeoutMs}ms)`,
                        { timeoutMs: safeTimeoutMs, durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (stdoutText.length > 0) {
                const lines = stdoutText.split('\n');
                const lastLine = lines[lines.length - 1];
                try {
                    const parsed = JSON.parse(lastLine);
                    if (parsed && parsed.ok === true) {
                        const output = parsed.hasUndefined ? undefined : parsed.output;
                        finish(
                            okEnvelope(tool, 'Executed brick in isolated sandbox', {
                                output,
                                durationMs,
                                isolationMode,
                            })
                        );
                        return;
                    }
                    if (parsed && parsed.ok === false) {
                        const errCode =
                            parsed.code === 'SANDBOX_TIMEOUT'
                                ? 'SANDBOX_TIMEOUT'
                                : parsed.code === 'SANDBOX_MEMORY_LIMIT'
                                  ? 'SANDBOX_MEMORY_LIMIT'
                                  : 'SANDBOX_EXECUTION_ERROR';
                        const failureKind =
                            typeof parsed.failureKind === 'string' && parsed.failureKind
                                ? parsed.failureKind
                                : errCode === 'SANDBOX_TIMEOUT'
                                  ? 'timeout'
                                  : errCode === 'SANDBOX_MEMORY_LIMIT'
                                    ? 'memory'
                                    : 'runner';
                        finish(
                            errorEnvelope(
                                errCode,
                                String(parsed.message || 'Brick execution failed'),
                                { durationMs, isolationMode, failureKind },
                                tool
                            )
                        );
                        return;
                    }
                } catch {
                    // Fall through to generic crash error below
                }
            }

            finish(
                errorEnvelope(
                    'SANDBOX_EXECUTION_ERROR',
                    stderrText || `Sandbox process exited unexpectedly (code=${String(exitCode)}, signal=${String(signal)})`,
                    { exitCode, signal, durationMs, isolationMode, failureKind: 'transport' },
                    tool
                )
            );
        });

        child.stdin.on('error', () => {
            // Child may exit early on syntax error before consuming full stdin
        });
        child.stdin.end(stdinPayload);
    });
}

function serializeBindingWithPorts(bindingValue, portMap, seen = new WeakSet()) {
    if (typeof bindingValue === 'function') {
        const portId = `port_${portMap.size}`;
        portMap.set(portId, bindingValue);
        return { __brickPortRef: portId };
    }
    if (bindingValue === null || bindingValue === undefined || typeof bindingValue !== 'object') {
        return bindingValue;
    }
    if (bindingValue instanceof Date) {
        const ms = bindingValue.getTime();
        return Number.isFinite(ms) ? bindingValue.toISOString() : null;
    }
    if (seen.has(bindingValue)) {
        throw new TypeError('Circular reference in sandbox binding');
    }
    seen.add(bindingValue);
    try {
        if (Array.isArray(bindingValue)) {
            return bindingValue.map((item) => serializeBindingWithPorts(item, portMap, seen));
        }
        const out = {};
        for (const key of Object.keys(bindingValue)) {
            if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
            if (bindingValue[key] === undefined) continue;
            out[key] = serializeBindingWithPorts(bindingValue[key], portMap, seen);
        }
        return out;
    } finally {
        seen.delete(bindingValue);
    }
}

function executeInVmPortBridge({
    cjsCode,
    exportName,
    input,
    binding,
    safeTimeoutMs,
    safeMaxMemoryMb = DEFAULT_SANDBOX_MAX_MEMORY_MB,
    startNs,
}) {
    const tool = 'brick-exchange.sandbox';
    const isolationMode = 'subprocess-port-bridge';

    const portMap = new Map();
    let bindingTree;
    let stdinPayload;
    try {
        bindingTree = serializeBindingWithPorts(binding ?? {}, portMap);
        stdinPayload = JSON.stringify({
            cjsCode,
            exportName,
            hasUndefinedInput: input === undefined,
            input: input === undefined ? null : input,
            bindingTree,
            vmTimeoutMs: safeTimeoutMs,
        });
    } catch (err) {
        return Promise.resolve(
            errorEnvelope(
                'SANDBOX_EXECUTION_ERROR',
                `Sandbox input/binding must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
                { isolationMode, failureKind: 'serialization' },
                tool
            )
        );
    }

    const payloadBytes = Buffer.byteLength(stdinPayload, 'utf8');
    if (payloadBytes > MAX_STDIN_PAYLOAD_BYTES) {
        return Promise.resolve(
            errorEnvelope(
                'SANDBOX_EXECUTION_ERROR',
                `Sandbox stdin payload (${payloadBytes} bytes) exceeds ${MAX_STDIN_PAYLOAD_BYTES} byte limit`,
                { byteLength: payloadBytes, maxBytes: MAX_STDIN_PAYLOAD_BYTES, isolationMode, failureKind: 'transport' },
                tool
            )
        );
    }

    return new Promise((resolve) => {
        let settled = false;
        let killedByWallClock = false;
        let streamOverflow = false;
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let rpcBytes = 0;
        let rpcBuffer = '';

        const child = spawn(
            process.execPath,
            [
                '--no-warnings',
                '--permission',
                '--disallow-code-generation-from-strings',
                `--max-old-space-size=${safeMaxMemoryMb}`,
                '-e',
                PORT_BRIDGE_BOOTSTRAP_CODE,
            ],
            {
                stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'ipc'],
                env: { PATH: '' },
            }
        );

        const reqStream = child.stdio[3];
        const respStream = child.stdio[4];

        const cleanupStreams = () => {
            try {
                reqStream?.destroy();
            } catch {}
            try {
                respStream?.destroy();
            } catch {}
            try {
                if (child.connected) child.disconnect();
            } catch {}
        };

        const wallClockLimitMs = safeTimeoutMs + 250;
        const killTimer = setTimeout(() => {
            killedByWallClock = true;
            cleanupStreams();
            try {
                child.kill('SIGKILL');
            } catch {
                // Ignore if already exited
            }
        }, wallClockLimitMs);
        killTimer.unref?.();

        const finish = (envelope) => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            cleanupStreams();
            resolve(envelope);
        };

        const writeSyncReply = (replyObj) => {
            if (settled || !respStream || respStream.destroyed) return;
            let line;
            try {
                line = `${JSON.stringify(replyObj)}\n`;
            } catch (err) {
                line = `${JSON.stringify({
                    kind: 'throw',
                    message: `Port return value is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
                })}\n`;
            }
            try {
                respStream.write(line);
            } catch {
                // Child already exited
            }
        };

        const handleRpcLine = (rawLine) => {
            if (!rawLine) return;
            let reqMsg;
            try {
                reqMsg = JSON.parse(rawLine);
            } catch {
                writeSyncReply({ kind: 'throw', message: 'Malformed port RPC request' });
                return;
            }

            const callId = Number(reqMsg?.callId);
            const portId = String(reqMsg?.portId || '');
            const fn = portMap.get(portId);
            if (typeof fn !== 'function') {
                writeSyncReply({ kind: 'throw', message: `Unknown capability port "${portId}"` });
                return;
            }

            const rawArgs = Array.isArray(reqMsg?.args) ? [...reqMsg.args] : [];
            const undefIndices = Array.isArray(reqMsg?.undefIndices) ? reqMsg.undefIndices : [];
            for (const idx of undefIndices) {
                if (Number.isInteger(idx) && idx >= 0 && idx < rawArgs.length) {
                    rawArgs[idx] = undefined;
                }
            }

            let callOut;
            try {
                callOut = fn(...rawArgs);
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                writeSyncReply({ kind: 'throw', message: errMsg });
                return;
            }

            if (
                callOut !== null &&
                (typeof callOut === 'object' || typeof callOut === 'function') &&
                typeof callOut.then === 'function'
            ) {
                writeSyncReply({ kind: 'async', callId });
                Promise.resolve(callOut).then(
                    (val) => {
                        if (settled || !child.connected) return;
                        try {
                            const hasUndefined = val === undefined;
                            const valueJson = hasUndefined ? 'null' : JSON.stringify(val);
                            child.send({
                                type: 'async_settle',
                                callId,
                                ok: true,
                                hasUndefined,
                                valueJson,
                            });
                        } catch (serErr) {
                            try {
                                child.send({
                                    type: 'async_settle',
                                    callId,
                                    ok: false,
                                    message: `Port return value is not JSON-serializable: ${serErr instanceof Error ? serErr.message : String(serErr)}`,
                                });
                            } catch {}
                        }
                    },
                    (rejErr) => {
                        if (settled || !child.connected) return;
                        try {
                            child.send({
                                type: 'async_settle',
                                callId,
                                ok: false,
                                message: rejErr instanceof Error ? rejErr.message : String(rejErr),
                            });
                        } catch {}
                    }
                );
                return;
            }

            writeSyncReply({
                kind: 'sync',
                hasUndefined: callOut === undefined,
                value: callOut === undefined ? null : callOut,
            });
        };

        if (reqStream) {
            reqStream.on('data', (chunk) => {
                rpcBytes += chunk.length;
                if (rpcBytes > MAX_CHILD_STREAM_BYTES) {
                    streamOverflow = true;
                    cleanupStreams();
                    try {
                        child.kill('SIGKILL');
                    } catch {}
                    return;
                }
                rpcBuffer += chunk.toString('utf8');
                let nlIdx = rpcBuffer.indexOf('\n');
                while (nlIdx !== -1) {
                    const line = rpcBuffer.slice(0, nlIdx);
                    rpcBuffer = rpcBuffer.slice(nlIdx + 1);
                    handleRpcLine(line);
                    nlIdx = rpcBuffer.indexOf('\n');
                }
            });
            reqStream.on('error', () => {});
        }
        if (respStream) {
            respStream.on('error', () => {});
        }

        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_CHILD_STREAM_BYTES) {
                streamOverflow = true;
                cleanupStreams();
                try {
                    child.kill('SIGKILL');
                } catch {}
                return;
            }
            stdoutChunks.push(chunk);
        });

        child.stderr.on('data', (chunk) => {
            stderrBytes += chunk.length;
            if (stderrBytes <= MAX_CHILD_STREAM_BYTES) {
                stderrChunks.push(chunk);
            }
        });

        child.on('error', (err) => {
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            finish(
                errorEnvelope(
                    'SANDBOX_EXECUTION_ERROR',
                    `Failed to spawn port-bridge sandbox: ${err?.message || String(err)}`,
                    { durationMs, isolationMode, failureKind: 'transport' },
                    tool
                )
            );
        });

        child.on('close', (exitCode, signal) => {
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
            const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim();

            if (streamOverflow) {
                finish(
                    errorEnvelope(
                        'SANDBOX_MEMORY_LIMIT',
                        `Sandbox output exceeded ${MAX_CHILD_STREAM_BYTES} byte limit`,
                        { durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (isMemoryExhaustionSignal(stderrText, exitCode, signal)) {
                finish(
                    errorEnvelope(
                        'SANDBOX_MEMORY_LIMIT',
                        `Brick execution exceeded memory limit (${safeMaxMemoryMb}MB)`,
                        { maxMemoryMb: safeMaxMemoryMb, durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (killedByWallClock) {
                finish(
                    errorEnvelope(
                        'SANDBOX_TIMEOUT',
                        `Brick execution exceeded sandbox wall-clock timeout (${safeTimeoutMs}ms)`,
                        { timeoutMs: safeTimeoutMs, durationMs, isolationMode },
                        tool
                    )
                );
                return;
            }

            if (stdoutText.length > 0) {
                const lines = stdoutText.split('\n');
                const lastLine = lines[lines.length - 1];
                try {
                    const parsed = JSON.parse(lastLine);
                    if (parsed && parsed.ok === true) {
                        const output = parsed.hasUndefined ? undefined : parsed.output;
                        finish(
                            okEnvelope(tool, 'Executed brick in isolated sandbox', {
                                output,
                                durationMs,
                                isolationMode,
                            })
                        );
                        return;
                    }
                    if (parsed && parsed.ok === false) {
                        const errCode =
                            parsed.code === 'SANDBOX_TIMEOUT'
                                ? 'SANDBOX_TIMEOUT'
                                : parsed.code === 'SANDBOX_MEMORY_LIMIT'
                                  ? 'SANDBOX_MEMORY_LIMIT'
                                  : 'SANDBOX_EXECUTION_ERROR';
                        const failureKind =
                            typeof parsed.failureKind === 'string' && parsed.failureKind
                                ? parsed.failureKind
                                : errCode === 'SANDBOX_TIMEOUT'
                                  ? 'timeout'
                                  : errCode === 'SANDBOX_MEMORY_LIMIT'
                                    ? 'memory'
                                    : 'runner';
                        finish(
                            errorEnvelope(
                                errCode,
                                String(parsed.message || 'Brick execution failed'),
                                { durationMs, isolationMode, failureKind },
                                tool
                            )
                        );
                        return;
                    }
                } catch {
                    // Fall through to generic crash error below
                }
            }

            finish(
                errorEnvelope(
                    'SANDBOX_EXECUTION_ERROR',
                    stderrText || `Sandbox process exited unexpectedly (code=${String(exitCode)}, signal=${String(signal)})`,
                    { exitCode, signal, durationMs, isolationMode, failureKind: 'transport' },
                    tool
                )
            );
        });

        child.stdin.on('error', () => {});
        child.stdin.end(stdinPayload);
    });
}

/**
 * Execute a TypeScript or JavaScript brick inside a zero-ambient-I/O sandbox (`INV-LEGO-35`).
 *
 * Uses a Node 22 `--permission --disallow-code-generation-from-strings` subprocess
 * (`subprocess-permission` for pure data bindings, or `subprocess-port-bridge` over IPC/pipes
 * when capability-port functions are injected) so untrusted code never executes in the parent realm.
 *
 * @param {{
 *   source: string,
 *   exportName?: string,
 *   input?: unknown,
 *   binding?: Record<string, unknown>,
 *   timeoutMs?: number,
 *   maxMemoryMb?: number,
 *   customRunner?: Function | null,
 *   useSubprocess?: boolean
 * }} [options={}]
 */
export async function executeInBrickSandbox({
    source,
    exportName = 'default',
    input,
    binding = {},
    timeoutMs = DEFAULT_SANDBOX_TIMEOUT_MS,
    maxMemoryMb = DEFAULT_SANDBOX_MAX_MEMORY_MB,
    customRunner = null,
    useSubprocess = true,
} = {}) {
    const tool = 'brick-exchange.sandbox';
    const startNs = process.hrtime.bigint();

    const safety = scanBrickSourceSafety(source);
    if (!safety.ok) {
        return errorEnvelope(
            'BRICK_UNSAFE_SOURCE',
            safety.error.message,
            safety.error.details,
            tool
        );
    }

    const rawTimeout = Number(timeoutMs);
    const safeTimeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.max(5, Math.min(30_000, Math.trunc(rawTimeout)))
            : DEFAULT_SANDBOX_TIMEOUT_MS;

    const rawMem = Number(maxMemoryMb);
    const safeMaxMemoryMb =
        Number.isFinite(rawMem) && rawMem > 0
            ? Math.max(16, Math.min(512, Math.trunc(rawMem)))
            : DEFAULT_SANDBOX_MAX_MEMORY_MB;

    const safeExportName =
        typeof exportName === 'string' && exportName.trim().length > 0
            ? exportName.trim()
            : 'default';

    if (typeof customRunner === 'function') {
        let timer = null;
        try {
            const timeoutGuard = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error(`Custom sandbox runner timed out after ${safeTimeoutMs}ms`);
                    err.code = 'SANDBOX_TIMEOUT';
                    reject(err);
                }, safeTimeoutMs);
                timer.unref?.();
            });
            const runnerOut = await Promise.race([
                Promise.resolve(
                    customRunner({
                        source,
                        exportName: safeExportName,
                        input,
                        binding,
                        timeoutMs: safeTimeoutMs,
                        maxMemoryMb: safeMaxMemoryMb,
                    })
                ),
                timeoutGuard,
            ]);
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));

            if (
                runnerOut &&
                typeof runnerOut === 'object' &&
                typeof runnerOut.ok === 'boolean' &&
                runnerOut.tool === tool
            ) {
                return runnerOut;
            }
            if (
                runnerOut &&
                typeof runnerOut === 'object' &&
                runnerOut.ok === false &&
                runnerOut.error &&
                typeof runnerOut.error === 'object'
            ) {
                const rawDetails = runnerOut.error.details;
                const details =
                    rawDetails && typeof rawDetails === 'object'
                        ? { durationMs, isolationMode: 'custom-runner', ...rawDetails }
                        : { durationMs, isolationMode: 'custom-runner', failureKind: 'runner' };
                return errorEnvelope(
                    runnerOut.error.code || 'SANDBOX_EXECUTION_ERROR',
                    runnerOut.error.message || runnerOut.summary || 'Custom sandbox runner failed',
                    details,
                    tool
                );
            }

            return okEnvelope(tool, 'Executed brick in isolated sandbox', {
                output: runnerOut,
                durationMs,
                isolationMode: 'custom-runner',
            });
        } catch (err) {
            const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            const code = err?.code === 'SANDBOX_TIMEOUT' ? 'SANDBOX_TIMEOUT' : 'SANDBOX_EXECUTION_ERROR';
            const failureKind = code === 'SANDBOX_TIMEOUT' ? 'timeout' : 'runner';
            return errorEnvelope(
                code,
                err instanceof Error ? err.message : String(err),
                { durationMs, isolationMode: 'custom-runner', failureKind },
                tool
            );
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    let cjsCode;
    try {
        cjsCode = transpileBrickSourceToCjs(source);
    } catch (err) {
        const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return errorEnvelope(
            'SANDBOX_EXECUTION_ERROR',
            `Failed to transpile brick source: ${err instanceof Error ? err.message : String(err)}`,
            { phase: 'transpile', durationMs, failureKind: 'runner' },
            tool
        );
    }

    if (useSubprocess !== false && !hasFunctionValues(binding)) {
        return executeInPermissionSubprocess({
            cjsCode,
            exportName: safeExportName,
            input,
            binding,
            safeTimeoutMs,
            safeMaxMemoryMb,
            startNs,
        });
    }

    return executeInVmPortBridge({
        cjsCode,
        exportName: safeExportName,
        input,
        binding,
        safeTimeoutMs,
        safeMaxMemoryMb,
        startNs,
    });
}

function matchesExpectedSubset(actual, subset) {
    if (!isPlainObject(subset)) return true;
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
        return false;
    }
    const keys = Object.keys(subset);
    if (keys.length === 0) {
        return isPlainObject(actual) && Object.keys(actual).length === 0;
    }
    for (const key of keys) {
        if (!(key in actual)) return false;
        const expectedVal = subset[key];
        const actualVal = actual[key];
        if (isPlainObject(expectedVal) && Object.keys(expectedVal).length > 0) {
            if (!matchesExpectedSubset(actualVal, expectedVal)) return false;
        } else if (canonicalBrickHash(actualVal) !== canonicalBrickHash(expectedVal)) {
            return false;
        }
    }
    return true;
}

function compileUsableSchema(schemaCandidate, label, issues) {
    if (!schemaCandidate || typeof schemaCandidate !== 'object' || Array.isArray(schemaCandidate)) {
        issues.push(`Blueprint ${label} must be a valid schema object or s.* builder`);
        return null;
    }
    try {
        const compiledJsonSchema = toJsonSchema(schemaCandidate);
        const probe = validateSchema(schemaCandidate, undefined, { tool: 'brick-exchange.verify' });
        if (!probe.ok && probe.error?.code === 'INVALID_SCHEMA') {
            issues.push(`Blueprint ${label} failed schema validation check: ${probe.error.message}`);
            return null;
        }
        return compiledJsonSchema;
    } catch (err) {
        issues.push(
            `Blueprint ${label} is not a valid schema: ${err instanceof Error ? err.message : String(err)}`
        );
        return null;
    }
}

/**
 * Execute the 3 pre-seal Common Ground verification gates (`safety`, `contract`, `checks_and_fault_challenges`)
 * before a candidate brick can be sealed for peer exchange (`INV-LEGO-35`).
 *
 * @param {{
 *   blueprint: {
 *     id: string,
 *     name?: string,
 *     summary?: string,
 *     exportName?: string,
 *     inputSchema: object,
 *     outputSchema: object,
 *     bindingSchema?: object
 *   },
 *   source: string,
 *   positiveChecks?: Array<object>,
 *   faultChecks?: Array<object>,
 *   customRunner?: Function | null,
 *   timeoutMs?: number,
 *   maxMemoryMb?: number
 * }} [options={}]
 */
export async function runBrickVerificationGates({
    blueprint,
    source,
    positiveChecks = [],
    faultChecks = [],
    customRunner = null,
    timeoutMs = DEFAULT_SANDBOX_TIMEOUT_MS,
    maxMemoryMb = DEFAULT_SANDBOX_MAX_MEMORY_MB,
} = {}) {
    const tool = 'brick-exchange.verify';

    const positiveCount = Array.isArray(positiveChecks) ? positiveChecks.length : 0;
    const faultCount = Array.isArray(faultChecks) ? faultChecks.length : 0;
    if (positiveCount + faultCount > MAX_BRICK_CHECKS) {
        return errorEnvelope(
            'TOO_MANY_BRICK_CHECKS',
            `Verification check count (${positiveCount + faultCount}) exceeds MAX_BRICK_CHECKS (${MAX_BRICK_CHECKS})`,
            {
                totalChecks: positiveCount + faultCount,
                positiveCount,
                faultChallengeCount: faultCount,
                maxChecks: MAX_BRICK_CHECKS,
            },
            tool
        );
    }

    // Gate 1: Safety (Zero-Ambient-I/O + Zero-Leak)
    const safetyRes = scanBrickSourceSafety(source);
    if (!safetyRes.ok) {
        const findings = safetyRes.error.details?.findings || [];
        const repairHints = findings.map((f) => ({
            gate: 'safety',
            checkName: f.ruleId,
            message: f.message,
            counterexample: null,
        }));
        const gates = {
            safety: { passed: false, findings },
            contract: { passed: false, skipped: true },
            checks_and_fault_challenges: { passed: false, skipped: true },
        };
        return errorEnvelope(
            'BRICK_VERIFICATION_FAILED',
            safetyRes.error.message,
            { gates, checks: [], passedCount: 0, totalCount: 0, repairHints },
            tool
        );
    }

    // Gate 2: Contract (Blueprint + Schemas + Positive Check Presence)
    const contractIssues = [];
    if (!isPlainObject(blueprint)) {
        contractIssues.push('blueprint must be a plain object');
    }

    const blueprintId = isPlainObject(blueprint) && typeof blueprint.id === 'string' ? blueprint.id.trim() : '';
    const blueprintName =
        isPlainObject(blueprint) && typeof blueprint.name === 'string' && blueprint.name.trim()
            ? blueprint.name.trim()
            : blueprintId;
    const blueprintSummary =
        isPlainObject(blueprint) && typeof blueprint.summary === 'string'
            ? blueprint.summary.trim()
            : '';
    const exportName =
        isPlainObject(blueprint) && typeof blueprint.exportName === 'string' && blueprint.exportName.trim()
            ? blueprint.exportName.trim()
            : 'default';

    if (!blueprintId) {
        contractIssues.push('Blueprint requires a non-empty string id');
    }
    if (isPlainObject(blueprint) && blueprint.name !== undefined && typeof blueprint.name !== 'string') {
        contractIssues.push('Blueprint name must be a string when provided');
    }
    if (isPlainObject(blueprint) && blueprint.summary !== undefined && typeof blueprint.summary !== 'string') {
        contractIssues.push('Blueprint summary must be a string when provided');
    }

    const inputJsonSchema = isPlainObject(blueprint)
        ? compileUsableSchema(blueprint.inputSchema, 'inputSchema', contractIssues)
        : null;
    const outputJsonSchema = isPlainObject(blueprint)
        ? compileUsableSchema(blueprint.outputSchema, 'outputSchema', contractIssues)
        : null;
    const bindingJsonSchema =
        isPlainObject(blueprint) && blueprint.bindingSchema !== undefined && blueprint.bindingSchema !== null
            ? compileUsableSchema(blueprint.bindingSchema, 'bindingSchema', contractIssues)
            : null;

    if (!Array.isArray(positiveChecks) || positiveChecks.length < 1) {
        contractIssues.push('At least one positive verification check (positiveChecks) is required');
    }

    if (contractIssues.length > 0) {
        const repairHints = contractIssues.map((msg) => ({
            gate: 'contract',
            checkName: 'blueprint',
            message: msg,
            counterexample: null,
        }));
        const gates = {
            safety: { passed: true, byteLength: safetyRes.data.byteLength, findings: [] },
            contract: { passed: false, issues: contractIssues },
            checks_and_fault_challenges: { passed: false, skipped: true },
        };
        return errorEnvelope(
            'BRICK_VERIFICATION_FAILED',
            contractIssues[0],
            { gates, checks: [], passedCount: 0, totalCount: 0, repairHints },
            tool
        );
    }

    // Gate 3: Positive Checks + Adversarial Fault-Injection Challenges
    if (!Array.isArray(faultChecks) || faultChecks.length < 1) {
        const faultMsg =
            'At least one adversarial fault-injection check (faultChecks) is required to seal a brick';
        const repairHints = [
            {
                gate: 'checks_and_fault_challenges',
                checkName: 'faultChecks',
                message: `${faultMsg}; add corrupted, duplicate, missing-field, or boundary fault inputs.`,
                counterexample: { faultChecksCount: Array.isArray(faultChecks) ? faultChecks.length : 0 },
            },
        ];
        const gates = {
            safety: { passed: true, byteLength: safetyRes.data.byteLength, findings: [] },
            contract: { passed: true, issues: [] },
            checks_and_fault_challenges: {
                passed: false,
                code: 'MISSING_FAULT_CHALLENGE',
                message: faultMsg,
            },
        };
        return errorEnvelope(
            'MISSING_FAULT_CHALLENGE',
            faultMsg,
            {
                gates,
                checks: [],
                passedCount: 0,
                totalCount: positiveChecks.length,
                faultChallengeCount: 0,
                repairHints,
            },
            tool
        );
    }

    const checks = [];
    const repairHints = [];

    // Execute Positive Checks
    for (let idx = 0; idx < positiveChecks.length; idx += 1) {
        const check = positiveChecks[idx] && typeof positiveChecks[idx] === 'object' ? positiveChecks[idx] : {};
        const checkName =
            typeof check.name === 'string' && check.name.trim()
                ? check.name.trim()
                : `positive_${idx + 1}`;

        if (!check.skipInputSchema) {
            const inCheck = validateSchema(blueprint.inputSchema, check.input, {
                stripUnknown: false,
                tool,
            });
            if (!inCheck.ok) {
                const detail = `Check input failed blueprint.inputSchema: ${inCheck.error.message}`;
                checks.push({
                    name: checkName,
                    kind: 'positive',
                    passed: false,
                    durationMs: 0,
                    detail,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: {
                        input: check.input,
                        schemaIssues: inCheck.error.details?.issues || [],
                    },
                });
                continue;
            }
        }

        if (bindingJsonSchema !== null && !check.skipBindingSchema) {
            const bindCheck = validateSchema(bindingJsonSchema, check.binding ?? {}, {
                stripUnknown: false,
                tool,
            });
            if (!bindCheck.ok) {
                const detail = `Check binding failed blueprint.bindingSchema: ${bindCheck.error.message}`;
                checks.push({
                    name: checkName,
                    kind: 'positive',
                    passed: false,
                    durationMs: 0,
                    detail,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: {
                        binding: check.binding ?? {},
                        schemaIssues: bindCheck.error.details?.issues || [],
                    },
                });
                continue;
            }
        }

        const execRes = await executeInBrickSandbox({
            source,
            exportName,
            input: check.input,
            binding: check.binding ?? {},
            timeoutMs: check.timeoutMs ?? timeoutMs,
            maxMemoryMb,
            customRunner,
        });

        if (!execRes.ok) {
            const durationMs = execRes.error?.details?.durationMs ?? 0;
            const detail = `Execution failed (${execRes.error.code}): ${execRes.error.message}`;
            checks.push({
                name: checkName,
                kind: 'positive',
                passed: false,
                durationMs,
                detail,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: check.input,
                    errorCode: execRes.error.code,
                    errorMessage: execRes.error.message,
                },
            });
            continue;
        }

        const { output: actualOutput, durationMs } = execRes.data;
        const targetOutputSchema = check.outputSchemaOverride || blueprint.outputSchema;
        const outCheck = validateSchema(targetOutputSchema, actualOutput, {
            stripUnknown: false,
            tool,
        });
        if (!outCheck.ok) {
            const detail = `Output failed outputSchema validation: ${outCheck.error.message}`;
            checks.push({
                name: checkName,
                kind: 'positive',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: check.input,
                    actualOutput,
                    schemaIssues: outCheck.error.details?.issues || [],
                },
            });
            continue;
        }

        if (
            check.expectedOutput !== undefined &&
            canonicalBrickHash(actualOutput) !== canonicalBrickHash(check.expectedOutput)
        ) {
            const detail = 'Output did not match expectedOutput';
            checks.push({
                name: checkName,
                kind: 'positive',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: check.input,
                    expectedOutput: check.expectedOutput,
                    actualOutput,
                },
            });
            continue;
        }

        if (isPlainObject(check.expectedSubset) && !matchesExpectedSubset(actualOutput, check.expectedSubset)) {
            const detail = 'Output did not match expectedSubset';
            checks.push({
                name: checkName,
                kind: 'positive',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: check.input,
                    expectedSubset: check.expectedSubset,
                    actualOutput,
                },
            });
            continue;
        }

        if (typeof check.assertFn === 'function') {
            let passedAssert = false;
            let assertErrMsg = '';
            try {
                passedAssert = Boolean(await check.assertFn(actualOutput));
            } catch (err) {
                assertErrMsg = err instanceof Error ? err.message : String(err);
            }
            if (!passedAssert) {
                const detail = assertErrMsg
                    ? `Custom assertFn threw: ${assertErrMsg}`
                    : 'Custom assertFn returned false';
                checks.push({
                    name: checkName,
                    kind: 'positive',
                    passed: false,
                    durationMs,
                    detail,
                    actualOutput,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: { input: check.input, actualOutput },
                });
                continue;
            }
        }

        checks.push({
            name: checkName,
            kind: 'positive',
            passed: true,
            durationMs,
            actualOutput,
        });
    }

    // Execute Adversarial Fault-Injection Checks
    for (let idx = 0; idx < faultChecks.length; idx += 1) {
        const fault = faultChecks[idx] && typeof faultChecks[idx] === 'object' ? faultChecks[idx] : {};
        const checkName =
            typeof fault.name === 'string' && fault.name.trim()
                ? fault.name.trim()
                : `fault_${idx + 1}`;

        const expectThrow =
            fault.expectThrow === true ||
            (typeof fault.expectedErrorSubstring === 'string' &&
                fault.expectedErrorSubstring.length > 0 &&
                fault.expectedOutput === undefined &&
                !isPlainObject(fault.expectedSubset) &&
                typeof fault.assertFn !== 'function');

        const hasStructuredExpectation =
            fault.expectedOutput !== undefined ||
            isPlainObject(fault.expectedSubset) ||
            typeof fault.assertFn === 'function';

        if (!expectThrow && !hasStructuredExpectation) {
            const detail =
                'Fault check must specify expectThrow: true or expectedOutput / expectedSubset / assertFn';
            checks.push({
                name: checkName,
                kind: 'fault',
                passed: false,
                durationMs: 0,
                detail,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: { input: fault.input },
            });
            continue;
        }

        const execRes = await executeInBrickSandbox({
            source,
            exportName,
            input: fault.input,
            binding: fault.binding ?? {},
            timeoutMs: fault.timeoutMs ?? timeoutMs,
            maxMemoryMb,
            customRunner,
        });

        if (expectThrow) {
            const durationMs = execRes.ok
                ? execRes.data.durationMs
                : execRes.error?.details?.durationMs ?? 0;

            if (execRes.ok) {
                const detail =
                    'Fault challenge expected brick to reject/throw on corrupted input, but execution succeeded silently';
                checks.push({
                    name: checkName,
                    kind: 'fault',
                    passed: false,
                    durationMs,
                    detail,
                    actualOutput: execRes.data.output,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: {
                        input: fault.input,
                        actualOutput: execRes.data.output,
                        expectedThrow: true,
                    },
                });
                continue;
            }

            const failureKind = execRes.error?.details?.failureKind;
            const isInfraOrRunnerError =
                execRes.error.code === 'SANDBOX_TIMEOUT' ||
                execRes.error.code === 'SANDBOX_MEMORY_LIMIT' ||
                execRes.error.code === 'SANDBOX_SERIALIZATION_ERROR' ||
                execRes.error.code === 'SANDBOX_TRANSPORT_ERROR' ||
                execRes.error.code === 'SANDBOX_RUNNER_ERROR' ||
                failureKind !== 'brick_throw' ||
                execRes.error?.details?.phase === 'transpile';
            if (isInfraOrRunnerError) {
                const detail = `Fault challenge triggered ${execRes.error.code}${failureKind ? ` (${failureKind})` : ''} instead of cleanly rejecting corrupted input: ${execRes.error.message}`;
                checks.push({
                    name: checkName,
                    kind: 'fault',
                    passed: false,
                    durationMs,
                    detail,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: {
                        input: fault.input,
                        errorCode: execRes.error.code,
                        ...(failureKind ? { failureKind } : {}),
                    },
                });
                continue;
            }

            if (
                typeof fault.expectedErrorSubstring === 'string' &&
                fault.expectedErrorSubstring.length > 0 &&
                !String(execRes.error.message || '')
                    .toLowerCase()
                    .includes(fault.expectedErrorSubstring.toLowerCase())
            ) {
                const detail = `Thrown error "${execRes.error.message}" did not include expected substring "${fault.expectedErrorSubstring}"`;
                checks.push({
                    name: checkName,
                    kind: 'fault',
                    passed: false,
                    durationMs,
                    detail,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: {
                        input: fault.input,
                        expectedErrorSubstring: fault.expectedErrorSubstring,
                        actualErrorMessage: execRes.error.message,
                    },
                });
                continue;
            }

            checks.push({
                name: checkName,
                kind: 'fault',
                passed: true,
                durationMs,
                detail: `Cleanly rejected corrupted input: ${execRes.error.message}`,
            });
            continue;
        }

        // Fault-reporting branch: brick must succeed, conform to outputSchema, and report faults accurately
        if (!execRes.ok) {
            const durationMs = execRes.error?.details?.durationMs ?? 0;
            const detail = `Fault challenge threw unexpectedly (${execRes.error.code}): ${execRes.error.message}`;
            checks.push({
                name: checkName,
                kind: 'fault',
                passed: false,
                durationMs,
                detail,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: fault.input,
                    errorCode: execRes.error.code,
                    errorMessage: execRes.error.message,
                },
            });
            continue;
        }

        const { output: actualOutput, durationMs } = execRes.data;
        const targetOutputSchema = fault.outputSchemaOverride || blueprint.outputSchema;
        const outCheck = validateSchema(targetOutputSchema, actualOutput, {
            stripUnknown: false,
            tool,
        });
        if (!outCheck.ok) {
            const detail = `Fault challenge output violated outputSchema: ${outCheck.error.message}`;
            checks.push({
                name: checkName,
                kind: 'fault',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: fault.input,
                    actualOutput,
                    schemaIssues: outCheck.error.details?.issues || [],
                },
            });
            continue;
        }

        if (
            fault.expectedOutput !== undefined &&
            canonicalBrickHash(actualOutput) !== canonicalBrickHash(fault.expectedOutput)
        ) {
            const detail = 'Fault challenge output did not match expectedOutput';
            checks.push({
                name: checkName,
                kind: 'fault',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: fault.input,
                    expectedOutput: fault.expectedOutput,
                    actualOutput,
                },
            });
            continue;
        }

        if (isPlainObject(fault.expectedSubset) && !matchesExpectedSubset(actualOutput, fault.expectedSubset)) {
            const detail = 'Fault challenge output did not match expectedSubset';
            checks.push({
                name: checkName,
                kind: 'fault',
                passed: false,
                durationMs,
                detail,
                actualOutput,
            });
            repairHints.push({
                gate: 'checks_and_fault_challenges',
                checkName,
                message: detail,
                counterexample: {
                    input: fault.input,
                    expectedSubset: fault.expectedSubset,
                    actualOutput,
                },
            });
            continue;
        }

        if (typeof fault.assertFn === 'function') {
            let passedAssert = false;
            let assertErrMsg = '';
            try {
                passedAssert = Boolean(await fault.assertFn(actualOutput));
            } catch (err) {
                assertErrMsg = err instanceof Error ? err.message : String(err);
            }
            if (!passedAssert) {
                const detail = assertErrMsg
                    ? `Fault check assertFn threw: ${assertErrMsg}`
                    : 'Fault check assertFn returned false';
                checks.push({
                    name: checkName,
                    kind: 'fault',
                    passed: false,
                    durationMs,
                    detail,
                    actualOutput,
                });
                repairHints.push({
                    gate: 'checks_and_fault_challenges',
                    checkName,
                    message: detail,
                    counterexample: { input: fault.input, actualOutput },
                });
                continue;
            }
        }

        checks.push({
            name: checkName,
            kind: 'fault',
            passed: true,
            durationMs,
            actualOutput,
        });
    }

    const passedCount = checks.filter((c) => c.passed).length;
    const allPassed = passedCount === checks.length && repairHints.length === 0;

    const gates = {
        safety: { passed: true, byteLength: safetyRes.data.byteLength, findings: [] },
        contract: { passed: true, issues: [] },
        checks_and_fault_challenges: {
            passed: allPassed,
            passedCount,
            totalCount: checks.length,
            positiveCount: positiveChecks.length,
            faultChallengeCount: faultChecks.length,
        },
    };

    if (!allPassed) {
        return errorEnvelope(
            'BRICK_VERIFICATION_FAILED',
            `${passedCount} of ${checks.length} check(s) passed`,
            {
                gates,
                checks,
                passedCount,
                totalCount: checks.length,
                faultChallengeCount: faultChecks.length,
                repairHints,
            },
            tool
        );
    }

    const sourceHash = canonicalBrickHash(source);
    const contractHash = canonicalBrickHash({
        inputSchema: inputJsonSchema ?? {},
        outputSchema: outputJsonSchema ?? {},
        bindingSchema: bindingJsonSchema ?? {},
    });
    const rawBlueprintCanon = canonicalizeAuditPayload(blueprint, { tool: 'brick-exchange.hash' });
    const blueprintHash = rawBlueprintCanon.ok
        ? canonicalBrickHash(blueprint)
        : canonicalBrickHash({
              ...blueprint,
              id: blueprintId,
              name: blueprintName,
              summary: blueprintSummary,
              exportName,
              inputSchema: inputJsonSchema ?? {},
              outputSchema: outputJsonSchema ?? {},
              ...(bindingJsonSchema ? { bindingSchema: bindingJsonSchema } : {}),
          });
    const checksHash = canonicalBrickHash(
        checks.map((c) => ({
            name: String(c.name),
            kind: String(c.kind),
            passed: Boolean(c.passed),
        }))
    );

    return okEnvelope(
        tool,
        `All ${checks.length} verification check(s) passed across 3 pre-seal gates`,
        {
            gates,
            checks,
            passedCount: checks.length,
            totalCount: checks.length,
            faultChallengeCount: faultChecks.length,
            blueprintHash,
            contractHash,
            sourceHash,
            checksHash,
            repairHints: [],
        }
    );
}
