/**
 * @module json-parse
 * Parse JSON from AI/LLM responses. Handles markdown code fences,
 * partial JSON, and common AI response quirks.
 */

function startsWithCaseInsensitive(source, start, tag) {
    return source.slice(start, start + tag.length).toLowerCase() === tag;
}

function findJsonStringEnd(source, start) {
    if (source[start] !== '"') {
        return -1;
    }
    let escaped = false;
    for (let i = start + 1; i < source.length; i++) {
        const ch = source[i];
        if (ch === '\n' || ch === '\r') {
            return -1;
        }
        if (escaped) {
            escaped = false;
        } else if (ch === '\\') {
            escaped = true;
        } else if (ch === '"') {
            return i + 1;
        }
    }
    return -1;
}

function isJsonStringStart(source, idx) {
    let prev = idx - 1;
    while (prev >= 0 && (source[prev] === ' ' || source[prev] === '\t')) {
        prev--;
    }
    if (prev < 0) {
        return true;
    }
    const prevCh = source[prev];
    return prevCh === ':' || prevCh === ',' || prevCh === '[' || prevCh === '{' || prevCh === '\n' || prevCh === '\r';
}

function findClosingThinkTag(source, fromIdx) {
    let quotedCloseFallback = -1;
    for (let i = fromIdx; i <= source.length - 8; i++) {
        const ch = source[i];
        if (ch === '{' || ch === '[') {
            const jsonEnd = findBalancedJsonEnd(source, i);
            if (jsonEnd !== -1) {
                i = jsonEnd - 1;
                continue;
            }
        }
        if (ch === '"' && startsWithCaseInsensitive(source, i + 1, '</think>"')) {
            if (quotedCloseFallback === -1) {
                quotedCloseFallback = i + 1;
            }
            i += 9;
            continue;
        }
        if (ch === '<' && source[i + 1] === '/' && startsWithCaseInsensitive(source, i, '</think>')) {
            return i;
        }
    }
    return quotedCloseFallback;
}

function stripTrailingExternalThink(source) {
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === '{' || ch === '[') {
            const jsonEnd = findBalancedJsonEnd(source, i);
            if (jsonEnd !== -1) {
                i = jsonEnd - 1;
                continue;
            }
        }
        if (ch === '<' && startsWithCaseInsensitive(source, i, '<think>')) {
            const closeIdx = findClosingThinkTag(source, i + 7);
            if (closeIdx !== -1) {
                if (closeIdx + 8 === source.length) {
                    return source.slice(0, i).trim();
                }
                i = closeIdx + 7;
            }
        }
    }
    return source;
}

function stripExternalCodeFences(source) {
    let out = '';
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === '{' || ch === '[') {
            const jsonEnd = findBalancedJsonEnd(source, i);
            if (jsonEnd !== -1) {
                out += source.slice(i, jsonEnd);
                i = jsonEnd - 1;
                continue;
            }
        }
        if (ch === '"' && isJsonStringStart(out, out.length)) {
            const strEnd = findJsonStringEnd(source, i);
            if (strEnd !== -1) {
                out += source.slice(i, strEnd);
                i = strEnd - 1;
                continue;
            }
        }
        if (ch === '`' && source.startsWith('```', i)) {
            const fenceMatch = source.slice(i).match(/^```(?:json|javascript|js)?\r?\n?/i);
            if (fenceMatch) {
                i += fenceMatch[0].length - 1;
                continue;
            }
        }
        out += ch;
    }
    return out;
}

/**
 * Peel only outer `<think>...</think>` blocks and outer markdown code fences
 * without mutating tags or backticks embedded inside JSON string literals.
 *
 * @param {string} source - Raw response text
 * @returns {string} Unwrapped text
 */
function stripOuterWrappers(source) {
    let out = source.trim();
    let changed = true;
    while (changed) {
        changed = false;
        if (startsWithCaseInsensitive(out, 0, '<think>')) {
            const closeIdx = findClosingThinkTag(out, 7);
            if (closeIdx !== -1) {
                out = out.slice(closeIdx + 8).trim();
                changed = true;
                continue;
            }
        }
        const nextThinkEnd = stripTrailingExternalThink(out);
        if (nextThinkEnd !== out) {
            out = nextThinkEnd;
            changed = true;
            continue;
        }
        const fenceMatch = out.match(/^```(?:json|javascript|js)?[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/i);
        if (fenceMatch) {
            out = fenceMatch[1].trim();
            changed = true;
        }
    }
    return out;
}

function findBalancedJsonEnd(source, start) {
    const opener = source[start];
    if (opener !== '{' && opener !== '[') {
        return -1;
    }

    const stack = [opener === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;

    for (let i = start + 1; i < source.length; i++) {
        const ch = source[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            stack.push('}');
        } else if (ch === '[') {
            stack.push(']');
        } else if (ch === '}' || ch === ']') {
            if (stack[stack.length - 1] !== ch) {
                return -1;
            }
            stack.pop();
            if (stack.length === 0) {
                const candidate = source.slice(start, i + 1);
                try {
                    JSON.parse(candidate);
                    return i + 1;
                } catch {
                    return -1;
                }
            }
        }
    }

    return -1;
}

function stripExternalThinkBlocks(source) {
    let out = '';
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === '{' || ch === '[') {
            const jsonEnd = findBalancedJsonEnd(source, i);
            if (jsonEnd !== -1) {
                out += source.slice(i, jsonEnd);
                i = jsonEnd - 1;
                continue;
            }
        }
        if (ch === '<' && startsWithCaseInsensitive(source, i, '<think>')) {
            const closeIdx = findClosingThinkTag(source, i + 7);
            if (closeIdx !== -1) {
                i = closeIdx + 7;
                continue;
            }
        }
        out += ch;
    }
    return out;
}

/**
 * Extract the first balanced JSON object or array from mixed text,
 * respecting string quotes and backslash escapes.
 *
 * @param {string} source - Text to scan
 * @param {object} [options] - Scan options
 * @param {boolean} [options.skipThinkBlocks=false] - Skip closed `<think>...</think>` blocks encountered outside JSON
 * @returns {object|array|undefined} First valid parsed JSON object/array, or undefined if none found
 */
function extractFirstBalancedJson(source, options = {}) {
    const skipThinkBlocks = Boolean(options.skipThinkBlocks);

    for (let start = 0; start < source.length; start++) {
        if (skipThinkBlocks && source[start] === '<' && startsWithCaseInsensitive(source, start, '<think>')) {
            const closeIdx = findClosingThinkTag(source, start + 7);
            if (closeIdx !== -1) {
                start = closeIdx + 7;
                continue;
            }
        }

        const opener = source[start];
        if (opener !== '{' && opener !== '[') {
            continue;
        }

        const jsonEnd = findBalancedJsonEnd(source, start);
        if (jsonEnd !== -1) {
            return JSON.parse(source.slice(start, jsonEnd));
        }
    }

    return undefined;
}

/**
 * Parse JSON from an AI response string.
 * Strips markdown code fences, finds JSON objects/arrays, and parses them.
 *
 * @param {string} text - Raw AI response text
 * @param {object} [options] - Parsing options
 * @param {boolean} [options.allowPartial=false] - If true, try to extract first JSON object even from mixed text
 * @returns {object|array} Parsed JSON
 * @throws {Error} If no valid JSON can be extracted
 */
export function parseAIJson(text, options = {}) {
    if (!text || typeof text !== 'string') {
        throw new Error('parseAIJson: input must be a non-empty string');
    }

    // Strategy 0: Direct parse before stripping so valid JSON containing <think> or code fences is preserved verbatim
    const trimmed = text.trim();
    try {
        return JSON.parse(trimmed);
    } catch {
        // Continue to next strategy
    }

    // Strategy 1: Unwrap only outer <think> blocks and outer markdown fences so tags inside JSON strings stay verbatim
    const unwrapped = stripOuterWrappers(text);
    try {
        return JSON.parse(unwrapped);
    } catch {
        // Continue to next strategy
    }

    const unwrappedNoThink = stripExternalThinkBlocks(unwrapped);

    if (options.allowPartial) {
        const unwrappedBalanced = extractFirstBalancedJson(unwrappedNoThink, { skipThinkBlocks: true });
        if (unwrappedBalanced !== undefined) {
            return unwrappedBalanced;
        }
    }

    const unwrappedMatch = unwrappedNoThink.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (unwrappedMatch) {
        try {
            return JSON.parse(unwrappedMatch[1]);
        } catch {
            // Continue to next strategy
        }
    }

    // Strategy 2: Strip external <think> blocks and external markdown code fences (outside JSON literals) as fallback
    const stripped = stripExternalCodeFences(stripExternalThinkBlocks(text)).trim();

    try {
        return JSON.parse(stripped);
    } catch {
        // Continue to next strategy
    }

    // Strategy 3: Find the first balanced or matching { ... } or [ ... ] block in stripped text
    if (options.allowPartial) {
        const balanced = extractFirstBalancedJson(stripped);
        if (balanced !== undefined) {
            return balanced;
        }
    }

    const jsonMatch = stripped.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (jsonMatch) {
        try {
            return JSON.parse(jsonMatch[1]);
        } catch {
            // Continue to next strategy
        }
    }

    // Strategy 4: Try to find JSON in the original text (before stripping)
    if (options.allowPartial) {
        const rawBalanced = extractFirstBalancedJson(text);
        if (rawBalanced !== undefined) {
            return rawBalanced;
        }
    }

    const rawMatch = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (rawMatch) {
        try {
            return JSON.parse(rawMatch[1]);
        } catch {
            // Fall through
        }
    }

    // Nothing worked — return raw with error flag
    if (options.allowPartial) {
        return { raw: text, parseError: true };
    }

    throw new Error(`parseAIJson: could not extract valid JSON from response (${text.substring(0, 100)}...)`);
}

/**
 * Safely parse JSON with a fallback value.
 * Never throws — returns fallback on failure.
 *
 * @param {string} text - Raw text to parse
 * @param {*} [fallback=null] - Value to return if parsing fails
 * @returns {*} Parsed JSON or fallback
 */
export function safeParseJson(text, fallback = null) {
    try {
        return parseAIJson(text);
    } catch {
        return fallback;
    }
}
