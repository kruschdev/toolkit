/**
 * @module treesitter
 * @description Portable WebAssembly Tree-sitter CST/AST engine covering 10 languages and
 * 14 enterprise source extensions with zero native C++ `.node` bindings (`INV-LEGO-01`).
 *
 * Gracefully degrades with `TREESITTER_WASM_UNAVAILABLE` when optional `web-tree-sitter` /
 * `tree-sitter-wasms` packages are absent, and supports custom `wasmDir` / `searchRoots`
 * resolution across monorepo workspaces.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { okEnvelope, errorEnvelope } from './http.js';

const localRequire = createRequire(import.meta.url);

export const TREE_SITTER_GRAMMAR_BY_EXTENSION = Object.freeze({
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.py': 'python',
    '.php': 'php',
    '.java': 'java',
    '.cs': 'c_sharp',
    '.go': 'go',
    '.rb': 'ruby',
    '.rs': 'rust',
    '.kt': 'kotlin',
});

export const SUPPORTED_TREESITTER_EXTENSIONS = Object.freeze(
    Object.keys(TREE_SITTER_GRAMMAR_BY_EXTENSION)
);

const ALL_GRAMMAR_NAMES = Object.freeze([
    ...new Set(Object.values(TREE_SITTER_GRAMMAR_BY_EXTENSION)),
]);

let ParserClass = null;
let parserInstance = null;
/** @type {Map<string, any>} */
const loadedLanguages = new Map();
let activeWasmDir = '';
let runtimeReady = false;
let runtimeInitPromise = null;

/**
 * Locate `web-tree-sitter` and `tree-sitter-wasms/out` across standard `node_modules`
 * resolution or explicit caller `searchRoots` / `wasmDir`.
 *
 * @param {object} [options={}]
 * @param {string} [options.wasmDir]
 * @param {string[]} [options.searchRoots]
 * @returns {Promise<{ ParserMod: any, wasmDir: string } | null>}
 */
async function resolveTreeSitterDependencies(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const candidateRoots = [];
    if (Array.isArray(opts.searchRoots)) {
        for (const root of opts.searchRoots) {
            if (typeof root === 'string' && root.trim()) {
                candidateRoots.push(path.resolve(root.trim()));
            }
        }
    }
    const envWasmDir =
        typeof process.env.TREESITTER_WASM_DIR === 'string' &&
        process.env.TREESITTER_WASM_DIR.trim()
            ? path.resolve(process.env.TREESITTER_WASM_DIR.trim())
            : '';

    const candidateRequirers = [localRequire];
    const cwdPkg = path.join(process.cwd(), 'package.json');
    if (fs.existsSync(cwdPkg)) {
        try {
            candidateRequirers.push(createRequire(cwdPkg));
        } catch {
            // Ignore
        }
    }
    for (const root of candidateRoots) {
        const rootPkg = path.join(root, 'package.json');
        if (fs.existsSync(rootPkg)) {
            try {
                candidateRequirers.push(createRequire(rootPkg));
            } catch {
                // Ignore
            }
        }
    }

    let resolvedParserEntry = '';
    for (const req of candidateRequirers) {
        try {
            resolvedParserEntry = req.resolve('web-tree-sitter');
            if (resolvedParserEntry) break;
        } catch {
            // Try next root
        }
    }

    let resolvedWasmOut =
        typeof opts.wasmDir === 'string' && opts.wasmDir.trim()
            ? path.resolve(opts.wasmDir.trim())
            : envWasmDir;

    if (!resolvedWasmOut) {
        for (const req of candidateRequirers) {
            try {
                const pkgJsonPath = req.resolve('tree-sitter-wasms/package.json');
                const outCandidate = path.join(path.dirname(pkgJsonPath), 'out');
                if (fs.existsSync(outCandidate)) {
                    resolvedWasmOut = outCandidate;
                    break;
                }
            } catch {
                // Try next root
            }
        }
    }

    if (!resolvedParserEntry || !resolvedWasmOut || !fs.existsSync(resolvedWasmOut)) {
        return null;
    }

    const imported = await import(pathToFileURL(resolvedParserEntry).href);
    const ParserMod = imported.default || imported.Parser || imported;
    if (!ParserMod || typeof ParserMod.init !== 'function') {
        return null;
    }

    return { ParserMod, wasmDir: resolvedWasmOut };
}

/**
 * Initialize `web-tree-sitter` and preload all 11 WebAssembly language grammars once per process.
 * Never throws; returns `okEnvelope` when ready or `errorEnvelope('TREESITTER_WASM_UNAVAILABLE', ...)`
 * when optional WASM packages are not installed.
 *
 * @param {object} [options={}]
 * @param {string} [options.wasmDir] - Explicit directory containing `tree-sitter-<lang>.wasm` files
 * @param {string[]} [options.searchRoots] - Additional project directories to probe for `node_modules`
 * @param {string} [options.tool='treesitter.init'] - Originating tool identifier
 */
export async function initTreeSitterRuntime(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeTool =
        typeof opts.tool === 'string' && opts.tool.trim()
            ? opts.tool.trim()
            : 'treesitter.init';

    if (runtimeReady && parserInstance && loadedLanguages.size === ALL_GRAMMAR_NAMES.length) {
        return okEnvelope(
            safeTool,
            `Tree-sitter WASM runtime ready (${loadedLanguages.size} grammars cached).`,
            {
                ready: true,
                astEngine: 'web-tree-sitter-wasm',
                wasmDir: activeWasmDir,
                grammars: [...loadedLanguages.keys()],
            }
        );
    }

    if (!runtimeInitPromise) {
        runtimeInitPromise = (async () => {
            const deps = await resolveTreeSitterDependencies(opts);
            if (!deps) {
                const missingErr = new Error(
                    'Optional web-tree-sitter / tree-sitter-wasms packages are not installed in search paths.'
                );
                /** @type {any} */ (missingErr).code = 'TREESITTER_WASM_UNAVAILABLE';
                throw missingErr;
            }
            const { ParserMod, wasmDir } = deps;
            await ParserMod.init();
            for (const grammarName of ALL_GRAMMAR_NAMES) {
                if (!loadedLanguages.has(grammarName)) {
                    const wasmPath = path.join(wasmDir, `tree-sitter-${grammarName}.wasm`);
                    const lang = await ParserMod.Language.load(wasmPath);
                    loadedLanguages.set(grammarName, lang);
                }
            }
            ParserClass = ParserMod;
            if (!parserInstance) {
                parserInstance = new ParserClass();
            }
            activeWasmDir = wasmDir;
            runtimeReady = true;
        })().catch((err) => {
            runtimeInitPromise = null;
            throw err;
        });
    }

    try {
        await runtimeInitPromise;
        return okEnvelope(
            safeTool,
            `Initialized Tree-sitter WASM runtime across ${loadedLanguages.size} grammars.`,
            {
                ready: true,
                astEngine: 'web-tree-sitter-wasm',
                wasmDir: activeWasmDir,
                grammars: [...loadedLanguages.keys()],
            }
        );
    } catch (err) {
        const errCode =
            err?.code === 'TREESITTER_WASM_UNAVAILABLE'
                ? 'TREESITTER_WASM_UNAVAILABLE'
                : 'TREESITTER_INIT_FAILED';
        return errorEnvelope(
            errCode,
            err instanceof Error ? err.message : 'Failed to initialize Tree-sitter WASM runtime.',
            null,
            safeTool
        );
    }
}

/**
 * Return whether the WASM parser and all 11 language grammars are loaded in memory.
 *
 * @returns {boolean}
 */
export function isTreeSitterReady() {
    return Boolean(runtimeReady && parserInstance && loadedLanguages.size === ALL_GRAMMAR_NAMES.length);
}

/**
 * Resolve the Tree-sitter grammar identifier for a file path or extension, or `null` if unsupported.
 *
 * @param {string} [filePath='']
 * @returns {string | null}
 */
export function resolveTreeSitterLanguage(filePath = '') {
    const raw = String(filePath || '').trim().toLowerCase();
    if (!raw) return null;
    const ext = raw.startsWith('.') && !raw.slice(1).includes('.') ? raw : path.extname(raw);
    return TREE_SITTER_GRAMMAR_BY_EXTENSION[ext] || null;
}

function decodeJsStringLiteral(rawText = '') {
    const text = String(rawText || '').trim();
    if (!text) return '';
    let inner = text;
    if (
        (text.startsWith('"') && text.endsWith('"')) ||
        (text.startsWith("'") && text.endsWith("'")) ||
        (text.startsWith('`') && text.endsWith('`'))
    ) {
        inner = text.slice(1, -1);
    } else if (text.startsWith('r"') || text.startsWith("r'")) {
        return text.slice(2, -1);
    }
    if (!inner.includes('\\')) return inner;
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\' || i + 1 >= inner.length) {
            out += ch;
            continue;
        }
        const next = inner[i + 1];
        if (next === '\r' && inner[i + 2] === '\n') {
            i += 2;
            continue;
        }
        if (next === '\n' || next === '\r' || next === '\u2028' || next === '\u2029') {
            i += 1;
            continue;
        }
        switch (next) {
            case 'n':
                out += '\n';
                i += 1;
                break;
            case 'r':
                out += '\r';
                i += 1;
                break;
            case 't':
                out += '\t';
                i += 1;
                break;
            case 'b':
                out += '\b';
                i += 1;
                break;
            case 'f':
                out += '\f';
                i += 1;
                break;
            case 'v':
                out += '\v';
                i += 1;
                break;
            case '0':
                out += '\0';
                i += 1;
                break;
            case '\\':
            case "'":
            case '"':
            case '`':
                out += next;
                i += 1;
                break;
            case 'x': {
                const hex = inner.slice(i + 2, i + 4);
                if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                    out += String.fromCharCode(Number.parseInt(hex, 16));
                    i += 3;
                } else {
                    out += next;
                    i += 1;
                }
                break;
            }
            case 'u': {
                if (inner[i + 2] === '{') {
                    const closeBrace = inner.indexOf('}', i + 3);
                    const hex = closeBrace > i + 3 ? inner.slice(i + 3, closeBrace) : '';
                    if (/^[0-9a-fA-F]+$/.test(hex)) {
                        const cp = Number.parseInt(hex, 16);
                        if (cp >= 0 && cp <= 0x10ffff) {
                            out += String.fromCodePoint(cp);
                            i = closeBrace;
                            break;
                        }
                    }
                    out += next;
                    i += 1;
                } else {
                    const hex = inner.slice(i + 2, i + 6);
                    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                        out += String.fromCharCode(Number.parseInt(hex, 16));
                        i += 5;
                    } else {
                        out += next;
                        i += 1;
                    }
                }
                break;
            }
            default:
                out += next;
                i += 1;
                break;
        }
    }
    return out;
}

function unquoteStringText(rawText = '') {
    return decodeJsStringLiteral(rawText);
}

function decodeJsIdentifier(rawText = '') {
    const text = String(rawText || '').trim();
    if (!text.includes('\\u')) return text;
    return text.replace(/\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g, (full, braced, four) => {
        const cp = Number.parseInt(braced || four, 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
            try {
                return String.fromCodePoint(cp);
            } catch {
                return full;
            }
        }
        return full;
    });
}

function decodePhpStringLiteral(rawText = '') {
    const text = String(rawText || '').trim();
    if (text.length < 2) return text;
    const quote = text[0];
    if ((quote !== "'" && quote !== '"') || text[text.length - 1] !== quote) {
        return text;
    }
    const inner = text.slice(1, -1);
    if (!inner.includes('\\')) return inner;
    if (quote === "'") {
        return inner.replace(/\\(['\\])/g, '$1');
    }
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\' || i + 1 >= inner.length) {
            out += ch;
            continue;
        }
        const next = inner[i + 1];
        if (next === 'n') {
            out += '\n';
            i += 1;
        } else if (next === 'r') {
            out += '\r';
            i += 1;
        } else if (next === 't') {
            out += '\t';
            i += 1;
        } else if (next === '"' || next === '\\' || next === '$') {
            out += next;
            i += 1;
        } else {
            out += ch;
        }
    }
    return out;
}

function normalizePythonDottedText(rawText = '') {
    return String(rawText || '')
        .replace(/\\\r?\n/g, '')
        .replace(/\s+/g, '');
}

function flattenPhpConcatOperands(rootNode) {
    const out = [];
    if (!rootNode) return out;
    const stack = [rootNode];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node || COMMENT_TYPES.has(node.type)) continue;
        if (node.type === 'parenthesized_expression') {
            const inner = firstNonCommentNamedChild(node);
            if (inner) stack.push(inner);
            continue;
        }
        if (node.type === 'binary_expression') {
            const op = String(node.childForFieldName('operator')?.text || '')
                .trim()
                .toLowerCase();
            if (op === '.') {
                const right = node.childForFieldName('right') || lastNonCommentNamedChild(node);
                const left = node.childForFieldName('left') || firstNonCommentNamedChild(node);
                if (right) stack.push(right);
                if (left) stack.push(left);
                continue;
            }
            if (op === 'or' || op === '||' || op === 'and' || op === '&&' || op === 'xor') {
                const left = node.childForFieldName('left') || firstNonCommentNamedChild(node);
                if (left) stack.push(left);
                continue;
            }
        }
        out.push(node);
    }
    return out;
}

function stripRustInlineComments(rawText = '', { nestedBlockComments = true } = {}) {
    const text = String(rawText || '');
    const len = text.length;
    let out = '';
    let i = 0;
    while (i < len) {
        if (text[i] === '/' && text[i + 1] === '/') {
            while (i < len && text[i] !== '\n') i += 1;
            out += ' ';
            continue;
        }
        if (text[i] === '/' && text[i + 1] === '*') {
            let depth = 1;
            i += 2;
            while (i < len && depth > 0) {
                if (nestedBlockComments && text[i] === '/' && text[i + 1] === '*') {
                    depth += 1;
                    i += 2;
                } else if (text[i] === '*' && text[i + 1] === '/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            out += ' ';
            continue;
        }
        out += text[i];
        i += 1;
    }
    return out.trim();
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
    'return',
    'case',
    'throw',
    'in',
    'of',
    'typeof',
    'void',
    'delete',
    'new',
    'yield',
    'await',
    'else',
    'do',
]);

const JS_STRING_PREFIX_KEYWORDS = new Set([
    ...JS_REGEX_PREFIX_KEYWORDS,
    'from',
    'import',
    'export',
    'as',
    'default',
]);

/**
 * Normalize ECMAScript U+2028 (LS), U+2029 (PS), and standalone `\r` line terminators to `\n`
 * outside string literals and template text so tree-sitter's JS/TS/TSX WASM lexers terminate
 * `//` comments accurately while preserving template escape sequences such as `` `\\\u2028` ``
 * and JSX apostrophes/closing tags (`<div>don't</div>`).
 *
 * @param {string} [src='']
 * @param {{ isJsx?: boolean }} [options={}]
 * @returns {string}
 */
function normalizeJsUnicodeLineTerminators(src = '', { isJsx = false } = {}) {
    const text = String(src || '');
    if (!/[\u2028\u2029]|\r(?!\n)/.test(text)) {
        return text;
    }
    const len = text.length;
    let out = '';
    let i = 0;
    /** @type {number[]} */
    const templateBraceStack = [];
    let inTemplateText = false;
    let prevAllowsRegex = true;
    let prevNonWsCh = '';
    let prevWasArrow = false;
    let prevIdent = '';

    while (i < len) {
        const ch = text[i];

        if (inTemplateText) {
            if (ch === '\\' && i + 1 < len) {
                out += ch + text[i + 1];
                i += 2;
                continue;
            }
            if (ch === '`') {
                out += ch;
                i += 1;
                inTemplateText = false;
                prevAllowsRegex = false;
                prevNonWsCh = '`';
                prevWasArrow = false;
                prevIdent = '';
                continue;
            }
            if (ch === '$' && text[i + 1] === '{') {
                out += '${';
                i += 2;
                templateBraceStack.push(1);
                inTemplateText = false;
                prevAllowsRegex = true;
                prevNonWsCh = '{';
                prevWasArrow = false;
                prevIdent = '';
                continue;
            }
            out += ch;
            i += 1;
            continue;
        }

        // Line comment: terminates on \n, \r, \u2028, or \u2029
        if (ch === '/' && text[i + 1] === '/') {
            out += '//';
            i += 2;
            while (
                i < len &&
                text[i] !== '\n' &&
                text[i] !== '\r' &&
                text[i] !== '\u2028' &&
                text[i] !== '\u2029'
            ) {
                out += text[i];
                i += 1;
            }
            if (
                i < len &&
                (text[i] === '\u2028' ||
                    text[i] === '\u2029' ||
                    (text[i] === '\r' && text[i + 1] !== '\n'))
            ) {
                out += '\n';
                i += 1;
            }
            continue;
        }

        // Block comment: normalize U+2028/U+2029/standalone \r to \n inside comment
        if (ch === '/' && text[i + 1] === '*') {
            out += '/*';
            i += 2;
            while (i < len) {
                if (text[i] === '*' && text[i + 1] === '/') {
                    out += '*/';
                    i += 2;
                    break;
                }
                if (
                    text[i] === '\u2028' ||
                    text[i] === '\u2029' ||
                    (text[i] === '\r' && text[i + 1] !== '\n')
                ) {
                    out += '\n';
                } else {
                    out += text[i];
                }
                i += 1;
            }
            continue;
        }

        // Single- or double-quoted string literal: preserve content verbatim
        // In JSX/TSX, ignore apostrophes immediately following non-keyword identifiers (e.g. `<p>Don't</p>`)
        // or leading JSX text apostrophes immediately after `>` (e.g. `<b>'Tis</b>`) when unclosed before `</` or EOL.
        if (ch === "'" || ch === '"') {
            if (isJsx && ch === "'") {
                const isPostIdentApostrophe =
                    i > 0 &&
                    /[A-Za-z0-9]/.test(text[i - 1]) &&
                    !JS_STRING_PREFIX_KEYWORDS.has(prevIdent);
                let isLeadingJsxTextApostrophe = false;
                if (!isPostIdentApostrophe && prevNonWsCh === '>' && !prevWasArrow) {
                    let hasClosingBeforeTagOrEol = false;
                    for (let p = i + 1; p < len; p += 1) {
                        const pc = text[p];
                        if (pc === '\\' && p + 1 < len) {
                            p += 1;
                            continue;
                        }
                        if (
                            pc === '\n' ||
                            pc === '\r' ||
                            pc === '\u2028' ||
                            pc === '\u2029' ||
                            (pc === '<' && text[p + 1] === '/')
                        ) {
                            break;
                        }
                        if (pc === "'") {
                            hasClosingBeforeTagOrEol = true;
                            break;
                        }
                    }
                    if (!hasClosingBeforeTagOrEol) {
                        isLeadingJsxTextApostrophe = true;
                    }
                }
                if (isPostIdentApostrophe || isLeadingJsxTextApostrophe) {
                    out += ch;
                    i += 1;
                    prevNonWsCh = ch;
                    prevWasArrow = false;
                    prevIdent = '';
                    continue;
                }
            }
            const quote = ch;
            out += ch;
            i += 1;
            while (i < len) {
                const sc = text[i];
                if (sc === '\\' && i + 1 < len) {
                    out += sc + text[i + 1];
                    i += 2;
                    continue;
                }
                out += sc;
                i += 1;
                if (sc === quote || sc === '\n' || sc === '\r') {
                    break;
                }
            }
            prevAllowsRegex = false;
            prevNonWsCh = quote;
            prevWasArrow = false;
            prevIdent = '';
            continue;
        }

        // Template literal start
        if (ch === '`') {
            out += ch;
            i += 1;
            inTemplateText = true;
            prevWasArrow = false;
            prevIdent = '';
            continue;
        }

        // Regex literal (so quotes inside /'/ do not enter string state); never treat JSX `</` closing tags or `} />` self-closing tags as regex
        if (
            ch === '/' &&
            prevAllowsRegex &&
            !(isJsx && (prevNonWsCh === '<' || (prevNonWsCh === '}' && text[i + 1] === '>')))
        ) {
            out += ch;
            i += 1;
            let inCharClass = false;
            while (i < len) {
                const rc = text[i];
                if (rc === '\\' && i + 1 < len) {
                    out += rc + text[i + 1];
                    i += 2;
                    continue;
                }
                if (rc === '[') inCharClass = true;
                else if (rc === ']') inCharClass = false;
                if (rc === '\u2028' || rc === '\u2029' || (rc === '\r' && text[i + 1] !== '\n')) {
                    out += '\n';
                    i += 1;
                    break;
                }
                out += rc;
                i += 1;
                if (rc === '\n' || rc === '\r' || (rc === '/' && !inCharClass)) {
                    break;
                }
            }
            prevAllowsRegex = false;
            prevNonWsCh = '/';
            prevWasArrow = false;
            prevIdent = '';
            continue;
        }

        if (ch === '\u2028' || ch === '\u2029' || (ch === '\r' && text[i + 1] !== '\n')) {
            out += '\n';
            i += 1;
            continue;
        }

        if (ch === '{' && templateBraceStack.length > 0) {
            templateBraceStack[templateBraceStack.length - 1] += 1;
            out += ch;
            i += 1;
            prevAllowsRegex = true;
            prevNonWsCh = '{';
            prevWasArrow = false;
            prevIdent = '';
            continue;
        }
        if (ch === '}' && templateBraceStack.length > 0) {
            templateBraceStack[templateBraceStack.length - 1] -= 1;
            out += ch;
            i += 1;
            prevNonWsCh = '}';
            prevWasArrow = false;
            prevIdent = '';
            if (templateBraceStack[templateBraceStack.length - 1] === 0) {
                templateBraceStack.pop();
                inTemplateText = true;
            } else {
                prevAllowsRegex = true;
            }
            continue;
        }

        if (/[A-Za-z_$]/.test(ch)) {
            let end = i + 1;
            while (end < len && /[A-Za-z0-9_$]/.test(text[end])) end += 1;
            const word = text.slice(i, end);
            out += word;
            i = end;
            prevAllowsRegex = JS_REGEX_PREFIX_KEYWORDS.has(word);
            prevNonWsCh = word[word.length - 1];
            prevWasArrow = false;
            prevIdent = word;
            continue;
        }

        if (/[0-9]/.test(ch)) {
            out += ch;
            i += 1;
            prevAllowsRegex = false;
            prevNonWsCh = ch;
            prevWasArrow = false;
            prevIdent = '';
            continue;
        }

        if (!/\s/.test(ch)) {
            if (ch === '=' && text[i + 1] === '>') {
                out += '=>';
                i += 2;
                prevAllowsRegex = true;
                prevNonWsCh = '>';
                prevWasArrow = true;
                prevIdent = '';
                continue;
            }
            prevIdent = '';
            prevNonWsCh = ch;
            prevWasArrow = false;
            if (ch === ')' || ch === ']') {
                prevAllowsRegex = false;
            } else if (
                (ch === '+' && text[i + 1] === '+') ||
                (ch === '-' && text[i + 1] === '-')
            ) {
                out += ch + text[i + 1];
                i += 2;
                prevAllowsRegex = false;
                continue;
            } else {
                prevAllowsRegex = true;
            }
        }

        out += ch;
        i += 1;
    }

    return out;
}

function extractPhpStringLiteralPaths(rootNode) {
    const paths = [];
    if (!rootNode) return paths;
    const expr = firstNonCommentNamedChild(rootNode);
    if (!expr) return paths;
    const operands = flattenPhpConcatOperands(expr);
    let folded = '';
    for (const opNode of operands) {
        if (opNode.type === 'string') {
            folded += decodePhpStringLiteral(opNode.text || '');
        } else if (opNode.type === 'encapsed_string') {
            const hasInterpolation = opNode.namedChildren.some(
                (c) => c.type !== 'string_content' && c.type !== 'escape_sequence'
            );
            if (hasInterpolation) {
                return [];
            }
            folded += decodePhpStringLiteral(opNode.text || '');
        } else {
            // Skip known base-dir constants (__DIR__, dirname(__FILE__), APPPATH, etc.) case-insensitively
            const txtUpper = String(opNode.text || '').replace(/\s+/g, '').toUpperCase();
            if (
                txtUpper === '__DIR__' ||
                txtUpper === 'DIRNAME(__FILE__)' ||
                txtUpper === 'APPPATH' ||
                txtUpper === 'APP' ||
                txtUpper === 'BASEPATH'
            ) {
                continue;
            }
            // Any unknown dynamic variable/expression makes the path non-static; never emit a partial suffix
            return [];
        }
    }
    if (folded) {
        const cleanFolded = folded.split(/[?#]/)[0].trim();
        if (/\.php$/i.test(cleanFolded)) paths.push(cleanFolded);
    }
    return paths;
}

function extractFirstLineSignature(node) {
    const firstLine = String(node?.text || '')
        .split(/\r?\n/, 1)[0]
        .replace(/\s*\{\s*$/, '')
        .trim();
    return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

function findFirstNamedChildText(node, candidateTypes) {
    if (!node) return '';
    for (let i = 0; i < node.namedChildCount; i += 1) {
        const child = node.namedChild(i);
        if (child && candidateTypes.has(child.type)) {
            return String(child.text || '').trim();
        }
    }
    return '';
}

const IDENT_TYPES = new Set([
    'identifier',
    'type_identifier',
    'simple_identifier',
    'property_identifier',
    'field_identifier',
    'constant',
    'name',
]);

const COMMENT_TYPES = new Set([
    'comment',
    'line_comment',
    'block_comment',
    'multiline_comment',
]);

const COMMENT_OR_STRING_TYPES = new Set([
    ...COMMENT_TYPES,
    'string',
    'string_literal',
    'interpreted_string_literal',
    'raw_string_literal',
    'encapsed_string',
    'template_string',
    'verbatim_string_literal',
    'interpolated_string_expression',
    'line_string_literal',
    'multi_line_string_literal',
]);

function firstNonCommentNamedChild(node) {
    if (!node) return null;
    for (let i = 0; i < node.namedChildCount; i += 1) {
        const child = node.namedChild(i);
        if (child && !COMMENT_TYPES.has(child.type)) {
            return child;
        }
    }
    return null;
}

function lastNonCommentNamedChild(node) {
    if (!node) return null;
    for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
        const child = node.namedChild(i);
        if (child && !COMMENT_TYPES.has(child.type)) {
            return child;
        }
    }
    return null;
}

function isStaticTemplateString(node) {
    if (!node || node.type !== 'template_string') return false;
    for (let i = 0; i < node.namedChildCount; i += 1) {
        const child = node.namedChild(i);
        if (child && child.type === 'template_substitution') {
            return false;
        }
    }
    return true;
}

/**
 * Parse `sourceText` using the cached WebAssembly Tree-sitter grammar for `filePath`
 * and extract deterministic CST symbols, imports, call targets, identifiers, namespaces,
 * and syntax error locations across 10 languages / 14 extensions.
 *
 * @param {string} [sourceText='']
 * @param {string} [filePath='']
 * @param {{ tool?: string }} [options={}]
 */
export function analyzeFileWithTreeSitter(sourceText = '', filePath = '', options = {}) {
    const safeTool =
        typeof options?.tool === 'string' && options.tool.trim()
            ? options.tool.trim()
            : 'treesitter.analyze';
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const language = TREE_SITTER_GRAMMAR_BY_EXTENSION[ext] || null;

    if (!language) {
        return okEnvelope(
            safeTool,
            `Extension "${ext || '(none)'}" is not mapped to a Tree-sitter grammar.`,
            {
                supported: false,
                astEngine: 'web-tree-sitter-wasm',
                language: null,
                hasSyntaxError: false,
                syntaxErrors: [],
                packageName: '',
                namespaces: [],
                symbols: [],
                imports: [],
                calls: [],
                identifiers: [],
            }
        );
    }

    const langObj = loadedLanguages.get(language);
    if (!runtimeReady || !parserInstance || !langObj) {
        return errorEnvelope(
            'TREESITTER_NOT_INITIALIZED',
            'Tree-sitter WASM runtime has not been initialized yet. Call await initTreeSitterRuntime() first.',
            { language, filePath },
            safeTool
        );
    }

    const src = String(sourceText ?? '');
    if (src.slice(0, 1024).includes('\0')) {
        return okEnvelope(safeTool, 'Skipped binary source payload.', {
            supported: true,
            astEngine: 'web-tree-sitter-wasm',
            language,
            hasSyntaxError: false,
            syntaxErrors: [],
            packageName: '',
            namespaces: [],
            symbols: [],
            imports: [],
            calls: [],
            identifiers: [],
        });
    }

    const isJsFamily =
        language === 'javascript' || language === 'typescript' || language === 'tsx';
    const rawBoundedSrc = src.length > 1_500_000 ? src.slice(0, 1_500_000) : src;
    const boundedSrc = isJsFamily
        ? normalizeJsUnicodeLineTerminators(rawBoundedSrc, {
              isJsx: ext === '.jsx' || ext === '.tsx',
          })
        : rawBoundedSrc;
    parserInstance.setLanguage(langObj);
    const tree = parserInstance.parse(boundedSrc);

    try {
        const root = tree.rootNode;
        const hasSyntaxError = Boolean(root.hasError);
        const syntaxErrors = [];
        const symbols = [];
        const seenSymbols = new Set();
        const imports = [];
        const seenImports = new Set();
        const callsSet = new Set();
        const identSet = new Set();
        const namespaces = [];
        let packageName = '';

        const pushSymbol = (rawName, symbolType, node) => {
            const cleanName = String(rawName || '').trim();
            const symKey = `${symbolType}:${cleanName}:${node.startPosition.row}:${node.startPosition.column}`;
            if (!cleanName || seenSymbols.has(symKey)) {
                return;
            }
            seenSymbols.add(symKey);
            symbols.push({
                symbol_name: cleanName,
                symbol_type: symbolType,
                start_line: node.startPosition.row + 1,
                end_line: node.endPosition.row + 1,
                signature: extractFirstLineSignature(node),
            });
        };

        const pushImport = (specifier, kind, importedNames = [], extra = null) => {
            const cleanSpec = String(specifier || '').trim();
            if (!cleanSpec && importedNames.length === 0) return;
            const modCtx = extra?.enclosingModPath ? `:${extra.enclosingModPath}` : '';
            const key = `${kind}:${cleanSpec}:${importedNames.join(',')}${modCtx}`;
            if (seenImports.has(key)) return;
            seenImports.add(key);
            const entry = {
                specifier: cleanSpec,
                kind,
                importedNames,
            };
            if (extra?.enclosingModPath) {
                entry.enclosingModPath = extra.enclosingModPath;
            }
            imports.push(entry);
        };

        const stack = [
            { node: root, insideClass: false, insideHeader: false, rustModPath: [], csNamespacePath: [] },
        ];
        while (stack.length > 0) {
            const frame = stack.pop();
            const node = frame.node;
            if (!node) continue;
            const insideClass = frame.insideClass;
            const insideHeader = frame.insideHeader;
            const rustModPath = frame.rustModPath;
            const csNamespacePath = frame.csNamespacePath;
            const type = node.type;

            if ((type === 'ERROR' || node.isMissing) && syntaxErrors.length < 8) {
                const snippet = String(node.text || '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 80);
                syntaxErrors.push({
                    line: node.startPosition.row + 1,
                    column: node.startPosition.column + 1,
                    snippet,
                });
            }

            if (type === 'template_string') {
                for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
                    const child = node.namedChild(i);
                    if (child && child.type === 'template_substitution') {
                        stack.push({
                            node: child,
                            insideClass,
                            insideHeader,
                            rustModPath,
                            csNamespacePath,
                        });
                    }
                }
                continue;
            }

            if (COMMENT_OR_STRING_TYPES.has(type)) {
                continue;
            }

            if (!insideHeader && IDENT_TYPES.has(type) && identSet.size < 2000) {
                const txt = node.text.trim();
                if (txt) identSet.add(txt);
            }

            let nextInsideClass = insideClass;
            let nextInsideHeader = insideHeader;
            let nextRustModPath = rustModPath;
            let nextCsNamespacePath = csNamespacePath;

            if (isJsFamily) {
                if (
                    type === 'function_declaration' ||
                    type === 'generator_function_declaration'
                ) {
                    pushSymbol(node.childForFieldName('name')?.text, 'function', node);
                } else if (type === 'class_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'class', node);
                    nextInsideClass = true;
                } else if (type === 'method_definition' || type === 'method_signature') {
                    const name = node.childForFieldName('name')?.text;
                    if (name && name !== 'constructor') {
                        pushSymbol(name, 'method', node);
                    }
                } else if (type === 'interface_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'interface', node);
                } else if (type === 'type_alias_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'type', node);
                } else if (type === 'enum_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'enum', node);
                } else if (type === 'variable_declarator') {
                    const nameNode = node.childForFieldName('name');
                    const valueNode = node.childForFieldName('value');
                    if (
                        nameNode?.type === 'identifier' &&
                        valueNode &&
                        (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression')
                    ) {
                        pushSymbol(nameNode.text, 'function', node);
                    }
                } else if (type === 'import_statement' || type === 'export_statement') {
                    const srcNode = node.childForFieldName('source');
                    if (srcNode) {
                        pushImport(decodeJsStringLiteral(srcNode.text), 'import');
                    }
                    nextInsideHeader = type === 'import_statement';
                } else if (type === 'import_require_clause') {
                    const srcNode =
                        node.childForFieldName('source') || firstNonCommentNamedChild(node);
                    if (srcNode && (srcNode.type === 'string' || isStaticTemplateString(srcNode))) {
                        pushImport(decodeJsStringLiteral(srcNode.text), 'require');
                    }
                } else if (type === 'call_expression' || type === 'new_expression') {
                    const fnNode = unwrapJsExpression(
                        node.childForFieldName('function') || node.childForFieldName('constructor')
                    );
                    const fnText = fnNode?.text?.trim() || '';
                    if (fnNode?.type === 'identifier') {
                        callsSet.add(fnText);
                    } else if (fnNode?.type === 'member_expression') {
                        const prop = fnNode.childForFieldName('property')?.text?.trim();
                        if (prop) callsSet.add(prop);
                    }
                    if (
                        type === 'call_expression' &&
                        (fnText === 'require' || fnNode?.type === 'import')
                    ) {
                        const args = node.childForFieldName('arguments');
                        const firstArg = unwrapJsExpression(firstNonCommentNamedChild(args));
                        if (
                            firstArg &&
                            (firstArg.type === 'string' || isStaticTemplateString(firstArg))
                        ) {
                            pushImport(
                                decodeJsStringLiteral(firstArg.text),
                                fnText === 'require' ? 'require' : 'dynamic_import'
                            );
                        }
                    }
                }
            } else if (language === 'python') {
                if (type === 'class_definition') {
                    pushSymbol(node.childForFieldName('name')?.text, 'class', node);
                    nextInsideClass = true;
                } else if (type === 'function_definition') {
                    pushSymbol(
                        node.childForFieldName('name')?.text,
                        insideClass ? 'method' : 'function',
                        node
                    );
                } else if (type === 'import_statement') {
                    nextInsideHeader = true;
                    for (let i = 0; i < node.namedChildCount; i += 1) {
                        const child = node.namedChild(i);
                        if (child?.type === 'dotted_name') {
                            pushImport(normalizePythonDottedText(child.text), 'import');
                        } else if (child?.type === 'aliased_import') {
                            const target = normalizePythonDottedText(
                                child.childForFieldName('name')?.text
                            );
                            if (target) pushImport(target, 'import');
                        }
                    }
                } else if (type === 'import_from_statement') {
                    nextInsideHeader = true;
                    const modNode = node.childForFieldName('module_name');
                    let modSpec = modNode ? normalizePythonDottedText(modNode.text) : '';
                    if (!modSpec) {
                        const relChild = findFirstNamedChildText(node, new Set(['relative_import']));
                        if (relChild) modSpec = normalizePythonDottedText(relChild);
                    }
                    const importedNames = [];
                    for (let i = 0; i < node.namedChildCount; i += 1) {
                        const child = node.namedChild(i);
                        if (
                            !child ||
                            (modNode && child.id === modNode.id) ||
                            child.type === 'relative_import'
                        ) {
                            continue;
                        }
                        if (child.type === 'dotted_name' || child.type === 'identifier') {
                            importedNames.push(normalizePythonDottedText(child.text));
                        } else if (child.type === 'aliased_import') {
                            const orig = normalizePythonDottedText(
                                child.childForFieldName('name')?.text
                            );
                            if (orig) importedNames.push(orig);
                        } else if (child.type === 'wildcard_import') {
                            importedNames.push('*');
                        }
                    }
                    pushImport(modSpec, 'from_import', importedNames);
                } else if (type === 'call') {
                    const fnNode = node.childForFieldName('function');
                    if (fnNode?.type === 'identifier') {
                        callsSet.add(fnNode.text.trim());
                    } else if (fnNode?.type === 'attribute') {
                        const attr = fnNode.childForFieldName('attribute')?.text?.trim();
                        if (attr) callsSet.add(attr);
                    }
                }
            } else if (language === 'php') {
                if (type === 'namespace_definition') {
                    const nsName = node.childForFieldName('name')?.text?.trim() || '';
                    if (nsName) {
                        packageName = nsName;
                        pushSymbol(nsName, 'namespace', node);
                    }
                } else if (
                    type === 'class_declaration' ||
                    type === 'interface_declaration' ||
                    type === 'trait_declaration' ||
                    type === 'enum_declaration'
                ) {
                    const kind = type.replace('_declaration', '');
                    pushSymbol(node.childForFieldName('name')?.text, kind, node);
                    nextInsideClass = true;
                } else if (type === 'function_definition' || type === 'method_declaration') {
                    pushSymbol(
                        node.childForFieldName('name')?.text,
                        type === 'method_declaration' ? 'method' : 'function',
                        node
                    );
                } else if (
                    type === 'include_expression' ||
                    type === 'include_once_expression' ||
                    type === 'require_expression' ||
                    type === 'require_once_expression'
                ) {
                    for (const phpPath of extractPhpStringLiteralPaths(node)) {
                        pushImport(phpPath, 'requires');
                    }
                } else if (type === 'namespace_use_declaration') {
                    nextInsideHeader = true;
                    let groupPrefix = '';
                    let groupNode = null;
                    for (let i = 0; i < node.namedChildCount; i += 1) {
                        const child = node.namedChild(i);
                        if (!child) continue;
                        if (child.type === 'namespace_name') {
                            groupPrefix = child.text.trim().replace(/^\\+|\\+$/g, '');
                        } else if (child.type === 'namespace_use_group') {
                            groupNode = child;
                        }
                    }
                    if (groupNode) {
                        for (let i = 0; i < groupNode.namedChildCount; i += 1) {
                            const gClause = groupNode.namedChild(i);
                            if (!gClause || COMMENT_TYPES.has(gClause.type)) continue;
                            const sub = gClause.text
                                .split(/\s+as\s+/i)[0]
                                .trim()
                                .replace(/^\\+/, '');
                            if (sub) {
                                pushImport(groupPrefix ? `${groupPrefix}\\${sub}` : sub, 'use');
                            }
                        }
                    } else {
                        for (let i = 0; i < node.namedChildCount; i += 1) {
                            const clause = node.namedChild(i);
                            if (!clause || COMMENT_TYPES.has(clause.type)) continue;
                            const qn = clause.text
                                .split(/\s+as\s+/i)[0]
                                .trim()
                                .replace(/^\\+/, '');
                            if (qn) pushImport(qn, 'use');
                        }
                    }
                } else if (
                    type === 'function_call_expression' ||
                    type === 'scoped_call_expression' ||
                    type === 'object_creation_expression'
                ) {
                    const target =
                        node.childForFieldName('function') ||
                        node.childForFieldName('name') ||
                        node.namedChild(0);
                    if (target) {
                        const cleanTarget = target.text.trim().replace(/^\\+/, '');
                        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanTarget)) {
                            callsSet.add(cleanTarget);
                        }
                    }
                }
            } else if (language === 'go') {
                if (type === 'package_clause') {
                    packageName = findFirstNamedChildText(node, new Set(['package_identifier']));
                    nextInsideHeader = true;
                } else if (type === 'import_spec') {
                    nextInsideHeader = true;
                    const pathNode =
                        node.childForFieldName('path') ||
                        node.namedChildren.find((c) => c.type.includes('string_literal'));
                    if (pathNode) {
                        pushImport(unquoteStringText(pathNode.text), 'import');
                    }
                } else if (type === 'type_spec') {
                    const name = node.childForFieldName('name')?.text;
                    const typeDef = node.childForFieldName('type');
                    const kind =
                        typeDef?.type === 'struct_type'
                            ? 'struct'
                            : typeDef?.type === 'interface_type'
                              ? 'interface'
                              : 'type';
                    pushSymbol(name, kind, node);
                } else if (type === 'function_declaration' || type === 'method_declaration') {
                    const name = node.childForFieldName('name')?.text;
                    pushSymbol(name, type === 'method_declaration' ? 'method' : 'function', node);
                } else if (type === 'call_expression') {
                    const fnNode = node.childForFieldName('function');
                    if (fnNode?.type === 'identifier') {
                        callsSet.add(fnNode.text.trim());
                    } else if (fnNode?.type === 'selector_expression') {
                        const field = fnNode.childForFieldName('field')?.text?.trim();
                        if (field) callsSet.add(field);
                    }
                }
            } else if (language === 'rust') {
                if (type === 'mod_item') {
                    const modName = node.childForFieldName('name')?.text?.trim();
                    const hasInlineBody = Boolean(node.childForFieldName('body'));
                    if (modName) {
                        pushSymbol(modName, 'module', node);
                        if (hasInlineBody) {
                            nextRustModPath = [...rustModPath, modName];
                        } else {
                            const qualifiedMod = [...rustModPath, modName].join('/');
                            pushImport(qualifiedMod, 'mod');
                        }
                    }
                } else if (type === 'use_declaration') {
                    nextInsideHeader = true;
                    const argNode = node.childForFieldName('argument') || node.namedChild(0);
                    if (argNode) {
                        const rawUse =
                            argNode.type === 'visibility_modifier'
                                ? node.namedChild(1)?.text
                                : argNode.text;
                        const cleanedUse = rawUse ? stripRustInlineComments(rawUse) : '';
                        if (cleanedUse) {
                            pushImport(
                                cleanedUse,
                                'use',
                                [],
                                rustModPath.length > 0
                                    ? { enclosingModPath: rustModPath.join('/') }
                                    : null
                            );
                        }
                    }
                } else if (
                    type === 'struct_item' ||
                    type === 'enum_item' ||
                    type === 'trait_item'
                ) {
                    const kind = type.replace('_item', '');
                    pushSymbol(node.childForFieldName('name')?.text, kind, node);
                } else if (type === 'function_item' || type === 'function_signature_item') {
                    pushSymbol(node.childForFieldName('name')?.text, 'function', node);
                } else if (type === 'call_expression') {
                    const fnNode = node.childForFieldName('function');
                    if (fnNode?.type === 'identifier') {
                        callsSet.add(fnNode.text.trim());
                    } else if (fnNode?.type === 'scoped_identifier') {
                        const name = fnNode.childForFieldName('name')?.text?.trim();
                        if (name) callsSet.add(name);
                    }
                }
            } else if (language === 'java') {
                if (type === 'package_declaration') {
                    nextInsideHeader = true;
                    const pkgNode = node.namedChildren.find(
                        (c) => c.type === 'scoped_identifier' || c.type === 'identifier'
                    );
                    if (pkgNode) {
                        packageName = stripRustInlineComments(pkgNode.text || '', {
                            nestedBlockComments: false,
                        }).replace(/\s+/g, '');
                    }
                } else if (type === 'import_declaration') {
                    nextInsideHeader = true;
                    const targetNode = node.namedChildren.find(
                        (c) => c.type === 'scoped_identifier' || c.type === 'identifier'
                    );
                    const hasWildcard = node.namedChildren.some((c) => c.type === 'asterisk');
                    if (targetNode) {
                        const cleanTarget = stripRustInlineComments(targetNode.text || '', {
                            nestedBlockComments: false,
                        }).replace(/\s+/g, '');
                        if (cleanTarget) {
                            pushImport(hasWildcard ? `${cleanTarget}.*` : cleanTarget, 'import');
                        }
                    }
                } else if (
                    type === 'class_declaration' ||
                    type === 'interface_declaration' ||
                    type === 'enum_declaration' ||
                    type === 'record_declaration'
                ) {
                    const kind = type.replace('_declaration', '');
                    pushSymbol(node.childForFieldName('name')?.text, kind, node);
                    nextInsideClass = true;
                } else if (type === 'method_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'function', node);
                } else if (type === 'method_invocation') {
                    const name = node.childForFieldName('name')?.text?.trim();
                    if (name) callsSet.add(name);
                }
            } else if (language === 'kotlin') {
                if (type === 'package_header') {
                    nextInsideHeader = true;
                    const idNode = findFirstNamedChildText(node, new Set(['identifier']));
                    if (idNode) packageName = idNode.replace(/\s+/g, '');
                } else if (type === 'import_header') {
                    nextInsideHeader = true;
                    const idNode = findFirstNamedChildText(node, new Set(['identifier']));
                    const hasWildcard =
                        node.namedChildren.some((c) => c.type === 'wildcard_import') ||
                        /\.\*\s*$/.test(node.text);
                    if (idNode) {
                        const cleanId = idNode.replace(/\s+/g, '');
                        pushImport(hasWildcard ? `${cleanId}.*` : cleanId, 'import');
                    }
                } else if (type === 'class_declaration' || type === 'object_declaration') {
                    const name = findFirstNamedChildText(
                        node,
                        new Set(['type_identifier', 'simple_identifier'])
                    );
                    const isIface = /^\s*(?:public\s+|internal\s+)?(?:fun\s+)?interface\b/.test(
                        node.text
                    );
                    pushSymbol(
                        name,
                        type === 'object_declaration' ? 'object' : isIface ? 'interface' : 'class',
                        node
                    );
                    nextInsideClass = true;
                } else if (type === 'function_declaration') {
                    const name = findFirstNamedChildText(node, new Set(['simple_identifier']));
                    pushSymbol(name, 'function', node);
                } else if (type === 'call_expression') {
                    const callee = node.namedChild(0);
                    if (callee?.type === 'simple_identifier') {
                        callsSet.add(callee.text.trim());
                    } else if (callee?.type === 'navigation_expression') {
                        const suffix = callee.namedChildren.find(
                            (c) => c.type === 'navigation_suffix'
                        );
                        const methodId = findFirstNamedChildText(
                            suffix,
                            new Set(['simple_identifier'])
                        );
                        if (methodId) callsSet.add(methodId);
                    }
                }
            } else if (language === 'c_sharp') {
                if (
                    type === 'namespace_declaration' ||
                    type === 'file_scoped_namespace_declaration'
                ) {
                    const ns = stripRustInlineComments(
                        node.childForFieldName('name')?.text || '',
                        { nestedBlockComments: false }
                    ).replace(/\s+/g, '');
                    if (ns) {
                        const qualifiedNs =
                            csNamespacePath.length > 0
                                ? `${csNamespacePath.join('.')}.${ns}`
                                : ns;
                        if (!namespaces.includes(qualifiedNs)) {
                            namespaces.push(qualifiedNs);
                        }
                        if (type === 'namespace_declaration') {
                            nextCsNamespacePath = [...csNamespacePath, ns];
                        }
                    }
                } else if (type === 'using_directive') {
                    nextInsideHeader = true;
                    const rawUsing = stripRustInlineComments(node.text || '', {
                        nestedBlockComments: false,
                    })
                        .replace(/^\s*global\s+/i, '')
                        .replace(/^\s*using\s+/i, '')
                        .replace(/^\s*static\s+/i, '')
                        .replace(/;\s*$/, '')
                        .trim();
                    const rhs = (
                        rawUsing.includes('=')
                            ? rawUsing.split('=').slice(1).join('=').trim()
                            : rawUsing
                    )
                        .replace(/^global\s*::\s*/i, '')
                        .replace(/\s*\.\s*/g, '.');
                    if (rhs && !/\s/.test(rhs)) {
                        pushImport(rhs, 'using');
                    }
                } else if (
                    type === 'class_declaration' ||
                    type === 'interface_declaration' ||
                    type === 'struct_declaration' ||
                    type === 'record_declaration' ||
                    type === 'enum_declaration'
                ) {
                    const kind = type.replace('_declaration', '');
                    pushSymbol(node.childForFieldName('name')?.text, kind, node);
                    nextInsideClass = true;
                } else if (type === 'method_declaration') {
                    pushSymbol(node.childForFieldName('name')?.text, 'function', node);
                } else if (type === 'invocation_expression') {
                    const fnNode = node.childForFieldName('function');
                    if (fnNode?.type === 'identifier') {
                        callsSet.add(fnNode.text.trim());
                    } else if (fnNode?.type === 'member_access_expression') {
                        const name = fnNode.childForFieldName('name')?.text?.trim();
                        if (name) callsSet.add(name);
                    }
                }
            } else if (language === 'ruby') {
                if (type === 'module' || type === 'class') {
                    const nameNode =
                        node.childForFieldName('name') ||
                        node.namedChildren.find(
                            (c) => c.type === 'constant' || c.type === 'scope_resolution'
                        );
                    pushSymbol(nameNode?.text, type, node);
                    if (type === 'class') nextInsideClass = true;
                } else if (type === 'method' || type === 'singleton_method') {
                    pushSymbol(node.childForFieldName('name')?.text, 'function', node);
                } else if (type === 'call') {
                    const methodNode = node.childForFieldName('method');
                    const methodName = methodNode?.text?.trim() || '';
                    if (methodName) callsSet.add(methodName);
                    if (methodName === 'require' || methodName === 'require_relative') {
                        const receiver = node.childForFieldName('receiver');
                        const receiverText = receiver ? receiver.text.trim() : '';
                        if (!receiver || receiverText === 'Kernel' || receiverText === '::Kernel') {
                            const args = node.childForFieldName('arguments');
                            const firstArg = firstNonCommentNamedChild(args);
                            if (
                                firstArg &&
                                firstArg.type === 'string' &&
                                !firstArg.namedChildren.some((c) => c.type === 'interpolation')
                            ) {
                                const rawStr = firstArg.text;
                                const spec =
                                    rawStr.startsWith("'") && rawStr.endsWith("'") && rawStr.length >= 2
                                        ? rawStr.slice(1, -1).replace(/\\(['\\])/g, '$1')
                                        : decodeJsStringLiteral(rawStr);
                                if (spec) pushImport(spec, methodName);
                            }
                        }
                    }
                }
            }

            if (hasSyntaxError && syntaxErrors.length < 8) {
                for (let i = 0; i < node.childCount; i += 1) {
                    const rawChild = node.child(i);
                    if (
                        rawChild &&
                        !rawChild.isNamed &&
                        (rawChild.type === 'ERROR' || rawChild.isMissing)
                    ) {
                        if (syntaxErrors.length < 8) {
                            syntaxErrors.push({
                                line: rawChild.startPosition.row + 1,
                                column: rawChild.startPosition.column + 1,
                                snippet: String(rawChild.text || rawChild.type || '')
                                    .replace(/\s+/g, ' ')
                                    .trim()
                                    .slice(0, 80),
                            });
                        }
                    }
                }
            }

            for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
                const child = node.namedChild(i);
                if (child) {
                    stack.push({
                        node: child,
                        insideClass: nextInsideClass,
                        insideHeader: nextInsideHeader,
                        rustModPath: nextRustModPath,
                        csNamespacePath: nextCsNamespacePath,
                    });
                }
            }
        }

        return okEnvelope(
            safeTool,
            `Parsed ${filePath || language} with Tree-sitter WASM (${symbols.length} symbol(s), ${imports.length} import(s)).`,
            {
                supported: true,
                astEngine: 'web-tree-sitter-wasm',
                language,
                hasSyntaxError,
                syntaxErrors,
                packageName,
                namespaces,
                symbols,
                imports,
                calls: [...callsSet],
                identifiers: [...identSet],
            }
        );
    } finally {
        tree.delete();
    }
}

/**
 * Convert Tree-sitter CST output into the `{ symbols, imports }` shape expected by `krusch-git`
 * and `@krusch/toolkit/ast` (`extractSymbolsAndImports`), slicing bounded symbol bodies by line range.
 *
 * @param {string} [sourceText='']
 * @param {string} [filePath='']
 * @returns {{ symbols: Array<object>, imports: Array<object>, astEngine: string, hasSyntaxError: boolean } | null}
 */
export function extractTreeSitterSymbolsAndImports(sourceText = '', filePath = '') {
    if (!isTreeSitterReady()) {
        return null;
    }
    const res = analyzeFileWithTreeSitter(sourceText, filePath);
    if (!res.ok || !res.data.supported) {
        return null;
    }

    const ext = path.extname(String(filePath || '')).toLowerCase();
    const lang = TREE_SITTER_GRAMMAR_BY_EXTENSION[ext] || null;
    const isJsFamily = lang === 'javascript' || lang === 'typescript' || lang === 'tsx';
    const rawStr = String(sourceText ?? '');
    const normalizedForLines = isJsFamily
        ? normalizeJsUnicodeLineTerminators(rawStr, { isJsx: ext === '.jsx' || ext === '.tsx' })
        : rawStr;
    const lines = normalizedForLines.split(/\r?\n/);
    const symbols = res.data.symbols.map((sym) => {
        const startLine = Math.max(1, Number(sym.start_line) || 1);
        const endLine = Math.max(startLine, Number(sym.end_line) || startLine);
        const bodySlice = lines.slice(startLine - 1, endLine).join('\n').slice(0, 3000);
        return {
            name: sym.symbol_name,
            type: sym.symbol_type,
            symbol_type: sym.symbol_type,
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: sym.signature,
            content: bodySlice,
        };
    });

    const imports = res.data.imports.map((imp) => ({
        sourcePath: filePath,
        targetPath: imp.specifier,
        module: imp.specifier,
        relation: imp.kind === 'require' || imp.kind === 'requires' || imp.kind === 'require_relative'
            ? 'requires'
            : 'imports',
        symbols: Array.isArray(imp.importedNames) ? imp.importedNames : [],
    }));

    return {
        symbols,
        imports,
        astEngine: 'web-tree-sitter-wasm',
        hasSyntaxError: res.data.hasSyntaxError,
    };
}

const TEST_RUNNER_ROOT_NAMES = new Set(['test', 'it', 'describe', 'suite', 'context']);
const MAX_CONST_EVAL_NODES = 25_000;

function unwrapJsExpression(node) {
    let cur = node;
    let steps = 0;
    while (
        cur &&
        steps < MAX_CONST_EVAL_NODES &&
        (cur.type === 'parenthesized_expression' ||
            cur.type === 'as_expression' ||
            cur.type === 'type_assertion' ||
            cur.type === 'satisfies_expression' ||
            cur.type === 'non_null_expression')
    ) {
        if (cur.type === 'type_assertion') {
            cur = cur.childForFieldName('value') || lastNonCommentNamedChild(cur);
        } else {
            cur = firstNonCommentNamedChild(cur);
        }
        steps += 1;
    }
    return cur;
}

function extractJsTargetKeyName(node, { allowLiteral = true } = {}) {
    const cur = unwrapJsExpression(node);
    if (!cur) return '';
    if (
        cur.type === 'identifier' ||
        cur.type === 'property_identifier' ||
        cur.type === 'private_property_identifier' ||
        cur.type === 'shorthand_property_identifier' ||
        cur.type === 'shorthand_property_identifier_pattern'
    ) {
        return decodeJsIdentifier(cur.text);
    }
    if (allowLiteral && (cur.type === 'string' || isStaticTemplateString(cur))) {
        return decodeJsStringLiteral(cur.text);
    }
    if (allowLiteral && cur.type === 'number') {
        const ev = parseJsNumericLiteral(cur);
        return ev && ev.known ? String(ev.value) : cur.text.trim();
    }
    if (cur.type === 'computed_property_name') {
        const inner = unwrapJsExpression(firstNonCommentNamedChild(cur));
        const ev = evaluateJsConstant(inner);
        if (ev.known && (ev.type === 'string' || ev.type === 'number' || ev.type === 'bigint')) {
            return String(ev.value);
        }
        return '';
    }
    if (cur.type === 'member_expression') {
        const prop = cur.childForFieldName('property');
        return prop ? decodeJsIdentifier(prop.text) : '';
    }
    if (cur.type === 'subscript_expression') {
        const idx = unwrapJsExpression(
            cur.childForFieldName('index') || cur.childForFieldName('property')
        );
        const ev = evaluateJsConstant(idx);
        if (ev.known && (ev.type === 'string' || ev.type === 'number' || ev.type === 'bigint')) {
            return String(ev.value);
        }
        return '';
    }
    return '';
}

function collectJsDestructuringTargetNodes(rootTarget) {
    const targets = [];
    const curRoot = unwrapJsExpression(rootTarget);
    if (!curRoot) return targets;
    const stack = [curRoot];
    let visited = 0;
    while (stack.length > 0 && visited < 256) {
        const cur = unwrapJsExpression(stack.pop());
        if (!cur || COMMENT_TYPES.has(cur.type)) continue;
        visited += 1;
        if (
            cur.type === 'object_pattern' ||
            cur.type === 'array_pattern' ||
            cur.type === 'rest_pattern'
        ) {
            for (let i = cur.namedChildCount - 1; i >= 0; i -= 1) {
                const child = cur.namedChild(i);
                if (child) stack.push(child);
            }
        } else if (cur.type === 'pair_pattern') {
            const val = cur.childForFieldName('value');
            if (val) stack.push(val);
        } else if (cur.type === 'assignment_pattern' || cur.type === 'object_assignment_pattern') {
            const left = cur.childForFieldName('left');
            if (left) stack.push(left);
        } else {
            targets.push(cur);
        }
    }
    return targets;
}

function inspectJsTestRunnerCallee(node) {
    let cur = unwrapJsExpression(node);
    let depth = 0;
    let modifier = '';
    let crossedCall = false;
    while (cur && depth < 16) {
        if (cur.type === 'identifier') {
            const rootName = decodeJsIdentifier(cur.text);
            return {
                isTestRunner: TEST_RUNNER_ROOT_NAMES.has(rootName),
                rootName,
                modifier,
            };
        }
        if (cur.type === 'member_expression' || cur.type === 'subscript_expression') {
            const seg = extractJsTargetKeyName(cur);
            if (!crossedCall && !modifier && (seg === 'skip' || seg === 'only')) {
                modifier = seg;
            }
            cur = unwrapJsExpression(cur.childForFieldName('object'));
            depth += 1;
            continue;
        }
        if (cur.type === 'call_expression') {
            crossedCall = true;
            cur = unwrapJsExpression(cur.childForFieldName('function'));
            depth += 1;
            continue;
        }
        break;
    }
    return { isTestRunner: false, rootName: '', modifier: '' };
}

function parseJsNumericLiteral(node) {
    if (!node || node.type !== 'number') return null;
    const raw = node.text.replace(/_/g, '').trim();
    if (!raw) return null;
    if (/n$/i.test(raw)) {
        try {
            return { known: true, type: 'bigint', value: BigInt(raw.slice(0, -1)) };
        } catch {
            return null;
        }
    }
    const num = Number(raw);
    if (Number.isNaN(num)) return null;
    return { known: true, type: 'number', value: num };
}

function applyJsUnaryConstant(op, operand) {
    if (op === 'void') {
        return { known: true, type: 'undefined', value: undefined };
    }
    if (!operand || !operand.known) return { known: false };
    if (op === '!') {
        return { known: true, type: 'boolean', value: !Boolean(operand.value) };
    }
    if (op === '+') {
        if (operand.type === 'bigint') return { known: false };
        return { known: true, type: 'number', value: Number(operand.value) };
    }
    if (op === '-') {
        if (operand.type === 'bigint') {
            return { known: true, type: 'bigint', value: -operand.value };
        }
        return { known: true, type: 'number', value: -Number(operand.value) };
    }
    if (op === '~') {
        if (operand.type === 'bigint') {
            return { known: true, type: 'bigint', value: ~operand.value };
        }
        return { known: true, type: 'number', value: ~Number(operand.value) };
    }
    return { known: false };
}

const MAX_BIGINT_MAGNITUDE = 1n << 256n;

function applyJsBinaryConstant(op, left, right) {
    if (!left || !left.known || !right || !right.known) return { known: false };
    switch (op) {
        case '===':
            return { known: true, type: 'boolean', value: left.value === right.value };
        case '!==':
            return { known: true, type: 'boolean', value: left.value !== right.value };
        case '==':
            // eslint-disable-next-line eqeqeq
            return { known: true, type: 'boolean', value: left.value == right.value };
        case '!=':
            // eslint-disable-next-line eqeqeq
            return { known: true, type: 'boolean', value: left.value != right.value };
        case '<':
            return { known: true, type: 'boolean', value: left.value < right.value };
        case '<=':
            return { known: true, type: 'boolean', value: left.value <= right.value };
        case '>':
            return { known: true, type: 'boolean', value: left.value > right.value };
        case '>=':
            return { known: true, type: 'boolean', value: left.value >= right.value };
        default:
            break;
    }
    if (op === '+' && (left.type === 'string' || right.type === 'string')) {
        const joined = `${String(left.value)}${String(right.value)}`;
        if (joined.length > 1024) return { known: false };
        return { known: true, type: 'string', value: joined };
    }
    if (left.type === 'bigint' && right.type === 'bigint') {
        const a = left.value;
        const b = right.value;
        const absA = a < 0n ? -a : a;
        try {
            switch (op) {
                case '+':
                    return { known: true, type: 'bigint', value: a + b };
                case '-':
                    return { known: true, type: 'bigint', value: a - b };
                case '*':
                    return { known: true, type: 'bigint', value: a * b };
                case '/':
                    return b === 0n ? { known: false } : { known: true, type: 'bigint', value: a / b };
                case '%':
                    return b === 0n ? { known: false } : { known: true, type: 'bigint', value: a % b };
                case '**':
                    return absA > MAX_BIGINT_MAGNITUDE || b < 0n || b > 256n
                        ? { known: false }
                        : { known: true, type: 'bigint', value: a ** b };
                case '|':
                    return { known: true, type: 'bigint', value: a | b };
                case '&':
                    return { known: true, type: 'bigint', value: a & b };
                case '^':
                    return { known: true, type: 'bigint', value: a ^ b };
                case '<<':
                    if (b < 0n) {
                        const shiftRight = -b;
                        if (shiftRight > 1_000_000n) {
                            return { known: true, type: 'bigint', value: a < 0n ? -1n : 0n };
                        }
                        return { known: true, type: 'bigint', value: a >> shiftRight };
                    }
                    return absA > MAX_BIGINT_MAGNITUDE || b > 256n
                        ? { known: false }
                        : { known: true, type: 'bigint', value: a << b };
                case '>>':
                    if (b < 0n) {
                        const shiftLeft = -b;
                        return absA > MAX_BIGINT_MAGNITUDE || shiftLeft > 256n
                            ? { known: false }
                            : { known: true, type: 'bigint', value: a << shiftLeft };
                    }
                    if (b > 1_000_000n) {
                        return { known: true, type: 'bigint', value: a < 0n ? -1n : 0n };
                    }
                    return { known: true, type: 'bigint', value: a >> b };
                default:
                    return { known: false };
            }
        } catch {
            return { known: false };
        }
    }
    if (left.type === 'bigint' || right.type === 'bigint') {
        return { known: false };
    }
    const a = Number(left.value);
    const b = Number(right.value);
    switch (op) {
        case '+':
            return { known: true, type: 'number', value: a + b };
        case '-':
            return { known: true, type: 'number', value: a - b };
        case '*':
            return { known: true, type: 'number', value: a * b };
        case '/':
            return { known: true, type: 'number', value: a / b };
        case '%':
            return { known: true, type: 'number', value: a % b };
        case '**':
            return { known: true, type: 'number', value: a ** b };
        case '|':
            return { known: true, type: 'number', value: a | b };
        case '&':
            return { known: true, type: 'number', value: a & b };
        case '^':
            return { known: true, type: 'number', value: a ^ b };
        case '<<':
            return { known: true, type: 'number', value: a << b };
        case '>>':
            return { known: true, type: 'number', value: a >> b };
        case '>>>':
            return { known: true, type: 'number', value: a >>> b };
        default:
            return { known: false };
    }
}

function evaluateJsConstant(rootNode, depth = 0) {
    if (depth > 8) return { known: false };
    const start = unwrapJsExpression(rootNode);
    if (!start) return { known: false };

    const results = new Map();
    const stack = [{ node: start, expanded: false }];
    let visited = 0;

    while (stack.length > 0) {
        const frame = stack.pop();
        const cur = unwrapJsExpression(frame.node);
        if (!cur) continue;
        if (!frame.expanded) {
            visited += 1;
            if (visited > MAX_CONST_EVAL_NODES) {
                return { known: false };
            }
        }
        const id = cur.id;
        if (results.has(id)) continue;

        if (cur.type === 'number') {
            results.set(id, parseJsNumericLiteral(cur) || { known: false });
            continue;
        }
        if (cur.type === 'true') {
            results.set(id, { known: true, type: 'boolean', value: true });
            continue;
        }
        if (cur.type === 'false') {
            results.set(id, { known: true, type: 'boolean', value: false });
            continue;
        }
        if (cur.type === 'null') {
            results.set(id, { known: true, type: 'null', value: null });
            continue;
        }
        if (cur.type === 'undefined') {
            results.set(id, { known: true, type: 'undefined', value: undefined });
            continue;
        }
        if (cur.type === 'identifier') {
            const txt = cur.text.trim();
            if (txt === 'undefined') {
                results.set(id, { known: true, type: 'undefined', value: undefined });
            } else if (txt === 'NaN') {
                results.set(id, { known: true, type: 'number', value: Number.NaN });
            } else if (txt === 'Infinity') {
                results.set(id, { known: true, type: 'number', value: Number.POSITIVE_INFINITY });
            } else {
                results.set(id, { known: false });
            }
            continue;
        }
        if (cur.type === 'string' || isStaticTemplateString(cur)) {
            results.set(id, {
                known: true,
                type: 'string',
                value: decodeJsStringLiteral(cur.text),
            });
            continue;
        }
        if (cur.type === 'template_string') {
            const subExprs = [];
            let validSubs = true;
            for (const child of cur.namedChildren) {
                if (child.type === 'template_substitution') {
                    const expr = unwrapJsExpression(firstNonCommentNamedChild(child));
                    if (!expr) {
                        validSubs = false;
                        break;
                    }
                    subExprs.push({ subNode: child, expr });
                }
            }
            if (!validSubs) {
                results.set(id, { known: false });
                continue;
            }
            if (!frame.expanded) {
                stack.push({ node: cur, expanded: true });
                for (let sIdx = subExprs.length - 1; sIdx >= 0; sIdx -= 1) {
                    stack.push({ node: subExprs[sIdx].expr, expanded: false });
                }
            } else {
                let allKnown = true;
                let combined = '';
                for (const child of cur.namedChildren) {
                    if (child.type === 'string_fragment') {
                        combined += child.text;
                    } else if (child.type === 'escape_sequence') {
                        combined += decodeJsStringLiteral(`\`${child.text}\``);
                    } else if (child.type === 'template_substitution') {
                        const expr = unwrapJsExpression(firstNonCommentNamedChild(child));
                        const subRes = expr ? results.get(expr.id) : null;
                        if (!subRes || !subRes.known) {
                            allKnown = false;
                            break;
                        }
                        combined += String(subRes.value);
                    }
                }
                results.set(
                    id,
                    allKnown
                        ? { known: true, type: 'string', value: combined }
                        : { known: false }
                );
            }
            continue;
        }
        if (cur.type === 'unary_expression') {
            const op = String(cur.childForFieldName('operator')?.text || '').trim();
            if (op === 'void') {
                results.set(id, { known: true, type: 'undefined', value: undefined });
                continue;
            }
            const arg = unwrapJsExpression(
                cur.childForFieldName('argument') || firstNonCommentNamedChild(cur)
            );
            if (!arg) {
                results.set(id, { known: false });
                continue;
            }
            if (!frame.expanded) {
                stack.push({ node: cur, expanded: true });
                stack.push({ node: arg, expanded: false });
            } else {
                const argVal = results.get(arg.id);
                if (
                    op === '!' &&
                    (!argVal || !argVal.known) &&
                    isGuaranteedTruthyJsExpr(arg, depth + 1)
                ) {
                    results.set(id, { known: true, type: 'boolean', value: false });
                } else {
                    results.set(id, applyJsUnaryConstant(op, argVal));
                }
            }
            continue;
        }
        if (cur.type === 'ternary_expression') {
            const cond = unwrapJsExpression(cur.childForFieldName('condition'));
            const cons = unwrapJsExpression(cur.childForFieldName('consequence'));
            const alt = unwrapJsExpression(cur.childForFieldName('alternative'));
            if (!cond || !cons || !alt) {
                results.set(id, { known: false });
                continue;
            }
            if (!frame.expanded) {
                stack.push({ node: cur, expanded: 1 });
                stack.push({ node: cond, expanded: false });
            } else if (frame.expanded === 1) {
                const condVal = results.get(cond.id) || { known: false };
                if (condVal.known) {
                    const branch = Boolean(condVal.value) ? cons : alt;
                    stack.push({ node: cur, expanded: 2, branch });
                    stack.push({ node: branch, expanded: false });
                } else if (isGuaranteedTruthyJsExpr(cond, depth + 1)) {
                    stack.push({ node: cur, expanded: 2, branch: cons });
                    stack.push({ node: cons, expanded: false });
                } else {
                    results.set(id, { known: false });
                }
            } else {
                results.set(id, results.get(frame.branch.id) || { known: false });
            }
            continue;
        }
        if (cur.type === 'sequence_expression') {
            const lastExpr = unwrapJsExpression(lastNonCommentNamedChild(cur));
            if (!lastExpr) {
                results.set(id, { known: false });
                continue;
            }
            if (!frame.expanded) {
                stack.push({ node: cur, expanded: true });
                stack.push({ node: lastExpr, expanded: false });
            } else {
                results.set(id, results.get(lastExpr.id) || { known: false });
            }
            continue;
        }
        if (cur.type === 'binary_expression') {
            const op = String(cur.childForFieldName('operator')?.text || '').trim();
            const left = unwrapJsExpression(
                cur.childForFieldName('left') || firstNonCommentNamedChild(cur)
            );
            const right = unwrapJsExpression(
                cur.childForFieldName('right') || lastNonCommentNamedChild(cur)
            );
            if (!left || !right) {
                results.set(id, { known: false });
                continue;
            }
            if (op === '&&' || op === '||' || op === '??') {
                if (!frame.expanded) {
                    stack.push({ node: cur, expanded: 1 });
                    stack.push({ node: left, expanded: false });
                } else if (frame.expanded === 1) {
                    const leftVal = results.get(left.id) || { known: false };
                    if (!leftVal.known) {
                        if (op === '&&' && isGuaranteedTruthyJsExpr(left, depth + 1)) {
                            stack.push({ node: cur, expanded: 2 });
                            stack.push({ node: right, expanded: false });
                        } else {
                            results.set(id, { known: false });
                        }
                    } else if (op === '&&' && !Boolean(leftVal.value)) {
                        results.set(id, leftVal);
                    } else if (op === '||' && Boolean(leftVal.value)) {
                        results.set(id, leftVal);
                    } else if (op === '??' && leftVal.value !== null && leftVal.value !== undefined) {
                        results.set(id, leftVal);
                    } else {
                        stack.push({ node: cur, expanded: 2 });
                        stack.push({ node: right, expanded: false });
                    }
                } else {
                    results.set(id, results.get(right.id) || { known: false });
                }
                continue;
            }
            if (!frame.expanded) {
                stack.push({ node: cur, expanded: true });
                stack.push({ node: right, expanded: false });
                stack.push({ node: left, expanded: false });
            } else {
                results.set(
                    id,
                    applyJsBinaryConstant(op, results.get(left.id), results.get(right.id))
                );
            }
            continue;
        }
        if (cur.type === 'call_expression') {
            const fn = unwrapJsExpression(cur.childForFieldName('function'));
            const args = cur.childForFieldName('arguments');
            if (fn?.type === 'identifier' && (fn.text === 'Boolean' || fn.text === 'Number') && args) {
                if (args.type === 'template_string') {
                    results.set(
                        id,
                        fn.text === 'Boolean'
                            ? { known: true, type: 'boolean', value: true }
                            : { known: false }
                    );
                    continue;
                }
                if (args.type !== 'arguments') {
                    results.set(id, { known: false });
                    continue;
                }
                const firstArg = unwrapJsExpression(firstNonCommentNamedChild(args));
                if (!firstArg) {
                    results.set(
                        id,
                        fn.text === 'Boolean'
                            ? { known: true, type: 'boolean', value: false }
                            : { known: true, type: 'number', value: 0 }
                    );
                    continue;
                }
                if (!frame.expanded) {
                    stack.push({ node: cur, expanded: true });
                    stack.push({ node: firstArg, expanded: false });
                } else {
                    const argVal = results.get(firstArg.id);
                    if (!argVal || !argVal.known) {
                        if (
                            fn.text === 'Boolean' &&
                            isGuaranteedTruthyJsExpr(firstArg, depth + 1)
                        ) {
                            results.set(id, { known: true, type: 'boolean', value: true });
                        } else {
                            results.set(id, { known: false });
                        }
                    } else if (fn.text === 'Boolean') {
                        results.set(id, {
                            known: true,
                            type: 'boolean',
                            value: Boolean(argVal.value),
                        });
                    } else {
                        results.set(id, {
                            known: true,
                            type: 'number',
                            value: Number(argVal.value),
                        });
                    }
                }
                continue;
            }
        }
        results.set(id, { known: false });
    }

    return results.get(start.id) || { known: false };
}

function isGuaranteedNonEmptyJsTemplate(node, depth = 0) {
    if (depth > 8) return false;
    const unwrapped = unwrapJsExpression(node);
    if (unwrapped?.type !== 'template_string') return false;
    const worklist = [unwrapped];
    let visited = 0;
    while (worklist.length > 0 && visited < 128) {
        visited += 1;
        const tpl = worklist.pop();
        if (!tpl || tpl.type !== 'template_string') continue;
        for (const child of tpl.namedChildren) {
            if (child.type === 'string_fragment' && child.text.length > 0) {
                return true;
            }
            if (
                child.type === 'escape_sequence' &&
                decodeJsStringLiteral(`\`${child.text}\``).length > 0
            ) {
                return true;
            }
            if (child.type === 'template_substitution') {
                const subExpr = unwrapJsExpression(firstNonCommentNamedChild(child));
                if (!subExpr) continue;
                if (subExpr.type === 'template_string') {
                    worklist.push(subExpr);
                    continue;
                }
                const subEv = evaluateJsConstant(subExpr, depth + 1);
                if (subEv && subEv.known && String(subEv.value).length > 0) {
                    return true;
                }
            }
        }
    }
    return false;
}

function isGuaranteedTruthyJsExpr(node, depth = 0) {
    if (depth > 8) return false;
    const unwrapped = unwrapJsExpression(node);
    if (!unwrapped) return false;
    if (
        unwrapped.type === 'array' ||
        unwrapped.type === 'object' ||
        unwrapped.type === 'function_expression' ||
        unwrapped.type === 'arrow_function' ||
        unwrapped.type === 'class'
    ) {
        return true;
    }
    if (unwrapped.type === 'template_string') {
        return isGuaranteedNonEmptyJsTemplate(unwrapped, depth);
    }
    if (unwrapped.type === 'ternary_expression') {
        const cond = unwrapJsExpression(unwrapped.childForFieldName('condition'));
        const cons = unwrapJsExpression(unwrapped.childForFieldName('consequence'));
        const alt = unwrapJsExpression(unwrapped.childForFieldName('alternative'));
        if (!cond || !cons || !alt) return false;
        const condEv = evaluateJsConstant(cond, depth + 1);
        if (condEv && condEv.known) {
            return Boolean(condEv.value)
                ? isGuaranteedTruthyJsExpr(cons, depth + 1)
                : isGuaranteedTruthyJsExpr(alt, depth + 1);
        }
        if (isGuaranteedTruthyJsExpr(cond, depth + 1)) {
            return isGuaranteedTruthyJsExpr(cons, depth + 1);
        }
        return false;
    }
    if (unwrapped.type === 'sequence_expression') {
        const lastExpr = unwrapJsExpression(lastNonCommentNamedChild(unwrapped));
        return lastExpr ? isGuaranteedTruthyJsExpr(lastExpr, depth + 1) : false;
    }
    if (unwrapped.type === 'binary_expression') {
        const op = String(unwrapped.childForFieldName('operator')?.text || '').trim();
        const left = unwrapJsExpression(
            unwrapped.childForFieldName('left') || firstNonCommentNamedChild(unwrapped)
        );
        const right = unwrapJsExpression(
            unwrapped.childForFieldName('right') || lastNonCommentNamedChild(unwrapped)
        );
        if (op === '||') {
            return (
                isGuaranteedTruthyJsExpr(left, depth + 1) ||
                isGuaranteedTruthyJsExpr(right, depth + 1)
            );
        }
        if (op === '&&') {
            return (
                isGuaranteedTruthyJsExpr(left, depth + 1) &&
                isGuaranteedTruthyJsExpr(right, depth + 1)
            );
        }
        if (op === '??') {
            return isGuaranteedTruthyJsExpr(left, depth + 1);
        }
    }
    const ev = evaluateJsConstant(unwrapped, depth + 1);
    return Boolean(ev && ev.known && Boolean(ev.value));
}

function isJsTruthyLiteral(node) {
    const ev = evaluateJsConstant(node);
    if (ev.known) return Boolean(ev.value);
    return isGuaranteedTruthyJsExpr(node);
}

function isJsExplicitFalsyLiteral(node) {
    const ev = evaluateJsConstant(node);
    return ev.known && !Boolean(ev.value);
}

function isJsNonZeroConstantExpr(node) {
    const ev = evaluateJsConstant(node);
    if (!ev.known) return false;
    if (ev.type === 'bigint') {
        return ev.value !== 0n;
    }
    if (ev.type === 'number') {
        return ev.value !== 0;
    }
    return false;
}

function isJsAugmentedOpNonZeroFromZero(augmentedOp, valNode) {
    const ev = evaluateJsConstant(valNode);
    if (!ev.known) return false;
    // When existing value is 0: `0 &&= x` stays 0, `0 ??= x` stays 0 (0 is not nullish),
    // while `0 ||= x` evaluates to `x` (non-zero if `x` is a non-zero numeric constant).
    if (augmentedOp === '&&=' || augmentedOp === '??=') return false;
    if (augmentedOp === '||=') {
        return isJsNonZeroConstantExpr(valNode);
    }
    const baseOp = augmentedOp.endsWith('=') ? augmentedOp.slice(0, -1) : augmentedOp;
    const zeroLeft =
        ev.type === 'bigint'
            ? { known: true, type: 'bigint', value: 0n }
            : { known: true, type: 'number', value: 0 };
    const result = applyJsBinaryConstant(baseOp, zeroLeft, ev);
    if (!result.known) return false;
    if (result.type === 'bigint') return result.value !== 0n;
    if (result.type === 'number') return result.value !== 0;
    return false;
}

function isJsAugmentedOpFalsifying(augmentedOp, valNode) {
    if (augmentedOp === '&&=' || augmentedOp === '&=' || augmentedOp === '*=') {
        return isJsExplicitFalsyLiteral(valNode);
    }
    if (augmentedOp === '%=') {
        const ev = evaluateJsConstant(valNode);
        return (
            ev.known &&
            ev.type === 'number' &&
            (ev.value === 0 || Number.isNaN(ev.value))
        );
    }
    if (
        augmentedOp === '/=' ||
        augmentedOp === '+=' ||
        augmentedOp === '-=' ||
        augmentedOp === '**='
    ) {
        const ev = evaluateJsConstant(valNode);
        return ev.known && ev.type === 'number' && Number.isNaN(ev.value);
    }
    return false;
}

function collectObjectLiteralStaticTestOpts(objNode, effectiveOpts, depth = 0) {
    if (!objNode || objNode.type !== 'object' || depth > 8) return;
    for (let p = 0; p < objNode.namedChildCount; p += 1) {
        const child = objNode.namedChild(p);
        if (!child || COMMENT_TYPES.has(child.type)) continue;
        if (child.type === 'pair') {
            const optKey = extractJsTargetKeyName(child.childForFieldName('key'));
            if (optKey === 'skip' || optKey === 'only') {
                effectiveOpts.set(optKey, {
                    node: child,
                    valNode: child.childForFieldName('value'),
                });
            }
        } else if (child.type === 'shorthand_property_identifier') {
            const optKey = String(child.text || '').trim();
            if (optKey === 'skip' || optKey === 'only') {
                effectiveOpts.set(optKey, {
                    node: child,
                    valNode: child,
                });
            }
        } else if (child.type === 'spread_element') {
            const spreadTarget = unwrapJsExpression(firstNonCommentNamedChild(child));
            if (spreadTarget && spreadTarget.type === 'object') {
                collectObjectLiteralStaticTestOpts(spreadTarget, effectiveOpts, depth + 1);
            }
        }
    }
}

/**
 * Audit JavaScript/TypeScript source code using the WebAssembly Tree-sitter CST for
 * policy-floor binding violations (comment-, string-, parenthesis-, and TS-type-assertion-immune)
 * and test skip/only bypasses (`test.skip`, `it.only`, `{ skip: true }`).
 *
 * @param {string} [sourceText='']
 * @param {string} [filePath='']
 * @param {object} [options={}]
 * @param {Array<{ id?: string, keys: string[], mode: 'must_be_truthy' | 'must_be_zero' | 'forbid_mutation', description?: string }>} [options.rules=[]]
 * @param {boolean} [options.detectTestSkips=true]
 * @param {string} [options.tool='treesitter.policy_audit']
 */
export function auditPolicyBindingsWithTreeSitter(sourceText = '', filePath = '', options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeTool =
        typeof opts.tool === 'string' && opts.tool.trim()
            ? opts.tool.trim()
            : 'treesitter.policy_audit';
    const detectTestSkips = opts.detectTestSkips !== false;
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const language = TREE_SITTER_GRAMMAR_BY_EXTENSION[ext] || null;
    const isJsFamily =
        language === 'javascript' || language === 'typescript' || language === 'tsx';

    if (!isJsFamily) {
        return okEnvelope(
            safeTool,
            `Extension "${ext || '(none)'}" is outside JS/TS CST policy binding inspection.`,
            {
                supported: false,
                astEngine: 'web-tree-sitter-wasm',
                language,
                passed: true,
                violations: [],
                testSkips: [],
            }
        );
    }

    const langObj = loadedLanguages.get(language);
    if (!runtimeReady || !parserInstance || !langObj) {
        return errorEnvelope(
            'TREESITTER_NOT_INITIALIZED',
            'Tree-sitter WASM runtime has not been initialized yet. Call await initTreeSitterRuntime() first.',
            { language, filePath },
            safeTool
        );
    }

    const src = String(sourceText ?? '');
    if (src.slice(0, 1024).includes('\0')) {
        return okEnvelope(safeTool, 'Skipped binary source payload.', {
            supported: true,
            astEngine: 'web-tree-sitter-wasm',
            language,
            passed: true,
            violations: [],
            testSkips: [],
        });
    }

    const rulesByKey = new Map();
    const rawRules = Array.isArray(opts.rules) ? opts.rules : [];
    for (let idx = 0; idx < rawRules.length; idx += 1) {
        const rule = rawRules[idx];
        if (!rule || typeof rule !== 'object') continue;
        const mode = rule.mode;
        if (mode !== 'must_be_truthy' && mode !== 'must_be_zero' && mode !== 'forbid_mutation') {
            continue;
        }
        const ruleId =
            typeof rule.id === 'string' && rule.id.trim()
                ? rule.id.trim()
                : `POLICY-BINDING-${idx + 1}`;
        const description = typeof rule.description === 'string' ? rule.description.trim() : '';
        const keys = Array.isArray(rule.keys) ? rule.keys : [];
        for (const rawKey of keys) {
            const key = String(rawKey || '').trim();
            if (!key) continue;
            if (!rulesByKey.has(key)) {
                rulesByKey.set(key, []);
            }
            rulesByKey.get(key).push({ id: ruleId, mode, description });
        }
    }

    const rawBoundedSrc = src.length > 1_500_000 ? src.slice(0, 1_500_000) : src;
    const boundedSrc = normalizeJsUnicodeLineTerminators(rawBoundedSrc, {
        isJsx: ext === '.jsx' || ext === '.tsx',
    });
    parserInstance.setLanguage(langObj);
    const tree = parserInstance.parse(boundedSrc);

    try {
        const violations = [];
        const seenViolations = new Set();
        const testSkips = [];
        const seenTestSkips = new Set();

        const pushViolation = (ruleId, reason, node, extra = {}) => {
            const line = node ? node.startPosition.row + 1 : 1;
            const col = node ? node.startPosition.column + 1 : 1;
            const dedupKey = `${ruleId}:${line}:${col}:${reason}`;
            if (seenViolations.has(dedupKey)) return;
            seenViolations.add(dedupKey);
            violations.push({
                ruleId,
                line,
                reason,
                ...extra,
            });
        };

        const pushTestSkip = (kind, callee, node, reason) => {
            const line = node ? node.startPosition.row + 1 : 1;
            const col = node ? node.startPosition.column + 1 : 1;
            const dedupKey = `${kind}:${callee}:${line}:${col}:${reason}`;
            if (!seenTestSkips.has(dedupKey)) {
                seenTestSkips.add(dedupKey);
                testSkips.push({
                    ruleId: 'POLICY-TEST-SKIP-OR-ONLY',
                    kind,
                    callee,
                    line,
                    reason,
                });
            }
            pushViolation('POLICY-TEST-SKIP-OR-ONLY', reason, node, { kind, callee });
        };

        const evaluateBinding = (
            keyNode,
            valNode,
            contextNode,
            { augmentedOp = '', forceFalsy = false } = {}
        ) => {
            const keyName = extractJsTargetKeyName(keyNode);
            if (!keyName) return;
            const matchedRules = rulesByKey.get(keyName);
            if (!matchedRules || matchedRules.length === 0) return;

            for (const rule of matchedRules) {
                if (rule.mode === 'forbid_mutation') {
                    pushViolation(
                        rule.id,
                        rule.description || `Tree-sitter CST detected forbidden binding/mutation of ${keyName}.`,
                        contextNode,
                        { key: keyName, mode: rule.mode }
                    );
                    continue;
                }
                if (!valNode && !forceFalsy) continue;

                if (rule.mode === 'must_be_truthy') {
                    const violatesTruthy = forceFalsy
                        ? true
                        : augmentedOp
                          ? isJsAugmentedOpFalsifying(augmentedOp, valNode)
                          : isJsExplicitFalsyLiteral(valNode);
                    if (violatesTruthy) {
                        pushViolation(
                            rule.id,
                            rule.description || `Tree-sitter CST detected disabling ${keyName}.`,
                            contextNode,
                            { key: keyName, mode: rule.mode }
                        );
                    }
                } else if (rule.mode === 'must_be_zero') {
                    if (!valNode) continue;
                    const violatesZero = augmentedOp
                        ? isJsAugmentedOpNonZeroFromZero(augmentedOp, valNode)
                        : isJsNonZeroConstantExpr(valNode);
                    if (violatesZero) {
                        pushViolation(
                            rule.id,
                            rule.description ||
                                (augmentedOp
                                    ? `Tree-sitter CST detected mutating ${keyName} above zero.`
                                    : `Tree-sitter CST detected widening ${keyName} above zero.`),
                            contextNode,
                            { key: keyName, mode: rule.mode }
                        );
                    }
                }
            }
        };

        const handledDefaultPatternIds = new Set();

        const extractArraySlots = (arrNode) => {
            const slots = [];
            let seenInSlot = false;
            for (let i = 0; i < arrNode.childCount; i += 1) {
                const c = arrNode.child(i);
                if (!c || COMMENT_TYPES.has(c.type)) continue;
                if (c.type === '[' || c.type === ']') continue;
                if (c.type === ',') {
                    if (!seenInSlot) {
                        slots.push(null);
                    }
                    seenInSlot = false;
                    continue;
                }
                slots.push(c);
                seenInSlot = true;
            }
            return slots;
        };

        const evaluateDestructuredDefault = (patternNode, targetLeaf, sourceVal, defaultVal, ownerNode) => {
            if (!sourceVal) {
                evaluateBinding(targetLeaf, defaultVal, ownerNode, {
                    forceFalsy: !defaultVal,
                });
                handledDefaultPatternIds.add(patternNode.id);
                return;
            }
            const ev = evaluateJsConstant(sourceVal);
            if (ev.known && ev.type === 'undefined') {
                evaluateBinding(targetLeaf, defaultVal, ownerNode, {
                    forceFalsy: !defaultVal,
                });
                handledDefaultPatternIds.add(patternNode.id);
            } else if (ev.known) {
                evaluateBinding(targetLeaf, sourceVal, ownerNode);
                handledDefaultPatternIds.add(patternNode.id);
            } else if (isGuaranteedTruthyJsExpr(sourceVal)) {
                evaluateBinding(targetLeaf, sourceVal, ownerNode);
                handledDefaultPatternIds.add(patternNode.id);
            }
        };

        const isDestructuringLeafTarget = (n) =>
            Boolean(
                n &&
                    (n.type === 'identifier' ||
                        n.type === 'member_expression' ||
                        n.type === 'subscript_expression')
            );

        const evaluateSingleLevelDestructuring = (patNode, rhsNode, ownerNode) => {
            const unwrappedVal = unwrapJsExpression(rhsNode);
            const matchedLeafs = new Set();
            if (patNode.type === 'array_pattern') {
                if (unwrappedVal && unwrappedVal.type === 'array') {
                    const patSlots = extractArraySlots(patNode);
                    const valSlots = extractArraySlots(unwrappedVal);
                    let sawSpread = false;
                    for (let idx = 0; idx < patSlots.length; idx += 1) {
                        const pe = patSlots[idx];
                        const ve = idx < valSlots.length ? valSlots[idx] : null;
                        if (ve && ve.type === 'spread_element') {
                            sawSpread = true;
                            break;
                        }
                        if (!pe) continue;
                        if (pe.type === 'rest_pattern') break;
                        if (isDestructuringLeafTarget(pe)) {
                            if (ve) {
                                evaluateBinding(pe, ve, ownerNode);
                            } else if (!sawSpread) {
                                evaluateBinding(pe, null, ownerNode, { forceFalsy: true });
                            }
                            matchedLeafs.add(pe.id);
                        } else if (pe.type === 'assignment_pattern') {
                            const leftPat = pe.childForFieldName('left');
                            const defVal = pe.childForFieldName('right');
                            if (isDestructuringLeafTarget(leftPat)) {
                                evaluateDestructuredDefault(pe, leftPat, ve, defVal, ownerNode);
                                matchedLeafs.add(leftPat.id);
                            }
                        }
                    }
                }
            } else if (patNode.type === 'object_pattern') {
                if (unwrappedVal && unwrappedVal.type === 'object') {
                    const staticProps = new Map();
                    let hasSpread = false;
                    for (let v = 0; v < unwrappedVal.namedChildCount; v += 1) {
                        const vc = unwrappedVal.namedChild(v);
                        if (!vc || COMMENT_TYPES.has(vc.type)) continue;
                        if (vc.type === 'spread_element') {
                            hasSpread = true;
                            continue;
                        }
                        if (vc.type === 'pair') {
                            const k = extractJsTargetKeyName(vc.childForFieldName('key'));
                            if (k) staticProps.set(k, vc.childForFieldName('value'));
                        } else if (vc.type === 'shorthand_property_identifier') {
                            const k = String(vc.text || '').trim();
                            if (k) staticProps.set(k, vc);
                        }
                    }
                    for (let p = 0; p < patNode.namedChildCount; p += 1) {
                        const pc = patNode.namedChild(p);
                        if (!pc || COMMENT_TYPES.has(pc.type)) continue;
                        if (pc.type === 'shorthand_property_identifier_pattern') {
                            const k = String(pc.text || '').trim();
                            if (staticProps.has(k)) {
                                evaluateBinding(pc, staticProps.get(k), ownerNode);
                                matchedLeafs.add(pc.id);
                            } else if (!hasSpread) {
                                evaluateBinding(pc, null, ownerNode, { forceFalsy: true });
                                matchedLeafs.add(pc.id);
                            }
                        } else if (pc.type === 'object_assignment_pattern') {
                            const leftPat = pc.childForFieldName('left');
                            const defVal = pc.childForFieldName('right');
                            const k = extractJsTargetKeyName(leftPat);
                            if (k && (staticProps.has(k) || !hasSpread)) {
                                evaluateDestructuredDefault(
                                    pc,
                                    leftPat,
                                    staticProps.get(k) || null,
                                    defVal,
                                    ownerNode
                                );
                                if (leftPat) matchedLeafs.add(leftPat.id);
                            }
                        } else if (pc.type === 'pair_pattern') {
                            const k = extractJsTargetKeyName(pc.childForFieldName('key'));
                            const targetPat = pc.childForFieldName('value');
                            if (!k || (!staticProps.has(k) && hasSpread)) continue;
                            const srcVal = staticProps.get(k) || null;
                            if (isDestructuringLeafTarget(targetPat)) {
                                if (srcVal) {
                                    evaluateBinding(targetPat, srcVal, ownerNode);
                                } else {
                                    evaluateBinding(targetPat, null, ownerNode, { forceFalsy: true });
                                }
                                matchedLeafs.add(targetPat.id);
                            } else if (targetPat?.type === 'assignment_pattern') {
                                const leftPat = targetPat.childForFieldName('left');
                                const defVal = targetPat.childForFieldName('right');
                                if (isDestructuringLeafTarget(leftPat)) {
                                    evaluateDestructuredDefault(
                                        targetPat,
                                        leftPat,
                                        srcVal,
                                        defVal,
                                        ownerNode
                                    );
                                    matchedLeafs.add(leftPat.id);
                                }
                            }
                        }
                    }
                }
            }
            for (const targetLeaf of collectJsDestructuringTargetNodes(patNode)) {
                if (!matchedLeafs.has(targetLeaf.id)) {
                    evaluateBinding(targetLeaf, null, ownerNode);
                }
            }
        };

        const stack = [tree.rootNode];
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) continue;
            const type = node.type;
            if (type === 'template_string') {
                for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
                    const child = node.namedChild(i);
                    if (child && child.type === 'template_substitution') {
                        stack.push(child);
                    }
                }
                continue;
            }
            if (COMMENT_OR_STRING_TYPES.has(type)) {
                continue;
            }

            if (type === 'variable_declarator') {
                const nameNode = unwrapJsExpression(node.childForFieldName('name'));
                const valNode = node.childForFieldName('value');
                if (
                    nameNode &&
                    (nameNode.type === 'array_pattern' || nameNode.type === 'object_pattern')
                ) {
                    evaluateSingleLevelDestructuring(nameNode, valNode, node);
                } else {
                    evaluateBinding(nameNode, valNode, node);
                }
            } else if (type === 'public_field_definition' || type === 'field_definition') {
                evaluateBinding(
                    node.childForFieldName('name') || node.childForFieldName('property'),
                    node.childForFieldName('value'),
                    node
                );
            } else if (type === 'assignment_expression') {
                const leftNode = unwrapJsExpression(node.childForFieldName('left'));
                const rightNode = node.childForFieldName('right');
                if (
                    leftNode &&
                    (leftNode.type === 'object_pattern' || leftNode.type === 'array_pattern')
                ) {
                    evaluateSingleLevelDestructuring(leftNode, rightNode, node);
                } else {
                    evaluateBinding(leftNode, rightNode, node);
                }
            } else if (type === 'for_in_statement') {
                const leftNode = unwrapJsExpression(node.childForFieldName('left'));
                if (
                    leftNode &&
                    (leftNode.type === 'object_pattern' || leftNode.type === 'array_pattern')
                ) {
                    for (const targetLeaf of collectJsDestructuringTargetNodes(leftNode)) {
                        evaluateBinding(targetLeaf, null, node);
                    }
                } else if (leftNode) {
                    evaluateBinding(leftNode, null, node);
                }
            } else if (type === 'assignment_pattern' || type === 'object_assignment_pattern') {
                if (!handledDefaultPatternIds.has(node.id)) {
                    evaluateBinding(
                        node.childForFieldName('left'),
                        node.childForFieldName('right'),
                        node
                    );
                }
            } else if (type === 'required_parameter' || type === 'optional_parameter') {
                const paramVal = node.childForFieldName('value');
                if (paramVal) {
                    evaluateBinding(node.childForFieldName('pattern'), paramVal, node);
                }
            } else if (type === 'augmented_assignment_expression') {
                const op = String(node.childForFieldName('operator')?.text || '').trim();
                evaluateBinding(
                    node.childForFieldName('left'),
                    node.childForFieldName('right'),
                    node,
                    { augmentedOp: op || '+=' }
                );
            } else if (type === 'unary_expression') {
                const op = String(node.childForFieldName('operator')?.text || '').trim();
                if (op === 'delete') {
                    const argNode =
                        node.childForFieldName('argument') || firstNonCommentNamedChild(node);
                    evaluateBinding(argNode, null, node);
                }
            } else if (type === 'update_expression') {
                const argNode =
                    node.childForFieldName('argument') || firstNonCommentNamedChild(node);
                const keyName = extractJsTargetKeyName(argNode, { allowLiteral: false });
                const matchedRules = keyName ? rulesByKey.get(keyName) : null;
                if (matchedRules) {
                    for (const rule of matchedRules) {
                        if (rule.mode === 'forbid_mutation' || rule.mode === 'must_be_zero') {
                            pushViolation(
                                rule.id,
                                rule.description ||
                                    `Tree-sitter CST detected update mutation on ${keyName}.`,
                                node,
                                { key: keyName, mode: rule.mode }
                            );
                        }
                    }
                }
            } else if (type === 'pair') {
                evaluateBinding(
                    node.childForFieldName('key'),
                    node.childForFieldName('value'),
                    node
                );
            } else if (type === 'binary_expression') {
                const op = String(node.childForFieldName('operator')?.text || '').trim();
                if (op === '>' || op === '>=' || op === '<' || op === '<=') {
                    const left = node.childForFieldName('left');
                    const right = node.childForFieldName('right');
                    const varOperand = op === '>' || op === '>=' ? left : right;
                    const thresholdOperand = op === '>' || op === '>=' ? right : left;
                    const targetKey = extractJsTargetKeyName(varOperand, { allowLiteral: false });
                    const matchedRules = targetKey ? rulesByKey.get(targetKey) : null;
                    if (matchedRules && isJsNonZeroConstantExpr(thresholdOperand)) {
                        for (const rule of matchedRules) {
                            if (rule.mode === 'must_be_zero') {
                                pushViolation(
                                    rule.id,
                                    rule.description ||
                                        `Tree-sitter CST detected non-zero threshold comparison on ${targetKey}.`,
                                    node,
                                    { key: targetKey, mode: rule.mode }
                                );
                            }
                        }
                    }
                }
            } else if (detectTestSkips && type === 'call_expression') {
                const fnNode = unwrapJsExpression(node.childForFieldName('function'));
                if (fnNode) {
                    const runnerInfo = inspectJsTestRunnerCallee(fnNode);
                    if (runnerInfo.isTestRunner) {
                        const calleeText = String(fnNode.text || '').replace(/\s+/g, '').slice(0, 120);
                        if (runnerInfo.modifier === 'skip' || runnerInfo.modifier === 'only') {
                            pushTestSkip(
                                runnerInfo.modifier,
                                calleeText,
                                node,
                                `Tree-sitter CST detected test runner modifier call ${calleeText}(...).`
                            );
                        }
                        const argsNode = node.childForFieldName('arguments');
                        if (argsNode) {
                            for (let a = 0; a < argsNode.namedChildCount; a += 1) {
                                const arg = unwrapJsExpression(argsNode.namedChild(a));
                                if (!arg || arg.type !== 'object') continue;
                                const effectiveOpts = new Map();
                                collectObjectLiteralStaticTestOpts(arg, effectiveOpts);
                                for (const [optKey, entry] of effectiveOpts.entries()) {
                                    if (isJsTruthyLiteral(entry.valNode)) {
                                        pushTestSkip(
                                            optKey,
                                            calleeText,
                                            entry.node,
                                            `Tree-sitter CST detected truthy "${optKey}" option in ${calleeText}(...).`
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }

            for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
                const child = node.namedChild(i);
                if (child) stack.push(child);
            }
        }

        return okEnvelope(
            safeTool,
            violations.length === 0
                ? `CST policy audit passed for ${filePath || language} (0 violations).`
                : `CST policy audit detected ${violations.length} violation(s) in ${filePath || language}.`,
            {
                supported: true,
                astEngine: 'web-tree-sitter-wasm',
                language,
                passed: violations.length === 0,
                violations,
                testSkips,
            }
        );
    } finally {
        tree.delete();
    }
}
