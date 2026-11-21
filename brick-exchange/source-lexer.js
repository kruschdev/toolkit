/**
 * @module @krusch/toolkit/brick-exchange/source-lexer
 * @description Zero-cycle leaf module providing hardened JS/TS comment stripping,
 * string/template/regex literal masking, escaped module-specifier decoding,
 * Web-Standard WinterCG/Browser purity scanning, prototype-safe object helpers,
 * and deterministic RFC-8785-style SHA-256 canonical hashing (`INV-LEGO-35`, `INV-LEGO-36`).
 *
 * Copyright (c) 2026 kruschdev
 *
 * Leaf-module invariant: zero imports from sibling `./*.js` files in `lib/brick-exchange/`.
 */

import crypto from 'node:crypto';
import * as nodeModule from 'node:module';

/**
 * Prototype-pollution keys forbidden on untrusted plain objects.
 */
export const FORBIDDEN_KEYS = Object.freeze(
    new Set(['__proto__', 'constructor', 'prototype'])
);

const BASE_NODE_HOST_MODULES = [
    'assert',
    'assert/strict',
    'async_hooks',
    'buffer',
    'child_process',
    'cluster',
    'console',
    'constants',
    'crypto',
    'dgram',
    'diagnostics_channel',
    'dns',
    'dns/promises',
    'domain',
    'events',
    'fs',
    'fs/promises',
    'http',
    'http2',
    'https',
    'inspector',
    'inspector/promises',
    'module',
    'net',
    'os',
    'path',
    'path/posix',
    'path/win32',
    'perf_hooks',
    'process',
    'punycode',
    'querystring',
    'readline',
    'readline/promises',
    'repl',
    'sea',
    'sqlite',
    'stream',
    'stream/consumers',
    'stream/promises',
    'stream/web',
    'string_decoder',
    'sys',
    'test',
    'test/reporters',
    'timers',
    'timers/promises',
    'tls',
    'trace_events',
    'tty',
    'url',
    'util',
    'util/types',
    'v8',
    'vm',
    'wasi',
    'worker_threads',
    'zlib',
];

const runtimeBuiltins = Array.isArray(nodeModule.builtinModules)
    ? nodeModule.builtinModules.map((mod) => (mod.startsWith('node:') ? mod.slice(5) : mod))
    : [];

/**
 * Frozen Set of Node.js built-in host module names (without `node:` prefix).
 */
export const NODE_HOST_BARE_MODULES = Object.freeze(
    new Set([...BASE_NODE_HOST_MODULES, ...runtimeBuiltins])
);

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

/**
 * Check whether `value` is a plain object (`Object.prototype` or `null` prototype).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Recursively inspect `value` for forbidden prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`) or nesting exceeding `maxDepth`.
 * Returns the offending key string (`'__MAX_DEPTH_EXCEEDED__'` on depth overflow),
 * or `null` when clean.
 *
 * @param {unknown} value
 * @param {number} [maxDepth=32]
 * @returns {string | null}
 */
export function hasForbiddenKeyRecursive(value, maxDepth = 32) {
    const safeMaxDepth =
        typeof maxDepth === 'number' && Number.isFinite(maxDepth) && maxDepth >= 0
            ? Math.trunc(maxDepth)
            : 32;
    const seen = new WeakSet();

    function walk(current, depth) {
        if (current === null || typeof current !== 'object') {
            return null;
        }
        if (seen.has(current)) {
            return null;
        }
        if (depth > safeMaxDepth) {
            return '__MAX_DEPTH_EXCEEDED__';
        }
        seen.add(current);
        try {
            if (Array.isArray(current)) {
                for (let i = 0; i < current.length; i += 1) {
                    const nested = walk(current[i], depth + 1);
                    if (nested) return nested;
                }
                return null;
            }
            if (!isPlainObject(current)) {
                return null;
            }
            const ownNames = Object.getOwnPropertyNames(current);
            for (let i = 0; i < ownNames.length; i += 1) {
                const key = ownNames[i];
                if (FORBIDDEN_KEYS.has(key)) {
                    return key;
                }
                const nested = walk(current[key], depth + 1);
                if (nested) return nested;
            }
            return null;
        } finally {
            seen.delete(current);
        }
    }

    return walk(value, 0);
}

/**
 * Define an enumerable, writable, configurable data property on `target` while
 * ignoring prototype-pollution keys (`FORBIDDEN_KEYS`).
 *
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export function defineSafeProp(target, key, value) {
    if (FORBIDDEN_KEYS.has(key)) {
        return target;
    }
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    });
    return target;
}

/**
 * Deep-clone and freeze plain objects/arrays while dropping `FORBIDDEN_KEYS`.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function deepFreezePlain(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return /** @type {any} */ (Object.freeze(value.map((item) => deepFreezePlain(item))));
    }
    const out = {};
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        defineSafeProp(out, key, deepFreezePlain(/** @type {any} */ (value)[key]));
    }
    return /** @type {any} */ (Object.freeze(out));
}

function hasLoneSurrogate(str) {
    if (typeof str.isWellFormed === 'function') {
        return !str.isWellFormed();
    }
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 1 >= str.length) return true;
            const next = str.charCodeAt(i + 1);
            if (next < 0xdc00 || next > 0xdfff) return true;
            i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

function fallbackCanonicalJson(value, seen = new WeakSet()) {
    if (value === null || value === undefined) {
        return 'null';
    }
    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';
    if (t === 'number') {
        if (!Number.isFinite(value)) return JSON.stringify(String(value));
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (t === 'string') return JSON.stringify(value);
    if (t === 'bigint') return JSON.stringify(`${value.toString()}n`);
    if (t === 'symbol' || t === 'function') return JSON.stringify(`[${t}:${String(value)}]`);

    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? JSON.stringify(value.toISOString()) : 'null';
    }

    if (seen.has(/** @type {object} */ (value))) {
        return '"[Circular]"';
    }
    seen.add(/** @type {object} */ (value));
    try {
        if (Array.isArray(value)) {
            const parts = value.map((item) =>
                item === undefined ? 'null' : fallbackCanonicalJson(item, seen)
            );
            return `[${parts.join(',')}]`;
        }
        const obj = /** @type {Record<string, unknown>} */ (value);
        const keys = Object.keys(obj)
            .filter((k) => !FORBIDDEN_KEYS.has(k) && obj[k] !== undefined)
            .sort();
        const entries = keys.map((k) => `${JSON.stringify(k)}:${fallbackCanonicalJson(obj[k], seen)}`);
        return `{${entries.join(',')}}`;
    } finally {
        seen.delete(/** @type {object} */ (value));
    }
}

/**
 * Deterministically serialize a value to RFC-8785-style sorted-key canonical JSON.
 * Falls back to deterministic tagged stringification for `BigInt`, `Symbol`, `Function`,
 * non-finite numbers, or circular structures so callers never crash on untrusted values.
 *
 * @param {unknown} value
 * @param {{ maxDepth?: number }} [options={}]
 * @returns {string}
 */
export function canonicalBrickJson(value, { maxDepth = 64 } = {}) {
    const safeMaxDepth =
        typeof maxDepth === 'number' && Number.isSafeInteger(maxDepth) && maxDepth >= 0
            ? maxDepth
            : 64;
    const ancestors = new Set();

    function serializeStrict(node, depth) {
        if (node === null || node === undefined) {
            return 'null';
        }
        let current = node;
        if (current instanceof Boolean || current instanceof Number || current instanceof String) {
            current = current.valueOf();
        }
        const type = typeof current;
        if (type === 'boolean') {
            return current ? 'true' : 'false';
        }
        if (type === 'number') {
            if (!Number.isFinite(current)) return null;
            if (Object.is(current, -0) || current === 0) return '0';
            return JSON.stringify(current);
        }
        if (type === 'string') {
            if (hasLoneSurrogate(current)) return null;
            return JSON.stringify(current);
        }
        if (type === 'bigint' || type === 'symbol' || type === 'function') {
            return null;
        }
        if (current instanceof Date) {
            const ms = current.getTime();
            if (!Number.isFinite(ms)) return null;
            return JSON.stringify(current.toISOString());
        }
        if (typeof current !== 'object' || ancestors.has(current)) {
            return null;
        }
        const nextDepth = depth + 1;
        if (nextDepth > safeMaxDepth) {
            return null;
        }
        ancestors.add(current);
        try {
            if (Array.isArray(current)) {
                const parts = new Array(current.length);
                for (let i = 0; i < current.length; i += 1) {
                    const elem = current[i] === undefined ? null : current[i];
                    const serializedElem = serializeStrict(elem, nextDepth);
                    if (serializedElem === null) return null;
                    parts[i] = serializedElem;
                }
                return `[${parts.join(',')}]`;
            }
            if (
                current instanceof Map ||
                current instanceof Set ||
                current instanceof WeakMap ||
                current instanceof WeakSet ||
                current instanceof RegExp ||
                typeof (/** @type {any} */ (current).then) === 'function'
            ) {
                return null;
            }
            const ownNames = Object.getOwnPropertyNames(current);
            for (let i = 0; i < ownNames.length; i += 1) {
                if (FORBIDDEN_KEYS.has(ownNames[i])) {
                    return null;
                }
            }
            const obj = /** @type {Record<string, unknown>} */ (current);
            const keys = Object.keys(obj).sort();
            const parts = [];
            for (let i = 0; i < keys.length; i += 1) {
                const k = keys[i];
                if (hasLoneSurrogate(k)) return null;
                const val = obj[k];
                if (val === undefined) continue;
                const serializedVal = serializeStrict(val, nextDepth);
                if (serializedVal === null) return null;
                parts.push(`${JSON.stringify(k)}:${serializedVal}`);
            }
            return `{${parts.join(',')}}`;
        } finally {
            ancestors.delete(current);
        }
    }

    const strictJson = serializeStrict(value, 0);
    if (strictJson !== null) {
        return strictJson;
    }
    return fallbackCanonicalJson(value);
}

/**
 * Compute a deterministic 64-character lowercase SHA-256 hex digest.
 * Hashes raw UTF-8 bytes directly when `value` is a string; otherwise hashes `canonicalBrickJson(value)`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalBrickHash(value) {
    if (typeof value === 'string') {
        return crypto.createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
    }
    const serialized = canonicalBrickJson(value, { maxDepth: 64 });
    return crypto.createHash('sha256').update(Buffer.from(serialized, 'utf8')).digest('hex');
}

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

function consumeTemplateChunk(source, startIdx, out, templateBraceStack, currentBraceDepth, maskLiterals) {
    const len = source.length;
    let i = startIdx;
    while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
            if (maskLiterals) {
                out.push(' ', source[i + 1] === '\n' || source[i + 1] === '\r' ? source[i + 1] : ' ');
            } else {
                out.push(c, source[i + 1]);
            }
            i += 2;
            continue;
        }
        if (c === '`') {
            out.push('`');
            return i + 1;
        }
        if (c === '$' && source[i + 1] === '{') {
            out.push('$', '{');
            templateBraceStack.push(currentBraceDepth);
            return i + 2;
        }
        if (maskLiterals) {
            out.push(c === '\n' || c === '\r' ? c : ' ');
        } else {
            out.push(c);
        }
        i += 1;
    }
    return i;
}

function isStatementStartContext(prevToken, braceStack) {
    return (
        prevToken === '' ||
        prevToken === ';' ||
        prevToken === 'block-}' ||
        prevToken === 'control-)' ||
        prevToken === 'kw:else' ||
        prevToken === 'kw:do' ||
        prevToken === 'kw:export' ||
        prevToken === 'kw:default' ||
        (prevToken === '{' && braceStack[braceStack.length - 1] === 'block')
    );
}

/**
 * Shared control-header-aware and member-access-aware JS/TS lexical pass.
 *
 * Fixes `SEC-02`:
 * 1. Tracks `parenStack` (`'control-header'` vs `'fn-decl-params'` vs `'expr'`) so closing `)`
 *    of `if (...)`, `while (...)`, `for (...)`, `for await (...)`, or `with (...)` sets
 *    `canStartRegex = true`, preventing control-header regexes containing escaped slashes
 *    and stars from desynchronizing into a fake block comment.
 * 2. Tracks `braceStack` (`'block'` vs `'expr'`) so closing `}` of block statements or function/class
 *    declarations sets `canStartRegex = true` while object/function expressions set `canStartRegex = false`.
 * 3. Tracks `prevToken === '.'` (from `.` and `?.`) so member property names (`obj.in`, `obj?.for`)
 *    never trigger `REGEX_PRECEDING_KEYWORDS` or `CONTROL_HEADER_KEYWORDS`.
 *
 * @param {string} source
 * @param {{ stripComments: boolean, maskLiterals: boolean }} mode
 * @returns {string}
 */
function runJsLexicalPass(source, { stripComments, maskLiterals }) {
    const text = String(source ?? '');
    const len = text.length;
    const out = [];

    let i = 0;
    let canStartRegex = true;
    let prevToken = '';
    let pendingControlParen = false;
    let fnDeclPending = false;
    let fnDeclHeaderClosed = false;
    let classDeclPending = false;

    const parenStack = [];
    const braceStack = [];
    const templateBraceStack = [];

    while (i < len) {
        const ch = text[i];
        const next = i + 1 < len ? text[i + 1] : '';

        // Single-line `//` comment
        if (ch === '/' && next === '/') {
            if (stripComments) {
                out.push(' ', ' ');
                i += 2;
                while (i < len && text[i] !== '\n') {
                    out.push(text[i] === '\r' ? '\r' : ' ');
                    i += 1;
                }
            } else {
                out.push('/', '/');
                i += 2;
                while (i < len && text[i] !== '\n') {
                    out.push(text[i]);
                    i += 1;
                }
            }
            continue;
        }

        // Multi-line `/* ... */` comment
        if (ch === '/' && next === '*') {
            if (stripComments) {
                out.push(' ', ' ');
                i += 2;
                while (i < len) {
                    if (text[i] === '*' && text[i + 1] === '/') {
                        out.push(' ', ' ');
                        i += 2;
                        break;
                    }
                    out.push(text[i] === '\n' || text[i] === '\r' ? text[i] : ' ');
                    i += 1;
                }
            } else {
                out.push('/', '*');
                i += 2;
                while (i < len) {
                    if (text[i] === '*' && text[i + 1] === '/') {
                        out.push('*', '/');
                        i += 2;
                        break;
                    }
                    out.push(text[i]);
                    i += 1;
                }
            }
            continue;
        }

        // Whitespace (preserves `prevToken`, `pendingControlParen`, etc.)
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
            out.push(ch);
            i += 1;
            continue;
        }

        // Single or double quoted string literal
        if (ch === "'" || ch === '"') {
            const quote = ch;
            out.push(quote);
            i += 1;
            while (i < len) {
                const c = text[i];
                if (c === '\\' && i + 1 < len) {
                    if (maskLiterals) {
                        out.push(' ', text[i + 1] === '\n' || text[i + 1] === '\r' ? text[i + 1] : ' ');
                    } else {
                        out.push(c, text[i + 1]);
                    }
                    i += 2;
                    continue;
                }
                if (c === quote) {
                    out.push(quote);
                    i += 1;
                    break;
                }
                if (maskLiterals) {
                    out.push(c === '\n' || c === '\r' ? c : ' ');
                } else {
                    out.push(c);
                }
                i += 1;
            }
            canStartRegex = false;
            pendingControlParen = false;
            fnDeclPending = false;
            prevToken = 'str';
            continue;
        }

        // Template literal start
        if (ch === '`') {
            out.push('`');
            i += 1;
            const depthBefore = templateBraceStack.length;
            i = consumeTemplateChunk(text, i, out, templateBraceStack, braceStack.length, maskLiterals);
            if (templateBraceStack.length > depthBefore) {
                canStartRegex = true;
                prevToken = '${';
            } else {
                canStartRegex = false;
                prevToken = 'tmpl';
            }
            pendingControlParen = false;
            fnDeclPending = false;
            continue;
        }

        // Closing `}` of a `${ ... }` template expression
        if (
            ch === '}' &&
            templateBraceStack.length > 0 &&
            braceStack.length === templateBraceStack[templateBraceStack.length - 1]
        ) {
            templateBraceStack.pop();
            out.push('}');
            i += 1;
            const depthBefore = templateBraceStack.length;
            i = consumeTemplateChunk(text, i, out, templateBraceStack, braceStack.length, maskLiterals);
            if (templateBraceStack.length > depthBefore) {
                canStartRegex = true;
                prevToken = '${';
            } else {
                canStartRegex = false;
                prevToken = 'tmpl';
            }
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            continue;
        }

        // Regex literal
        if (ch === '/' && canStartRegex && next !== '/' && next !== '*') {
            out.push('/');
            i += 1;
            let inCharClass = false;
            while (i < len) {
                const c = text[i];
                if (c === '\\' && i + 1 < len) {
                    if (maskLiterals) {
                        out.push(' ', text[i + 1] === '\n' || text[i + 1] === '\r' ? text[i + 1] : ' ');
                    } else {
                        out.push(c, text[i + 1]);
                    }
                    i += 2;
                    continue;
                }
                if (c === '[') {
                    inCharClass = true;
                    out.push(maskLiterals ? ' ' : c);
                    i += 1;
                    continue;
                }
                if (c === ']') {
                    inCharClass = false;
                    out.push(maskLiterals ? ' ' : c);
                    i += 1;
                    continue;
                }
                if (c === '/' && !inCharClass) {
                    out.push('/');
                    i += 1;
                    while (i < len && isIdentPart(text.charCodeAt(i))) {
                        out.push(text[i]);
                        i += 1;
                    }
                    break;
                }
                if (c === '\n' || c === '\r') {
                    out.push(c);
                    i += 1;
                    break;
                }
                out.push(maskLiterals ? ' ' : c);
                i += 1;
            }
            canStartRegex = false;
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            prevToken = 'regex';
            continue;
        }

        // Identifiers & keywords
        if (isIdentStart(ch.charCodeAt(0))) {
            const start = i;
            while (i < len && isIdentPart(text.charCodeAt(i))) {
                out.push(text[i]);
                i += 1;
            }
            const word = text.slice(start, i);
            const isMemberAccess = prevToken === '.';

            if (isMemberAccess) {
                canStartRegex = false;
                pendingControlParen = false;
                fnDeclPending = false;
                prevToken = 'ident';
                continue;
            }

            const atStmtStart = isStatementStartContext(prevToken, braceStack);

            if (word === 'function') {
                fnDeclPending = atStmtStart || prevToken === 'async-stmt';
                fnDeclHeaderClosed = false;
            } else if (word === 'class') {
                classDeclPending = atStmtStart;
            }

            if (CONTROL_HEADER_KEYWORDS.has(word)) {
                pendingControlParen = true;
            } else if (word === 'await' && pendingControlParen) {
                pendingControlParen = true;
            } else {
                pendingControlParen = false;
            }

            canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);

            if (word === 'async' && atStmtStart) {
                prevToken = 'async-stmt';
            } else if (
                word === 'else' ||
                word === 'do' ||
                word === 'try' ||
                word === 'finally' ||
                word === 'export' ||
                word === 'default'
            ) {
                prevToken = `kw:${word}`;
            } else {
                prevToken = 'ident';
            }
            continue;
        }

        // Numbers (including leading digit `0-9` or leading decimal `.5`)
        if (ch >= '0' && ch <= '9') {
            while (i < len && (isIdentPart(text.charCodeAt(i)) || text[i] === '.')) {
                if (
                    (text[i] === 'e' || text[i] === 'E') &&
                    (text[i + 1] === '+' || text[i + 1] === '-')
                ) {
                    out.push(text[i], text[i + 1]);
                    i += 2;
                    continue;
                }
                out.push(text[i]);
                i += 1;
            }
            canStartRegex = false;
            pendingControlParen = false;
            fnDeclPending = false;
            prevToken = 'num';
            continue;
        }

        // Optional chaining `?.` (when not ternary `?.5` number)
        if (ch === '?' && next === '.' && !(text[i + 2] >= '0' && text[i + 2] <= '9')) {
            out.push('?', '.');
            i += 2;
            canStartRegex = false;
            pendingControlParen = false;
            prevToken = '.';
            continue;
        }

        // Spread `...`, decimal `.5`, or member access `.`
        if (ch === '.') {
            if (next === '.' && text[i + 2] === '.') {
                out.push('.', '.', '.');
                i += 3;
                canStartRegex = true;
                pendingControlParen = false;
                prevToken = '...';
                continue;
            }
            if (next >= '0' && next <= '9') {
                out.push('.');
                i += 1;
                while (i < len && isIdentPart(text.charCodeAt(i))) {
                    if (
                        (text[i] === 'e' || text[i] === 'E') &&
                        (text[i + 1] === '+' || text[i + 1] === '-')
                    ) {
                        out.push(text[i], text[i + 1]);
                        i += 2;
                        continue;
                    }
                    out.push(text[i]);
                    i += 1;
                }
                canStartRegex = false;
                pendingControlParen = false;
                prevToken = 'num';
                continue;
            }
            out.push('.');
            i += 1;
            canStartRegex = false;
            pendingControlParen = false;
            prevToken = '.';
            continue;
        }

        // Arrow `=>`
        if (ch === '=' && next === '>') {
            out.push('=', '>');
            i += 2;
            canStartRegex = true;
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            prevToken = '=>';
            continue;
        }

        // Increment `++` / Decrement `--`
        if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
            out.push(ch, next);
            i += 2;
            canStartRegex = false;
            pendingControlParen = false;
            prevToken = 'postfix';
            continue;
        }

        // Parentheses `(` and `)`
        if (ch === '(') {
            if (pendingControlParen) {
                parenStack.push('control-header');
                pendingControlParen = false;
            } else if (fnDeclPending) {
                parenStack.push('fn-decl-params');
                fnDeclPending = false;
            } else {
                parenStack.push('expr');
            }
            out.push('(');
            i += 1;
            canStartRegex = true;
            prevToken = '(';
            continue;
        }

        if (ch === ')') {
            const frame = parenStack.length > 0 ? parenStack.pop() : 'expr';
            out.push(')');
            i += 1;
            pendingControlParen = false;
            if (frame === 'control-header') {
                canStartRegex = true;
                prevToken = 'control-)';
            } else if (frame === 'fn-decl-params') {
                canStartRegex = false;
                fnDeclHeaderClosed = true;
                prevToken = 'fn-decl-)';
            } else {
                canStartRegex = false;
                prevToken = ')';
            }
            continue;
        }

        // Braces `{` and `}`
        if (ch === '{') {
            const isBlock =
                isStatementStartContext(prevToken, braceStack) ||
                prevToken === 'fn-decl-)' ||
                prevToken === '=>' ||
                fnDeclHeaderClosed ||
                classDeclPending ||
                prevToken === 'kw:try' ||
                prevToken === 'kw:finally';
            braceStack.push(isBlock ? 'block' : 'expr');
            out.push('{');
            i += 1;
            canStartRegex = true;
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            prevToken = '{';
            continue;
        }

        if (ch === '}') {
            const bFrame = braceStack.length > 0 ? braceStack.pop() : 'block';
            out.push('}');
            i += 1;
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            if (bFrame === 'block') {
                canStartRegex = true;
                prevToken = 'block-}';
            } else {
                canStartRegex = false;
                prevToken = 'expr-}';
            }
            continue;
        }

        // Brackets `[` and `]`
        if (ch === '[') {
            out.push('[');
            i += 1;
            canStartRegex = true;
            pendingControlParen = false;
            prevToken = '[';
            continue;
        }

        if (ch === ']') {
            out.push(']');
            i += 1;
            canStartRegex = false;
            pendingControlParen = false;
            prevToken = ']';
            continue;
        }

        // Semicolon `;`
        if (ch === ';') {
            out.push(';');
            i += 1;
            canStartRegex = true;
            pendingControlParen = false;
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            prevToken = ';';
            continue;
        }

        // Generator `*` after `function` preserves `fnDeclPending`
        if (ch === '*' && fnDeclPending) {
            out.push('*');
            i += 1;
            canStartRegex = true;
            prevToken = '*';
            continue;
        }

        // All other punctuation / operators
        out.push(ch);
        i += 1;
        canStartRegex = true;
        pendingControlParen = false;
        if (!fnDeclPending && !fnDeclHeaderClosed && !classDeclPending) {
            prevToken = 'op';
        } else if (ch === '=') {
            fnDeclPending = false;
            fnDeclHeaderClosed = false;
            classDeclPending = false;
            prevToken = '=';
        } else {
            prevToken = 'op';
        }
    }

    return out.join('');
}

/**
 * Strip single-line (`//`) and multi-line (`/* ... * /`) JS/TS comments while preserving
 * string, template, and regex literals as well as exact character/line offsets.
 *
 * @param {string} source
 * @returns {string}
 */
export function stripJsCommentsPreservingLiterals(source) {
    return runJsLexicalPass(source, { stripComments: true, maskLiterals: false });
}

/**
 * Alias of `stripJsCommentsPreservingLiterals` for backward compatibility.
 *
 * @param {string} source
 * @returns {string}
 */
export const stripCommentsPreservingLiterals = stripJsCommentsPreservingLiterals;

/**
 * Replace string, template-chunk, and regex-body interiors with spaces while preserving
 * quotes, `${ ... }` interpolation expressions, and line breaks.
 *
 * @param {string} commentStrippedCode
 * @returns {string}
 */
export function maskStringAndTemplateBodies(commentStrippedCode) {
    return runJsLexicalPass(commentStrippedCode, { stripComments: true, maskLiterals: true });
}

/**
 * Decode JS/TS string literal escape sequences (`\xHH`, `\uHHHH`, `\u{H...}`, and `\<ch>`)
 * inside raw module specifiers or property-key literals so `\u006eode:fs` resolves to `'node:fs'`
 * and `'f\x73'` resolves to `'fs'`.
 *
 * @param {string} rawLiteralInterior
 * @returns {{ decoded: string, hasInvalidEscape: boolean }}
 */
export function decodeJsStringSpecifier(rawLiteralInterior) {
    if (typeof rawLiteralInterior !== 'string') {
        return { decoded: '', hasInvalidEscape: true };
    }
    const len = rawLiteralInterior.length;
    let out = '';
    let hasInvalidEscape = false;
    let i = 0;

    while (i < len) {
        const ch = rawLiteralInterior[i];
        if (ch !== '\\') {
            out += ch;
            i += 1;
            continue;
        }
        if (i + 1 >= len) {
            hasInvalidEscape = true;
            break;
        }
        const esc = rawLiteralInterior[i + 1];

        // Line continuations
        if (esc === '\r') {
            i += rawLiteralInterior[i + 2] === '\n' ? 3 : 2;
            continue;
        }
        if (esc === '\n' || esc === '\u2028' || esc === '\u2029') {
            i += 2;
            continue;
        }

        // Hex escape `\xHH`
        if (esc === 'x') {
            const hex2 = rawLiteralInterior.slice(i + 2, i + 4);
            if (/^[0-9A-Fa-f]{2}$/.test(hex2)) {
                out += String.fromCharCode(Number.parseInt(hex2, 16));
                i += 4;
            } else {
                hasInvalidEscape = true;
                out += rawLiteralInterior.slice(i, i + 2);
                i += 2;
            }
            continue;
        }

        // Unicode escape `\u{H...}` or `\uHHHH`
        if (esc === 'u') {
            if (rawLiteralInterior[i + 2] === '{') {
                const closeBrace = rawLiteralInterior.indexOf('}', i + 3);
                if (closeBrace > i + 2) {
                    const hexCode = rawLiteralInterior.slice(i + 3, closeBrace);
                    if (/^[0-9A-Fa-f]{1,6}$/.test(hexCode)) {
                        const cp = Number.parseInt(hexCode, 16);
                        if (cp <= 0x10ffff) {
                            out += String.fromCodePoint(cp);
                            i = closeBrace + 1;
                            continue;
                        }
                    }
                }
                hasInvalidEscape = true;
                out += rawLiteralInterior.slice(i, i + 2);
                i += 2;
                continue;
            }
            const hex4 = rawLiteralInterior.slice(i + 2, i + 6);
            if (/^[0-9A-Fa-f]{4}$/.test(hex4)) {
                out += String.fromCharCode(Number.parseInt(hex4, 16));
                i += 6;
            } else {
                hasInvalidEscape = true;
                out += rawLiteralInterior.slice(i, i + 2);
                i += 2;
            }
            continue;
        }

        // Strict-mode invalid legacy octal / `\8` / `\9` escapes
        if (esc >= '1' && esc <= '9') {
            hasInvalidEscape = true;
            out += esc;
            i += 2;
            continue;
        }
        if (esc === '0') {
            const afterZero = rawLiteralInterior[i + 2];
            if (afterZero >= '0' && afterZero <= '9') {
                hasInvalidEscape = true;
                out += '\0';
                i += 2;
                continue;
            }
            out += '\0';
            i += 2;
            continue;
        }

        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'v') out += '\v';
        else out += esc;
        i += 2;
    }

    return { decoded: out, hasInvalidEscape };
}

function stripTypeOnlyDeclarations(commentStripped) {
    return commentStripped
        .replace(
            /\bimport\s+type\s+(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^;]*?\}|[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*(['"`])(?:\\.|(?!\1)[\s\S])*?\1\s*;?/g,
            ' '
        )
        .replace(
            /\bexport\s+type\s+\{[^;]*?\}(?:\s+from\s*(['"`])(?:\\.|(?!\1)[\s\S])*?\1)?\s*;?/g,
            ' '
        );
}

/**
 * Inspect JS/TS source code for Web-Standard WinterCG/Browser purity (`INV-LEGO-36`).
 *
 * @param {string} source
 * @param {{ allowBuffer?: boolean }} [options={}]
 * @returns {{ pure: boolean, violations: string[] }}
 */
export function isWebStandardPureSource(source, { allowBuffer = false } = {}) {
    if (typeof source !== 'string') {
        return { pure: false, violations: ['Source must be a string'] };
    }
    if (source.trim().length === 0) {
        return { pure: true, violations: [] };
    }

    const violations = [];
    const pushViolation = (msg) => {
        if (!violations.includes(msg)) {
            violations.push(msg);
        }
    };

    const commentStripped = stripTypeOnlyDeclarations(stripJsCommentsPreservingLiterals(source));

    const inspectSpecifier = (rawSpec, quoteChar, kind) => {
        if (quoteChar === '`' && rawSpec.includes('${')) {
            pushViolation(`Template-interpolated ${kind} specifier is incompatible with Web-Standard purity verification`);
            return;
        }
        const { decoded, hasInvalidEscape } = decodeJsStringSpecifier(rawSpec);
        if (hasInvalidEscape) {
            pushViolation(`Invalid backslash escape in ${kind} specifier is incompatible with Web-Standard runtimes`);
            return;
        }
        const spec = decoded.trim();
        if (!spec) return;
        if (spec.startsWith('node:') || spec.startsWith('bun:') || spec.startsWith('deno:')) {
            pushViolation(`Host builtin ${kind} "${spec}" is incompatible with Web-Standard runtimes`);
            return;
        }
        const baseMod = spec.split('/')[0];
        if (NODE_HOST_BARE_MODULES.has(spec) || NODE_HOST_BARE_MODULES.has(baseMod)) {
            pushViolation(`Bare Node host module ${kind} "${spec}" is incompatible with Web-Standard runtimes`);
        }
    };

    let match;
    const staticImportRe = /\bimport\s+(?!type\b)[^;'"`]*?\bfrom\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((match = staticImportRe.exec(commentStripped)) !== null) {
        inspectSpecifier(match[2], match[1], 'import');
    }

    const sideEffectImportRe = /\bimport\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((match = sideEffectImportRe.exec(commentStripped)) !== null) {
        inspectSpecifier(match[2], match[1], 'import');
    }

    const reExportRe =
        /\bexport\s+(?!type\b)(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^;]*?\})\s*from\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((match = reExportRe.exec(commentStripped)) !== null) {
        inspectSpecifier(match[2], match[1], 're-export');
    }

    const dynImportLitRe = /(?<!(?:\.\s*|\?\.\s*|function\s+))\bimport\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((match = dynImportLitRe.exec(commentStripped)) !== null) {
        inspectSpecifier(match[2], match[1], 'dynamic import()');
    }

    const requireLitRe = /(?<!(?:\.\s*|\?\.\s*|function\s+))\brequire\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    while ((match = requireLitRe.exec(commentStripped)) !== null) {
        inspectSpecifier(match[2], match[1], 'require()');
        pushViolation('CommonJS require() is incompatible with Web-Standard runtimes');
    }

    // Check decoded string-literal bracket property lookups (`g['\x70rocess']`, `g['Buffer']`, etc.)
    const bracketStrRe = /\[\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1\s*\]/g;
    while ((match = bracketStrRe.exec(commentStripped)) !== null) {
        if (match[1] === '`' && match[2].includes('${')) continue;
        const { decoded } = decodeJsStringSpecifier(match[2]);
        const prop = decoded.trim();
        if (prop === 'process') {
            pushViolation('Node host process access is incompatible with Web-Standard runtimes');
        } else if (!allowBuffer && prop === 'Buffer') {
            pushViolation('Node Buffer API is incompatible with Web-Standard runtimes; use Uint8Array/TextEncoder');
        } else if (prop === 'Deno' || prop === 'Bun') {
            pushViolation(`Host-specific ${prop} global is incompatible with portable Web-Standard runtimes`);
        }
    }

    const codeWithoutStringLiterals = maskStringAndTemplateBodies(commentStripped);

    if (
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\bimport\s*\(\s*(?!(?:['"][\s]*['"]|`[\s]*`)\s*(?:,|\)))/.test(
            codeWithoutStringLiterals
        )
    ) {
        pushViolation('Non-literal dynamic import() is incompatible with Web-Standard purity verification');
    }

    if (
        /(?<!(?:\.\s*|\?\.\s*|function\s+))\brequire\s*\(/.test(codeWithoutStringLiterals) ||
        /\bcreateRequire\s*\(/.test(codeWithoutStringLiterals)
    ) {
        pushViolation('Non-literal or CommonJS require() is incompatible with Web-Standard runtimes');
    }

    if (/\b(?:globalThis|global|self|window)\s*(?:\?\.)?\s*\[/.test(codeWithoutStringLiterals)) {
        pushViolation('Computed or bracket indexing on globalThis/global/self/window is incompatible with Web-Standard purity verification');
    }

    if (
        /(?<!(?:function\s+|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+))\bprocess\b(?!\s*:)/.test(
            codeWithoutStringLiterals
        ) ||
        /(?:\.\s*|\?\.\s*)process\b/.test(codeWithoutStringLiterals) ||
        /\b(?:const|let|var)\s*\{[^}]*\bprocess\b[^}]*\}\s*=/.test(codeWithoutStringLiterals)
    ) {
        pushViolation('Node host process access is incompatible with Web-Standard runtimes');
    }

    if (
        /(?<!(?:\.\s*|\?\.\s*|const\s+|let\s+|var\s+|function\s+))\b(?:__dirname|__filename)\b(?!\s*:)/.test(
            codeWithoutStringLiterals
        ) ||
        /\bimport\s*\.\s*meta\s*(?:\?\.)?\s*\.\s*(?:dirname|filename)\b/.test(codeWithoutStringLiterals)
    ) {
        pushViolation('Node host __dirname/__filename access is incompatible with Web-Standard runtimes');
    }

    if (
        !allowBuffer &&
        (/(?<!(?:interface\s+|type\s+|class\s+|function\s+|const\s+|let\s+|var\s+))\bBuffer\b(?!\s*:)/.test(
            codeWithoutStringLiterals
        ) ||
            /(?:\.\s*|\?\.\s*)Buffer\b/.test(codeWithoutStringLiterals) ||
            /\bnew\s+Buffer\s*\(/.test(codeWithoutStringLiterals) ||
            /\b(?:const|let|var)\s*\{[^}]*\bBuffer\b[^}]*\}\s*=/.test(codeWithoutStringLiterals))
    ) {
        pushViolation('Node Buffer API is incompatible with Web-Standard runtimes; use Uint8Array/TextEncoder');
    }

    if (
        /(?<!(?:interface\s+|type\s+|class\s+|function\s+|const\s+|let\s+|var\s+))\b(?:Deno|Bun)\b(?!\s*:)/.test(
            codeWithoutStringLiterals
        ) ||
        /(?:\.\s*|\?\.\s*)(?:Deno|Bun)\b/.test(codeWithoutStringLiterals) ||
        /\b(?:const|let|var)\s*\{[^}]*\b(?:Deno|Bun)\b[^}]*\}\s*=/.test(codeWithoutStringLiterals)
    ) {
        pushViolation('Host-specific Deno/Bun runtime APIs are incompatible with portable Web-Standard runtimes');
    }

    return {
        pure: violations.length === 0,
        violations,
    };
}
