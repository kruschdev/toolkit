/**
 * @module polyglot-audit
 * @description Sub-millisecond polyglot brownfield security & modernization hazard scanner
 * across 10 languages / 14 extensions (PHP, Java, C#, Go, Ruby, Rust, Kotlin, JS/TS, Python)
 * plus SSRF-safe GitHub repository input normalizer (`INV-LEGO-01`, `INV-LEGO-13`).
 *
 * Complements `@krusch/toolkit/catalog` (`scoreLegoBrickCoverage` = 16 JS/TS/Py Slop-Breaker rules)
 * with 12 polyglot enterprise & PHP-to-Next.js hazard detectors (28 combined rules) mapping
 * legacy patterns directly to sealed `@krusch/toolkit` bricks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { okEnvelope, errorEnvelope } from './http.js';
import { scoreLegoBrickCoverage } from './catalog.js';
import { isTreeSitterReady, analyzeFileWithTreeSitter } from './treesitter.js';

const MAX_AUDIT_CHARS = 512_000;
const JS_TS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const POLYGLOT_ONLY_EXTS = new Set(['.java', '.cs', '.go', '.rb', '.rs', '.kt']);
const ALL_SCANNABLE_EXTS = new Set([
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.jsx',
    '.tsx',
    '.py',
    '.php',
    '.java',
    '.cs',
    '.go',
    '.rb',
    '.rs',
    '.kt',
]);

const SKIPPED_DIRS = new Set([
    '.git',
    'node_modules',
    'vendor',
    'dist',
    'build',
    'target',
    'bin',
    'obj',
    'coverage',
    '.next',
    '.cache',
    '.gradle',
    '.mvn',
    '.venv',
    'venv',
    '__pycache__',
    '.krusch-stack',
]);

const SENSITIVE_LOCAL_PREFIXES = [
    '/etc',
    '/private/etc',
    '/root',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/var/run',
    '/private/var/run',
    '/run',
];

const SENSITIVE_SEGMENT_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker']);

const GITHUB_OWNER_REPO_RE =
    /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\.git)?$/;
const GITHUB_OWNER_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GITHUB_REPO_SEGMENT_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
// eslint-disable-next-line no-control-regex
const GITHUB_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const RESERVED_GITHUB_ROOTS = new Set([
    'about',
    'codespaces',
    'collections',
    'customer-stories',
    'enterprise',
    'events',
    'explore',
    'features',
    'issues',
    'login',
    'marketplace',
    'new',
    'notifications',
    'organizations',
    'orgs',
    'pricing',
    'pulls',
    'search',
    'security',
    'session',
    'settings',
    'signup',
    'sponsors',
    'team',
    'topics',
    'trending',
]);

/**
 * Strip `//`, `#`, and `/* ... * /` comments while preserving line numbers.
 *
 * @param {string} source
 * @param {string} [ext='']
 * @returns {string}
 */
function consumeRustRawString(text, i) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';
    if (prev && /[A-Za-z0-9_]/.test(prev)) return -1;
    let pos = i;
    if (ch === 'b' && text[pos + 1] === 'r') {
        pos += 2;
    } else if (ch === 'r') {
        pos += 1;
    } else {
        return -1;
    }
    let hashes = 0;
    while (text[pos] === '#') {
        hashes += 1;
        pos += 1;
    }
    if (text[pos] !== '"') return -1;
    pos += 1;
    const closing = `"${'#'.repeat(hashes)}`;
    const closeIdx = text.indexOf(closing, pos);
    return closeIdx === -1 ? text.length : closeIdx + closing.length;
}

function consumeRustCharLiteralOrQuote(text, i) {
    const len = text.length;
    const next = text[i + 1];
    if (next === '\\') {
        const escMatch = /^'\\(?:[\\'"nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\})'/.exec(
            text.slice(i, i + 16)
        );
        if (escMatch) {
            return i + escMatch[0].length;
        }
    } else if (i + 1 < len) {
        const cp = text.codePointAt(i + 1);
        const step = cp > 0xffff ? 2 : 1;
        if (text[i + 1 + step] === "'") {
            return i + 2 + step;
        }
    }
    return i + 1;
}

function consumeTripleQuoteRawString(text, i, allowMoreQuotes = false) {
    if (text[i] !== '"' || text[i + 1] !== '"' || text[i + 2] !== '"') return -1;
    let quoteCount = 3;
    if (allowMoreQuotes) {
        while (text[i + quoteCount] === '"') {
            quoteCount += 1;
        }
    }
    const closing = '"'.repeat(quoteCount);
    const closeIdx = text.indexOf(closing, i + quoteCount);
    if (closeIdx === -1) return text.length;
    let end = closeIdx + quoteCount;
    if (!allowMoreQuotes) {
        while (text[end] === '"') {
            end += 1;
        }
    }
    return end;
}

function consumeJavaTextBlock(text, i) {
    if (text[i] !== '"' || text[i + 1] !== '"' || text[i + 2] !== '"') return -1;
    let pos = i + 3;
    const len = text.length;
    while (pos < len) {
        if (text[pos] === '\\' && pos + 1 < len) {
            pos += 2;
            continue;
        }
        if (text[pos] === '"' && text[pos + 1] === '"' && text[pos + 2] === '"') {
            return pos + 3;
        }
        pos += 1;
    }
    return len;
}

function consumeRubyBlockComment(text, i) {
    const atLineStart = i === 0 || text[i - 1] === '\n' || text[i - 1] === '\r';
    if (!atLineStart) return -1;
    if (!/^=begin(?=$|[\s\r\n])/.test(text.slice(i, i + 8))) return -1;
    const len = text.length;
    let pos = i + 6;
    while (pos < len) {
        const nl = text.indexOf('\n', pos);
        if (nl === -1) return len;
        const nextLineStart = nl + 1;
        if (/^=end(?=$|[\s\r\n])/.test(text.slice(nextLineStart, nextLineStart + 6))) {
            const endNl = text.indexOf('\n', nextLineStart);
            return endNl === -1 ? len : endNl;
        }
        pos = nextLineStart;
    }
    return len;
}

function isRegexStartContext(prevNonWs) {
    if (!prevNonWs) return true;
    return '=(,[{:;!&|?+-*%<>~'.includes(prevNonWs);
}

function consumeRegexLiteral(text, i) {
    const len = text.length;
    if (text[i] !== '/' || text[i + 1] === '/' || text[i + 1] === '*') return -1;
    let pos = i + 1;
    let inClass = false;
    while (pos < len) {
        const c = text[pos];
        if (c === '\n' || c === '\r') return -1;
        if (c === '\\' && pos + 1 < len) {
            pos += 2;
            continue;
        }
        if (c === '[') {
            inClass = true;
            pos += 1;
            continue;
        }
        if (c === ']' && inClass) {
            inClass = false;
            pos += 1;
            continue;
        }
        if (c === '/' && !inClass) {
            pos += 1;
            while (pos < len && /[a-z]/i.test(text[pos])) pos += 1;
            return pos;
        }
        pos += 1;
    }
    return -1;
}

function consumeCSharpVerbatimString(text, i) {
    const ch = text[i];
    const next = text[i + 1];
    let pos = -1;
    if (ch === '@' && next === '"') {
        pos = i + 2;
    } else if (
        ((ch === '$' && next === '@') || (ch === '@' && next === '$')) &&
        text[i + 2] === '"'
    ) {
        pos = i + 3;
    }
    if (pos === -1) return -1;
    const len = text.length;
    while (pos < len) {
        if (text[pos] === '"' && text[pos + 1] === '"') {
            pos += 2;
            continue;
        }
        const ended = text[pos] === '"';
        pos += 1;
        if (ended) break;
    }
    return pos;
}

const RUBY_REGEX_PREFIX_KEYWORDS = new Set([
    'return',
    'when',
    'if',
    'unless',
    'while',
    'until',
    'and',
    'or',
    'not',
    'elsif',
    'case',
    'in',
]);

const JS_REGEX_PREFIX_KEYWORDS = new Set([
    'return',
    'throw',
    'case',
    'yield',
    'await',
    'typeof',
    'void',
    'delete',
    'in',
    'of',
    'new',
    'else',
    'default',
]);

function stripSingleLineRubyHashComment(lineTail) {
    const len = lineTail.length;
    let out = '';
    let i = 0;
    while (i < len) {
        const c = lineTail[i];
        if (c === "'" || c === '"') {
            const q = c;
            const start = i;
            i += 1;
            while (i < len) {
                if (lineTail[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (lineTail[i] === q) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out += lineTail.slice(start, i);
            continue;
        }
        if (c === '#') {
            const tailRest = lineTail.slice(i);
            const nlIdx = tailRest.search(/[\r\n]/);
            if (nlIdx === -1) {
                out += ' '.repeat(tailRest.length);
            } else {
                out += ' '.repeat(nlIdx) + tailRest.slice(nlIdx);
            }
            return out;
        }
        out += c;
        i += 1;
    }
    return out;
}

function consumeRubyHeredoc(text, i) {
    // Match Ruby heredoc opener `<<[-~]?['"`]?DELIM['"`]?` only when not preceded by an expression token
    if (text[i] !== '<' || text[i + 1] !== '<') return null;
    if (i > 0 && /[0-9A-Za-z_)\]}"']/.test(text[i - 1])) return null;
    // Also reject spaced binary shift/append after numeric or closing delimiter tokens (e.g. `1 <<flag`, `) <<x`)
    let prevIdx = i - 1;
    while (prevIdx >= 0 && (text[prevIdx] === ' ' || text[prevIdx] === '\t')) prevIdx -= 1;
    if (prevIdx >= 0 && /[0-9)\]}"']/.test(text[prevIdx])) return null;
    const m = /^<<([-~]?)(['"`]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(text.slice(i, i + 64));
    if (!m) return null;
    const lineEnd = text.indexOf('\n', i + m[0].length);
    if (lineEnd === -1) return null;
    const rawHeaderTail = text.slice(i + m[0].length, lineEnd + 1);
    const cleanTail = stripSingleLineRubyHashComment(rawHeaderTail);
    const headerSlice = m[0] + cleanTail;

    // Collect the first heredoc opener plus any additional heredoc openers on the same line (e.g. `f(<<~A, <<~B)`)
    const openers = [{ delim: m[3], isSingleQuoted: m[2] === "'" }];
    let t = 0;
    while (t < cleanTail.length) {
        const tc = cleanTail[t];
        if (tc === "'" || tc === '"') {
            const q = tc;
            t += 1;
            while (t < cleanTail.length && cleanTail[t] !== q) {
                if (cleanTail[t] === '\\' && t + 1 < cleanTail.length) {
                    t += 2;
                    continue;
                }
                t += 1;
            }
            if (t < cleanTail.length) t += 1;
            continue;
        }
        if (tc === '<' && cleanTail[t + 1] === '<') {
            const prevCh = t > 0 ? cleanTail[t - 1] : '';
            let pIdx = t - 1;
            while (pIdx >= 0 && (cleanTail[pIdx] === ' ' || cleanTail[pIdx] === '\t')) pIdx -= 1;
            const prevNonWs = pIdx >= 0 ? cleanTail[pIdx] : '';
            if (
                (!prevCh || !/[0-9A-Za-z_)\]}"']/.test(prevCh)) &&
                (!prevNonWs || !/[0-9)\]}"']/.test(prevNonWs))
            ) {
                const extraM = /^<<([-~]?)(['"`]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(
                    cleanTail.slice(t, t + 64)
                );
                if (extraM) {
                    openers.push({ delim: extraM[3], isSingleQuoted: extraM[2] === "'" });
                    t += extraM[0].length;
                    continue;
                }
            }
        }
        t += 1;
    }

    let pos = lineEnd + 1;
    const len = text.length;
    const bodies = [];
    for (const opener of openers) {
        const bodyStart = pos;
        const closeRe = new RegExp(`^[ \\t]*${opener.delim}[ \\t]*\\r?$`);
        let foundClose = false;
        while (pos < len) {
            const nextNl = text.indexOf('\n', pos);
            const lineStr = nextNl === -1 ? text.slice(pos) : text.slice(pos, nextNl);
            if (closeRe.test(lineStr)) {
                const bodyEnd = nextNl === -1 ? len : nextNl + 1;
                bodies.push({
                    isSingleQuoted: opener.isSingleQuoted,
                    bodyText: text.slice(bodyStart, pos),
                    bodySlice: text.slice(bodyStart, bodyEnd),
                });
                pos = bodyEnd;
                foundClose = true;
                break;
            }
            if (nextNl === -1) break;
            pos = nextNl + 1;
        }
        if (!foundClose) return null;
    }
    return {
        headerSlice,
        bodySlice: text.slice(lineEnd + 1, pos),
        bodies,
        endIdx: pos,
    };
}

function scanBalancedJsBraceBlock(text, openBraceIdx, isJsx = false, depth = 0) {
    const len = text.length;
    let i = openBraceIdx + 1;
    let depthBraces = 1;
    let prevNonWs = '';
    let prevIdent = '';
    while (i < len && depthBraces > 0) {
        const c = text[i];
        if (
            isJsx &&
            depth < 8 &&
            c === '<' &&
            (prevNonWs === '' ||
                isRegexStartContext(prevNonWs) ||
                JS_REGEX_PREFIX_KEYWORDS.has(prevIdent) ||
                prevNonWs === '>')
        ) {
            const nested = scanJsxElementPreservingExpressions(text, i, '.tsx', depth + 1);
            if (nested) {
                i = nested.endIdx;
                prevNonWs = '>';
                prevIdent = '';
                continue;
            }
        }
        if (c === '"' || c === "'" || c === '`') {
            const q = c;
            i += 1;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (q === '`' && depth < 8 && text[i] === '$' && text[i + 1] === '{') {
                    const subEnd = scanBalancedJsBraceBlock(text, i + 1, isJsx, depth + 1);
                    if (subEnd !== -1) {
                        i = subEnd;
                        continue;
                    }
                }
                if (text[i] === q) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            prevNonWs = q;
            prevIdent = '';
            continue;
        }
        if (c === '/' && text[i + 1] === '/') {
            while (
                i < len &&
                text[i] !== '\n' &&
                text[i] !== '\r' &&
                text[i] !== '\u2028' &&
                text[i] !== '\u2029'
            ) {
                i += 1;
            }
            continue;
        }
        if (c === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
            if (i < len) i += 2;
            continue;
        }
        if (
            c === '/' &&
            text[i + 1] !== '/' &&
            text[i + 1] !== '*' &&
            (prevNonWs === '' ||
                isRegexStartContext(prevNonWs) ||
                JS_REGEX_PREFIX_KEYWORDS.has(prevIdent))
        ) {
            const reEnd = consumeRegexLiteral(text, i);
            if (reEnd > i) {
                i = reEnd;
                prevNonWs = '/';
                prevIdent = '';
                continue;
            }
        }
        if (c === '{') {
            depthBraces += 1;
            prevNonWs = '{';
            prevIdent = '';
            i += 1;
            continue;
        }
        if (c === '}') {
            depthBraces -= 1;
            prevNonWs = '}';
            prevIdent = '';
            i += 1;
            continue;
        }
        if (/[A-Za-z_$]/.test(c)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
            prevIdent = text.slice(start, i);
            prevNonWs = prevIdent[prevIdent.length - 1];
            continue;
        }
        if (!/\s/.test(c)) {
            prevNonWs = c;
            prevIdent = '';
        }
        i += 1;
    }
    return depthBraces === 0 ? i : -1;
}

function scanJsxElementPreservingExpressions(text, startIdx, ext = '.tsx', depth = 0) {
    if (depth > 8) return null;
    const isFragmentStart = text[startIdx] === '<' && text[startIdx + 1] === '>';
    const openMatch = isFragmentStart
        ? null
        : /^<([A-Za-z][A-Za-z0-9._:-]*)(?=[\s/>])/.exec(text.slice(startIdx, startIdx + 128));
    if (!isFragmentStart && !openMatch) return null;
    const len = text.length;
    let out = '';
    let i = startIdx;
    const tagStack = [];

    const consumeOpenTag = () => {
        if (text[i] === '<' && text[i + 1] === '>') {
            out += '  ';
            i += 2;
            tagStack.push('');
            return true;
        }
        const m = /^<([A-Za-z][A-Za-z0-9._:-]*)(?=[\s/>])/.exec(text.slice(i, i + 128));
        if (!m) return false;
        const tName = m[1];
        out += ' '.repeat(m[0].length);
        i += m[0].length;
        let selfClosing = false;
        while (i < len) {
            const c = text[i];
            if (c === '{') {
                const endBrace = scanBalancedJsBraceBlock(text, i, true, depth);
                if (endBrace === -1) return false;
                const innerExpr = text.slice(i + 1, endBrace - 1);
                out += `{${stripCommentsPreservingLines(innerExpr, ext, depth + 1)}}`;
                i = endBrace;
                continue;
            }
            if (c === '"' || c === "'") {
                const q = c;
                const sStart = i;
                i += 1;
                while (i < len) {
                    if (text[i] === '\\' && i + 1 < len) {
                        i += 2;
                        continue;
                    }
                    if (text[i] === q) {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                out += text.slice(sStart, i).replace(/[^\r\n]/g, ' ');
                continue;
            }
            if (c === '/' && text[i + 1] === '>') {
                selfClosing = true;
                out += '  ';
                i += 2;
                break;
            }
            if (c === '>') {
                out += ' ';
                i += 1;
                break;
            }
            out += c === '\n' || c === '\r' ? c : ' ';
            i += 1;
        }
        if (!selfClosing) {
            tagStack.push(tName);
        }
        return true;
    };

    if (!consumeOpenTag()) return null;
    if (tagStack.length === 0) {
        return { output: out, endIdx: i };
    }

    while (i < len && tagStack.length > 0) {
        const c = text[i];
        if (c === '{') {
            const endBrace = scanBalancedJsBraceBlock(text, i, true, depth);
            if (endBrace === -1) return null;
            const innerExpr = text.slice(i + 1, endBrace - 1);
            out += `{${stripCommentsPreservingLines(innerExpr, ext, depth + 1)}}`;
            i = endBrace;
            continue;
        }
        if (c === '<' && text[i + 1] === '/') {
            if (text[i + 2] === '>' && tagStack[tagStack.length - 1] === '') {
                tagStack.pop();
                out += '   ';
                i += 3;
                continue;
            }
            const closeMatch = /^<\/([A-Za-z][A-Za-z0-9._:-]*)\s*>/.exec(text.slice(i, i + 128));
            if (closeMatch && tagStack[tagStack.length - 1] === closeMatch[1]) {
                tagStack.pop();
                out += ' '.repeat(closeMatch[0].length);
                i += closeMatch[0].length;
                continue;
            }
            return null;
        }
        if (c === '<' && (text[i + 1] === '>' || /[A-Za-z]/.test(text[i + 1] || ''))) {
            if (!consumeOpenTag()) return null;
            continue;
        }
        // Raw JSX text (including apostrophes like Don't / It's) masked to spaces
        out += c === '\n' || c === '\r' ? c : ' ';
        i += 1;
    }

    if (tagStack.length !== 0) return null;
    return { output: out, endIdx: i };
}

function stripCommentsPreservingLines(source = '', ext = '', jsxDepth = 0) {
    const fullText = String(source || '');
    const text = fullText.length > MAX_AUDIT_CHARS ? fullText.slice(0, MAX_AUDIT_CHARS) : fullText;
    const lowerExt = String(ext || '').toLowerCase();
    const isRust = lowerExt === '.rs';
    const isKotlin = lowerExt === '.kt';
    const isJava = lowerExt === '.java';
    const isGo = lowerExt === '.go';
    const isCSharp = lowerExt === '.cs';
    const isPhp = lowerExt === '.php';
    const isRuby = lowerExt === '.rb';
    const isJsx = lowerExt === '.jsx' || lowerExt === '.tsx';
    const isJsTs = JS_TS_EXTENSIONS.has(lowerExt);
    const isHashCommentLang = lowerExt === '.py' || isRuby;
    const supportsNestedBlockComments = isRust || isKotlin;
    const len = text.length;
    let out = '';
    let prevNonWs = '';
    let prevIdent = '';
    let i = 0;
    while (i < len) {
        const ch = text[i];
        const next = text[i + 1];
        if (isRuby && ch === '=') {
            const blkEnd = consumeRubyBlockComment(text, i);
            if (blkEnd > i) {
                out += text.slice(i, blkEnd).replace(/[^\r\n]/g, ' ');
                i = blkEnd;
                continue;
            }
        }
        if (isRuby && ch === '<' && next === '<') {
            const hd = consumeRubyHeredoc(text, i);
            if (hd) {
                // Preserve Ruby heredoc contents during source auditing so embedded SQL/hazards
                // are still detected without `#` comment stripping corrupting them.
                out += hd.headerSlice + hd.bodySlice;
                prevNonWs = '"';
                prevIdent = '';
                i = hd.endIdx;
                continue;
            }
        }
        if (
            isJsx &&
            jsxDepth < 8 &&
            ch === '<' &&
            (isRegexStartContext(prevNonWs) ||
                JS_REGEX_PREFIX_KEYWORDS.has(prevIdent) ||
                prevNonWs === '>')
        ) {
            const jsxRes = scanJsxElementPreservingExpressions(text, i, lowerExt, jsxDepth);
            if (jsxRes) {
                out += jsxRes.output;
                prevNonWs = '>';
                prevIdent = '';
                i = jsxRes.endIdx;
                continue;
            }
        }
        if (
            (isRuby || isJsTs) &&
            ch === '/' &&
            (isRegexStartContext(prevNonWs) ||
                (isJsTs && JS_REGEX_PREFIX_KEYWORDS.has(prevIdent)) ||
                (isRuby && RUBY_REGEX_PREFIX_KEYWORDS.has(prevIdent)))
        ) {
            const reEnd = consumeRegexLiteral(text, i);
            if (reEnd > i) {
                out += text.slice(i, reEnd);
                prevNonWs = '/';
                prevIdent = '';
                i = reEnd;
                continue;
            }
        }
        if (isRust && (ch === 'r' || ch === 'b')) {
            const rawEnd = consumeRustRawString(text, i);
            if (rawEnd > i) {
                out += text.slice(i, rawEnd);
                prevNonWs = '"';
                prevIdent = '';
                i = rawEnd;
                continue;
            }
        }
        // In Rust, single quotes introduce lifetimes (`&'static str`, `'a`) as well as char literals (`'a'`, `'\n'`).
        // Only consume as a quoted literal when it matches a valid char literal so lifetimes never hide subsequent code.
        if (ch === "'" && isRust) {
            const endIdx = consumeRustCharLiteralOrQuote(text, i);
            out += text.slice(i, endIdx);
            prevNonWs = "'";
            prevIdent = '';
            i = endIdx;
            continue;
        }
        // Java 15+ text blocks ("""...""" respecting \")
        if (isJava && ch === '"' && next === '"' && text[i + 2] === '"') {
            const tbEnd = consumeJavaTextBlock(text, i);
            if (tbEnd > i) {
                out += text.slice(i, tbEnd);
                prevNonWs = '"';
                prevIdent = '';
                i = tbEnd;
                continue;
            }
        }
        // Kotlin & C# triple-quoted raw strings ("""...""" / """"...""""), treating \ literally
        if ((isKotlin || isCSharp) && ch === '"' && next === '"' && text[i + 2] === '"') {
            const rawEnd = consumeTripleQuoteRawString(text, i, isCSharp);
            if (rawEnd > i) {
                out += text.slice(i, rawEnd);
                prevNonWs = '"';
                prevIdent = '';
                i = rawEnd;
                continue;
            }
        }
        // C# verbatim strings @"...", $@"...", @$"..." use "" for escaped quotes and treat \ literally
        if (isCSharp && (ch === '@' || ch === '$')) {
            const verbEnd = consumeCSharpVerbatimString(text, i);
            if (verbEnd > i) {
                out += text.slice(i, verbEnd);
                prevNonWs = '"';
                prevIdent = '';
                i = verbEnd;
                continue;
            }
        }
        // Go backtick raw strings treat \ literally
        if (isGo && ch === '`') {
            out += ch;
            i += 1;
            while (i < len) {
                const c = text[i];
                out += c;
                i += 1;
                if (c === '`') break;
            }
            prevNonWs = '`';
            prevIdent = '';
            continue;
        }
        // Preserve string literal contents (single, double, backtick) so URLs like "https://..." never erase the line
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            out += ch;
            i += 1;
            while (i < len) {
                const c = text[i];
                if (quote === '`' && isJsTs && jsxDepth < 8 && c === '$' && text[i + 1] === '{') {
                    const subEnd = scanBalancedJsBraceBlock(text, i + 1, isJsx, jsxDepth + 1);
                    if (subEnd !== -1) {
                        out += `\${${stripCommentsPreservingLines(text.slice(i + 2, subEnd - 1), ext, jsxDepth + 1)}}`;
                        i = subEnd;
                        continue;
                    }
                }
                out += c;
                i += 1;
                if (c === '\\' && i < len) {
                    out += text[i];
                    i += 1;
                    continue;
                }
                if (c === quote) break;
            }
            prevNonWs = quote;
            prevIdent = '';
            continue;
        }
        // Block comment /* ... */ (nested in Rust & Kotlin; never in Python/Ruby)
        if (!isHashCommentLang && ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            let depth = 1;
            while (i < len && depth > 0) {
                if (supportsNestedBlockComments && text[i] === '/' && text[i + 1] === '*') {
                    depth += 1;
                    out += '  ';
                    i += 2;
                    continue;
                }
                if (text[i] === '*' && text[i + 1] === '/') {
                    depth -= 1;
                    out += '  ';
                    i += 2;
                    continue;
                }
                const c = text[i];
                out += c === '\r' || c === '\n' ? c : ' ';
                i += 1;
            }
            continue;
        }
        // Line comment // ... (non-hash langs) or language-appropriate # ...
        const isHashLineComment =
            ch === '#' &&
            (isHashCommentLang || (isPhp && next !== '[') || (i === 0 && next === '!'));
        if ((!isHashCommentLang && ch === '/' && next === '/') || isHashLineComment) {
            while (
                i < len &&
                text[i] !== '\n' &&
                text[i] !== '\r' &&
                !(isJsTs && (text[i] === '\u2028' || text[i] === '\u2029'))
            ) {
                if (isPhp && text[i] === '?' && text[i + 1] === '>') {
                    break;
                }
                i += 1;
            }
            if (isJsTs && (text[i] === '\u2028' || text[i] === '\u2029')) {
                out += '\n';
                i += 1;
            }
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
            const ident = text.slice(start, i);
            out += ident;
            prevIdent = ident;
            prevNonWs = ident[ident.length - 1];
            continue;
        }
        out += ch;
        if (!/\s/.test(ch)) {
            prevNonWs = ch;
            prevIdent = '';
        }
        i += 1;
    }
    return out;
}

function existsInsideWorkspace(rawPath, options = {}) {
    const workspaceRoot =
        typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim()
            ? options.workspaceRoot.trim()
            : '';
    if (workspaceRoot) {
        try {
            const realRoot = fs.realpathSync(path.resolve(workspaceRoot));
            const candidate = path.resolve(realRoot, rawPath);
            if (!fs.existsSync(candidate)) return false;
            const realCandidate = fs.realpathSync(candidate);
            return realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${path.sep}`);
        } catch {
            return false;
        }
    }
    return fs.existsSync(path.resolve(rawPath));
}

/**
 * Normalize browser-copied GitHub URLs (`/tree/<ref>/...`, `/blob/<ref>/<file>`,
 * `github.com/owner/repo`, `owner/repo`, `git@github.com:owner/repo.git`) while rejecting
 * traversal segments (`..`, `%2e%2e`), leading-dash option injection, reserved GitHub routes,
 * and malformed encodings.
 *
 * @param {unknown} rawInput
 * @param {{ workspaceRoot?: string }} [options={}]
 */
export function normalizeGitHubRepoInput(rawInput, options = {}) {
    const raw = String(rawInput ?? '').trim();
    if (!raw) {
        return {
            isRemoteCandidate: false,
            candidateUrl: '',
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: '',
            hintedFile: '',
            invalidGitHubPath: false,
        };
    }

    if (raw.startsWith('-')) {
        return {
            isRemoteCandidate: true,
            candidateUrl: raw,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: true,
        };
    }

    let candidateUrl = raw;
    let isRemoteCandidate = false;
    const strippedRaw = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
    const httpGitHubMatch = /^http:\/\/((?:www\.)?github\.com)(?=[/?#]|$)(.*)$/i.exec(strippedRaw);
    const scpMatch = /^git@([A-Za-z0-9.-]+):(.+)$/i.exec(strippedRaw);

    if (scpMatch) {
        isRemoteCandidate = true;
        candidateUrl = `https://${scpMatch[1].toLowerCase()}/${scpMatch[2].replace(/^\/+|\/+$/g, '')}`;
    } else if (/^ssh:\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::22)?\/(.+)$/i.test(strippedRaw)) {
        const m = /^ssh:\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::22)?\/(.+)$/i.exec(strippedRaw);
        isRemoteCandidate = true;
        candidateUrl = `https://${m[1].toLowerCase()}/${m[2].replace(/\/+$/g, '')}`;
    } else if (httpGitHubMatch) {
        isRemoteCandidate = true;
        candidateUrl = `https://${httpGitHubMatch[1].toLowerCase()}${httpGitHubMatch[2]}`;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
        isRemoteCandidate = true;
        candidateUrl = strippedRaw;
    } else if (
        /^(?:www\.)?github\.com(?:\/.*)?$/i.test(strippedRaw) &&
        !existsInsideWorkspace(raw, options)
    ) {
        isRemoteCandidate = true;
        candidateUrl = `https://${strippedRaw}`;
    } else if (
        !strippedRaw.startsWith('.') &&
        !strippedRaw.startsWith('/') &&
        !strippedRaw.includes('\\') &&
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(strippedRaw) &&
        !existsInsideWorkspace(raw, options)
    ) {
        const [segA, segB] = strippedRaw.split('/');
        const cleanSegB = segB.replace(/\.git$/i, '');
        if (!GITHUB_OWNER_REPO_RE.test(strippedRaw)) {
            return {
                isRemoteCandidate: true,
                candidateUrl: raw,
                repoSlug: null,
                cleanHttpsUrl: null,
                displayTarget: raw,
                hintedFile: '',
                invalidGitHubPath: true,
            };
        }
        if (
            segA !== '.' &&
            segA !== '..' &&
            segA !== '.git' &&
            cleanSegB &&
            cleanSegB !== '.' &&
            cleanSegB !== '..' &&
            cleanSegB !== '.git'
        ) {
            isRemoteCandidate = true;
            candidateUrl = `https://github.com/${segA}/${cleanSegB}`;
        } else {
            return {
                isRemoteCandidate: true,
                candidateUrl: raw,
                repoSlug: null,
                cleanHttpsUrl: null,
                displayTarget: raw,
                hintedFile: '',
                invalidGitHubPath: true,
            };
        }
    }

    if (!isRemoteCandidate) {
        return {
            isRemoteCandidate: false,
            candidateUrl: raw,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: false,
        };
    }

    let parsed;
    try {
        parsed = new URL(candidateUrl);
    } catch {
        return {
            isRemoteCandidate: true,
            candidateUrl,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: true,
        };
    }

    const hostLower = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || (hostLower !== 'github.com' && hostLower !== 'www.github.com')) {
        return {
            isRemoteCandidate: true,
            candidateUrl,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: false,
        };
    }

    const rawPreNormUrl = candidateUrl.split(/[?#]/)[0];
    const schemeSepIdx = rawPreNormUrl.indexOf('://');
    const afterHostIdx = schemeSepIdx >= 0 ? rawPreNormUrl.indexOf('/', schemeSepIdx + 3) : -1;
    const rawPreNormPath = afterHostIdx >= 0 ? rawPreNormUrl.slice(afterHostIdx) : '';

    let hasPreNormViolation = rawPreNormUrl.includes('\\');
    if (!hasPreNormViolation && rawPreNormPath) {
        const preNormSegs = rawPreNormPath.split('/').filter((s) => s.length > 0);
        for (const preSeg of preNormSegs) {
            if (/%2f|%5c/i.test(preSeg)) {
                hasPreNormViolation = true;
                break;
            }
            let decodedPre;
            try {
                decodedPre = decodeURIComponent(preSeg);
            } catch {
                hasPreNormViolation = true;
                break;
            }
            if (
                decodedPre === '.' ||
                decodedPre === '..' ||
                decodedPre.includes('/') ||
                decodedPre.includes('\\') ||
                GITHUB_CONTROL_CHAR_RE.test(decodedPre)
            ) {
                hasPreNormViolation = true;
                break;
            }
        }
    }

    const cleanPathname = parsed.pathname.replace(/\/+$/, '');
    let hasMalformedEncoding = false;
    const rawSegments = cleanPathname
        .replace(/^\/+/, '')
        .split('/')
        .filter(Boolean)
        .map((seg) => {
            try {
                return decodeURIComponent(seg);
            } catch {
                hasMalformedEncoding = true;
                return seg;
            }
        });

    const hasDecodedTraversal = rawSegments.some(
        (seg) =>
            seg === '.' ||
            seg === '..' ||
            seg.includes('/') ||
            seg.includes('\\') ||
            GITHUB_CONTROL_CHAR_RE.test(seg)
    );

    if (
        hasPreNormViolation ||
        hasMalformedEncoding ||
        hasDecodedTraversal ||
        rawSegments.length < 2
    ) {
        return {
            isRemoteCandidate: true,
            candidateUrl: `https://${hostLower}${cleanPathname}`,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: true,
        };
    }

    const owner = rawSegments[0];
    const repo = rawSegments[1].replace(/\.git$/i, '');
    if (
        !owner ||
        !repo ||
        !GITHUB_OWNER_SEGMENT_RE.test(owner) ||
        !GITHUB_REPO_SEGMENT_RE.test(repo) ||
        owner === '.git' ||
        repo === '.git' ||
        repo === '.' ||
        repo === '..' ||
        RESERVED_GITHUB_ROOTS.has(owner.toLowerCase())
    ) {
        return {
            isRemoteCandidate: true,
            candidateUrl: `https://${hostLower}${cleanPathname}`,
            repoSlug: null,
            cleanHttpsUrl: null,
            displayTarget: raw,
            hintedFile: '',
            invalidGitHubPath: true,
        };
    }

    let hintedFile = '';
    if ((rawSegments[2] === 'blob' || rawSegments[2] === 'tree') && rawSegments.length >= 4) {
        const trailingSegments = rawSegments.slice(3);
        if (trailingSegments.some((seg) => seg.startsWith('-'))) {
            return {
                isRemoteCandidate: true,
                candidateUrl: `https://${hostLower}${cleanPathname}`,
                repoSlug: null,
                cleanHttpsUrl: null,
                displayTarget: raw,
                hintedFile: '',
                invalidGitHubPath: true,
            };
        }
    }
    if (rawSegments[2] === 'blob' && rawSegments.length >= 5) {
        const fileSegments = rawSegments.slice(4);
        hintedFile = fileSegments
            .join('/')
            .replace(/\/+/g, '/')
            .replace(/^\/+|\/+$/g, '');
    }

    const repoSlug = `${owner}/${repo}`;
    return {
        isRemoteCandidate: true,
        candidateUrl: `https://github.com/${repoSlug}`,
        repoSlug,
        cleanHttpsUrl: `https://github.com/${repoSlug}.git`,
        displayTarget: `https://github.com/${repoSlug}`,
        hintedFile,
        invalidGitHubPath: false,
    };
}

/**
 * Audit a single PHP or polyglot enterprise source file (Java, C#, Go, Ruby, Rust, Kotlin)
 * for legacy security, SQLi, float-currency, SSRF, weak-crypto, and unbounded-query hazards,
 * mapping each finding to its canonical `@krusch/toolkit` replacement brick.
 *
 * @param {string} source
 * @param {string} filePath
 */
export function auditPolyglotSource(source = '', filePath = '') {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const rawSource = String(source || '');
    const boundedSource =
        rawSource.length > MAX_AUDIT_CHARS ? rawSource.slice(0, MAX_AUDIT_CHARS) : rawSource;
    const cleaned =
        ext === '.php'
            ? stripPhpCommentsPreservingNewlines(boundedSource, { maskHtmlText: true })
            : stripCommentsPreservingLines(boundedSource, ext);
    const findings = [];

    const pushFinding = (ruleId, brickId, importPath, message) => {
        findings.push({
            filePath: String(filePath || ''),
            ruleId,
            brickId,
            importPath,
            severity: 'error',
            message,
        });
    };

    if (ext === '.php') {
        if (
            /\b(?:round|number_format)\s*\([^;\n]{0,400}\$(?:this->)?[A-Za-z0-9_]*(?:price|amount|vat|tax|discount|fee|total|subtotal|cash|pos|tendered|balance)[A-Za-z0-9_]*/i.test(
                cleaned
            ) ||
            /\$(?:this->)?[A-Za-z0-9_]*(?:price|amount|vat|tax|discount|fee|total|subtotal)[A-Za-z0-9_]*\s*=\s*round\s*\(/i.test(
                cleaned
            )
        ) {
            pushFinding(
                'php-float-currency-math',
                'audit-log',
                '@krusch/toolkit/audit-log',
                'Floating-point PHP currency rounding risks sub-cent batch drift; port to integer-cent largest-remainder allocation with @krusch/toolkit/audit-log.'
            );
        }
        const hasPhpInterpolatedSqlHeredoc = (() => {
            for (let idx = 0; idx < cleaned.length - 2; idx += 1) {
                if (cleaned[idx] === '<' && cleaned[idx + 1] === '<' && cleaned[idx + 2] === '<') {
                    const hd = consumePhpHeredocAt(cleaned, idx);
                    if (hd) {
                        if (
                            !hd.isNowdoc &&
                            /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[\s\S]{0,400}(?<!\\)\$(?:[A-Za-z_]|\{[A-Za-z_])/i.test(
                                hd.bodyText
                            )
                        ) {
                            return true;
                        }
                        idx = hd.endIdx - 1;
                    }
                }
            }
            return false;
        })();
        if (
            /"\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b(?:\\[\s\S]|[^"\\]){0,400}\$(?:[A-Za-z_]|\{[A-Za-z_])/i.test(
                cleaned
            ) ||
            hasPhpInterpolatedSqlHeredoc ||
            /\bmysqli_query\s*\([^;\n]{0,400}\$_(?:GET|POST|REQUEST)/i.test(cleaned)
        ) {
            pushFinding(
                'php-raw-sql-interpolation',
                'sqlite',
                '@krusch/toolkit/sqlite',
                'Interpolated PHP variable inside SQL statement risks SQL injection; port to parameterized @krusch/toolkit/sqlite or @krusch/toolkit/pg queries.'
            );
        }
        if (
            /\bnew\s+PDO\s*\(/.test(cleaned) ||
            /\bmysqli_connect\s*\(/.test(cleaned) ||
            /\becho\b[^;\n]{0,400}->getMessage\s*\(\s*\)/.test(cleaned)
        ) {
            pushFinding(
                'php-per-request-pdo-or-sql-leak',
                'sqlite',
                '@krusch/toolkit/sqlite',
                'Per-request PHP DB connection or raw PDOException HTML echo detected; centralize pooled DB access with @krusch/toolkit/sqlite or @krusch/toolkit/pg and @krusch/toolkit/http.'
            );
        }
        if (/\$_(?:POST|GET|REQUEST)\s*\[/.test(cleaned)) {
            pushFinding(
                'php-unvalidated-superglobal-input',
                'schema',
                '@krusch/toolkit/schema',
                'Untyped PHP $_POST/$_GET superglobal intake; validate payloads with @krusch/toolkit/schema (s, validateSchema).'
            );
        }
        if (
            /\bsession_start\s*\(/.test(cleaned) ||
            /\bmcrypt_create_iv\s*\(/.test(cleaned) ||
            /\b(?:md5|sha1)\s*\(/.test(cleaned)
        ) {
            pushFinding(
                'php-legacy-session-or-weak-crypto',
                'auth',
                '@krusch/toolkit/auth',
                'Stateful PHP session_start() or weak/deprecated crypto (mcrypt/md5/sha1) detected; port to stateless httpOnly JWT sessions via @krusch/toolkit/auth.'
            );
        }
        if (
            /\$(?:password|passwd|db_pass|dbpass)\s*=\s*['"][^'"]+['"]/i.test(cleaned) ||
            /\bdefine\s*\(\s*['"]DB_PASS(?:WORD)?['"]\s*,\s*['"][^'"]+['"]\s*\)/i.test(cleaned)
        ) {
            pushFinding(
                'php-hardcoded-db-credentials',
                'config',
                '@krusch/toolkit/config',
                'Hardcoded PHP database credentials in source; externalize configuration via @krusch/toolkit/config (loadProjectConfig, envOr).'
            );
        }
        if (hasUnboundedSelectStarQuery(cleaned, { isPhp: true, ext: '.php' })) {
            pushFinding(
                'php-unbounded-table-scan',
                'pagination',
                '@krusch/toolkit/pagination',
                'Unbounded SELECT * table scan without cursor limit; port list routes to @krusch/toolkit/pagination (encodeCursor, paginateItems).'
            );
        }
        return findings;
    }

    if (POLYGLOT_ONLY_EXTS.has(ext)) {
        const cleanedCodeOnly =
            ext === '.rb'
                ? cleaned
                : stripCStyleComments(boundedSource, ext === '.go' || ext === '.kt', {
                      isJava: ext === '.java',
                      isKotlin: ext === '.kt',
                      isRust: ext === '.rs',
                      isCSharp: ext === '.cs',
                      maskStrings: true,
                  });
        if (
            /\b(?:double|float)\s+[A-Za-z0-9_]*(?:price|amount|fee|tax|vat|total|subtotal|balance|discount|rate)[A-Za-z0-9_]*\b/i.test(
                cleanedCodeOnly
            ) ||
            /\b[A-Za-z0-9_]*(?:price|amount|fee|tax|vat|total|subtotal|balance)[A-Za-z0-9_]*\s*\.\s*round\s*\(\s*2\s*\)/i.test(
                cleanedCodeOnly
            )
        ) {
            pushFinding(
                'polyglot-float-currency-math',
                'audit-log',
                '@krusch/toolkit/audit-log',
                'IEEE-754 float/double currency arithmetic risks sub-cent batch drift; port to integer-cent largest-remainder allocation with @krusch/toolkit/audit-log.'
            );
        }
        if (
            /"\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"\n]{0,400}"\s*\+/i.test(cleaned) ||
            /'\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^'\n]{0,400}'\s*\+/i.test(cleaned) ||
            /\b(?:fmt\.Sprintf|String\.format)\s*\(\s*["'`]\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(
                cleaned
            ) ||
            /\$"\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"\n]{0,400}\{/i.test(cleaned) ||
            /"\s*(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"\n]{0,400}#\{/i.test(cleaned)
        ) {
            pushFinding(
                'polyglot-raw-sql-concat',
                'pg',
                '@krusch/toolkit/pg',
                'Interpolated or concatenated SQL query string detected; port to parameterized @krusch/toolkit/pg or @krusch/toolkit/sqlite queries.'
            );
        }
        if (
            /\b(?:http\.(?:Get|Post|NewRequest)|new\s+HttpClient\s*\(|RestTemplate\b|WebClient\.create|Net::HTTP\.|URI\.open\s*\(|reqwest::get\s*\()/.test(
                cleanedCodeOnly
            )
        ) {
            pushFinding(
                'polyglot-unguarded-outbound-http',
                'security',
                '@krusch/toolkit/security',
                'Direct outbound HTTP client call without DNS-pinned SSRF protection; port outbound calls to @krusch/toolkit/security (safeFetch, validateOutboundUrl).'
            );
        }
        if (
            /\bMessageDigest\.getInstance\s*\(\s*["'](?:MD5|SHA-?1)["']\s*\)/i.test(cleaned) ||
            /\b(?:MD5|SHA1)\.Create\s*\(/i.test(cleaned) ||
            /\b(?:md5|sha1)\.(?:New|Sum)\s*\(/.test(cleaned) ||
            /\bDigest::(?:MD5|SHA1)\b/.test(cleaned)
        ) {
            pushFinding(
                'polyglot-weak-crypto-digest',
                'auth',
                '@krusch/toolkit/auth',
                'Legacy MD5/SHA-1 cryptographic digest detected; port authentication and token signing to @krusch/toolkit/auth or SHA-256 HMAC.'
            );
        }
        if (hasUnboundedSelectStarQuery(cleaned, { isPhp: false, ext })) {
            pushFinding(
                'polyglot-unbounded-select-all',
                'pagination',
                '@krusch/toolkit/pagination',
                'Unbounded SELECT * query without cursor/limit pagination; port list endpoints to @krusch/toolkit/pagination.'
            );
        }
    }

    return findings;
}

function decodeHostStringEscapes(
    raw,
    quoteChar,
    decodeControlEscapes = true,
    decodeSingleQuote = false
) {
    if (!raw || !raw.includes('\\')) return raw;
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] === '\\' && i + 1 < raw.length) {
            const nxt = raw[i + 1];
            if (
                (quoteChar && nxt === quoteChar) ||
                nxt === '\\' ||
                (decodeSingleQuote && nxt === "'")
            ) {
                out += nxt;
                i += 1;
                continue;
            }
            if (decodeControlEscapes) {
                if (nxt === 'n') {
                    out += '\n';
                    i += 1;
                    continue;
                }
                if (nxt === 'r') {
                    out += '\r';
                    i += 1;
                    continue;
                }
                if (nxt === 't') {
                    out += '\t';
                    i += 1;
                    continue;
                }
            }
        }
        out += raw[i];
    }
    return out;
}

function consumePhpHeredocAt(text, i) {
    if (text[i] !== '<' || text[i + 1] !== '<' || text[i + 2] !== '<') return null;
    const m = /^<<<[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*\r?\n/.exec(text.slice(i, i + 80));
    if (!m) return null;
    const isNowdoc = m[1] === "'";
    const delim = m[2];
    const bodyStart = i + m[0].length;
    const len = text.length;
    const closeLineRe = new RegExp(`^[ \\t]*${delim}(?![A-Za-z0-9_])`);
    let pos = bodyStart;
    while (pos < len) {
        const nextNl = text.indexOf('\n', pos);
        const lineEnd = nextNl === -1 ? len : nextNl;
        const lineStr = text.slice(pos, lineEnd);
        if (closeLineRe.test(lineStr)) {
            const delimMatch = new RegExp(`^[ \\t]*${delim}`).exec(lineStr);
            const endIdx = pos + (delimMatch ? delimMatch[0].length : lineStr.length);
            return {
                bodyText: text.slice(bodyStart, pos),
                endIdx,
                isNowdoc,
            };
        }
        if (nextNl === -1) break;
        pos = nextNl + 1;
    }
    return null;
}

function extractHostSqlLiterals(cleaned, ext = '', depth = 0) {
    if (depth > 3) return [];
    const lowerExt = String(ext || '').toLowerCase();
    const isPhp = lowerExt === '.php';
    const isRuby = lowerExt === '.rb';
    const isRust = lowerExt === '.rs';
    const isGo = lowerExt === '.go';
    const isCSharp = lowerExt === '.cs';
    const isJava = lowerExt === '.java';
    const isKotlin = lowerExt === '.kt';
    const len = cleaned.length;
    const literals = [];
    const hasPhpOpenTag = isPhp && /<\?(?:php|=|\s)/i.test(cleaned);
    const looksPhpHtmlOnly =
        isPhp && !hasPhpOpenTag && (cleaned.includes('<!--') || /<[a-z!]/i.test(cleaned));
    let inPhp = !isPhp || (!hasPhpOpenTag && !looksPhpHtmlOnly);
    let prevNonWs = '';
    let prevIdent = '';
    let i = 0;

    while (i < len) {
        const ch = cleaned[i];
        const next = cleaned[i + 1];

        if (isPhp && !inPhp) {
            if (ch === '<' && next === '?' && !/^<\?xml\b/i.test(cleaned.slice(i, i + 6))) {
                const m = /^<\?(?:php\b|=)?/i.exec(cleaned.slice(i, i + 6));
                i += m ? m[0].length : 2;
                inPhp = true;
                prevNonWs = '';
                prevIdent = '';
                continue;
            }
            i += 1;
            continue;
        }
        if (isPhp && ch === '?' && next === '>') {
            inPhp = false;
            i += 2;
            continue;
        }

        // PHP heredoc / nowdoc (`<<<SQL` / `<<<'SQL'`)
        if (isPhp && ch === '<' && next === '<' && cleaned[i + 2] === '<') {
            const hd = consumePhpHeredocAt(cleaned, i);
            if (hd) {
                // PHP interpolating heredocs decode \n/\r/\t/\\ but preserve \' and \" verbatim
                const decodedBody = hd.isNowdoc
                    ? hd.bodyText
                    : decodeHostStringEscapes(hd.bodyText, '', true, false);
                literals.push({
                    decodedText: decodedBody,
                    startIdx: i,
                    endIdx: hd.endIdx,
                    delimLen: 0,
                });
                prevNonWs = '"';
                prevIdent = '';
                i = hd.endIdx;
                continue;
            }
        }

        // Ruby heredoc (`<<~SQL`, `<<~'SQL'`, `<<-"SQL"`, including multiple heredocs on one opener line)
        if (isRuby && ch === '<' && next === '<') {
            const hd = consumeRubyHeredoc(cleaned, i);
            if (hd) {
                const hdBodies =
                    Array.isArray(hd.bodies) && hd.bodies.length > 0
                        ? hd.bodies
                        : [
                              {
                                  isSingleQuoted: /^<<[-~]?'/.test(hd.headerSlice),
                                  bodyText: hd.bodySlice
                                      .replace(/\r?\n$/, '')
                                      .split('\n')
                                      .slice(0, -1)
                                      .join('\n'),
                              },
                          ];
                for (const bodyEntry of hdBodies) {
                    const decodedBody = bodyEntry.isSingleQuoted
                        ? bodyEntry.bodyText
                        : decodeHostStringEscapes(bodyEntry.bodyText, '"', true, true);
                    literals.push({
                        decodedText: decodedBody,
                        startIdx: i,
                        endIdx: hd.endIdx,
                        delimLen: 0,
                    });
                }
                // Also inspect any sibling string literals on the opener line after `<<[-~]?['"`]?DELIM['"`]?`
                const openerTok = /^<<[-~]?(['"`]?)[A-Za-z_][A-Za-z0-9_]*\1/.exec(hd.headerSlice);
                const openerTail = openerTok ? hd.headerSlice.slice(openerTok[0].length) : '';
                if (openerTail && (openerTail.includes('"') || openerTail.includes("'"))) {
                    for (const subLit of extractHostSqlLiterals(openerTail, '.rb', depth + 1)) {
                        literals.push({
                            decodedText: subLit.decodedText,
                            startIdx: i + (openerTok ? openerTok[0].length : 0) + subLit.startIdx,
                            endIdx: i + (openerTok ? openerTok[0].length : 0) + subLit.endIdx,
                            delimLen: subLit.delimLen,
                        });
                    }
                }
                prevNonWs = '"';
                prevIdent = '';
                i = hd.endIdx;
                continue;
            }
        }

        // Skip Ruby regex literals so quotes inside regexes never desync string extraction
        if (
            isRuby &&
            ch === '/' &&
            (isRegexStartContext(prevNonWs) || RUBY_REGEX_PREFIX_KEYWORDS.has(prevIdent))
        ) {
            const reEnd = consumeRegexLiteral(cleaned, i);
            if (reEnd > i) {
                prevNonWs = '/';
                prevIdent = '';
                i = reEnd;
                continue;
            }
        }

        // Rust raw strings (`r#"..."#`, `br##"..."##`)
        if (isRust && (ch === 'r' || ch === 'b')) {
            const rawEnd = consumeRustRawString(cleaned, i);
            if (rawEnd > i) {
                const seg = cleaned.slice(i, rawEnd);
                const openM = /^b?r(#*)"/.exec(seg);
                if (openM) {
                    const closeLen = 1 + openM[1].length;
                    literals.push({
                        decodedText: seg.slice(openM[0].length, seg.length - closeLen),
                        startIdx: i,
                        endIdx: rawEnd - closeLen,
                        delimLen: closeLen,
                    });
                }
                prevNonWs = '"';
                prevIdent = '';
                i = rawEnd;
                continue;
            }
        }

        // Rust lifetimes & char literals
        if (isRust && ch === "'") {
            const endIdx = consumeRustCharLiteralOrQuote(cleaned, i);
            prevNonWs = "'";
            prevIdent = '';
            i = endIdx;
            continue;
        }

        // Java text blocks (`"""..."""`)
        if (isJava && ch === '"' && next === '"' && cleaned[i + 2] === '"') {
            const tbEnd = consumeJavaTextBlock(cleaned, i);
            if (tbEnd > i) {
                const inner = cleaned.slice(i + 3, tbEnd - 3);
                literals.push({
                    decodedText: decodeHostStringEscapes(inner, '"', true),
                    startIdx: i,
                    endIdx: tbEnd - 3,
                    delimLen: 3,
                });
                prevNonWs = '"';
                prevIdent = '';
                i = tbEnd;
                continue;
            }
        }

        // Kotlin & C# raw triple+ quoted strings (`"""..."""`, raw verbatim)
        if ((isKotlin || isCSharp) && ch === '"' && next === '"' && cleaned[i + 2] === '"') {
            const rawEnd = consumeTripleQuoteRawString(cleaned, i, isCSharp);
            if (rawEnd > i) {
                const seg = cleaned.slice(i, rawEnd);
                const qMatch = /^("+)/.exec(seg);
                const qLen = qMatch ? qMatch[1].length : 3;
                literals.push({
                    decodedText: seg.slice(qLen, seg.length - qLen),
                    startIdx: i,
                    endIdx: rawEnd - qLen,
                    delimLen: qLen,
                });
                prevNonWs = '"';
                prevIdent = '';
                i = rawEnd;
                continue;
            }
        }

        // C# verbatim strings (`@"..."`, `$@"..."`, `@$"..."`) with doubled `""` quotes decoded
        if (isCSharp && (ch === '@' || ch === '$')) {
            const verbEnd = consumeCSharpVerbatimString(cleaned, i);
            if (verbEnd > i) {
                const seg = cleaned.slice(i, verbEnd);
                const qPos = seg.indexOf('"');
                if (qPos >= 0) {
                    literals.push({
                        decodedText: seg.slice(qPos + 1, -1).replace(/""/g, '"'),
                        startIdx: i,
                        endIdx: verbEnd - 1,
                        delimLen: 1,
                    });
                }
                prevNonWs = '"';
                prevIdent = '';
                i = verbEnd;
                continue;
            }
        }

        // Go raw backtick strings (verbatim, no backslash escaping)
        if (isGo && ch === '`') {
            const sStart = i;
            i += 1;
            while (i < len && cleaned[i] !== '`') i += 1;
            const endIdx = i;
            if (i < len) i += 1;
            literals.push({
                decodedText: cleaned.slice(sStart + 1, endIdx),
                startIdx: sStart,
                endIdx,
                delimLen: 1,
            });
            prevNonWs = '`';
            prevIdent = '';
            continue;
        }

        // Double-quoted strings (all languages) & single-quoted strings (PHP / Ruby; char literal skipped elsewhere)
        if (ch === '"' || ch === "'") {
            const q = ch;
            const sStart = i;
            i += 1;
            while (i < len) {
                if (cleaned[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (cleaned[i] === q) {
                    break;
                }
                i += 1;
            }
            const endIdx = i;
            if (i < len) i += 1;
            if (q === '"' || isPhp || isRuby) {
                const rawInner = cleaned.slice(sStart + 1, endIdx);
                literals.push({
                    decodedText: decodeHostStringEscapes(
                        rawInner,
                        q,
                        q === '"',
                        q === '"' && !isPhp
                    ),
                    startIdx: sStart,
                    endIdx,
                    delimLen: 1,
                });
            }
            prevNonWs = q;
            prevIdent = '';
            continue;
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const idStart = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(cleaned[i])) i += 1;
            prevIdent = cleaned.slice(idStart, i);
            prevNonWs = prevIdent[prevIdent.length - 1];
            continue;
        }
        if (!/\s/.test(ch)) {
            prevNonWs = ch;
            prevIdent = '';
        }
        i += 1;
    }

    return literals;
}

function splitTopLevelSqlOuterStatements(decodedSql) {
    const statements = [];
    let cur = '';
    let parenDepth = 0;
    const len = decodedSql.length;
    let i = 0;
    while (i < len) {
        const c = decodedSql[i];
        // SQL block comment /* ... */
        if (c === '/' && decodedSql[i + 1] === '*') {
            i += 2;
            while (i < len && !(decodedSql[i] === '*' && decodedSql[i + 1] === '/')) i += 1;
            if (i < len) i += 2;
            if (parenDepth === 0) cur += ' ';
            continue;
        }
        // SQL line comment -- ...
        if (c === '-' && decodedSql[i + 1] === '-') {
            i += 2;
            while (i < len && decodedSql[i] !== '\n') i += 1;
            if (parenDepth === 0) cur += ' ';
            continue;
        }
        // SQL string literals ('...'), ANSI quoted identifiers ("..."), and MySQL backtick identifiers (`...`)
        if (c === "'" || c === '"' || c === '`') {
            const q = c;
            i += 1;
            while (i < len) {
                if (q !== '`' && decodedSql[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (decodedSql[i] === q) {
                    if (decodedSql[i + 1] === q) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            if (parenDepth === 0) cur += ' ';
            continue;
        }
        if (c === '(') {
            if (parenDepth === 0 && /\bLIMIT\s*$/i.test(cur)) {
                const maxScan = Math.min(len, i + 128);
                let d = 1;
                let j = i + 1;
                let closePos = -1;
                while (j < maxScan) {
                    const jc = decodedSql[j];
                    if (jc === "'" || jc === '"') {
                        const jq = jc;
                        j += 1;
                        while (j < maxScan) {
                            if (decodedSql[j] === jq) {
                                if (decodedSql[j + 1] === jq) {
                                    j += 2;
                                    continue;
                                }
                                j += 1;
                                break;
                            }
                            j += 1;
                        }
                        continue;
                    }
                    if (jc === '/' && decodedSql[j + 1] === '*') {
                        const endC = decodedSql.indexOf('*/', j + 2);
                        j = endC === -1 || endC + 2 > maxScan ? maxScan : endC + 2;
                        continue;
                    }
                    if (jc === '-' && decodedSql[j + 1] === '-') {
                        const endNl = decodedSql.indexOf('\n', j + 2);
                        j = endNl === -1 || endNl + 1 > maxScan ? maxScan : endNl + 1;
                        continue;
                    }
                    if (jc === '(') {
                        d += 1;
                    } else if (jc === ')') {
                        d -= 1;
                        if (d === 0) {
                            closePos = j;
                            break;
                        }
                    }
                    j += 1;
                }
                if (closePos !== -1) {
                    const rawInner = decodedSql.slice(i + 1, closePos);
                    let cleanedInner = '';
                    let k = 0;
                    while (k < rawInner.length) {
                        const rc = rawInner[k];
                        if (rc === "'" || rc === '"') {
                            const rq = rc;
                            cleanedInner += rc;
                            k += 1;
                            while (k < rawInner.length) {
                                cleanedInner += rawInner[k];
                                if (rawInner[k] === rq) {
                                    if (rawInner[k + 1] === rq) {
                                        cleanedInner += rawInner[k + 1];
                                        k += 2;
                                        continue;
                                    }
                                    k += 1;
                                    break;
                                }
                                k += 1;
                            }
                            continue;
                        }
                        if (rc === '/' && rawInner[k + 1] === '*') {
                            const endC = rawInner.indexOf('*/', k + 2);
                            cleanedInner += ' ';
                            k = endC === -1 ? rawInner.length : endC + 2;
                            continue;
                        }
                        if (rc === '-' && rawInner[k + 1] === '-') {
                            const endNl = rawInner.indexOf('\n', k + 2);
                            cleanedInner += ' ';
                            k = endNl === -1 ? rawInner.length : endNl + 1;
                            continue;
                        }
                        cleanedInner += rc;
                        k += 1;
                    }
                    if (!cleanedInner.includes(';') && !/\bSELECT\b/i.test(cleanedInner)) {
                        let unwrappedInner = cleanedInner.trim();
                        while (unwrappedInner.startsWith('(') && unwrappedInner.endsWith(')')) {
                            let ud = 0;
                            let wrapsAll = true;
                            for (let u = 0; u < unwrappedInner.length; u += 1) {
                                const uc = unwrappedInner[u];
                                if (uc === '(') ud += 1;
                                else if (uc === ')') {
                                    ud -= 1;
                                    if (ud === 0 && u < unwrappedInner.length - 1) {
                                        wrapsAll = false;
                                        break;
                                    }
                                }
                            }
                            if (!wrapsAll || ud !== 0) break;
                            unwrappedInner = unwrappedInner.slice(1, -1).trim();
                        }
                        cur += ` (${unwrappedInner})`;
                        i = closePos + 1;
                        continue;
                    }
                }
                cur += ' ()';
            }
            parenDepth += 1;
            i += 1;
            continue;
        }
        if (c === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            if (parenDepth === 0) cur += ' ';
            i += 1;
            continue;
        }
        if (parenDepth === 0 && c === ';') {
            if (cur.trim()) statements.push(cur);
            cur = '';
            i += 1;
            continue;
        }
        if (parenDepth === 0) {
            cur += c;
        }
        i += 1;
    }
    if (cur.trim()) statements.push(cur);
    return statements;
}

function skipBalancedParensFrom(text, openParenIdx) {
    const len = text.length;
    let i = openParenIdx + 1;
    let depth = 1;
    while (i < len && depth > 0) {
        const c = text[i];
        if (c === '"' || c === "'") {
            const q = c;
            i += 1;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (text[i] === q) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        i += 1;
    }
    return i;
}

function maskJvmStringLiterals(text) {
    return String(text || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function hasPageableParameterInSig(sigText) {
    const text = String(sigText || '');
    // Java type position: `[final] [@Ann] [pkg.]Pageable paramName` (rejects `int Pageable`)
    if (
        /(?:^|[(,\s])(?:final\s+|@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s+)*(?:[A-Za-z_][A-Za-z0-9_.]*\.)?Pageable\s+[A-Za-z_][A-Za-z0-9_]*/.test(
            text
        )
    ) {
        return true;
    }
    // Kotlin type position: `paramName: [pkg.]Pageable[?]` (rejects `Pageable: Int`)
    if (/:\s*(?:[A-Za-z_][A-Za-z0-9_.]*\.)?Pageable(?:\s*\?)?(?![A-Za-z0-9_])/.test(text)) {
        return true;
    }
    return false;
}

function hasMethodScopedPageable(cleanedNoImports, startIdx, clauseEndIdx, delimLen, lowerExt = '') {
    const len = cleanedNoImports.length;
    const isKotlin = lowerExt === '.kt';
    let fwdStart = Math.min(len, clauseEndIdx + delimLen);

    // 1. Detect whether the SQL literal sits inside an @Annotation(...) call (e.g. @Query(value = "...", nativeQuery = true)).
    // Only scan forward into the annotated method signature when inside an annotation!
    const backAnnotMin = Math.max(0, startIdx - 300);
    let pDepth = 0;
    let enclosingOpenParen = -1;
    for (let k = startIdx - 1; k >= backAnnotMin; k -= 1) {
        const c = cleanedNoImports[k];
        if (c === ';') break;
        if (c === ')') {
            pDepth += 1;
        } else if (c === '(') {
            if (pDepth === 0) {
                enclosingOpenParen = k;
                break;
            }
            pDepth -= 1;
        }
    }
    let isInsideAnnotation = false;
    if (enclosingOpenParen >= 0) {
        const beforeParen = cleanedNoImports.slice(
            Math.max(0, enclosingOpenParen - 64),
            enclosingOpenParen
        );
        if (/@[A-Za-z_][A-Za-z0-9_.]*\s*$/.test(beforeParen)) {
            isInsideAnnotation = true;
            let scan = fwdStart;
            let openDepth = 1;
            while (scan < len && openDepth > 0) {
                const c = cleanedNoImports[scan];
                if (c === '"' || c === "'") {
                    const q = c;
                    scan += 1;
                    while (scan < len) {
                        if (cleanedNoImports[scan] === '\\' && scan + 1 < len) {
                            scan += 2;
                            continue;
                        }
                        if (cleanedNoImports[scan] === q) {
                            scan += 1;
                            break;
                        }
                        scan += 1;
                    }
                    continue;
                }
                if (c === '(') openDepth += 1;
                else if (c === ')') openDepth -= 1;
                scan += 1;
            }
            fwdStart = scan;
        }
    }

    if (isInsideAnnotation) {
        // 2. Skip any subsequent sibling annotations on the same method (e.g. @Transactional(readOnly = true))
        while (fwdStart < len) {
            while (fwdStart < len && /\s/.test(cleanedNoImports[fwdStart])) fwdStart += 1;
            if (cleanedNoImports[fwdStart] !== '@') break;
            fwdStart += 1;
            while (fwdStart < len && /[A-Za-z0-9_.]/.test(cleanedNoImports[fwdStart])) fwdStart += 1;
            while (fwdStart < len && /\s/.test(cleanedNoImports[fwdStart])) fwdStart += 1;
            if (cleanedNoImports[fwdStart] === '(') {
                fwdStart = skipBalancedParensFrom(cleanedNoImports, fwdStart);
            }
        }

        // 3. Scan forward through ONLY this single annotated method signature (stop on `;`, `{`, `}`, or next Kotlin fun/val/var/@)
        const fwdMax = Math.min(len, fwdStart + 250);
        let fwdEnd = fwdStart;
        let methodParenDepth = 0;
        let seenMethodParamClose = false;
        while (fwdEnd < fwdMax) {
            const c = cleanedNoImports[fwdEnd];
            if (methodParenDepth === 0 && (c === ';' || c === '{' || c === '}')) break;
            if (seenMethodParamClose) {
                if (c === '@') break;
                if (
                    (c === 'f' || c === 'v') &&
                    (fwdEnd === fwdStart || !/[A-Za-z0-9_]/.test(cleanedNoImports[fwdEnd - 1])) &&
                    /^(?:fun|val|var)(?![A-Za-z0-9_])/.test(cleanedNoImports.slice(fwdEnd, fwdEnd + 4))
                ) {
                    break;
                }
            }
            if (c === '(') {
                methodParenDepth += 1;
            } else if (c === ')') {
                if (methodParenDepth > 0) {
                    methodParenDepth -= 1;
                    if (methodParenDepth === 0) seenMethodParamClose = true;
                }
            }
            fwdEnd += 1;
        }
        const sigMasked = maskJvmStringLiterals(cleanedNoImports.slice(fwdStart, fwdEnd));
        const extractBalancedParenGroups = (sig) => {
            const groups = [];
            let idx = 0;
            while (idx < sig.length) {
                const openIdx = sig.indexOf('(', idx);
                if (openIdx === -1) break;
                let depth = 1;
                let scan = openIdx + 1;
                while (scan < sig.length && depth > 0) {
                    if (sig[scan] === '(') depth += 1;
                    else if (sig[scan] === ')') depth -= 1;
                    scan += 1;
                }
                if (depth === 0) {
                    groups.push(sig.slice(openIdx + 1, scan - 1));
                    idx = scan;
                } else {
                    break;
                }
            }
            return groups;
        };
        const sigGroups = extractBalancedParenGroups(sigMasked);
        if (sigGroups.length > 0 && hasPageableParameterInSig(sigGroups[0])) {
            return true;
        }
    }

    const extractBalancedParenGroups = (sig) => {
        const groups = [];
        let idx = 0;
        while (idx < sig.length) {
            const openIdx = sig.indexOf('(', idx);
            if (openIdx === -1) break;
            let depth = 1;
            let scan = openIdx + 1;
            while (scan < sig.length && depth > 0) {
                if (sig[scan] === '(') depth += 1;
                else if (sig[scan] === ')') depth -= 1;
                scan += 1;
            }
            if (depth === 0) {
                groups.push(sig.slice(openIdx + 1, scan - 1));
                idx = scan;
            } else {
                break;
            }
        }
        return groups;
    };

    // 4. Backward to enclosing method block `{` (tracking balanced braces across intervening statements)
    const backMin = Math.max(0, startIdx - 500);
    let b = startIdx - 1;
    let braceDepth = 0;
    while (b >= backMin) {
        const c = cleanedNoImports[b];
        if (c === '}') {
            braceDepth += 1;
        } else if (c === '{') {
            if (braceDepth > 0) {
                braceDepth -= 1;
            } else {
                break;
            }
        }
        b -= 1;
    }
    if (b >= backMin && cleanedNoImports[b] === '{') {
        const headerEnd = b;
        const headerMin = Math.max(0, headerEnd - 250);
        let h = headerEnd - 1;
        while (h >= headerMin) {
            const c = cleanedNoImports[h];
            if (c === ';' || c === '}' || c === '{') break;
            h -= 1;
        }
        const rawHeader = maskJvmStringLiterals(cleanedNoImports.slice(h + 1, headerEnd));
        const declStartRe =
            /(?:^|[\n;{}])\s*(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|override|suspend|inline|open|final|abstract|static|synchronized|data|sealed|enum|inner|value|annotation|lateinit|const)\s+)*(?:fun|class|interface|object|record|val|var|init|constructor)\b/g;
        let lastDeclStart = -1;
        let hm = declStartRe.exec(rawHeader);
        while (hm !== null) {
            lastDeclStart = hm.index;
            hm = declStartRe.exec(rawHeader);
        }
        const methodHeader = lastDeclStart >= 0 ? rawHeader.slice(lastDeclStart) : rawHeader;
        const isTypeDeclHeader =
            /^\s*(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|open|final|abstract|sealed|data|inner|enum|value|annotation|override|lateinit|const)\s+)*(?:class|interface|object|record|val|var|init)\b/.test(
                methodHeader
            );
        if (!isTypeDeclHeader) {
            const headerGroups = extractBalancedParenGroups(methodHeader);
            if (
                headerGroups.length > 0 &&
                hasPageableParameterInSig(headerGroups[headerGroups.length - 1])
            ) {
                return true;
            }
        }
    }

    // 5. Kotlin expression-body function (`fun page(p: Pageable) = db.query(...)`), inside a class or top-level:
    // Inspect ONLY the last `fun`/`val`/`var` declaration between the enclosing `{` (or backMin) and startIdx.
    if (isKotlin) {
        const sliceStart = b >= backMin && cleanedNoImports[b] === '{' ? b + 1 : backMin;
        const exprSlice = maskJvmStringLiterals(cleanedNoImports.slice(sliceStart, startIdx));
        const declRe =
            /(?:^|[\n;{}])\s*(?:(?:public|private|internal|protected|override|suspend|inline|open|final|abstract)\s+)*(?:fun|val|var)\b/g;
        let lastDeclIdx = -1;
        let dm = declRe.exec(exprSlice);
        while (dm !== null) {
            lastDeclIdx = dm.index;
            dm = declRe.exec(exprSlice);
        }
        if (lastDeclIdx >= 0) {
            const lastDeclTail = exprSlice.slice(lastDeclIdx);
            const funLead = /\bfun\s+(?:<[^>]*>\s*)?[A-Za-z_][A-Za-z0-9_.]*\s*\(/.exec(lastDeclTail);
            if (funLead) {
                const afterFunName = lastDeclTail.slice(funLead.index + funLead[0].length - 1);
                const ktGroups = extractBalancedParenGroups(afterFunName);
                if (ktGroups.length > 0) {
                    const afterParams = afterFunName.slice(ktGroups[0].length + 2);
                    if (
                        /^\s*(?::[^={]+)?=/.test(afterParams) &&
                        hasPageableParameterInSig(ktGroups[0])
                    ) {
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

function hasUnboundedSelectStarQuery(cleaned, { isPhp = false, ext = '' } = {}) {
    const lowerExt = String(ext || (isPhp ? '.php' : '')).toLowerCase();
    const isJvm = lowerExt === '.java' || lowerExt === '.kt';
    const cleanedNoImports = isPhp
        ? cleaned
        : cleaned.replace(/(?<=^|[;\n])\s*import\s+[^;\n]+;?/gm, (match) =>
              ' '.repeat(match.length)
          );
    const outerSelectRe = /\bSELECT\s+(?:DISTINCT\s+)?(?:TOP\s+(?:\d+|\(\s*\d+\s*\))\s+)?\*\s+FROM\b/i;
    const literals = extractHostSqlLiterals(cleaned, lowerExt);
    for (const lit of literals) {
        if (!/\bSELECT\b/i.test(lit.decodedText)) continue;
        const outerStatements = splitTopLevelSqlOuterStatements(lit.decodedText);
        let anyUnboundedInLit = false;
        for (const stmt of outerStatements) {
            if (!outerSelectRe.test(stmt)) continue;
            const hasValidLimit =
                /(?<![:@$?])\bLIMIT\s+(?!\(?\s*(?:ALL\b|NULL\b|OFFSET\b|-\s*\d|(?=$|[;)])))[A-Za-z0-9_:$?@(+]/i.test(
                    stmt
                );
            const hasTopBound =
                !isPhp && /\bSELECT\s+(?:DISTINCT\s+)?TOP\s+(?:\d+|\(\s*\d+\s*\))/i.test(stmt);
            const hasFetchBound = !isPhp && /(?<![:@$?])\bFETCH\s+(?:FIRST|NEXT)\b/i.test(stmt);
            const hasSqlBound = hasValidLimit || hasTopBound || hasFetchBound;
            if (!hasSqlBound) {
                anyUnboundedInLit = true;
                break;
            }
        }
        if (anyUnboundedInLit) {
            if (isJvm) {
                if (
                    !hasMethodScopedPageable(
                        cleanedNoImports,
                        lit.startIdx,
                        lit.endIdx,
                        lit.delimLen,
                        lowerExt
                    )
                ) {
                    return true;
                }
            } else {
                return true;
            }
        }
    }
    return false;
}

function isSensitiveLocalDir(candidatePath) {
    const normalized = path.resolve(candidatePath).replace(/\\/g, '/');
    for (const prefix of SENSITIVE_LOCAL_PREFIXES) {
        if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
            return true;
        }
    }
    for (const seg of normalized.split('/').filter(Boolean)) {
        if (SENSITIVE_SEGMENT_NAMES.has(seg.toLowerCase())) {
            return true;
        }
    }
    return false;
}

/**
 * Scan a local directory across all 10 languages / 14 extensions, combining the 16 JS/TS/Python
 * `@krusch/toolkit/catalog` Slop-Breaker rules with the 12 PHP & polyglot enterprise hazard rules.
 *
 * @param {string} targetDir
 * @param {{ maxFiles?: number, tool?: string }} [options={}]
 */
export function auditPolyglotRepository(targetDir, options = {}) {
    const safeTool =
        typeof options?.tool === 'string' && options.tool.trim()
            ? options.tool.trim()
            : 'polyglot.audit';
    if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
        return errorEnvelope('INVALID_TARGET_DIR', 'targetDir must be a non-empty directory path.', null, safeTool);
    }

    const candidateRoot = path.resolve(targetDir.trim());
    if (isSensitiveLocalDir(candidateRoot)) {
        return errorEnvelope('PATH_BLOCKED', 'Scanning sensitive system or credential directories is forbidden.', null, safeTool);
    }

    let realRoot;
    try {
        const lstat = fs.lstatSync(candidateRoot);
        if (lstat.isSymbolicLink()) {
            return errorEnvelope('SYMLINK_ROOT_BLOCKED', 'Symbolic link root directories are rejected.', null, safeTool);
        }
        realRoot = fs.realpathSync(candidateRoot);
        if (!fs.statSync(realRoot).isDirectory()) {
            return errorEnvelope('NOT_A_DIRECTORY', 'targetDir must resolve to a directory.', null, safeTool);
        }
    } catch {
        return errorEnvelope('DIRECTORY_NOT_FOUND', 'Target directory does not exist.', null, safeTool);
    }

    if (isSensitiveLocalDir(realRoot)) {
        return errorEnvelope('PATH_BLOCKED', 'Resolved path targets a sensitive directory.', null, safeTool);
    }

    const maxFiles = Math.max(1, Math.min(Number(options?.maxFiles) || 200, 2000));
    const discovered = [];

    const walk = (curDir) => {
        if (discovered.length >= maxFiles) return;
        let entries;
        try {
            entries = fs.readdirSync(curDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (discovered.length >= maxFiles) break;
            if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
            const full = path.join(curDir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (!ALL_SCANNABLE_EXTS.has(ext)) continue;
                try {
                    const st = fs.statSync(full);
                    if (st.size <= 0 || st.size > 262_144) continue;
                    const buf = fs.readFileSync(full);
                    if (buf.subarray(0, 4096).includes(0)) continue;
                    discovered.push({
                        filePath: path.relative(realRoot, full).replace(/\\/g, '/'),
                        ext,
                        content: buf.toString('utf8'),
                    });
                } catch {
                    // Ignore unreadable file
                }
            }
        }
    };

    walk(realRoot);

    const jsPyFiles = [];
    const polyFindings = [];

    for (const item of discovered) {
        if (item.ext === '.php' || POLYGLOT_ONLY_EXTS.has(item.ext)) {
            polyFindings.push(...auditPolyglotSource(item.content, item.filePath));
        } else {
            jsPyFiles.push({ filePath: item.filePath, content: item.content });
        }
    }

    const baseCoverage = scoreLegoBrickCoverage(jsPyFiles);
    const baseData = baseCoverage.data;
    const allFindings = [...(baseData.findings || []), ...polyFindings];
    const flaggedFiles = new Set(allFindings.map((f) => f.filePath));
    const recommendedBricks = new Set(baseData.recommendedBrickIds || []);
    for (const f of polyFindings) {
        if (f.brickId) recommendedBricks.add(f.brickId);
    }

    const totalTouchpoints = baseData.sealedTouchpoints + allFindings.length;
    const sealedCoverageRatio =
        totalTouchpoints === 0
            ? 1
            : Number((baseData.sealedTouchpoints / totalTouchpoints).toFixed(4));

    return okEnvelope(
        safeTool,
        `Scanned ${discovered.length} file(s) across polyglot workspace: ${allFindings.length} hazard/slop finding(s).`,
        {
            scannedFiles: discovered.length,
            cleanFiles: Math.max(0, discovered.length - flaggedFiles.size),
            flaggedFiles: flaggedFiles.size,
            sealedTouchpoints: baseData.sealedTouchpoints,
            slopFindingCount: allFindings.length,
            sealedCoverageRatio,
            breakerTripped: allFindings.length > 0,
            recommendedBrickIds: [...recommendedBricks].sort(),
            findings: allFindings,
        }
    );
}

const GO_STDLIB_PACKAGES = new Set([
    'archive/tar', 'archive/zip', 'bufio', 'bytes', 'cmp', 'compress/gzip',
    'container/heap', 'container/list', 'context', 'crypto', 'crypto/aes',
    'crypto/cipher', 'crypto/ecdsa', 'crypto/ed25519', 'crypto/hmac',
    'crypto/md5', 'crypto/rand', 'crypto/rsa', 'crypto/sha1', 'crypto/sha256',
    'crypto/sha512', 'crypto/subtle', 'crypto/tls', 'crypto/x509', 'database/sql',
    'embed', 'encoding/base64', 'encoding/binary', 'encoding/csv', 'encoding/hex',
    'encoding/json', 'encoding/pem', 'encoding/xml', 'errors', 'expvar', 'flag',
    'fmt', 'html', 'html/template', 'io', 'io/fs', 'io/ioutil', 'log', 'log/slog',
    'maps', 'math', 'math/big', 'math/rand', 'mime', 'mime/multipart', 'net',
    'net/http', 'net/http/httptest', 'net/mail', 'net/netip', 'net/smtp',
    'net/url', 'os', 'os/exec', 'os/signal', 'os/user', 'path', 'path/filepath',
    'reflect', 'regexp', 'runtime', 'runtime/debug', 'slices', 'sort', 'strconv',
    'strings', 'sync', 'sync/atomic', 'syscall', 'testing', 'text/scanner',
    'text/tabwriter', 'text/template', 'time', 'unicode', 'unicode/utf8', 'unsafe',
]);

const GO_STDLIB_ROOTS = new Set([
    'archive', 'bufio', 'bytes', 'cmp', 'compress', 'container', 'context', 'crypto',
    'database', 'debug', 'embed', 'encoding', 'errors', 'expvar', 'flag', 'fmt',
    'go', 'hash', 'html', 'image', 'index', 'io', 'iter', 'log', 'maps', 'math',
    'mime', 'net', 'os', 'path', 'plugin', 'reflect', 'regexp', 'runtime', 'slices',
    'sort', 'strconv', 'strings', 'structs', 'sync', 'syscall', 'testing', 'text',
    'time', 'unicode', 'unique', 'unsafe',
]);

function normalizeRelPath(rawPath) {
    return String(rawPath || '')
        .replace(/\\/g, '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/^\/+/, '')
        .trim();
}

function compareCodePathsAlpha(a, b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

function isValidTreeSitterData(data) {
    if (!data || typeof data !== 'object' || data.supported !== true) {
        return false;
    }
    if (!Array.isArray(data.imports)) return false;
    for (const imp of data.imports) {
        if (!imp || typeof imp !== 'object') return false;
        if (typeof imp.specifier !== 'string' || typeof imp.kind !== 'string' || !imp.kind.trim()) {
            return false;
        }
        if (
            imp.importedNames !== undefined &&
            (!Array.isArray(imp.importedNames) ||
                imp.importedNames.some((n) => typeof n !== 'string' || !n.trim()))
        ) {
            return false;
        }
        if (!imp.specifier.trim() && (!Array.isArray(imp.importedNames) || imp.importedNames.length === 0)) {
            return false;
        }
    }
    if (data.symbols !== undefined) {
        if (!Array.isArray(data.symbols)) return false;
        for (const sym of data.symbols) {
            if (!sym || typeof sym !== 'object') return false;
            if (sym.symbol_name !== undefined && typeof sym.symbol_name !== 'string') return false;
            if (sym.symbol_type !== undefined && typeof sym.symbol_type !== 'string') return false;
        }
    }
    if (
        data.namespaces !== undefined &&
        (!Array.isArray(data.namespaces) || data.namespaces.some((n) => typeof n !== 'string'))
    ) {
        return false;
    }
    if (
        data.identifiers !== undefined &&
        (!Array.isArray(data.identifiers) || data.identifiers.some((n) => typeof n !== 'string'))
    ) {
        return false;
    }
    if (data.packageName !== undefined && typeof data.packageName !== 'string') {
        return false;
    }
    return true;
}

function resolveTreeSitterData(source, filePath, precomputedTsData = null) {
    if (isValidTreeSitterData(precomputedTsData)) {
        return precomputedTsData;
    }
    if (!isTreeSitterReady()) {
        return null;
    }
    const res = analyzeFileWithTreeSitter(source, filePath);
    if (res?.ok && isValidTreeSitterData(res.data)) {
        return res.data;
    }
    return null;
}

function stripCStyleComments(source, allowBacktickRawStrings = false, options = {}) {
    const raw = String(source || '');
    const isRust = options?.isRust === true;
    const isCSharp = options?.isCSharp === true;
    const isKotlin = options?.isKotlin === true;
    const isJava = options?.isJava === true;
    const maskStrings = options?.maskStrings === true;
    const supportsNestedBlockComments = isRust || isKotlin || options?.nestedBlockComments === true;
    const maskSlice = (slice) => slice.replace(/[^\r\n]/g, ' ');
    let out = '';
    let i = 0;
    const len = raw.length;
    while (i < len) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (isRust && (ch === 'r' || ch === 'b')) {
            const rawEnd = consumeRustRawString(raw, i);
            if (rawEnd > i) {
                const seg = raw.slice(i, rawEnd);
                out += maskStrings ? maskSlice(seg) : seg;
                i = rawEnd;
                continue;
            }
        }
        if (isRust && ch === "'") {
            const endIdx = consumeRustCharLiteralOrQuote(raw, i);
            const seg = raw.slice(i, endIdx);
            out += maskStrings && endIdx > i + 1 ? maskSlice(seg) : seg;
            i = endIdx;
            continue;
        }
        if (isJava && ch === '"' && next === '"' && raw[i + 2] === '"') {
            const tbEnd = consumeJavaTextBlock(raw, i);
            if (tbEnd > i) {
                const seg = raw.slice(i, tbEnd);
                out += maskStrings ? maskSlice(seg) : seg;
                i = tbEnd;
                continue;
            }
        }
        if ((isKotlin || isCSharp) && ch === '"' && next === '"' && raw[i + 2] === '"') {
            const rawEnd = consumeTripleQuoteRawString(raw, i, isCSharp);
            if (rawEnd > i) {
                const seg = raw.slice(i, rawEnd);
                out += maskStrings ? maskSlice(seg) : seg;
                i = rawEnd;
                continue;
            }
        }
        if (isCSharp && (ch === '@' || ch === '$')) {
            const verbEnd = consumeCSharpVerbatimString(raw, i);
            if (verbEnd > i) {
                const seg = raw.slice(i, verbEnd);
                out += maskStrings ? maskSlice(seg) : seg;
                i = verbEnd;
                continue;
            }
        }
        if (allowBacktickRawStrings && ch === '`') {
            const start = i;
            i += 1;
            while (i < len) {
                if (raw[i] === '`') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            const seg = raw.slice(start, i);
            out += maskStrings ? maskSlice(seg) : seg;
            continue;
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === quote || raw[i] === '\n') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            const seg = raw.slice(start, i);
            out += maskStrings ? maskSlice(seg) : seg;
            continue;
        }
        if (ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            let depth = 1;
            while (i < len && depth > 0) {
                if (supportsNestedBlockComments && raw[i] === '/' && raw[i + 1] === '*') {
                    depth += 1;
                    out += '  ';
                    i += 2;
                    continue;
                }
                if (raw[i] === '*' && raw[i + 1] === '/') {
                    depth -= 1;
                    out += '  ';
                    i += 2;
                    continue;
                }
                out += raw[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < len && raw[i] !== '\n') {
                out += ' ';
                i += 1;
            }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

function stripHashComments(source, { maskStrings = false, isRuby = false } = {}) {
    const raw = String(source || '');
    const maskSlice = (slice) => slice.replace(/[^\r\n]/g, ' ');
    let out = '';
    let prevNonWs = '';
    let prevIdent = '';
    let i = 0;
    const len = raw.length;
    while (i < len) {
        const ch = raw[i];
        if (isRuby && ch === '=') {
            const blkEnd = consumeRubyBlockComment(raw, i);
            if (blkEnd > i) {
                out += maskSlice(raw.slice(i, blkEnd));
                i = blkEnd;
                continue;
            }
        }
        if (isRuby && ch === '<' && raw[i + 1] === '<') {
            const hd = consumeRubyHeredoc(raw, i);
            if (hd) {
                out += hd.headerSlice + maskSlice(hd.bodySlice);
                prevNonWs = '"';
                prevIdent = '';
                i = hd.endIdx;
                continue;
            }
        }
        if (
            isRuby &&
            ch === '/' &&
            (isRegexStartContext(prevNonWs) || RUBY_REGEX_PREFIX_KEYWORDS.has(prevIdent))
        ) {
            const reEnd = consumeRegexLiteral(raw, i);
            if (reEnd > i) {
                const seg = raw.slice(i, reEnd);
                out += maskStrings ? maskSlice(seg) : seg;
                prevNonWs = '/';
                prevIdent = '';
                i = reEnd;
                continue;
            }
        }
        if (!isRuby && (ch === '"' || ch === "'") && raw[i + 1] === ch && raw[i + 2] === ch) {
            const start = i;
            i += 3;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === ch && raw[i + 1] === ch && raw[i + 2] === ch) {
                    i += 3;
                    break;
                }
                i += 1;
            }
            const seg = raw.slice(start, i);
            out += maskStrings ? maskSlice(seg) : seg;
            prevNonWs = ch;
            prevIdent = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === quote || raw[i] === '\n') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            const seg = raw.slice(start, i);
            out += maskStrings ? maskSlice(seg) : seg;
            prevNonWs = quote;
            prevIdent = '';
            continue;
        }
        if (ch === '#') {
            while (i < len && raw[i] !== '\n') {
                out += ' ';
                i += 1;
            }
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_?!]/.test(raw[i])) i += 1;
            const ident = raw.slice(start, i);
            out += ident;
            prevIdent = ident;
            prevNonWs = ident[ident.length - 1];
            continue;
        }
        out += ch;
        if (!/\s/.test(ch)) {
            prevNonWs = ch;
            prevIdent = '';
        }
        i += 1;
    }
    return out;
}

function stripPhpCommentsPreservingNewlines(source, { maskHtmlText = false } = {}) {
    const raw = String(source || '');
    const hasPhpOpenTag = /<\?(?:php|=|\s)/i.test(raw);
    const looksHtmlOnly = !hasPhpOpenTag && (raw.includes('<!--') || /<[a-z!]/i.test(raw));
    let inPhp = !hasPhpOpenTag && !looksHtmlOnly;
    let inHtmlComment = false;
    let out = '';
    let i = 0;
    const len = raw.length;
    while (i < len) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (!inPhp) {
            // PHP tags execute server-side EVEN inside HTML comments (`<!-- <?php ... ?> -->`)
            if (ch === '<' && next === '?' && !/^<\?xml\b/i.test(raw.slice(i, i + 6))) {
                const phpTagMatch = /^<\?(?:php\b|=)?/i.exec(raw.slice(i, i + 6));
                const tagLen = phpTagMatch ? phpTagMatch[0].length : 2;
                out += raw.slice(i, i + tagLen);
                i += tagLen;
                inPhp = true;
                continue;
            }
            if (!inHtmlComment && ch === '<' && raw.slice(i, i + 4) === '<!--') {
                out += '    ';
                i += 4;
                inHtmlComment = true;
                continue;
            }
            if (inHtmlComment) {
                if (ch === '-' && raw.slice(i, i + 3) === '-->') {
                    out += '   ';
                    i += 3;
                    inHtmlComment = false;
                    continue;
                }
                out += ch === '\n' ? '\n' : ' ';
                i += 1;
                continue;
            }
            out += maskHtmlText ? (ch === '\n' ? '\n' : ' ') : ch;
            i += 1;
            continue;
        }
        if (ch === '?' && next === '>') {
            out += '?>';
            i += 2;
            inPhp = false;
            continue;
        }
        if (ch === '<' && next === '<' && raw[i + 2] === '<') {
            const hd = consumePhpHeredocAt(raw, i);
            if (hd) {
                out += raw.slice(i, hd.endIdx);
                i = hd.endIdx;
                continue;
            }
        }
        if (ch === "'" || ch === '"') {
            const quote = ch;
            out += ch;
            i += 1;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    out += raw[i] + raw[i + 1];
                    i += 2;
                    continue;
                }
                out += raw[i];
                if (raw[i] === quote) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            while (i < len && !(raw[i] === '*' && raw[i + 1] === '/')) {
                out += raw[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            if (i < len) {
                out += '  ';
                i += 2;
            }
            continue;
        }
        if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) {
            while (i < len && raw[i] !== '\n') {
                if (raw[i] === '?' && raw[i + 1] === '>') {
                    break;
                }
                out += ' ';
                i += 1;
            }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

function decodeJsFallbackString(inner = '') {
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
        if (next === 'x') {
            const hex = inner.slice(i + 2, i + 4);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                out += String.fromCharCode(Number.parseInt(hex, 16));
                i += 3;
                continue;
            }
        } else if (next === 'u') {
            if (inner[i + 2] === '{') {
                const closeIdx = inner.indexOf('}', i + 3);
                const hex = closeIdx > i + 3 ? inner.slice(i + 3, closeIdx) : '';
                if (/^[0-9a-fA-F]+$/.test(hex)) {
                    const cp = Number.parseInt(hex, 16);
                    if (cp >= 0 && cp <= 0x10ffff) {
                        out += String.fromCodePoint(cp);
                        i = closeIdx;
                        continue;
                    }
                }
            } else {
                const hex = inner.slice(i + 2, i + 6);
                if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                    out += String.fromCharCode(Number.parseInt(hex, 16));
                    i += 5;
                    continue;
                }
            }
        }
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
        out += map[next] ?? next;
        i += 1;
    }
    return out;
}

function extractJsTsFallbackSpecifiers(source, specs = new Set(), depth = 0, ext = '.tsx') {
    if (depth > 4) return specs;
    const raw = stripCommentsPreservingLines(source, ext || '.tsx');
    const len = raw.length;
    const tokens = [];
    let i = 0;

    while (i < len) {
        const ch = raw[i];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '/') {
            const prevTok = tokens[tokens.length - 1];
            const regexAllowed =
                !prevTok ||
                (prevTok.type === 'punct' && isRegexStartContext(prevTok.value)) ||
                (prevTok.type === 'ident' && JS_REGEX_PREFIX_KEYWORDS.has(prevTok.value));
            if (regexAllowed) {
                const reEnd = consumeRegexLiteral(raw, i);
                if (reEnd > i) {
                    tokens.push({ type: 'regex', value: raw.slice(i, reEnd) });
                    i = reEnd;
                    continue;
                }
            }
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === quote) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            const inner = raw.slice(start + 1, Math.max(start + 1, i - 1));
            tokens.push({ type: 'string', value: decodeJsFallbackString(inner) });
            continue;
        }
        if (ch === '`') {
            const start = i;
            i += 1;
            let hasInterp = false;
            const interpExprs = [];
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === '$' && raw[i + 1] === '{') {
                    hasInterp = true;
                    const exprStart = i + 2;
                    const endBrace = scanBalancedJsBraceBlock(raw, i + 1);
                    if (endBrace !== -1) {
                        interpExprs.push(raw.slice(exprStart, endBrace - 1));
                        i = endBrace;
                    } else {
                        interpExprs.push(raw.slice(exprStart));
                        i = len;
                    }
                    continue;
                }
                if (raw[i] === '`') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            if (hasInterp) {
                for (const expr of interpExprs) {
                    extractJsTsFallbackSpecifiers(expr, specs, depth + 1, ext);
                }
                tokens.push({ type: 'template', value: '' });
            } else {
                const inner = raw.slice(start + 1, Math.max(start + 1, i - 1));
                tokens.push({ type: 'string', value: decodeJsFallbackString(inner) });
            }
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(raw[i])) i += 1;
            tokens.push({ type: 'ident', value: raw.slice(start, i) });
            continue;
        }
        tokens.push({ type: 'punct', value: ch });
        i += 1;
    }

    const maybeAddSpec = (rawSpec) => {
        const s = String(rawSpec || '').trim();
        if (
            s === '.' ||
            s === '..' ||
            s.startsWith('./') ||
            s.startsWith('../') ||
            s.startsWith('@/') ||
            s.startsWith('~/')
        ) {
            specs.add(s);
        }
    };

    for (let t = 0; t < tokens.length; t += 1) {
        const tok = tokens[t];
        if (tok.type !== 'ident') continue;
        const prev = t > 0 ? tokens[t - 1] : null;
        const isSpread =
            prev?.type === 'punct' &&
            prev.value === '.' &&
            tokens[t - 2]?.type === 'punct' &&
            tokens[t - 2].value === '.' &&
            tokens[t - 3]?.type === 'punct' &&
            tokens[t - 3].value === '.';
        const isPropAccess = prev && prev.type === 'punct' && prev.value === '.' && !isSpread;

        if ((tok.value === 'require' || tok.value === 'import') && !isPropAccess) {
            // Handle both `require("./b")`, `(require)("./b")`, and `require(("./b"))`
            let callIdx = t + 1;
            if (tok.value === 'require') {
                let openWrap = 0;
                while (
                    t - 1 - openWrap >= 0 &&
                    tokens[t - 1 - openWrap]?.type === 'punct' &&
                    tokens[t - 1 - openWrap].value === '(' &&
                    tokens[callIdx]?.type === 'punct' &&
                    tokens[callIdx].value === ')'
                ) {
                    openWrap += 1;
                    callIdx += 1;
                }
            }
            if (tokens[callIdx]?.type === 'punct' && tokens[callIdx].value === '(') {
                let argIdx = callIdx + 1;
                let argParens = 0;
                while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') {
                    argParens += 1;
                    argIdx += 1;
                }
                if (tokens[argIdx]?.type === 'string') {
                    let closeIdx = argIdx + 1;
                    let matchedParens = 0;
                    while (
                        matchedParens < argParens &&
                        tokens[closeIdx]?.type === 'punct' &&
                        tokens[closeIdx].value === ')'
                    ) {
                        matchedParens += 1;
                        closeIdx += 1;
                    }
                    if (
                        matchedParens === argParens &&
                        tokens[closeIdx]?.type === 'punct' &&
                        (tokens[closeIdx].value === ')' || tokens[closeIdx].value === ',')
                    ) {
                        maybeAddSpec(tokens[argIdx].value);
                        continue;
                    }
                }
            }
        }
        if (tok.value === 'import' && !isPropAccess && tokens[t + 1]?.type === 'string') {
            maybeAddSpec(tokens[t + 1].value);
            continue;
        }
        if ((tok.value === 'import' || tok.value === 'export') && !isPropAccess) {
            if (tok.value === 'export') {
                const n1 = tokens[t + 1];
                const n2 = tokens[t + 2];
                const isReExport =
                    (n1?.type === 'punct' && (n1.value === '*' || n1.value === '{')) ||
                    (n1?.type === 'ident' &&
                        n1.value === 'type' &&
                        n2?.type === 'punct' &&
                        (n2.value === '*' || n2.value === '{'));
                if (!isReExport) continue;
            }
            for (let k = t + 1; k < Math.min(tokens.length, t + 400); k += 1) {
                if (tokens[k].type === 'punct' && tokens[k].value === ';') break;
                if (
                    tokens[k].type === 'ident' &&
                    tokens[k].value === 'from' &&
                    tokens[k + 1]?.type === 'string'
                ) {
                    maybeAddSpec(tokens[k + 1].value);
                    break;
                }
            }
        }
    }
    return specs;
}

function extractPhpFallbackIncludes(cleanedPhp) {
    const includes = [];
    const len = cleanedPhp.length;
    const hasPhpOpenTag = /<\?(?:php|=|\s)/i.test(cleanedPhp);
    const looksHtmlOnly =
        !hasPhpOpenTag && (cleanedPhp.includes('<!--') || /<[a-z!]/i.test(cleanedPhp));
    let inPhp = !hasPhpOpenTag && !looksHtmlOnly;
    let i = 0;

    while (i < len) {
        if (!inPhp) {
            if (cleanedPhp[i] === '<' && cleanedPhp[i + 1] === '?' && !/^<\?xml\b/i.test(cleanedPhp.slice(i, i + 6))) {
                const m = /^<\?(?:php\b|=)?/i.exec(cleanedPhp.slice(i, i + 6));
                i += m ? m[0].length : 2;
                inPhp = true;
                continue;
            }
            i += 1;
            continue;
        }
        if (cleanedPhp[i] === '?' && cleanedPhp[i + 1] === '>') {
            inPhp = false;
            i += 2;
            continue;
        }
        if (cleanedPhp[i] === '<' && cleanedPhp[i + 1] === '<' && cleanedPhp[i + 2] === '<') {
            const hd = consumePhpHeredocAt(cleanedPhp, i);
            if (hd) {
                i = hd.endIdx;
                continue;
            }
        }
        if (cleanedPhp[i] === "'" || cleanedPhp[i] === '"') {
            const q = cleanedPhp[i];
            i += 1;
            while (i < len) {
                if (cleanedPhp[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (cleanedPhp[i] === q) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if (/[A-Za-z_]/.test(cleanedPhp[i])) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_]/.test(cleanedPhp[i])) i += 1;
            const kw = cleanedPhp.slice(start, i).toLowerCase();
            if (
                kw === 'include' ||
                kw === 'include_once' ||
                kw === 'require' ||
                kw === 'require_once'
            ) {
                // Reject variables ($require), method calls ($obj->include, Cls::include), declarations (function include)
                const beforeSlice = cleanedPhp.slice(Math.max(0, start - 32), start);
                const beforeTrim = beforeSlice.trimEnd();
                if (
                    beforeSlice.endsWith('$') ||
                    beforeTrim.endsWith('->') ||
                    beforeTrim.endsWith('?->') ||
                    beforeTrim.endsWith('::') ||
                    /\bfunction$/i.test(beforeTrim)
                ) {
                    continue;
                }
                let j = i;
                while (j < len && /\s/.test(cleanedPhp[j])) j += 1;
                if (cleanedPhp[j] === '=') {
                    continue;
                }
                let hasOuterParen = false;
                let parenDepth = 0;
                if (cleanedPhp[j] === '(') {
                    hasOuterParen = true;
                    parenDepth = 1;
                    j += 1;
                }
                let folded = '';
                let hasDynamicSegment = false;
                while (j < len) {
                    const c = cleanedPhp[j];
                    if (c === ';' || (c === '?' && cleanedPhp[j + 1] === '>')) break;
                    if (c === ')') {
                        if (parenDepth === 0) break;
                        parenDepth -= 1;
                        j += 1;
                        if (hasOuterParen && parenDepth === 0) {
                            let k = j;
                            while (k < len && /\s/.test(cleanedPhp[k])) k += 1;
                            if (cleanedPhp[k] === '.') {
                                hasOuterParen = false;
                                continue;
                            }
                            break;
                        }
                        continue;
                    }
                    if (c === '(') {
                        parenDepth += 1;
                        j += 1;
                        continue;
                    }
                    if (parenDepth === 0) {
                        if (
                            c === ',' ||
                            (c === '-' && cleanedPhp[j + 1] === '>') ||
                            (c === '|' && cleanedPhp[j + 1] === '|') ||
                            (c === '&' && cleanedPhp[j + 1] === '&')
                        ) {
                            break;
                        }
                        if (
                            /[A-Za-z]/.test(c) &&
                            (j === 0 || !/[A-Za-z0-9_$]/.test(cleanedPhp[j - 1])) &&
                            /^(?:or|and|xor)(?![A-Za-z0-9_])/i.test(cleanedPhp.slice(j, j + 4))
                        ) {
                            break;
                        }
                    }
                    if (c === '$') {
                        hasDynamicSegment = true;
                        folded = '';
                        j += 1;
                        continue;
                    }
                    if (/[0-9]/.test(c)) {
                        const numStart = j;
                        while (j < len && /[0-9]/.test(cleanedPhp[j])) j += 1;
                        folded += cleanedPhp.slice(numStart, j);
                        continue;
                    }
                    if (/[A-Za-z_]/.test(c)) {
                        const idStart = j;
                        while (j < len && /[A-Za-z0-9_]/.test(cleanedPhp[j])) j += 1;
                        const ident = cleanedPhp.slice(idStart, j);
                        const identUpper = ident.toUpperCase();
                        if (identUpper === 'DIRNAME') {
                            const callMatch = /^\s*\(\s*__FILE__\s*\)/i.exec(
                                cleanedPhp.slice(j, j + 48)
                            );
                            if (callMatch) {
                                j += callMatch[0].length;
                                continue;
                            }
                        }
                        if (
                            (identUpper === '__DIR__' ||
                                identUpper === 'APPPATH' ||
                                identUpper === 'APP' ||
                                identUpper === 'BASEPATH') &&
                            !/^\s*\(/.test(cleanedPhp.slice(j, j + 16))
                        ) {
                            continue;
                        }
                        hasDynamicSegment = true;
                        folded = '';
                        continue;
                    }
                    if (c === "'" || c === '"') {
                        const q = c;
                        const sStart = j + 1;
                        j += 1;
                        let hasInterpolation = false;
                        while (j < len) {
                            if (cleanedPhp[j] === '\\' && j + 1 < len) {
                                j += 2;
                                continue;
                            }
                            if (q === '"' && cleanedPhp[j] === '$') {
                                hasInterpolation = true;
                            }
                            if (cleanedPhp[j] === q) {
                                break;
                            }
                            j += 1;
                        }
                        if (hasInterpolation) {
                            hasDynamicSegment = true;
                            folded = '';
                        } else {
                            folded += cleanedPhp.slice(sStart, j);
                        }
                        if (j < len) j += 1;
                        continue;
                    }
                    j += 1;
                }
                const cleanPath = folded.split(/[?#]/)[0].trim();
                if (!hasDynamicSegment && /\.php$/i.test(cleanPath)) includes.push(cleanPath);
                i = j;
                continue;
            }
            continue;
        }
        i += 1;
    }
    return includes;
}

function extractRubyFallbackRequires(source) {
    const cleaned = stripHashComments(source, { isRuby: true });
    const reqRelSpecs = [];
    const reqSpecs = [];
    const len = cleaned.length;
    let i = 0;

    while (i < len) {
        const ch = cleaned[i];
        if (ch === "'" || ch === '"') {
            const q = ch;
            i += 1;
            while (i < len) {
                if (cleaned[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (cleaned[i] === q || cleaned[i] === '\n') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_?!]/.test(cleaned[i])) i += 1;
            const ident = cleaned.slice(start, i);
            if (ident === 'require_relative' || ident === 'require') {
                const beforeTrim = cleaned.slice(Math.max(0, start - 32), start).trimEnd();
                if (beforeTrim.endsWith('.') || beforeTrim.endsWith('::')) {
                    const receiverMatch = /(?:^|[^A-Za-z0-9_:])((?:::)?Kernel)(?:\.|::)$/.exec(
                        beforeTrim
                    );
                    if (!receiverMatch) {
                        continue;
                    }
                }
                let j = i;
                while (j < len && (cleaned[j] === ' ' || cleaned[j] === '\t')) j += 1;
                if (cleaned[j] === '(') {
                    j += 1;
                    while (j < len && (cleaned[j] === ' ' || cleaned[j] === '\t')) j += 1;
                }
                if (cleaned[j] === "'" || cleaned[j] === '"') {
                    const decodeRubyPiece = (rawPiece, quote) => {
                        if (quote === "'") {
                            return rawPiece.replace(/\\(['\\])/g, '$1');
                        }
                        let decoded = '';
                        for (let p = 0; p < rawPiece.length; p += 1) {
                            if (rawPiece[p] === '\\' && p + 1 < rawPiece.length) {
                                const nxt = rawPiece[p + 1];
                                if (nxt === 'x') {
                                    const hex = rawPiece.slice(p + 2, p + 4);
                                    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                                        decoded += String.fromCharCode(Number.parseInt(hex, 16));
                                        p += 3;
                                        continue;
                                    }
                                } else if (nxt === 'n') {
                                    decoded += '\n';
                                    p += 1;
                                    continue;
                                } else if (nxt === 'r') {
                                    decoded += '\r';
                                    p += 1;
                                    continue;
                                } else if (nxt === 't') {
                                    decoded += '\t';
                                    p += 1;
                                    continue;
                                } else if (nxt === '"' || nxt === '\\' || nxt === '#') {
                                    decoded += nxt;
                                    p += 1;
                                    continue;
                                }
                            }
                            decoded += rawPiece[p];
                        }
                        return decoded;
                    };
                    let foldedSpec = '';
                    let hasDynamicPart = false;
                    while (j < len && (cleaned[j] === "'" || cleaned[j] === '"')) {
                        const q = cleaned[j];
                        const sStart = j + 1;
                        j += 1;
                        let hasInterpolation = false;
                        while (j < len && cleaned[j] !== q && cleaned[j] !== '\n') {
                            if (cleaned[j] === '\\' && j + 1 < len) {
                                j += 2;
                                continue;
                            }
                            if (q === '"' && cleaned[j] === '#' && cleaned[j + 1] === '{') {
                                hasInterpolation = true;
                            }
                            j += 1;
                        }
                        if (hasInterpolation || cleaned[j] !== q) {
                            hasDynamicPart = true;
                            if (j < len && cleaned[j] === q) j += 1;
                            break;
                        }
                        foldedSpec += decodeRubyPiece(cleaned.slice(sStart, j), q);
                        j += 1;
                        let k = j;
                        while (k < len && (cleaned[k] === ' ' || cleaned[k] === '\t')) k += 1;
                        if (cleaned[k] === '+') {
                            k += 1;
                            while (k < len && (cleaned[k] === ' ' || cleaned[k] === '\t')) k += 1;
                            if (cleaned[k] === "'" || cleaned[k] === '"') {
                                j = k;
                                continue;
                            }
                            hasDynamicPart = true;
                            break;
                        }
                        break;
                    }
                    if (!hasDynamicPart) {
                        const spec = foldedSpec.trim();
                        if (spec) {
                            if (ident === 'require_relative') reqRelSpecs.push(spec);
                            else reqSpecs.push(spec);
                        }
                    }
                    i = j;
                    continue;
                }
            }
            continue;
        }
        i += 1;
    }
    return { reqRelSpecs, reqSpecs };
}

function extractRustFallbackModsAndUses(source) {
    const cleanedRs = stripCStyleComments(source, false, {
        isRust: true,
        maskStrings: true,
    });
    const modNames = [];
    const useClauses = [];
    const len = cleanedRs.length;
    const modStack = [];
    let braceDepth = 0;
    let i = 0;

    while (i < len) {
        const ch = cleanedRs[i];
        if (ch === '{') {
            braceDepth += 1;
            i += 1;
            continue;
        }
        if (ch === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
            while (modStack.length > 0 && modStack[modStack.length - 1].depth > braceDepth) {
                modStack.pop();
            }
            i += 1;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_]/.test(cleanedRs[i])) i += 1;
            const kw = cleanedRs.slice(start, i);
            if (kw === 'mod') {
                const rest = cleanedRs.slice(i);
                const m = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*([;{])/.exec(rest);
                if (m) {
                    const name = m[1];
                    const delim = m[2];
                    i += m[0].length;
                    if (delim === '{') {
                        braceDepth += 1;
                        modStack.push({ name, depth: braceDepth });
                    } else {
                        const prefix = modStack.map((x) => x.name);
                        modNames.push([...prefix, name].join('/'));
                    }
                    continue;
                }
            } else if (kw === 'use') {
                const semiIdx = cleanedRs.indexOf(';', i);
                if (semiIdx !== -1) {
                    const clause = cleanedRs.slice(i, semiIdx).trim();
                    if (clause) {
                        useClauses.push({
                            clause,
                            enclosingModPath: modStack.map((x) => x.name).join('/'),
                        });
                    }
                    i = semiIdx + 1;
                    continue;
                }
            }
            continue;
        }
        i += 1;
    }
    return { modNames, useClauses };
}

function extractGoFallbackImports(source) {
    const raw = stripCStyleComments(source, true);
    const goImports = new Set();
    const len = raw.length;
    const tokens = [];
    let i = 0;

    while (i < len) {
        const ch = raw[i];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '"' || ch === '`') {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (quote === '"' && raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === quote) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push({ type: 'string', value: raw.slice(start + 1, Math.max(start + 1, i - 1)) });
            continue;
        }
        if (ch === "'") {
            i += 1;
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (raw[i] === "'") {
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push({ type: 'char', value: '' });
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_]/.test(raw[i])) i += 1;
            tokens.push({ type: 'ident', value: raw.slice(start, i) });
            continue;
        }
        tokens.push({ type: 'punct', value: ch });
        i += 1;
    }

    for (let t = 0; t < tokens.length; t += 1) {
        if (tokens[t].type !== 'ident' || tokens[t].value !== 'import') continue;
        const next = tokens[t + 1];
        if (!next) break;
        if (next.type === 'punct' && next.value === '(') {
            let k = t + 2;
            while (k < tokens.length && !(tokens[k].type === 'punct' && tokens[k].value === ')')) {
                if (tokens[k].type === 'string' && tokens[k].value.trim()) {
                    goImports.add(tokens[k].value.trim());
                }
                k += 1;
            }
            t = k;
        } else if (next.type === 'string' && next.value.trim()) {
            goImports.add(next.value.trim());
            t += 1;
        } else if (
            (next.type === 'ident' || (next.type === 'punct' && next.value === '.')) &&
            tokens[t + 2]?.type === 'string' &&
            tokens[t + 2].value.trim()
        ) {
            goImports.add(tokens[t + 2].value.trim());
            t += 2;
        }
    }
    return goImports;
}

function resolveJsTsCandidateBase(
    importerRelFile,
    normalizedBase,
    repoFileSet,
    directoryOnly = false
) {
    const clean = normalizeRelPath(normalizedBase).replace(/\/+$/, '');
    if (clean === '' || clean === '.') {
        const rootCandidates = [
            'index.ts',
            'index.tsx',
            'index.js',
            'index.jsx',
            'index.mjs',
            'index.cjs',
        ];
        for (const cand of rootCandidates) {
            if (repoFileSet.has(cand)) {
                return cand === importerRelFile ? null : cand;
            }
        }
        return null;
    }
    if (clean.startsWith('..')) return null;
    const indexCandidates = [
        `${clean}/index.ts`,
        `${clean}/index.tsx`,
        `${clean}/index.js`,
        `${clean}/index.jsx`,
        `${clean}/index.mjs`,
        `${clean}/index.cjs`,
    ];
    if (directoryOnly) {
        for (const cand of indexCandidates) {
            if (repoFileSet.has(cand)) {
                return cand === importerRelFile ? null : cand;
            }
        }
        return null;
    }
    const candidates = [
        clean,
        `${clean}.ts`,
        `${clean}.tsx`,
        `${clean}.js`,
        `${clean}.jsx`,
        `${clean}.mjs`,
        `${clean}.cjs`,
        ...indexCandidates,
    ];
    const jsExtMatch = /\.(?:js|mjs|cjs|jsx)$/i.exec(clean);
    if (jsExtMatch) {
        const stem = clean.slice(0, -jsExtMatch[0].length);
        candidates.push(`${stem}.ts`, `${stem}.tsx`);
    }
    for (const cand of candidates) {
        if (repoFileSet.has(cand)) {
            return cand === importerRelFile ? null : cand;
        }
    }
    return null;
}

function resolveJsTsSpecifier(importerRelFile, rawSpec, repoFileSet) {
    const spec = String(rawSpec || '').trim().split(/[?#]/)[0].trim();
    if (!spec) return null;
    const directoryOnly =
        spec === '.' ||
        spec === '..' ||
        spec.endsWith('/') ||
        spec.endsWith('/.') ||
        spec.endsWith('/..');
    if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
        const baseDir = path.posix.dirname(importerRelFile);
        const joined = path.posix.normalize(path.posix.join(baseDir, spec));
        if (joined.startsWith('..')) return null;
        return resolveJsTsCandidateBase(importerRelFile, joined, repoFileSet, directoryOnly);
    }
    if (spec.startsWith('@/') || spec.startsWith('~/')) {
        const subPath = path.posix.normalize(spec.slice(2).replace(/^\/+/, ''));
        if (!subPath || subPath === '.' || subPath.startsWith('..')) return null;
        const roots = [];
        const srcIdx = importerRelFile.indexOf('/src/');
        if (srcIdx !== -1) {
            roots.push(`${importerRelFile.slice(0, srcIdx + 4)}/${subPath}`);
            roots.push(`${importerRelFile.slice(0, srcIdx)}/${subPath}`);
        }
        roots.push(`src/${subPath}`, subPath, `app/${subPath}`);
        for (const candidateBase of roots) {
            const resolved = resolveJsTsCandidateBase(
                importerRelFile,
                candidateBase,
                repoFileSet,
                directoryOnly
            );
            if (resolved) return resolved;
        }
    }
    return null;
}

function expandRustUseTree(rawExpr, depth = 0) {
    if (depth > 4) return [];
    const preCleaned =
        depth === 0 ? stripCStyleComments(rawExpr, false, { isRust: true }) : String(rawExpr || '');
    const expr = preCleaned
        .trim()
        .replace(/\s+as\s+[A-Za-z_][A-Za-z0-9_]*$/g, '')
        .trim();
    if (!expr) return [];
    const openIdx = expr.indexOf('{');
    if (openIdx === -1) return [expr];
    let braceDepth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < expr.length; i += 1) {
        if (expr[i] === '{') braceDepth += 1;
        else if (expr[i] === '}') {
            braceDepth -= 1;
            if (braceDepth === 0) {
                closeIdx = i;
                break;
            }
        }
    }
    if (closeIdx === -1) return [];
    const head = expr.slice(0, openIdx).trim().replace(/::$/, '');
    const inner = expr.slice(openIdx + 1, closeIdx);
    const parts = [];
    let cur = '';
    let innerDepth = 0;
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch === '{') innerDepth += 1;
        else if (ch === '}') innerDepth -= 1;
        if (ch === ',' && innerDepth === 0) {
            if (cur.trim()) parts.push(cur.trim());
            cur = '';
        } else {
            cur += ch;
        }
    }
    if (cur.trim()) parts.push(cur.trim());
    const expanded = [];
    for (const part of parts) {
        if (expanded.length >= 24) break;
        if (part === 'self') {
            if (head) expanded.push(head);
            continue;
        }
        const subPaths = expandRustUseTree(part, depth + 1);
        for (const sub of subPaths) {
            if (expanded.length >= 24) break;
            expanded.push(head ? `${head}::${sub}` : sub);
        }
    }
    return expanded;
}

function extractPhpDependencies(source, filePath = 'index.php', precomputedTsData = null) {
    const found = [];
    const seen = new Set();
    const addSpec = (rawSpec, relation) => {
        const trimmed = String(rawSpec || '').trim().split(/[?#]/)[0].trim();
        if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return;
        const key = `${relation}:${trimmed}`;
        if (!seen.has(key)) {
            seen.add(key);
            found.push({ specifier: trimmed, relation });
        }
    };
    const cleanedForLinks = stripPhpCommentsPreservingNewlines(source, { maskHtmlText: false });
    const tsData = resolveTreeSitterData(source, filePath, precomputedTsData);
    if (tsData) {
        for (const imp of tsData.imports || []) {
            if (imp.kind === 'requires' || imp.kind === 'links') {
                addSpec(imp.specifier, imp.kind);
            }
        }
    } else {
        const cleanedForPhp = stripPhpCommentsPreservingNewlines(source, { maskHtmlText: true });
        for (const incPath of extractPhpFallbackIncludes(cleanedForPhp)) {
            addSpec(incPath, 'requires');
        }
    }
    const routeLinkRe = /\b(?:href|action)\s*=\s*['"]([^'"]*?\.php)(?:[?#][^'"]*)?['"]/gi;
    for (const match of cleanedForLinks.matchAll(routeLinkRe)) {
        if (match[1]) addSpec(match[1], 'links');
    }
    return found;
}

function resolvePhpDependencyTarget(importerRelFile, rawSpecifier, repoFileSet) {
    const cleanSpec = String(rawSpecifier || '')
        .replace(/\\/g, '/')
        .split(/[?#]/)[0]
        .replace(/^\/+/, '')
        .trim();
    if (!cleanSpec) return null;
    const baseDir = path.posix.dirname(importerRelFile);
    const relJoined = path.posix.normalize(path.posix.join(baseDir, cleanSpec));
    const rootJoined = path.posix.normalize(cleanSpec);
    const candidates = [];
    if (!relJoined.startsWith('..')) {
        candidates.push(relJoined, `${relJoined}.php`);
    }
    if (!rootJoined.startsWith('..')) {
        candidates.push(
            rootJoined,
            `${rootJoined}.php`,
            `public/${rootJoined}`,
            `application/${rootJoined}`,
            `src/${rootJoined}`
        );
    }
    for (const candidate of candidates) {
        if (repoFileSet.has(candidate) && candidate !== importerRelFile) {
            return candidate;
        }
    }
    return null;
}

/**
 * Extract deterministic static import/dependency edges across polyglot source files
 * (JS/TS relative & `@/`/`~/` aliases, Python, Go, Rust, Java, Kotlin, C#, Ruby, and PHP).
 * Uses WebAssembly Tree-sitter CSTs automatically when initialized, falling back to
 * comment-stripped static parsing otherwise.
 *
 * @param {Array<{ filePath?: string, file_path?: string, path?: string, content?: string, code?: string, tsData?: any }> | Record<string, string>} scannedFiles
 * @returns {Array<{ from: string, to: string, type: 'IMPORTS' }>}
 */
export function extractPolyglotDependencyEdges(scannedFiles = []) {
    const entries = [];
    if (Array.isArray(scannedFiles)) {
        for (const item of scannedFiles) {
            if (!item || typeof item !== 'object') continue;
            const fp = normalizeRelPath(item.filePath ?? item.file_path ?? item.path ?? '');
            if (!fp) continue;
            const rawContent = String(item.content ?? item.code ?? '');
            const content =
                rawContent.length > MAX_AUDIT_CHARS ? rawContent.slice(0, MAX_AUDIT_CHARS) : rawContent;
            entries.push({
                filePath: fp,
                content,
                tsData: resolveTreeSitterData(content, fp, item.tsData || null),
            });
        }
    } else if (scannedFiles && typeof scannedFiles === 'object') {
        for (const [rawPath, rawContent] of Object.entries(scannedFiles)) {
            const fp = normalizeRelPath(rawPath);
            if (!fp) continue;
            const strContent = String(rawContent ?? '');
            const content =
                strContent.length > MAX_AUDIT_CHARS ? strContent.slice(0, MAX_AUDIT_CHARS) : strContent;
            entries.push({
                filePath: fp,
                content,
                tsData: resolveTreeSitterData(content, fp, null),
            });
        }
    }

    if (entries.length < 2) return [];

    const repoFileSet = new Set(entries.map((e) => e.filePath));
    const sortedPaths = [...repoFileSet].sort(compareCodePathsAlpha);
    const goFiles = sortedPaths.filter((p) => p.endsWith('.go'));
    const jvmFiles = sortedPaths.filter((p) => p.endsWith('.java') || p.endsWith('.kt'));
    const csFiles = sortedPaths.filter((p) => p.endsWith('.cs'));

    const edges = [];
    const seenEdge = new Set();
    const addEdge = (from, to) => {
        if (!from || !to || from === to) return false;
        if (!repoFileSet.has(from) || !repoFileSet.has(to)) return false;
        const key = `${from}->${to}`;
        if (seenEdge.has(key)) return false;
        seenEdge.add(key);
        edges.push({ from, to, type: 'IMPORTS' });
        return true;
    };

    const jvmMetaByFile = new Map();
    const jvmFqcnToFiles = new Map();
    const jvmPkgToMeta = new Map();

    for (const entry of entries) {
        const ext = path.extname(entry.filePath).toLowerCase();
        if (ext !== '.java' && ext !== '.kt') continue;
        const tsData = entry.tsData;
        const cleaned = tsData
            ? ''
            : stripCStyleComments(entry.content, false, {
                  isKotlin: ext === '.kt',
                  isJava: ext === '.java',
                  maskStrings: true,
              });
        const pkg = tsData
            ? String(tsData.packageName || '').trim()
            : (() => {
                  const pkgMatch =
                      /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)/m.exec(
                          cleaned
                      );
                  return pkgMatch ? pkgMatch[1].replace(/\s*\.\s*/g, '.').trim() : '';
              })();
        const classSet = new Set();
        const stem = path.posix.basename(entry.filePath, ext);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(stem)) {
            classSet.add(stem);
        }
        if (tsData) {
            for (const sym of tsData.symbols || []) {
                if (['class', 'interface', 'enum', 'record', 'object'].includes(sym.symbol_type)) {
                    classSet.add(sym.symbol_name);
                }
            }
        } else {
            for (const m of cleaned.matchAll(/\b(?:class|interface|enum|record|object)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
                if (m[1]) classSet.add(m[1]);
            }
        }
        const meta = { filePath: entry.filePath, ext, cleaned, tsData, pkg, classNames: [...classSet] };
        jvmMetaByFile.set(entry.filePath, meta);
        if (pkg) {
            if (!jvmPkgToMeta.has(pkg)) jvmPkgToMeta.set(pkg, []);
            jvmPkgToMeta.get(pkg).push(meta);
            for (const cn of meta.classNames) {
                const fqcn = `${pkg}.${cn}`;
                if (!jvmFqcnToFiles.has(fqcn)) jvmFqcnToFiles.set(fqcn, []);
                jvmFqcnToFiles.get(fqcn).push(entry.filePath);
            }
        }
    }

    const csMetaByFile = new Map();
    const csNamespaceToFiles = new Map();
    const csNamespaceToMeta = new Map();

    for (const entry of entries) {
        if (!entry.filePath.toLowerCase().endsWith('.cs')) continue;
        const tsData = entry.tsData;
        const cleaned = tsData
            ? ''
            : stripCStyleComments(entry.content, false, { isCSharp: true, maskStrings: true });
        const namespaces = [];
        if (tsData) {
            for (const ns of tsData.namespaces || []) {
                if (ns && !namespaces.includes(ns)) namespaces.push(ns);
            }
        } else {
            // Track nested brace-scoped C# namespaces (`namespace A { namespace B { ... } }`) as well as file-scoped `namespace A.B;`
            const nsStack = [];
            let braceDepth = 0;
            const nsTokenRe =
                /\bnamespace\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*([;{])|[{}]/g;
            let nm = nsTokenRe.exec(cleaned);
            while (nm !== null) {
                if (nm[0] === '{') {
                    braceDepth += 1;
                } else if (nm[0] === '}') {
                    braceDepth = Math.max(0, braceDepth - 1);
                    while (nsStack.length > 0 && nsStack[nsStack.length - 1].depth > braceDepth) {
                        nsStack.pop();
                    }
                } else if (nm[1]) {
                    const nsNorm = nm[1].replace(/\s*\.\s*/g, '.').trim();
                    const prefix = nsStack.map((item) => item.name).join('.');
                    const qualifiedNs = prefix ? `${prefix}.${nsNorm}` : nsNorm;
                    if (qualifiedNs && !namespaces.includes(qualifiedNs)) {
                        namespaces.push(qualifiedNs);
                    }
                    if (nm[2] === '{') {
                        braceDepth += 1;
                        nsStack.push({ name: nsNorm, depth: braceDepth });
                    }
                }
                nm = nsTokenRe.exec(cleaned);
            }
        }
        const typeSet = new Set();
        const stem = path.posix.basename(entry.filePath, path.extname(entry.filePath));
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(stem)) {
            typeSet.add(stem);
        }
        if (tsData) {
            for (const sym of tsData.symbols || []) {
                if (['class', 'interface', 'struct', 'record', 'enum'].includes(sym.symbol_type)) {
                    typeSet.add(sym.symbol_name);
                }
            }
        } else {
            for (const m of cleaned.matchAll(/\b(?:class|interface|struct|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
                if (m[1]) typeSet.add(m[1]);
            }
        }
        const meta = { filePath: entry.filePath, cleaned, tsData, namespaces, typeNames: [...typeSet] };
        csMetaByFile.set(entry.filePath, meta);
        for (const ns of namespaces) {
            if (!csNamespaceToFiles.has(ns)) csNamespaceToFiles.set(ns, []);
            csNamespaceToFiles.get(ns).push(entry.filePath);
            if (!csNamespaceToMeta.has(ns)) csNamespaceToMeta.set(ns, []);
            csNamespaceToMeta.get(ns).push(meta);
        }
    }
    for (const fileList of csNamespaceToFiles.values()) {
        fileList.sort(compareCodePathsAlpha);
    }

    const rustParsedByFile = new Map();
    const rustModDeclarers = new Map();
    const rustTargetToInlineDeclarers = new Map();
    const rustDirectModDeclarers = new Map();
    for (const entry of entries) {
        if (!entry.filePath.toLowerCase().endsWith('.rs')) continue;
        const modNames = [];
        const useClauses = [];
        if (entry.tsData) {
            for (const imp of entry.tsData.imports || []) {
                if (imp.kind === 'mod' && imp.specifier) modNames.push(imp.specifier);
                else if (imp.kind === 'use' && imp.specifier) {
                    useClauses.push({
                        clause: imp.specifier,
                        enclosingModPath:
                            typeof imp.enclosingModPath === 'string' ? imp.enclosingModPath : '',
                    });
                }
            }
        } else {
            const rsParsed = extractRustFallbackModsAndUses(entry.content);
            modNames.push(...rsParsed.modNames);
            useClauses.push(...rsParsed.useClauses);
        }
        rustParsedByFile.set(entry.filePath, { modNames, useClauses });
        const base = path.posix.basename(entry.filePath);
        const dir = path.posix.dirname(entry.filePath) === '.' ? '' : path.posix.dirname(entry.filePath);
        const isEntryRootOrMod = base === 'lib.rs' || base === 'main.rs' || base === 'mod.rs';
        const entrySelfModDir = isEntryRootOrMod
            ? dir
            : [dir, path.posix.basename(entry.filePath, '.rs')].filter(Boolean).join('/');
        const directMods = new Set();
        for (const modName of modNames) {
            if (!modName.includes('/')) {
                directMods.add(modName);
            } else {
                const relTarget = normalizeRelPath([entrySelfModDir, modName].filter(Boolean).join('/'));
                if (relTarget && !relTarget.startsWith('..')) {
                    for (const cand of [`${relTarget}.rs`, `${relTarget}/mod.rs`]) {
                        if (cand !== entry.filePath && repoFileSet.has(cand)) {
                            if (!rustTargetToInlineDeclarers.has(cand)) {
                                rustTargetToInlineDeclarers.set(cand, []);
                            }
                            const list = rustTargetToInlineDeclarers.get(cand);
                            if (!list.some((item) => item.declarer === entry.filePath)) {
                                list.push({ declarer: entry.filePath, ownerDir: entrySelfModDir });
                            }
                        }
                    }
                }
            }
        }
        rustDirectModDeclarers.set(entry.filePath, directMods);
        if (base === 'lib.rs' || base === 'main.rs') {
            const exact = new Set();
            const prefixes = new Set();
            for (const modName of modNames) {
                exact.add(modName);
                const parts = modName.split('/').filter(Boolean);
                let acc = '';
                for (const part of parts) {
                    acc = acc ? `${acc}/${part}` : part;
                    prefixes.add(acc);
                }
            }
            rustModDeclarers.set(entry.filePath, { exact, prefixes });
        }
    }

    for (const entry of entries) {
        const from = entry.filePath;
        const ext = path.extname(from).toLowerCase();
        const tsData = entry.tsData;

        if (JS_TS_EXTENSIONS.has(ext)) {
            const specs = new Set();
            if (tsData) {
                for (const imp of tsData.imports || []) {
                    const spec = String(imp?.specifier || '').trim();
                    if (
                        spec === '.' ||
                        spec === '..' ||
                        spec.startsWith('./') ||
                        spec.startsWith('../') ||
                        spec.startsWith('@/') ||
                        spec.startsWith('~/')
                    ) {
                        specs.add(spec);
                    }
                }
                if (tsData.hasSyntaxError) {
                    extractJsTsFallbackSpecifiers(entry.content, specs, 0, ext);
                }
            } else {
                for (const spec of extractJsTsFallbackSpecifiers(entry.content, new Set(), 0, ext)) {
                    specs.add(spec);
                }
            }
            for (const spec of specs) {
                const resolved = resolveJsTsSpecifier(from, spec, repoFileSet);
                if (resolved) addEdge(from, resolved);
            }
            continue;
        }

        if (ext === '.py') {
            const fromDir = path.posix.dirname(from) === '.' ? '' : path.posix.dirname(from);
            const ancestorRoots = ['', 'src/'];
            let walkDir = fromDir;
            while (walkDir && walkDir !== '.') {
                const prefix = `${walkDir}/`;
                if (!ancestorRoots.includes(prefix)) ancestorRoots.push(prefix);
                const parent = path.posix.dirname(walkDir);
                if (parent === walkDir) break;
                walkDir = parent === '.' ? '' : parent;
            }
            const tryPyModuleCandidates = (relModulePath) => {
                const cleanMod = normalizeRelPath(relModulePath);
                if (!cleanMod || cleanMod.startsWith('..')) return false;
                const initFile = `${cleanMod}/__init__.py`;
                const pyFile = `${cleanMod}.py`;
                if (initFile === from) {
                    return true;
                }
                if (repoFileSet.has(initFile)) {
                    addEdge(from, initFile);
                    return true;
                }
                if (pyFile !== from && repoFileSet.has(pyFile)) {
                    addEdge(from, pyFile);
                    return true;
                }
                return false;
            };
            const handlePyFromImport = (rawModSpec, rawNames) => {
                const specTrim = String(rawModSpec || '').replace(/\s+/g, '');
                if (!specTrim) return;
                const dotMatch = /^(\.*)(.*)$/.exec(specTrim);
                if (!dotMatch) return;
                const dots = dotMatch[1] || '';
                const modRest = (dotMatch[2] || '').trim();
                const names = (Array.isArray(rawNames) ? rawNames : String(rawNames || '').split(','))
                    .map((n) => String(n).trim().split(/\s+as\s+/)[0].trim())
                    .filter((n) => n && n !== '*' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
                if (dots.length > 0) {
                    let baseDir = fromDir;
                    for (let up = 1; up < dots.length; up += 1) {
                        if (!baseDir) return;
                        const nextParent = path.posix.dirname(baseDir);
                        baseDir = nextParent === '.' ? '' : nextParent;
                    }
                    const modRel = modRest ? modRest.replace(/\./g, '/') : '';
                    const baseRel = [baseDir, modRel].filter(Boolean).join('/');
                    let anyNameUnresolved = names.length === 0;
                    for (const name of names) {
                        if (!tryPyModuleCandidates([baseRel, name].filter(Boolean).join('/'))) {
                            anyNameUnresolved = true;
                        }
                    }
                    if (anyNameUnresolved && baseRel) {
                        tryPyModuleCandidates(baseRel);
                    }
                    return;
                }
                if (!modRest || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(modRest)) return;
                const modPath = modRest.replace(/\./g, '/');
                for (const rootPrefix of ancestorRoots) {
                    let matchedAtRoot = false;
                    for (const name of names) {
                        if (tryPyModuleCandidates(`${rootPrefix}${modPath}/${name}`)) matchedAtRoot = true;
                    }
                    if (tryPyModuleCandidates(`${rootPrefix}${modPath}`)) matchedAtRoot = true;
                    if (matchedAtRoot) break;
                }
            };
            if (tsData) {
                for (const imp of tsData.imports || []) {
                    if (imp.kind === 'from_import') {
                        handlePyFromImport(imp.specifier, imp.importedNames || []);
                    } else if (imp.kind === 'import') {
                        const modName = String(imp.specifier || '').trim();
                        if (!modName || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(modName)) continue;
                        const modPath = modName.replace(/\./g, '/');
                        for (const rootPrefix of ancestorRoots) {
                            if (tryPyModuleCandidates(`${rootPrefix}${modPath}`)) break;
                        }
                    }
                }
            } else {
                const cleanedPy = stripHashComments(entry.content, { maskStrings: true }).replace(
                    /\\\r?\n/g,
                    ' '
                );
                for (const m of cleanedPy.matchAll(
                    /(?<=^|[;:\n])[ \t]*from(?:[ \t]+|(?=\.))((?:\.(?:\s*\.)*(?:\s*[A-Za-z0-9_]+(?:\s*\.\s*[A-Za-z0-9_]+)*)?)|(?:[A-Za-z0-9_]+(?:\s*\.\s*[A-Za-z0-9_]+)*))(?:[ \t]+|(?<=\.))import[ \t]*\(([^)]*)\)/g
                )) {
                    handlePyFromImport(m[1], m[2]);
                }
                for (const m of cleanedPy.matchAll(
                    /(?<=^|[;:\n])[ \t]*from(?:[ \t]+|(?=\.))((?:\.(?:\s*\.)*(?:\s*[A-Za-z0-9_]+(?:\s*\.\s*[A-Za-z0-9_]+)*)?)|(?:[A-Za-z0-9_]+(?:\s*\.\s*[A-Za-z0-9_]+)*))(?:[ \t]+|(?<=\.))import[ \t]+([^\n(;]+)/g
                )) {
                    handlePyFromImport(m[1], m[2]);
                }
                for (const m of cleanedPy.matchAll(/(?<=^|[;:\n])[ \t]*import[ \t]+([^\n;]+)/g)) {
                    for (const rawItem of String(m[1] || '').split(',')) {
                        const modName = rawItem
                            .trim()
                            .split(/\s+as\s+/)[0]
                            .replace(/\s+/g, '');
                        if (!modName || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(modName)) continue;
                        const modPath = modName.replace(/\./g, '/');
                        for (const rootPrefix of ancestorRoots) {
                            if (tryPyModuleCandidates(`${rootPrefix}${modPath}`)) break;
                        }
                    }
                }
            }
            continue;
        }

        if (ext === '.go') {
            const goImports = new Set();
            if (tsData) {
                for (const imp of tsData.imports || []) {
                    if (imp.specifier) goImports.add(imp.specifier.trim());
                }
            } else {
                for (const imp of extractGoFallbackImports(entry.content)) {
                    goImports.add(imp);
                }
            }
            for (const imp of goImports) {
                const firstSeg = imp.split('/')[0];
                if (
                    GO_STDLIB_PACKAGES.has(imp) ||
                    (!firstSeg.includes('.') && GO_STDLIB_ROOTS.has(firstSeg))
                ) {
                    continue;
                }
                const segs = imp.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
                if (segs.length === 0) continue;
                const pkgName = segs[segs.length - 1];
                const tailTwo = segs.length >= 2 ? `${segs[segs.length - 2]}/${pkgName}` : pkgName;
                const afterRepo = segs.length > 3 ? segs.slice(3).join('/') : '';
                const afterMod = segs.length > 1 ? segs.slice(1).join('/') : '';
                const tierA = [];
                const tierB = [];
                const tierC = [];
                for (const cand of goFiles) {
                    if (cand === from) continue;
                    if (cand.endsWith('_test.go')) continue;
                    const candDir = path.posix.dirname(cand) === '.' ? '' : path.posix.dirname(cand);
                    if ((afterRepo && (candDir === afterRepo || candDir.endsWith(`/${afterRepo}`))) || (afterMod && candDir === afterMod)) {
                        tierA.push(cand);
                    } else if (candDir === tailTwo || candDir.endsWith(`/${tailTwo}`)) {
                        tierB.push(cand);
                    } else if (candDir === pkgName || (segs.length === 1 && candDir.endsWith(`/${pkgName}`))) {
                        tierC.push(cand);
                    }
                }
                const chosen = tierA.length > 0 ? tierA : tierB.length > 0 ? tierB : tierC;
                let emitted = 0;
                for (const target of chosen) {
                    if (emitted >= 6) break;
                    addEdge(from, target);
                    emitted += 1;
                }
            }
            continue;
        }

        if (ext === '.rs') {
            const fromBase = path.posix.basename(from);
            const fromDir = path.posix.dirname(from) === '.' ? '' : path.posix.dirname(from);
            const srcMarkerIdx = from.indexOf('/src/');
            const crateRoots =
                srcMarkerIdx !== -1
                    ? [from.slice(0, srcMarkerIdx + 4)]
                    : from.startsWith('src/')
                      ? ['src']
                      : ['src', ''];
            const isRootOrModFile = fromBase === 'lib.rs' || fromBase === 'main.rs' || fromBase === 'mod.rs';
            const selfModuleDir = isRootOrModFile
                ? fromDir
                : [fromDir, path.posix.basename(from, '.rs')].filter(Boolean).join('/');
            const tryRustModPath = (modRelPath) => {
                const cleanRel = normalizeRelPath(modRelPath);
                if (!cleanRel || cleanRel.startsWith('..')) return false;
                const directRs = `${cleanRel}.rs`;
                const folderModRs = `${cleanRel}/mod.rs`;
                if (directRs !== from && repoFileSet.has(directRs)) {
                    addEdge(from, directRs);
                    return true;
                }
                if (folderModRs !== from && repoFileSet.has(folderModRs)) {
                    addEdge(from, folderModRs);
                    return true;
                }
                return false;
            };
            const resolveRustPrefixSegments = (baseDir, segs) => {
                const cleanSegs = segs.filter((s) => s && s !== '*' && s !== 'self');
                for (let len = cleanSegs.length; len >= 1; len -= 1) {
                    if (tryRustModPath([baseDir, ...cleanSegs.slice(0, len)].filter(Boolean).join('/'))) {
                        return true;
                    }
                }
                return false;
            };
            const { modNames, useClauses } = rustParsedByFile.get(from) || {
                modNames: [],
                useClauses: [],
            };
            for (const modName of modNames) {
                const modSearchDirs = isRootOrModFile ? [fromDir] : [selfModuleDir, fromDir];
                for (const base of modSearchDirs) {
                    if (tryRustModPath([base, modName].filter(Boolean).join('/'))) break;
                }
            }
            for (const useEntry of useClauses) {
                const rawClause = typeof useEntry === 'string' ? useEntry : useEntry.clause;
                const enclosingModPath =
                    typeof useEntry === 'string' ? '' : useEntry.enclosingModPath || '';
                const effectiveSelfDir = enclosingModPath
                    ? [fromBase === 'mod.rs' ? fromDir : selfModuleDir, enclosingModPath]
                          .filter(Boolean)
                          .join('/')
                    : fromBase === 'mod.rs'
                      ? fromDir
                      : selfModuleDir;
                for (const usePath of expandRustUseTree(rawClause)) {
                    const rawSegs = usePath.split('::').map((s) => s.trim()).filter(Boolean);
                    if (rawSegs.length === 0) continue;
                    if (rawSegs[0] === 'crate') {
                        const rest = rawSegs.slice(1);
                        let matchedCrateMod = false;
                        for (const cRoot of crateRoots) {
                            if (resolveRustPrefixSegments(cRoot, rest)) {
                                matchedCrateMod = true;
                                break;
                            }
                        }
                        if (!matchedCrateMod && rest.length > 0) {
                            for (const cRoot of crateRoots) {
                                const rootPrefix = cRoot ? `${cRoot}/` : '';
                                const libFile = `${rootPrefix}lib.rs`;
                                const mainFile = `${rootPrefix}main.rs`;
                                // A crate root (`lib.rs` or `main.rs`) referencing `crate::T` refers to itself, never the sibling crate root
                                if (from === libFile || from === mainFile) {
                                    break;
                                }
                                const relFromRoot =
                                    cRoot && from.startsWith(`${cRoot}/`)
                                        ? from.slice(cRoot.length + 1)
                                        : from;
                                const relModPath = relFromRoot.replace(/(?:\/mod)?\.rs$/, '');
                                const topModSeg = relFromRoot.split('/')[0].replace(/\.rs$/, '');
                                const libMeta = rustModDeclarers.get(libFile);
                                const mainMeta = rustModDeclarers.get(mainFile);
                                const libDeclares = Boolean(
                                    libMeta?.exact.has(relModPath) || libMeta?.prefixes.has(topModSeg)
                                );
                                const mainDeclares = Boolean(
                                    mainMeta?.exact.has(relModPath) || mainMeta?.prefixes.has(topModSeg)
                                );
                                const preferMain = mainDeclares && !libDeclares;
                                const rootOrder = preferMain
                                    ? [mainFile, libFile]
                                    : [libFile, mainFile];
                                let linkedRoot = false;
                                for (const rf of rootOrder) {
                                    if (rf !== from && repoFileSet.has(rf)) {
                                        addEdge(from, rf);
                                        linkedRoot = true;
                                        break;
                                    }
                                }
                                if (linkedRoot) break;
                            }
                        }
                    } else if (rawSegs[0] === 'self') {
                        const rest = rawSegs.slice(1);
                        if (!resolveRustPrefixSegments(effectiveSelfDir, rest) && effectiveSelfDir !== fromDir) {
                            resolveRustPrefixSegments(fromDir, rest);
                        }
                    } else if (rawSegs[0] === 'super') {
                        let superCount = 0;
                        while (superCount < rawSegs.length && rawSegs[superCount] === 'super') superCount += 1;
                        const rest = rawSegs.slice(superCount);
                        let curModDir = effectiveSelfDir;
                        let validSuper = true;
                        for (let s = 0; s < superCount; s += 1) {
                            if (!curModDir) {
                                validSuper = false;
                                break;
                            }
                            const nextDir = path.posix.dirname(curModDir);
                            curModDir = nextDir === '.' ? '' : nextDir;
                        }
                        if (validSuper) {
                            const matchedChild = resolveRustPrefixSegments(curModDir, rest);
                            if (!matchedChild) {
                                const isSelfModFile =
                                    (curModDir &&
                                        (`${normalizeRelPath(curModDir)}.rs` === from ||
                                            `${normalizeRelPath(curModDir)}/mod.rs` === from)) ||
                                    (crateRoots.includes(curModDir) &&
                                        (fromBase === 'lib.rs' || fromBase === 'main.rs') &&
                                        fromDir === curModDir);
                                if (!isSelfModFile) {
                                    // Prefer an exact inline parent declarer (e.g. `src/a.rs: mod b { struct T; mod c; }`
                                    // or `src/main.rs: mod a { struct T; mod b; }` alongside an empty sibling `src/a.rs`)
                                    // unless a physical file at curModDir explicitly declares this child module directly.
                                    const inlineDeclarers = rustTargetToInlineDeclarers.get(from) || [];
                                    const fromStem =
                                        fromBase === 'mod.rs'
                                            ? path.posix.basename(fromDir)
                                            : path.posix.basename(from, '.rs');
                                    const physDirectCandidates = curModDir
                                        ? [`${normalizeRelPath(curModDir)}.rs`, `${normalizeRelPath(curModDir)}/mod.rs`]
                                        : [];
                                    const physExplicitlyDeclaresFrom = physDirectCandidates.some(
                                        (cand) =>
                                            cand !== from &&
                                            repoFileSet.has(cand) &&
                                            Boolean(rustDirectModDeclarers.get(cand)?.has(fromStem))
                                    );
                                    let resolvedInlineParent = false;
                                    if (
                                        !crateRoots.includes(curModDir) &&
                                        inlineDeclarers.length > 0 &&
                                        !physExplicitlyDeclaresFrom
                                    ) {
                                        for (const decl of inlineDeclarers) {
                                            const inDeclSubtree =
                                                curModDir === decl.ownerDir ||
                                                (decl.ownerDir
                                                    ? curModDir.startsWith(`${decl.ownerDir}/`)
                                                    : Boolean(curModDir));
                                            if (
                                                inDeclSubtree &&
                                                decl.declarer !== from &&
                                                repoFileSet.has(decl.declarer)
                                            ) {
                                                addEdge(from, decl.declarer);
                                                resolvedInlineParent = true;
                                                break;
                                            }
                                        }
                                    }
                                    const matchedMod =
                                        resolvedInlineParent || (curModDir ? tryRustModPath(curModDir) : false);
                                    if (!matchedMod && crateRoots.includes(curModDir)) {
                                        const rootPrefix = curModDir ? `${curModDir}/` : '';
                                        const libFile = `${rootPrefix}lib.rs`;
                                        const mainFile = `${rootPrefix}main.rs`;
                                        const relFromRoot =
                                            curModDir && from.startsWith(`${curModDir}/`)
                                                ? from.slice(curModDir.length + 1)
                                                : from;
                                        const relModPath = relFromRoot.replace(/(?:\/mod)?\.rs$/, '');
                                        const topModSeg = relFromRoot
                                            .split('/')[0]
                                            .replace(/\.rs$/, '');
                                        const libMeta = rustModDeclarers.get(libFile);
                                        const mainMeta = rustModDeclarers.get(mainFile);
                                        const libExact = Boolean(libMeta?.exact.has(relModPath));
                                        const mainExact = Boolean(mainMeta?.exact.has(relModPath));
                                        const libPrefix = Boolean(libMeta?.prefixes.has(topModSeg));
                                        const mainPrefix = Boolean(mainMeta?.prefixes.has(topModSeg));
                                        if (
                                            mainExact &&
                                            !libExact &&
                                            mainFile !== from &&
                                            repoFileSet.has(mainFile)
                                        ) {
                                            addEdge(from, mainFile);
                                        } else if (
                                            libExact &&
                                            !mainExact &&
                                            libFile !== from &&
                                            repoFileSet.has(libFile)
                                        ) {
                                            addEdge(from, libFile);
                                        } else if (
                                            mainPrefix &&
                                            !libPrefix &&
                                            mainFile !== from &&
                                            repoFileSet.has(mainFile)
                                        ) {
                                            addEdge(from, mainFile);
                                        } else if (libFile !== from && repoFileSet.has(libFile)) {
                                            addEdge(from, libFile);
                                        } else if (mainFile !== from && repoFileSet.has(mainFile)) {
                                            addEdge(from, mainFile);
                                        }
                                    } else if (!matchedMod && curModDir) {
                                        // Inline parent module (e.g. `mod a { mod b; struct T; }` in main.rs/lib.rs)
                                        for (const cRoot of crateRoots) {
                                            const rootPrefix = cRoot ? `${cRoot}/` : '';
                                            if (cRoot && !from.startsWith(`${cRoot}/`)) continue;
                                            const relFromRoot = cRoot
                                                ? from.slice(cRoot.length + 1)
                                                : from;
                                            const relModPath = relFromRoot.replace(
                                                /(?:\/mod)?\.rs$/,
                                                ''
                                            );
                                            const libFile = `${rootPrefix}lib.rs`;
                                            const mainFile = `${rootPrefix}main.rs`;
                                            const libDeclares = Boolean(
                                                rustModDeclarers.get(libFile)?.exact.has(relModPath)
                                            );
                                            const mainDeclares = Boolean(
                                                rustModDeclarers
                                                    .get(mainFile)
                                                    ?.exact.has(relModPath)
                                            );
                                            if (
                                                mainDeclares &&
                                                !libDeclares &&
                                                mainFile !== from &&
                                                repoFileSet.has(mainFile)
                                            ) {
                                                addEdge(from, mainFile);
                                                break;
                                            }
                                            if (
                                                libDeclares &&
                                                libFile !== from &&
                                                repoFileSet.has(libFile)
                                            ) {
                                                addEdge(from, libFile);
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }

        if (ext === '.java' || ext === '.kt') {
            const meta = jvmMetaByFile.get(from);
            if (!meta) continue;
            const bodyIdents = meta.tsData
                ? new Set(meta.tsData.identifiers || [])
                : (() => {
                      const bodyWithoutHeaders = meta.cleaned
                          .replace(
                              /(?<=^|[;\n])\s*package\s+[A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*\s*(?:;|$)/gm,
                              ' '
                          )
                          .replace(
                              /(?<=^|[;\n])\s*import\s+(?:static\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*(?:[A-Za-z_][A-Za-z0-9_]*|\*))*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?\s*(?:;|$)/gm,
                              ' '
                          );
                      return new Set(bodyWithoutHeaders.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []);
                  })();
            const matchJvmFqcnOrSuffix = (fqcn) => {
                let matched = false;
                for (const target of jvmFqcnToFiles.get(fqcn) || []) {
                    if (target !== from) {
                        addEdge(from, target);
                        matched = true;
                    }
                }
                const slashPath = fqcn.replace(/\./g, '/');
                const suffixes = [`${slashPath}.java`, `${slashPath}.kt`];
                for (const cand of jvmFiles) {
                    if (cand === from) continue;
                    if (suffixes.some((suf) => cand === suf || cand.endsWith(`/${suf}`))) {
                        addEdge(from, cand);
                        matched = true;
                    }
                }
                return matched;
            };
            const jvmImports = meta.tsData
                ? (meta.tsData.imports || []).map((i) => String(i.specifier || '').trim()).filter(Boolean)
                : [
                      ...meta.cleaned.matchAll(
                          /(?<=^|[;\n])\s*import\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*(?:[A-Za-z_][A-Za-z0-9_]*|\*))*)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?\s*(?:;|$)/gm
                      ),
                  ]
                      .map((m) => (m[1] || '').replace(/\s*\.\s*/g, '.').trim())
                      .filter(Boolean);
            for (const rawImp of jvmImports) {
                if (rawImp.endsWith('.*')) {
                    const prefix = rawImp.slice(0, -2);
                    const peers = jvmPkgToMeta.get(prefix) || [];
                    let wildcardAdded = 0;
                    for (const peer of peers) {
                        if (wildcardAdded >= 6) break;
                        if (peer.filePath === from) continue;
                        if (peer.classNames.some((cn) => bodyIdents.has(cn))) {
                            addEdge(from, peer.filePath);
                            wildcardAdded += 1;
                        }
                    }
                    if (wildcardAdded === 0) {
                        matchJvmFqcnOrSuffix(prefix);
                    }
                    continue;
                }
                if (!matchJvmFqcnOrSuffix(rawImp)) {
                    const lastDot = rawImp.lastIndexOf('.');
                    if (lastDot > 0) matchJvmFqcnOrSuffix(rawImp.slice(0, lastDot));
                }
            }
            if (meta.pkg) {
                for (const peer of jvmPkgToMeta.get(meta.pkg) || []) {
                    if (peer.filePath !== from && peer.classNames.some((cn) => bodyIdents.has(cn))) {
                        addEdge(from, peer.filePath);
                    }
                }
            }
            continue;
        }

        if (ext === '.cs') {
            const meta = csMetaByFile.get(from);
            if (!meta) continue;
            const csUsings = meta.tsData
                ? (meta.tsData.imports || []).map((i) => String(i.specifier || '').trim()).filter(Boolean)
                : [
                      ...meta.cleaned.matchAll(
                          /(?<=^|[;{\n])\s*(?:global\s+)?using\s+(?:static\s+)?(?!var\b)(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?(?:global\s*::\s*)?([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*;/gm
                      ),
                  ]
                      .map((m) => (m[1] || '').replace(/\s*\.\s*/g, '.').trim())
                      .filter(Boolean);
            for (const ns of csUsings) {
                const matchedTargets = [];
                for (const target of csNamespaceToFiles.get(ns) || []) {
                    if (target !== from && !matchedTargets.includes(target)) matchedTargets.push(target);
                }
                if (matchedTargets.length === 0) {
                    const lastDot = ns.lastIndexOf('.');
                    if (lastDot > 0) {
                        const parentNs = ns.slice(0, lastDot);
                        const typeName = ns.slice(lastDot + 1);
                        for (const peer of csNamespaceToMeta.get(parentNs) || []) {
                            if (peer.filePath !== from && peer.typeNames.includes(typeName) && !matchedTargets.includes(peer.filePath)) {
                                matchedTargets.push(peer.filePath);
                            }
                        }
                    }
                }
                if (matchedTargets.length === 0) {
                    const nsSlashLower = ns.replace(/\./g, '/').toLowerCase();
                    for (const cand of csFiles) {
                        if (cand === from) continue;
                        const candDirLower = (path.posix.dirname(cand) === '.' ? '' : path.posix.dirname(cand)).toLowerCase();
                        if (candDirLower === nsSlashLower || candDirLower.endsWith(`/${nsSlashLower}`)) {
                            matchedTargets.push(cand);
                        }
                    }
                }
                for (const target of matchedTargets.slice(0, 6)) addEdge(from, target);
            }
            if (meta.namespaces.length > 0) {
                const bodyIdents = meta.tsData
                    ? new Set(meta.tsData.identifiers || [])
                    : new Set(
                          meta.cleaned
                              .replace(
                                  /(?<=^|[;{\n])\s*(?:global\s+)?using\s+(?:static\s+)?(?!var\b)(?!\s*\()(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?(?:global\s*::\s*)?[A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*\s*;/gm,
                                  ' '
                              )
                              .match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []
                      );
                for (const ns of meta.namespaces) {
                    let sameNsAdded = 0;
                    for (const peer of csNamespaceToMeta.get(ns) || []) {
                        if (sameNsAdded >= 6) break;
                        if (peer.filePath !== from && peer.typeNames.some((tn) => bodyIdents.has(tn))) {
                            addEdge(from, peer.filePath);
                            sameNsAdded += 1;
                        }
                    }
                }
            }
            continue;
        }

        if (ext === '.rb') {
            const fromDir = path.posix.dirname(from) === '.' ? '' : path.posix.dirname(from);
            const reqRelSpecs = [];
            const reqSpecs = [];
            if (tsData) {
                for (const imp of tsData.imports || []) {
                    if (imp.kind === 'require_relative' && imp.specifier) reqRelSpecs.push(imp.specifier.trim());
                    else if (imp.kind === 'require' && imp.specifier) reqSpecs.push(imp.specifier.trim());
                }
            } else {
                const rbParsed = extractRubyFallbackRequires(entry.content);
                reqRelSpecs.push(...rbParsed.reqRelSpecs);
                reqSpecs.push(...rbParsed.reqSpecs);
            }
            for (const rawSpec of reqRelSpecs) {
                if (!rawSpec) continue;
                const joined = path.posix.normalize(path.posix.join(fromDir || '.', rawSpec));
                if (joined.startsWith('..')) continue;
                for (const cand of [joined, `${joined}.rb`]) {
                    if (cand !== from && repoFileSet.has(cand)) {
                        addEdge(from, cand);
                        break;
                    }
                }
            }
            for (const rawSpec of reqSpecs) {
                if (!rawSpec) continue;
                const candidates = [];
                if (rawSpec.startsWith('./') || rawSpec.startsWith('../')) {
                    const relJoined = path.posix.normalize(path.posix.join(fromDir || '.', rawSpec));
                    if (!relJoined.startsWith('..')) candidates.push(relJoined, `${relJoined}.rb`);
                }
                const cleanSpec = rawSpec.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
                if (cleanSpec && !cleanSpec.startsWith('..')) {
                    const prefixes = ['lib/', 'app/', '', ...(fromDir ? [`${fromDir}/`] : [])];
                    for (const prefix of prefixes) {
                        candidates.push(`${prefix}${cleanSpec}`, `${prefix}${cleanSpec}.rb`);
                    }
                }
                for (const cand of candidates) {
                    if (cand !== from && repoFileSet.has(cand)) {
                        addEdge(from, cand);
                        break;
                    }
                }
            }
            continue;
        }

        if (ext === '.php') {
            for (const dep of extractPhpDependencies(entry.content, from, tsData)) {
                const target = resolvePhpDependencyTarget(from, dep.specifier, repoFileSet);
                if (target) addEdge(from, target);
            }
        }
    }

    return edges;
}
