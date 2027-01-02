/**
 * @module @krusch/toolkit/decide
 * Sovereign System 1 Decision Primitive (Native `/v1/systemone` + Single-Token Logit/Logprob Router).
 *
 * Implements non-autoregressive, zero-CoT classification ("State + Typed Questions -> Probabilities")
 * over local `llama.cpp` `/v1/systemone` decision models (`vllm-d3`, `vllm-d3-flash`, `clef`) or
 * OpenAI-compatible 1-token `top_logprobs` endpoints, with sub-millisecond deterministic fallback
 * for air-gapped CI environments.
 */

import crypto from 'node:crypto';
import { createInferenceTimer } from './inference-budget.js';
import { inferenceCallerSignal, scheduleInference } from './inference-scheduler.js';
import { envOr, selectPreferredNicEndpoint } from './config.js';
import { parseSafeYaml } from './yaml.js';

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class CalibrationError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'CalibrationError';
        this.code = 'CALIBRATION_ERROR';
        Object.assign(this, details);
    }
}

export class LowConfidenceError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'LowConfidenceError';
        this.code = 'LOW_CONFIDENCE';
        Object.assign(this, details);
    }
}

export class EscalationError extends Error {
    constructor(message, details = {}) {
        super(message, details?.cause ? { cause: details.cause } : undefined);
        this.name = 'EscalationError';
        this.code = 'ESCALATION_FAILED';
        Object.assign(this, details);
    }
}

export class EscalationBudgetError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'EscalationBudgetError';
        this.code = 'ESCALATION_BUDGET_EXCEEDED';
        Object.assign(this, details);
    }
}

export class DecisionGraphError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'DecisionGraphError';
        this.code = 'DECISION_GRAPH_ERROR';
        Object.assign(this, details);
    }
}

function normalizeSystemOneUrl(rawUrl) {
    const selected = selectPreferredNicEndpoint(rawUrl) || 'http://127.0.0.1:18080';
    const base = selected.replace(/\/+$/, '').replace(/\/v1\/chat\/completions$/, '') || 'http://127.0.0.1:18080';
    return base.endsWith('/v1/systemone') ? base : `${base}/v1/systemone`;
}

function shouldUseSystemOne({ provider, endpoint, model } = {}) {
    return (
        String(provider || '').toLowerCase() === 'systemone' ||
        String(endpoint || '').trim().replace(/\/+$/, '').endsWith('/v1/systemone') ||
        /^vllm-d3\b/i.test(String(model || '').trim())
    );
}

function fromSafeEntries(entries) {
    const out = {};
    for (const [k, v] of entries) {
        Object.defineProperty(out, k, {
            value: v,
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return out;
}

function cloneSafeMap(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    return fromSafeEntries(Object.keys(obj).map((k) => [k, obj[k]]));
}

const INTERNAL_PRECISION_META = new WeakMap();

function preservePrecisionMeta(src, dst) {
    if (src && dst && typeof src === 'object' && typeof dst === 'object' && INTERNAL_PRECISION_META.has(src)) {
        INTERNAL_PRECISION_META.set(dst, INTERNAL_PRECISION_META.get(src));
    }
    return dst;
}

function cloneDecisionResult(res, { stripPrecisionMeta = false } = {}) {
    if (!res || typeof res !== 'object') return res;
    const out = {
        ...res,
        ...(res.probabilities && typeof res.probabilities === 'object' && !Array.isArray(res.probabilities)
            ? { probabilities: cloneSafeMap(res.probabilities) }
            : {}),
        ...(res.legend && typeof res.legend === 'object' && !Array.isArray(res.legend)
            ? { legend: cloneSafeMap(res.legend) }
            : {}),
        ...(Array.isArray(res.escalations)
            ? { escalations: res.escalations.map((e) => (e && typeof e === 'object' ? { ...e } : e)) }
            : {})
    };
    if (!stripPrecisionMeta) {
        preservePrecisionMeta(res, out);
    }
    return out;
}

function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

const MAX_NORMALIZE_DEPTH = 128;

function normalizeByValue(value, seen = new WeakSet(), depth = 0, meta = null, propKey = '', skipSelfToJson = false) {
    if (depth > MAX_NORMALIZE_DEPTH) {
        throw new RangeError(`Maximum state normalization depth (${MAX_NORMALIZE_DEPTH}) exceeded`);
    }
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'number') {
        if (!Number.isFinite(value)) return null;
        return Object.is(value, -0) ? 0 : value;
    }
    if (t === 'bigint') {
        return value.toString();
    }
    if (t === 'string' || t === 'boolean') {
        return value;
    }
    if (t === 'symbol') {
        return String(value);
    }
    if (t === 'function') {
        return `[Function: ${value.name || 'anonymous'}]`;
    }
    if (value instanceof Date && (!Object.hasOwn(value, 'toJSON') || skipSelfToJson)) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (value instanceof RegExp && (!Object.hasOwn(value, 'toJSON') || skipSelfToJson)) {
        return value.toString();
    }
    if (value instanceof URL && (!Object.hasOwn(value, 'toJSON') || skipSelfToJson)) {
        return value.href;
    }
    if (value instanceof Error && (!Object.hasOwn(value, 'toJSON') || skipSelfToJson)) {
        if (seen.has(value)) {
            if (meta) meta.hasCycle = true;
            return '[Circular]';
        }
        seen.add(value);
        try {
            const errOut = fromSafeEntries([
                ['message', String(value.message ?? '')],
                ['name', String(value.name ?? 'Error')]
            ]);
            if (value.code !== undefined) {
                Object.defineProperty(errOut, 'code', {
                    value: normalizeByValue(value.code, seen, depth + 1, meta, 'code', false),
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
            return errOut;
        } finally {
            seen.delete(value);
        }
    }
    if (value instanceof ArrayBuffer) {
        return fromSafeEntries([
            ['$type', 'ArrayBuffer'],
            ['base64', Buffer.from(value).toString('base64')]
        ]);
    }
    if (ArrayBuffer.isView(value)) {
        if (value instanceof Uint8Array || value instanceof DataView || typeof value[Symbol.iterator] !== 'function') {
            return fromSafeEntries([
                ['$type', value.constructor?.name || 'ArrayBufferView'],
                ['base64', Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')]
            ]);
        }
        return fromSafeEntries([
            ['$type', value.constructor?.name || 'TypedArray'],
            ['values', Array.from(value, (v, idx) => normalizeByValue(v, seen, depth + 1, meta, String(idx), false))]
        ]);
    }
    if (value instanceof Map) {
        if (seen.has(value)) {
            if (meta) meta.hasCycle = true;
            return '[Circular]';
        }
        seen.add(value);
        try {
            const entries = [];
            for (const [k, v] of value.entries()) {
                entries.push([
                    normalizeByValue(k, seen, depth + 1, meta, '0', false),
                    normalizeByValue(v, seen, depth + 1, meta, '1', false)
                ]);
            }
            return fromSafeEntries([
                ['$type', 'Map'],
                ['entries', entries]
            ]);
        } finally {
            seen.delete(value);
        }
    }
    if (value instanceof Set) {
        if (seen.has(value)) {
            if (meta) meta.hasCycle = true;
            return '[Circular]';
        }
        seen.add(value);
        try {
            const values = [];
            let idx = 0;
            for (const v of value.values()) {
                values.push(normalizeByValue(v, seen, depth + 1, meta, String(idx++), false));
            }
            return fromSafeEntries([
                ['$type', 'Set'],
                ['values', values]
            ]);
        } finally {
            seen.delete(value);
        }
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) {
            if (meta) meta.hasCycle = true;
            return '[Circular]';
        }
        seen.add(value);
        try {
            return value.map((item, idx) => normalizeByValue(item, seen, depth + 1, meta, String(idx), false));
        } finally {
            seen.delete(value);
        }
    }
    if (t === 'object') {
        if (seen.has(value)) {
            if (meta) meta.hasCycle = true;
            return '[Circular]';
        }
        seen.add(value);
        try {
            if (!skipSelfToJson && typeof value.toJSON === 'function') {
                const jsonVal = Reflect.apply(value.toJSON, value, [propKey]);
                if (jsonVal !== value) {
                    return normalizeByValue(jsonVal, seen, depth + 1, meta, propKey, true);
                }
            }
            const entries = [];
            for (const key of Object.keys(value).sort()) {
                const propVal = value[key];
                if (propVal !== undefined) {
                    const normVal = normalizeByValue(propVal, seen, depth + 1, meta, key, false);
                    if (normVal !== undefined) {
                        entries.push([key, normVal]);
                    }
                }
            }
            return fromSafeEntries(entries);
        } finally {
            seen.delete(value);
        }
    }
    return value;
}

function safeCanonicalJson(value, meta = null) {
    const normalized = normalizeByValue(value, new WeakSet(), 0, meta, '', false);
    const json = JSON.stringify(normalized);
    return json === undefined ? 'null' : json;
}

/**
 * Format a System 1 state payload in `live-last` layout so static context and instructions stay
 * byte-identical at the start of the prompt (maximizing `llama.cpp` KV-cache prefix reuse) while
 * per-request dynamic input appears strictly last.
 *
 * @param {object} params
 * @param {unknown} [params.context] - Static context object or string shared across requests
 * @param {unknown} params.input - Dynamic per-request payload placed at the end
 * @param {string|null} [params.inputKey=null] - Optional field key wrapping `input` as JSON
 * @param {string} [params.instructions] - Optional static prefix instructions
 * @returns {string}
 */
export function formatLiveLastState({ context, input, inputKey = null, instructions } = {}) {
    if (input === undefined) {
        throw new TypeError('formatLiveLastState() requires an input value');
    }
    if (inputKey !== null && (typeof inputKey !== 'string' || !inputKey.trim())) {
        throw new TypeError('formatLiveLastState() inputKey must be null or a non-empty string');
    }
    const sections = [];
    if (typeof instructions === 'string' && instructions.trim()) {
        sections.push(`Instructions:\n${instructions.trim()}`);
    }
    if (context !== undefined && context !== null) {
        const serializedContext = typeof context === 'string'
            ? context
            : safeCanonicalJson(context);
        sections.push(`Context:\n${serializedContext}`);
    }
    const trimmedKey = inputKey ? inputKey.trim() : null;
    const latestPayload = trimmedKey
        ? JSON.stringify(fromSafeEntries([[trimmedKey, normalizeByValue(input, new WeakSet(), 0, null, trimmedKey, false)]])) ?? 'null'
        : (typeof input === 'string' ? input : safeCanonicalJson(input));
    sections.push(`Latest:\n${latestPayload}`);
    return sections.join('\n\n');
}

function isCanonicalArrayIndexKey(key) {
    if (!/^(0|[1-9]\d*)$/.test(key)) return false;
    const n = Number(key);
    return Number.isInteger(n) && n >= 0 && n < 4294967295;
}

function needsOrderPreservingWireKeys(keys) {
    return keys.some((k) => isCanonicalArrayIndexKey(k) || RESERVED_KEYS.has(k));
}

function assertUniqueChoiceKeys(keys, label = 'choices', ErrorClass = RangeError) {
    const seen = new Set();
    for (const k of keys) {
        if (seen.has(k)) {
            throw new ErrorClass(`Duplicate option "${k}" in ${label}`);
        }
        seen.add(k);
    }
}

function buildOrderPreservingWirePairs(keys, map) {
    let prefix = 'opt_';
    let counter = 0;
    while (keys.some((k) => k.startsWith(prefix))) {
        counter++;
        prefix = `opt${counter}_`;
    }
    return keys.map((origKey, idx) => {
        const rawDesc = Object.hasOwn(map, origKey) ? map[origKey] : null;
        const desc = rawDesc === null || rawDesc === undefined || String(rawDesc).trim() === ''
            ? origKey
            : `${origKey}: ${rawDesc}`;
        return { origKey, wireKey: `${prefix}${idx}`, desc };
    });
}

function getChoiceKeysAndCriteria(criteria) {
    if (Array.isArray(criteria)) {
        const keys = criteria.map(String);
        assertUniqueChoiceKeys(keys, 'choice criteria');
        const map = fromSafeEntries(keys.map((k) => [k, null]));
        return { keys, map, isArray: true };
    }
    if (isPlainRecord(criteria)) {
        const keys = Object.keys(criteria);
        return { keys, map: criteria, isArray: false };
    }
    return { keys: [], map: {}, isArray: false };
}

/**
 * Return a System One question with its option order reversed to cancel option-A position bias.
 * When a choice object contains canonical integer-index keys (which ECMA-262 always enumerates
 * ascending), emits order-preserving wire keys along with `wireKeyMap` mapping back to originals.
 *
 * @param {object} question - `{ type: 'choice'|'score'|'noul', instructions?, criteria? }`
 * @returns {object}
 */
export function reverseSystemOneQuestion(question) {
    if (!isPlainRecord(question) || typeof question.type !== 'string') {
        throw new TypeError('reverseSystemOneQuestion() requires a valid question object with a type');
    }
    if (question.type === 'choice') {
        const { keys, map, isArray } = getChoiceKeysAndCriteria(question.criteria);
        if (keys.length === 0) {
            throw new RangeError('Choice question requires non-empty criteria');
        }
        if (isArray) {
            return { ...question, criteria: [...keys].reverse() };
        }
        if (needsOrderPreservingWireKeys(keys)) {
            const pairs = buildOrderPreservingWirePairs(keys, map);
            const reversedCriteria = fromSafeEntries([...pairs].reverse().map((p) => [p.wireKey, p.desc]));
            const wireKeyMap = fromSafeEntries(pairs.map((p) => [p.wireKey, p.origKey]));
            return { ...question, criteria: reversedCriteria, wireKeyMap };
        }
        const reversedKeys = [...keys].reverse();
        const reversedCriteria = fromSafeEntries(reversedKeys.map((k) => [k, map[k]]));
        return { ...question, criteria: reversedCriteria };
    }
    if (question.type === 'score') {
        if (!Array.isArray(question.criteria) || question.criteria.length < 2) {
            throw new RangeError('Score question requires a criteria array of at least 2 levels');
        }
        return { ...question, criteria: [...question.criteria].reverse() };
    }
    if (question.type === 'noul') {
        const crit = isPlainRecord(question.criteria) ? question.criteria : {};
        const falseDesc = typeof crit.false === 'string' && crit.false.trim() ? crit.false : 'No / false';
        const trueDesc = typeof crit.true === 'string' && crit.true.trim() ? crit.true : 'Yes / true';
        return {
            type: 'choice',
            ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
            criteria: { true: trueDesc, false: falseDesc }
        };
    }
    throw new RangeError(`Unknown System One question type: ${String(question.type)}`);
}

function averageOrderProbabilitiesDetailed(forwardProbs, reversedProbs, orderedKeys) {
    if (!Array.isArray(orderedKeys) || orderedKeys.length === 0) {
        throw new RangeError('averageOrderProbabilities() requires a non-empty orderedKeys array');
    }
    if (!isPlainRecord(forwardProbs) || !isPlainRecord(reversedProbs)) {
        throw new TypeError('averageOrderProbabilities() requires forward and reversed probability objects');
    }
    const keys = orderedKeys.map(String);
    assertUniqueChoiceKeys(keys, 'orderedKeys');

    const fwdRaw = [];
    const revRaw = [];
    let sumF = 0;
    let sumR = 0;
    for (const key of keys) {
        const f = Object.hasOwn(forwardProbs, key) ? forwardProbs[key] : 0;
        const r = Object.hasOwn(reversedProbs, key) ? reversedProbs[key] : 0;
        if (typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 1) {
            throw new RangeError(`Invalid forward probability for option "${key}" (must be finite in [0, 1])`);
        }
        if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) {
            throw new RangeError(`Invalid reversed probability for option "${key}" (must be finite in [0, 1])`);
        }
        fwdRaw.push(f);
        revRaw.push(r);
        sumF += f;
        sumR += r;
    }
    if (sumF <= 0) {
        throw new RangeError('Forward probability distribution must have strictly positive mass');
    }
    if (sumR <= 0) {
        throw new RangeError('Reversed probability distribution must have strictly positive mass');
    }

    const rawAvg = [];
    let orderDelta = 0;
    let bestIdx = 0;
    let bestProb = -1;
    const probEntries = [];

    for (let i = 0; i < keys.length; i++) {
        const nf = fwdRaw[i] / sumF;
        const nr = revRaw[i] / sumR;
        const p = (nf + nr) / 2;
        rawAvg.push(p);
        const diff = Math.abs(nf - nr);
        if (diff > orderDelta) orderDelta = diff;
        if (p > bestProb) {
            bestProb = p;
            bestIdx = i;
        }
        probEntries.push([keys[i], Number(p.toFixed(4))]);
    }

    const sortedRaw = [...rawAvg].sort((a, b) => b - a);
    const margin = Number(Math.max(0, (sortedRaw[0] ?? 0) - (sortedRaw[1] ?? 0)).toFixed(4));
    const normalizedConfidence = keys.length === 1
        ? 1
        : Math.max(0, Math.min(1, (bestProb - 1 / keys.length) / (1 - 1 / keys.length)));

    return {
        choice: keys[bestIdx],
        confidence: Number(bestProb.toFixed(4)),
        normalizedConfidence: Number(normalizedConfidence.toFixed(4)),
        probabilities: fromSafeEntries(probEntries),
        margin,
        orderDelta: Number(Math.min(1, orderDelta).toFixed(4)),
        rawAvg,
        rawBestProb: bestProb
    };
}

/**
 * Average forward-order and reversed-order probability distributions over `orderedKeys`
 * to eliminate position bias, returning normalized probabilities, argmax choice, confidence,
 * margin, and `orderDelta` (maximum absolute per-option shift between orders in `[0, 1]`).
 *
 * @param {Record<string, number>} forwardProbs
 * @param {Record<string, number>} reversedProbs
 * @param {string[]} orderedKeys
 */
export function averageOrderProbabilities(forwardProbs, reversedProbs, orderedKeys) {
    const { rawAvg: _r, rawBestProb: _b, ...publicResult } = averageOrderProbabilitiesDetailed(
        forwardProbs,
        reversedProbs,
        orderedKeys
    );
    return publicResult;
}

function buildTwoOrderWireQuestions(questions) {
    const entries = Object.entries(questions);
    const wireQuestions = {};
    const plan = [];

    for (let idx = 0; idx < entries.length; idx++) {
        const [origKey, q] = entries[idx];
        if (!isPlainRecord(q) || typeof q.type !== 'string') {
            throw new TypeError(`Question "${origKey}" must be an object with a valid type`);
        }
        const fwdKey = `__s1_o2_f_${idx}`;
        const revKey = `__s1_o2_r_${idx}`;

        if (q.type === 'choice') {
            const { keys, map } = getChoiceKeysAndCriteria(q.criteria);
            if (keys.length === 0) {
                throw new RangeError(`Choice question "${origKey}" requires non-empty criteria`);
            }
            if (keys.length === 1) {
                wireQuestions[fwdKey] = {
                    ...q,
                    criteria: fromSafeEntries([[keys[0], map[keys[0]]]])
                };
                plan.push({ origKey, type: 'choice', keys, fwdKey, revKey: null, wirePairs: null });
            } else if (needsOrderPreservingWireKeys(keys)) {
                const wirePairs = buildOrderPreservingWirePairs(keys, map);
                wireQuestions[fwdKey] = {
                    ...q,
                    criteria: fromSafeEntries(wirePairs.map((p) => [p.wireKey, p.desc]))
                };
                wireQuestions[revKey] = {
                    ...q,
                    criteria: fromSafeEntries([...wirePairs].reverse().map((p) => [p.wireKey, p.desc]))
                };
                plan.push({ origKey, type: 'choice', keys, fwdKey, revKey, wirePairs });
            } else {
                wireQuestions[fwdKey] = {
                    ...q,
                    criteria: fromSafeEntries(keys.map((k) => [k, map[k]]))
                };
                wireQuestions[revKey] = {
                    ...q,
                    criteria: fromSafeEntries([...keys].reverse().map((k) => [k, map[k]]))
                };
                plan.push({ origKey, type: 'choice', keys, fwdKey, revKey, wirePairs: null });
            }
        } else if (q.type === 'score') {
            if (!Array.isArray(q.criteria) || q.criteria.length < 2) {
                throw new RangeError(`Score question "${origKey}" requires a criteria array of at least 2 levels`);
            }
            wireQuestions[fwdKey] = q;
            wireQuestions[revKey] = reverseSystemOneQuestion(q);
            plan.push({ origKey, type: 'score', criteria: q.criteria.map(String), fwdKey, revKey });
        } else if (q.type === 'noul') {
            // Live llama.cpp /v1/systemone ignores true_first on native noul, so emit paired choice orders.
            const crit = isPlainRecord(q.criteria) ? q.criteria : {};
            const falseDesc = typeof crit.false === 'string' && crit.false.trim() ? crit.false : 'No / false';
            const trueDesc = typeof crit.true === 'string' && crit.true.trim() ? crit.true : 'Yes / true';
            wireQuestions[fwdKey] = {
                type: 'choice',
                ...(q.instructions !== undefined ? { instructions: q.instructions } : {}),
                criteria: { false: falseDesc, true: trueDesc }
            };
            wireQuestions[revKey] = reverseSystemOneQuestion(q);
            plan.push({ origKey, type: 'noul', fwdKey, revKey });
        } else {
            throw new RangeError(`Unknown System One question type "${q.type}" for "${origKey}"`);
        }
    }

    return { wireQuestions, plan };
}

function remapWireChoiceProbs(rawProbs, wirePairs) {
    if (!wirePairs) return rawProbs;
    return fromSafeEntries(
        wirePairs.map((p) => [
            p.origKey,
            Object.hasOwn(rawProbs, p.wireKey) ? rawProbs[p.wireKey] : 0
        ])
    );
}

function mergeTwoOrderWireAnswers(plan, rawAnswers) {
    const mergedEntries = [];
    for (const item of plan) {
        const fwd = rawAnswers?.[item.fwdKey];
        if (!isPlainRecord(fwd)) {
            throw new Error(`System One 2-order response missing forward answer for "${item.origKey}"`);
        }
        if (item.type === 'choice') {
            if (!item.revKey) {
                const onlyKey = item.keys[0];
                mergedEntries.push([item.origKey, {
                    type: 'choice',
                    choice: onlyKey,
                    probabilities: fromSafeEntries([[onlyKey, 1]]),
                    confidence: 1,
                    orderDelta: 0,
                    orders: 2
                }]);
                continue;
            }
            const rev = rawAnswers?.[item.revKey];
            if (!isPlainRecord(rev) || !isPlainRecord(fwd.probabilities) || !isPlainRecord(rev.probabilities)) {
                throw new Error(`System One 2-order response missing choice probabilities for "${item.origKey}"`);
            }
            const fwdProbs = remapWireChoiceProbs(fwd.probabilities, item.wirePairs);
            const revProbs = remapWireChoiceProbs(rev.probabilities, item.wirePairs);
            const avg = averageOrderProbabilitiesDetailed(fwdProbs, revProbs, item.keys);
            mergedEntries.push([item.origKey, {
                type: 'choice',
                choice: avg.choice,
                probabilities: avg.probabilities,
                confidence: avg.normalizedConfidence,
                margin: avg.margin,
                orderDelta: avg.orderDelta,
                orders: 2
            }]);
        } else if (item.type === 'score') {
            const rev = rawAnswers?.[item.revKey];
            if (!isPlainRecord(rev) || !isPlainRecord(fwd.probabilities) || !isPlainRecord(rev.probabilities)) {
                throw new Error(`System One 2-order response missing score probabilities for "${item.origKey}"`);
            }
            const len = item.criteria.length;
            const orderedKeys = Array.from({ length: len }, (_, i) => String(i));
            const restoredRev = fromSafeEntries(
                orderedKeys.map((k, i) => {
                    const revIdxKey = String(len - 1 - i);
                    return [k, Object.hasOwn(rev.probabilities, revIdxKey) ? rev.probabilities[revIdxKey] : 0];
                })
            );
            const avg = averageOrderProbabilitiesDetailed(fwd.probabilities, restoredRev, orderedKeys);
            const rawProbs = avg.rawAvg;
            let bestIdx = 0;
            for (let i = 1; i < len; i++) {
                if (rawProbs[i] > rawProbs[bestIdx]) bestIdx = i;
            }
            let expectedScore = 0;
            let distance = 0;
            const midpoint = (len - 1) / 2;
            let baselineSum = 0;
            for (let i = 0; i < len; i++) {
                expectedScore += i * rawProbs[i];
                distance += rawProbs[i] * Math.abs(i - bestIdx);
                baselineSum += Math.abs(i - midpoint);
            }
            expectedScore = Math.max(0, Math.min(len - 1, expectedScore));
            const baseline = baselineSum / len;
            const scoreConfidence = baseline > 0 ? Math.max(0, Math.min(1, 1 - distance / baseline)) : 1;
            const legend = fromSafeEntries(item.criteria.map((desc, i) => [String(i), desc]));
            const scoreObj = {
                type: 'score',
                score: Number(expectedScore.toFixed(6)),
                legend,
                probabilities: avg.probabilities,
                confidence: Number(scoreConfidence.toFixed(4)),
                orderDelta: avg.orderDelta,
                orders: 2
            };
            INTERNAL_PRECISION_META.set(scoreObj, {
                rawProbabilities: fromSafeEntries(orderedKeys.map((k, i) => [k, rawProbs[i]])),
                rawBestIdx: bestIdx
            });
            mergedEntries.push([item.origKey, scoreObj]);
        } else if (item.type === 'noul') {
            const rev = rawAnswers?.[item.revKey];
            if (!isPlainRecord(rev) || !isPlainRecord(fwd.probabilities) || !isPlainRecord(rev.probabilities)) {
                throw new Error(`System One 2-order response missing noul probabilities for "${item.origKey}"`);
            }
            const avg = averageOrderProbabilitiesDetailed(fwd.probabilities, rev.probabilities, ['false', 'true']);
            const rawTrue = avg.rawAvg[1];
            const noulObj = {
                type: 'noul',
                noul: Number(rawTrue.toFixed(4)),
                rawNoul: rawTrue,
                orderDelta: avg.orderDelta,
                orders: 2
            };
            INTERNAL_PRECISION_META.set(noulObj, { rawNoul: rawTrue });
            mergedEntries.push([item.origKey, noulObj]);
        }
    }
    return fromSafeEntries(mergedEntries);
}

/**
 * Fit the lowest confidence threshold (maximizing coverage) whose cumulative precision on a
 * held-out calibration split reaches `targetPrecision`. Exact confidence ties are grouped together
 * so threshold selection is strictly deterministic, and the exact unrounded confidence value is
 * preserved as `threshold` so re-applying it reproduces the reported precision and coverage.
 *
 * @param {Array<{ confidence: number, correct: boolean }>} rows
 * @param {object} [options]
 * @param {number} [options.targetPrecision=0.95]
 * @param {number} [options.minCoverage=0]
 * @param {string|null} [options.formatId=null]
 */
export function fitCalibrationThreshold(rows, { targetPrecision = 0.95, minCoverage = 0, formatId = null } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) {
        throw new CalibrationError('fitCalibrationThreshold() requires a non-empty array of calibration rows');
    }
    if (typeof targetPrecision !== 'number' || !Number.isFinite(targetPrecision) || targetPrecision <= 0 || targetPrecision > 1) {
        throw new CalibrationError('targetPrecision must be a finite number in (0, 1]');
    }
    if (typeof minCoverage !== 'number' || !Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) {
        throw new CalibrationError('minCoverage must be a finite number in [0, 1]');
    }

    const normalized = rows.map((row, idx) => {
        if (!isPlainRecord(row)) {
            throw new CalibrationError(`Calibration row ${idx} must be an object with { confidence, correct }`);
        }
        const { confidence, correct } = row;
        if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
            throw new CalibrationError(`Calibration row ${idx} has invalid confidence (must be finite in [0, 1])`);
        }
        if (typeof correct !== 'boolean') {
            throw new CalibrationError(`Calibration row ${idx} must have a boolean "correct" field`);
        }
        return { confidence: Object.is(confidence, -0) ? 0 : confidence, correct };
    });

    normalized.sort((a, b) => b.confidence - a.confidence);
    let best = null;
    let bestPrecision = 0;
    let right = 0;

    for (let i = 0; i < normalized.length; i++) {
        if (normalized[i].correct) right++;
        if (i + 1 < normalized.length && normalized[i + 1].confidence === normalized[i].confidence) {
            continue;
        }
        const count = i + 1;
        const precision = right / count;
        const coverage = count / normalized.length;
        if (precision > bestPrecision) bestPrecision = precision;
        if (precision >= targetPrecision && coverage >= minCoverage) {
            best = {
                threshold: normalized[i].confidence,
                precision: Number(precision.toFixed(6)),
                coverage: Number(coverage.toFixed(6))
            };
        }
    }

    if (!best) {
        throw new CalibrationError(
            `No threshold reaches targetPrecision=${targetPrecision} (minCoverage=${minCoverage}); best observed precision is ${bestPrecision.toFixed(4)}`,
            { targetPrecision, minCoverage, bestPrecision: Number(bestPrecision.toFixed(6)), rows: normalized.length }
        );
    }

    return {
        ok: true,
        ...best,
        rows: normalized.length,
        targetPrecision,
        ...(formatId ? { formatId: String(formatId) } : {})
    };
}

/**
 * Resolve a calibration threshold profile for a specific model/quantization format.
 * Fails closed when `byFormat` is provided without an entry for the active `formatId`/`model`
 * or when a nested entry's own `formatId` disagrees with the active format.
 *
 * @param {number|object|null|undefined} calibration
 * @param {object} [options]
 * @param {string|null} [options.formatId=null]
 * @param {string|null} [options.model=null]
 * @param {boolean} [options.allowFallback=false]
 */
export function resolveCalibrationProfile(calibration, { formatId = null, model = null, allowFallback = false } = {}) {
    if (calibration === undefined || calibration === null) return null;

    if (typeof calibration === 'number') {
        if (!Number.isFinite(calibration) || calibration < 0 || calibration > 1) {
            throw new CalibrationError('Calibration threshold must be a finite number in [0, 1]');
        }
        return { threshold: Object.is(calibration, -0) ? 0 : calibration, formatId: null };
    }

    if (!isPlainRecord(calibration)) {
        throw new CalibrationError('Calibration profile must be a threshold number or plain object');
    }

    const activeFormat = formatId || model || null;

    if (isPlainRecord(calibration.byFormat)) {
        if (!activeFormat) {
            if (allowFallback && typeof calibration.threshold === 'number') {
                const fallback = resolveCalibrationProfile(calibration.threshold);
                return { ...fallback, formatId: null, usedFallback: true };
            }
            throw new CalibrationError(
                'Calibration profile uses byFormat and requires an explicit formatId or model',
                { availableFormats: Object.keys(calibration.byFormat) }
            );
        }
        if (Object.hasOwn(calibration.byFormat, activeFormat)) {
            const entry = calibration.byFormat[activeFormat];
            if (entry === undefined || entry === null) {
                throw new CalibrationError(`Calibration profile for format "${activeFormat}" is empty`, { formatId: activeFormat });
            }
            const resolved = resolveCalibrationProfile(entry, { formatId: activeFormat, allowFallback: false });
            if (!resolved) {
                throw new CalibrationError(`Calibration profile for format "${activeFormat}" is empty`, { formatId: activeFormat });
            }
            return { ...resolved, formatId: activeFormat };
        }
        if (allowFallback && typeof calibration.threshold === 'number') {
            const fallback = resolveCalibrationProfile(calibration.threshold);
            return { ...fallback, formatId: null, usedFallback: true };
        }
        throw new CalibrationError(
            `No calibration threshold fitted for format "${activeFormat}" (available: ${Object.keys(calibration.byFormat).join(', ') || 'none'})`,
            { formatId: activeFormat, availableFormats: Object.keys(calibration.byFormat) }
        );
    }

    if (typeof calibration.threshold !== 'number' || !Number.isFinite(calibration.threshold) || calibration.threshold < 0 || calibration.threshold > 1) {
        throw new CalibrationError('Calibration profile requires a finite numeric threshold in [0, 1]');
    }
    const isFormatMismatch = Boolean(calibration.formatId && activeFormat && calibration.formatId !== activeFormat);
    if (isFormatMismatch && !allowFallback) {
        throw new CalibrationError(
            `Calibration threshold was fitted for "${calibration.formatId}", refusing reuse on "${activeFormat}"`,
            { expectedFormatId: calibration.formatId, actualFormatId: activeFormat }
        );
    }
    return {
        threshold: Object.is(calibration.threshold, -0) ? 0 : calibration.threshold,
        formatId: calibration.formatId || null,
        ...(isFormatMismatch && allowFallback ? { usedFallback: true } : {}),
        ...(typeof calibration.targetPrecision === 'number' ? { targetPrecision: calibration.targetPrecision } : {})
    };
}

/**
 * Evaluate a decision against a calibration threshold and optional `abstainLabels`,
 * returning a non-mutated decision annotated with `abstained`, `threshold`, and `abstainReason`.
 * Clears any stale calibration-owned metadata from prior calibration passes.
 *
 * @param {object} decision
 * @param {number|object|null|undefined} calibration
 * @param {object} [options]
 */
export function applyCalibration(decision, calibration, { abstainLabels = [], formatId = null, model = null, allowFallback = false } = {}) {
    if (!isPlainRecord(decision)) {
        throw new TypeError('applyCalibration() requires a decision object');
    }
    const profile = resolveCalibrationProfile(calibration, { formatId, model, allowFallback });
    const abstainSet = Array.isArray(abstainLabels) ? new Set(abstainLabels.map(String)) : new Set();

    let abstained = false;
    let abstainReason = null;

    if (typeof decision.choice === 'string' && abstainSet.has(decision.choice)) {
        abstained = true;
        abstainReason = 'abstain_label';
    } else if (profile !== null) {
        const conf = typeof decision.confidence === 'number' && Number.isFinite(decision.confidence)
            ? decision.confidence
            : 0;
        if (conf < profile.threshold) {
            abstained = true;
            abstainReason = `confidence ${conf.toFixed(4)} < threshold ${profile.threshold}`;
        }
    }

    const base = cloneDecisionResult(decision);
    delete base.abstained;
    delete base.abstainReason;
    delete base.threshold;
    delete base.calibrationFormatId;

    const out = {
        ...base,
        abstained,
        ...(profile !== null ? { threshold: profile.threshold } : {}),
        ...(profile?.formatId ? { calibrationFormatId: profile.formatId } : {}),
        ...(abstainReason ? { abstainReason } : {})
    };
    return preservePrecisionMeta(decision, out);
}

/**
 * Construct a validated escalation step for `escalate(...)`.
 *
 * @param {string} name - Step identifier recorded in `decidedBy` and `escalations`
 * @param {Function} handler - Async or sync handler returning a choice string or decision object
 * @param {object} [options]
 */
export function escalationStep(name, handler, options = {}) {
    if (typeof name !== 'string' || !name.trim()) {
        throw new TypeError('escalationStep() requires a non-empty step name');
    }
    if (typeof handler !== 'function') {
        throw new TypeError(`escalationStep("${name}") requires a function handler`);
    }
    if (options !== undefined && !isPlainRecord(options)) {
        throw new TypeError(`escalationStep("${name}") options must be a plain object`);
    }
    return Object.freeze({
        kind: 'escalation_step',
        name: name.trim(),
        handler,
        ...(options.kind ? { role: String(options.kind) } : {})
    });
}

export function llmEscalationStep(handler, options = {}) {
    return escalationStep(options?.name || 'llm', handler, { ...options, kind: 'llm' });
}

export function humanEscalationStep(handler, options = {}) {
    return escalationStep(options?.name || 'human', handler, { ...options, kind: 'human' });
}

/**
 * Build a fail-closed, pre-validated escalation policy (`onLowConfidence`).
 *
 * @param {Array<object>} steps
 * @param {object} [options]
 * @param {number|null} [options.budgetMs=null]
 * @param {boolean} [options.failOnExhausted=false]
 */
export function escalate(steps, { budgetMs = null, failOnExhausted = false } = {}) {
    const stepList = Array.isArray(steps) ? steps : [steps];
    if (stepList.length === 0) {
        throw new TypeError('escalate() requires at least one escalation step');
    }
    for (let i = 0; i < stepList.length; i++) {
        const step = stepList[i];
        if (!isPlainRecord(step) || step.kind !== 'escalation_step' || typeof step.name !== 'string' || !step.name.trim() || typeof step.handler !== 'function') {
            throw new TypeError(`escalate() step at index ${i} must be created with escalationStep(), llmEscalationStep(), or humanEscalationStep()`);
        }
    }
    if (budgetMs !== null && (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0)) {
        throw new RangeError('escalate() budgetMs must be null or a finite positive number');
    }
    return Object.freeze({
        kind: 'escalate_policy',
        steps: Object.freeze([...stepList]),
        budgetMs,
        failOnExhausted: Boolean(failOnExhausted)
    });
}

function validateLowConfidencePolicy(policy) {
    if (policy === undefined || policy === null || policy === 'return' || policy === 'error') {
        return policy || 'return';
    }
    if (isPlainRecord(policy) && policy.kind === 'escalate_policy' && Array.isArray(policy.steps) && policy.steps.length > 0) {
        return escalate(policy.steps, {
            budgetMs: policy.budgetMs === undefined ? null : policy.budgetMs,
            failOnExhausted: Boolean(policy.failOnExhausted)
        });
    }
    throw new TypeError('onLowConfidence must be "return", "error", or an escalate(...) policy');
}

async function runWithOptionalBudget(fn, remainingBudgetMs, signal) {
    signal?.throwIfAborted();
    if (remainingBudgetMs !== null && remainingBudgetMs <= 0) {
        throw new EscalationBudgetError('Escalation time budget exhausted before starting step', { remainingBudgetMs: 0 });
    }

    const stepController = new AbortController();
    let timerId = null;
    let timedOut = false;
    let onCallerAbort = null;
    const racers = [];

    if (signal) {
        racers.push(new Promise((_, reject) => {
            onCallerAbort = () => {
                const reason = signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
                stepController.abort(reason);
                reject(reason);
            };
            if (signal.aborted) {
                onCallerAbort();
            } else {
                signal.addEventListener('abort', onCallerAbort, { once: true });
            }
        }));
    }

    if (remainingBudgetMs !== null) {
        racers.push(new Promise((_, reject) => {
            timerId = setTimeout(() => {
                timedOut = true;
                const err = new EscalationBudgetError(`Escalation step exceeded remaining budget of ${Math.ceil(remainingBudgetMs)}ms`);
                stepController.abort(err);
                reject(err);
            }, Math.max(1, Math.ceil(remainingBudgetMs)));
        }));
    }

    const stepSignal = signal ? AbortSignal.any([signal, stepController.signal]) : (remainingBudgetMs !== null ? stepController.signal : undefined);

    try {
        const workPromise = Promise.resolve().then(() => fn(stepSignal));
        if (racers.length === 0) {
            return await workPromise;
        }
        return await Promise.race([workPromise, ...racers]);
    } catch (err) {
        if (signal?.aborted) {
            signal.throwIfAborted();
        }
        if (timedOut) {
            throw err instanceof EscalationBudgetError
                ? err
                : new EscalationBudgetError(`Escalation step exceeded remaining budget of ${Math.ceil(remainingBudgetMs)}ms`);
        }
        throw err;
    } finally {
        if (timerId !== null) clearTimeout(timerId);
        if (signal && onCallerAbort) {
            signal.removeEventListener('abort', onCallerAbort);
        }
    }
}

async function applyLowConfidencePolicy({
    decision,
    policy,
    question,
    state,
    choices,
    decidedBy,
    signal
}) {
    const validatedPolicy = validateLowConfidencePolicy(policy);
    const baseDecidedBy = decidedBy || decision.decidedBy || decision.model || decision.mode || 'system1';
    const baseLatencyMs = typeof decision.latencyMs === 'number' && Number.isFinite(decision.latencyMs) ? decision.latencyMs : 0;
    const baseRecord = preservePrecisionMeta(decision, {
        ...cloneDecisionResult(decision),
        decidedBy: baseDecidedBy,
        escalated: false,
        escalations: Array.isArray(decision.escalations) ? decision.escalations.map((e) => ({ ...e })) : []
    });

    if (!baseRecord.abstained) {
        return baseRecord;
    }
    if (validatedPolicy === 'return') {
        return baseRecord;
    }
    if (validatedPolicy === 'error') {
        throw new LowConfidenceError(
            `Decision abstained (${baseRecord.abstainReason || 'low confidence'})`,
            { decision: baseRecord, threshold: baseRecord.threshold ?? null }
        );
    }

    const escalations = [...baseRecord.escalations];
    let current = baseRecord;
    const tStart = performance.now();
    const deadlineMs = validatedPolicy.budgetMs !== null ? tStart + validatedPolicy.budgetMs : null;

    for (const step of validatedPolicy.steps) {
        signal?.throwIfAborted();
        const elapsedBefore = performance.now() - tStart;
        const remainingBeforeClone = deadlineMs !== null
            ? deadlineMs - performance.now()
            : null;
        if (remainingBeforeClone !== null && remainingBeforeClone <= 0) {
            throw new EscalationBudgetError(
                `Escalation budget (${validatedPolicy.budgetMs}ms) exceeded before step "${step.name}"`,
                { budgetMs: validatedPolicy.budgetMs, elapsedMs: Number(elapsedBefore.toFixed(2)), escalations }
            );
        }

        const safeStepState = snapshotStateForEscalation(state);
        signal?.throwIfAborted();
        const elapsedAfterClone = performance.now() - tStart;
        const remainingBudgetMs = deadlineMs !== null
            ? deadlineMs - performance.now()
            : null;
        if (remainingBudgetMs !== null && remainingBudgetMs <= 0) {
            throw new EscalationBudgetError(
                `Escalation budget (${validatedPolicy.budgetMs}ms) exceeded before invoking step "${step.name}"`,
                { budgetMs: validatedPolicy.budgetMs, elapsedMs: Number(elapsedAfterClone.toFixed(2)), stepName: step.name, escalations }
            );
        }

        escalations.push({
            decidedBy: current.decidedBy || baseDecidedBy,
            choice: current.choice,
            confidence: current.confidence,
            reason: current.abstainReason || 'abstained'
        });

        let stepRaw;
        try {
            stepRaw = await runWithOptionalBudget(
                (stepSignal) => {
                    signal?.throwIfAborted();
                    // Re-check absolute deadline on the microtask turn right before invoking handler
                    // so concurrent sibling cloning cannot run an expired handler.
                    const liveRemaining = deadlineMs !== null ? deadlineMs - performance.now() : null;
                    if (liveRemaining !== null && liveRemaining <= 0) {
                        throw new EscalationBudgetError(
                            `Escalation budget (${validatedPolicy.budgetMs}ms) exceeded before invoking step "${step.name}"`,
                            {
                                budgetMs: validatedPolicy.budgetMs,
                                elapsedMs: Number((performance.now() - tStart).toFixed(2)),
                                stepName: step.name,
                                escalations
                            }
                        );
                    }
                    return step.handler({
                        question,
                        state: safeStepState,
                        choices: [...choices],
                        decision: cloneDecisionResult(current),
                        escalations: escalations.map((e) => ({ ...e })),
                        remainingBudgetMs: liveRemaining,
                        signal: stepSignal
                    });
                },
                remainingBudgetMs,
                signal
            );
        } catch (err) {
            if (signal?.aborted) {
                signal.throwIfAborted();
            }
            if (err instanceof EscalationBudgetError) {
                throw new EscalationBudgetError(err.message, {
                    budgetMs: validatedPolicy.budgetMs,
                    elapsedMs: Number((performance.now() - tStart).toFixed(2)),
                    stepName: step.name,
                    escalations
                });
            }
            throw new EscalationError(
                `Escalation step "${step.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
                { stepName: step.name, escalations, cause: err }
            );
        }

        signal?.throwIfAborted();

        // Enforce deadline even when a synchronous handler blocked past budgetMs before timer fired.
        const elapsedAfter = performance.now() - tStart;
        if (validatedPolicy.budgetMs !== null && elapsedAfter > validatedPolicy.budgetMs) {
            throw new EscalationBudgetError(
                `Escalation step "${step.name}" exceeded budget of ${validatedPolicy.budgetMs}ms (took ${elapsedAfter.toFixed(2)}ms)`,
                {
                    budgetMs: validatedPolicy.budgetMs,
                    elapsedMs: Number(elapsedAfter.toFixed(2)),
                    stepName: step.name,
                    escalations
                }
            );
        }

        let normalizedStep;
        if (typeof stepRaw === 'string') {
            if (!choices.includes(stepRaw)) {
                throw new EscalationError(
                    `Escalation step "${step.name}" returned choice "${stepRaw}" outside allowed choices [${choices.join(', ')}]`,
                    { stepName: step.name, returned: stepRaw, allowedChoices: [...choices], escalations }
                );
            }
            const probs = fromSafeEntries(choices.map((c) => [c, c === stepRaw ? 1 : 0]));
            normalizedStep = {
                choice: stepRaw,
                confidence: 1,
                probabilities: probs,
                abstained: false,
                mode: 'escalated',
                decidedBy: step.name
            };
        } else if (isPlainRecord(stepRaw)) {
            const stepAbstained = Boolean(stepRaw.abstained);
            const stepChoice = stepRaw.choice;
            if (typeof stepChoice !== 'string' || !choices.includes(stepChoice)) {
                throw new EscalationError(
                    `Escalation step "${step.name}" returned invalid choice "${String(stepChoice)}" outside allowed choices [${choices.join(', ')}]`,
                    { stepName: step.name, returned: stepRaw, allowedChoices: [...choices], escalations }
                );
            }

            let explicitConf = null;
            if (stepRaw.confidence !== undefined) {
                if (typeof stepRaw.confidence !== 'number' || !Number.isFinite(stepRaw.confidence) || stepRaw.confidence < 0 || stepRaw.confidence > 1) {
                    throw new EscalationError(
                        `Escalation step "${step.name}" returned invalid confidence (must be finite in [0, 1])`,
                        { stepName: step.name, returned: stepRaw, escalations }
                    );
                }
                explicitConf = Number(stepRaw.confidence.toFixed(4));
            }

            let stepProbs;
            if (stepRaw.probabilities !== undefined) {
                if (!isPlainRecord(stepRaw.probabilities)) {
                    throw new EscalationError(
                        `Escalation step "${step.name}" returned invalid probabilities (must be a plain object)`,
                        { stepName: step.name, returned: stepRaw, escalations }
                    );
                }
                const entries = [];
                let rawProbSum = 0;
                let chosenRawProb = 0;
                for (const c of choices) {
                    const val = Object.hasOwn(stepRaw.probabilities, c) ? stepRaw.probabilities[c] : 0;
                    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 1) {
                        throw new EscalationError(
                            `Escalation step "${step.name}" returned invalid probability for "${c}" (must be finite in [0, 1])`,
                            { stepName: step.name, returned: stepRaw, escalations }
                        );
                    }
                    rawProbSum += val;
                    if (c === stepChoice) chosenRawProb = val;
                    entries.push([c, Number(val.toFixed(4))]);
                }
                const PROB_TOLERANCE = 1e-2 + 1e-12;
                if (rawProbSum <= 0 || Math.abs(rawProbSum - 1) > PROB_TOLERANCE) {
                    throw new EscalationError(
                        `Escalation step "${step.name}" returned invalid probability mass (${rawProbSum.toFixed(4)}, expected sum ≈ 1)`,
                        { stepName: step.name, returned: stepRaw, probabilitySum: rawProbSum, escalations }
                    );
                }
                if (explicitConf !== null && Math.abs(stepRaw.confidence - chosenRawProb) > PROB_TOLERANCE) {
                    throw new EscalationError(
                        `Escalation step "${step.name}" returned confidence (${stepRaw.confidence}) inconsistent with probabilities["${stepChoice}"] (${chosenRawProb})`,
                        { stepName: step.name, returned: stepRaw, escalations }
                    );
                }
                stepProbs = fromSafeEntries(entries);
            } else if (explicitConf !== null) {
                const otherCount = Math.max(1, choices.length - 1);
                const rem = choices.length > 1 ? Number(((1 - explicitConf) / otherCount).toFixed(4)) : 0;
                stepProbs = fromSafeEntries(choices.map((c) => [c, c === stepChoice ? explicitConf : rem]));
            } else {
                stepProbs = fromSafeEntries(choices.map((c) => [c, c === stepChoice ? 1 : 0]));
            }

            const stepConf = explicitConf !== null ? explicitConf : stepProbs[stepChoice];
            const cleanBase = cloneDecisionResult(stepRaw, { stripPrecisionMeta: true });
            delete cleanBase.value;
            delete cleanBase.noul;
            delete cleanBase.rawNoul;
            delete cleanBase.score;
            delete cleanBase.margin;
            delete cleanBase.orderDelta;
            delete cleanBase.orders;
            delete cleanBase.abstainReason;
            delete cleanBase.threshold;
            delete cleanBase.calibrationFormatId;
            const customMode = typeof stepRaw.mode === 'string' && stepRaw.mode.trim() && stepRaw.mode !== current.mode
                ? stepRaw.mode
                : 'escalated';
            const customDecidedBy = typeof stepRaw.decidedBy === 'string' && stepRaw.decidedBy.trim() && stepRaw.decidedBy.trim() !== current.decidedBy
                ? stepRaw.decidedBy.trim()
                : step.name;
            normalizedStep = {
                ...cleanBase,
                choice: stepChoice,
                confidence: stepConf,
                probabilities: stepProbs,
                abstained: stepAbstained,
                mode: customMode,
                decidedBy: customDecidedBy
            };
        } else {
            throw new EscalationError(
                `Escalation step "${step.name}" returned unsupported value (expected choice string or decision object)`,
                { stepName: step.name, returned: stepRaw, escalations }
            );
        }

        current = {
            ...normalizedStep,
            latencyMs: Number((baseLatencyMs + (performance.now() - tStart)).toFixed(2)),
            escalated: true,
            escalations: escalations.map((e) => ({ ...e }))
        };

        if (!current.abstained) {
            return current;
        }
    }

    if (validatedPolicy.failOnExhausted) {
        throw new LowConfidenceError(
            `All ${validatedPolicy.steps.length} escalation step(s) abstained`,
            { decision: current, escalations }
        );
    }
    return current;
}

function safeSerializeState(value, fallbackEmpty = {}) {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value ?? fallbackEmpty, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    } catch {
        return String(value ?? '');
    }
}

function toFiniteProb(val, fallback = 0) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.max(0, Math.min(1, val));
}

function extractSafeChoiceResult(ans, allowedChoices) {
    if (
        !ans ||
        typeof ans !== 'object' ||
        typeof ans.choice !== 'string' ||
        !allowedChoices.includes(ans.choice) ||
        !ans.probabilities ||
        typeof ans.probabilities !== 'object' ||
        Array.isArray(ans.probabilities)
    ) {
        return null;
    }
    const hasRawChosenProb =
        Object.hasOwn(ans.probabilities, ans.choice) &&
        typeof ans.probabilities[ans.choice] === 'number' &&
        Number.isFinite(ans.probabilities[ans.choice]);
    const probabilities = fromSafeEntries(
        allowedChoices.map((c) => {
            const raw = Object.hasOwn(ans.probabilities, c) ? ans.probabilities[c] : 0;
            return [c, Number(toFiniteProb(raw, 0).toFixed(4))];
        })
    );
    const chosenProb = hasRawChosenProb
        ? probabilities[ans.choice]
        : toFiniteProb(ans.confidence, 0);
    return {
        choice: ans.choice,
        confidence: Number(chosenProb.toFixed(4)),
        probabilities
    };
}

function detectImageMimeType(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    return 'image/png';
}

/**
 * Normalize an image input (data URL string, raw base64 string, Buffer/Uint8Array, or `{ data, mimeType }`)
 * into a `data:image/<ext>;base64,...` URI accepted by `/v1/systemone`.
 *
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} item
 * @returns {string}
 */
function extractSafeMultimodalChoice(ans, criteria) {
    const allowedChoices = Array.isArray(criteria)
        ? criteria.map(String)
        : (criteria && typeof criteria === 'object' ? Object.keys(criteria) : []);
    const rawChoice = typeof ans?.choice === 'string' && allowedChoices.includes(ans.choice)
        ? ans.choice
        : null;
    const rawProbs = ans?.probabilities && typeof ans.probabilities === 'object' && !Array.isArray(ans.probabilities)
        ? ans.probabilities
        : {};
    const probabilities = {};
    for (const key of allowedChoices) {
        if (Object.hasOwn(rawProbs, key) && typeof rawProbs[key] === 'number' && Number.isFinite(rawProbs[key])) {
            probabilities[key] = toFiniteProb(rawProbs[key], 0);
        }
    }
    const rawConf = rawChoice !== null && Object.hasOwn(probabilities, rawChoice)
        ? probabilities[rawChoice]
        : (rawChoice !== null ? ans?.confidence : 0);
    return {
        choice: rawChoice,
        probabilities,
        confidence: rawChoice !== null ? toFiniteProb(rawConf, 0) : 0
    };
}

function detectImageMimeTypeFromBase64(b64) {
    try {
        const prefix = b64.slice(0, 16);
        const bytes = Buffer.from(prefix, 'base64');
        if (bytes.length > 0) {
            return detectImageMimeType(bytes);
        }
    } catch {
        // Fall through to default
    }
    return 'image/png';
}

function omitUndefined(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
    }
    return out;
}

export function toSystemOneImageDataUrl(item) {
    if (typeof item === 'string') {
        const trimmed = item.trim();
        if (!trimmed) throw new Error('Image string must not be empty');
        if (trimmed.startsWith('data:image/')) return trimmed;
        return `data:${detectImageMimeTypeFromBase64(trimmed)};base64,${trimmed}`;
    }
    if (item instanceof Uint8Array || Buffer.isBuffer(item)) {
        if (item.byteLength === 0) throw new Error('Image buffer must not be empty');
        const mime = detectImageMimeType(item);
        return `data:${mime};base64,${Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64')}`;
    }
    if (item && typeof item === 'object' && item.data !== undefined) {
        const mime = typeof item.mimeType === 'string' && item.mimeType.startsWith('image/') ? item.mimeType : null;
        if (typeof item.data === 'string') {
            const trimmed = item.data.trim();
            if (!trimmed) throw new Error('Image string must not be empty');
            if (trimmed.startsWith('data:image/')) return trimmed;
            return `data:${mime || detectImageMimeTypeFromBase64(trimmed)};base64,${trimmed}`;
        }
        if (item.data instanceof Uint8Array || Buffer.isBuffer(item.data)) {
            if (item.data.byteLength === 0) throw new Error('Image buffer must not be empty');
            const resolvedMime = mime || detectImageMimeType(item.data);
            return `data:${resolvedMime};base64,${Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength).toString('base64')}`;
        }
    }
    throw new Error('Unsupported image input for systemOne(); expected data URL, base64 string, or Uint8Array/Buffer');
}

async function syncSystemOneLoraScale({ baseUrl, loraScale, loraAdapterId, signal, fetchImpl }) {
    const adaptersUrl = new URL('/lora-adapters', baseUrl).href;
    const getRes = await fetchImpl(adaptersUrl, { method: 'GET', signal });
    if (!getRes?.ok) return;
    const adapters = typeof getRes.json === 'function' ? await getRes.json().catch(() => null) : null;
    if (!Array.isArray(adapters) || adapters.length === 0) return;

    let payload = null;
    if (loraAdapterId !== null) {
        const match = adapters.find((a) => a && typeof a === 'object' && a.id === loraAdapterId);
        if (!match) return;
        if (Math.abs(Number(match.scale) - loraScale) <= 1e-6) return;
        payload = adapters.map((a) => ({
            id: a.id,
            scale: a.id === loraAdapterId ? loraScale : Number(a.scale)
        }));
    } else {
        if (adapters.every((a) => a && typeof a === 'object' && Math.abs(Number(a.scale) - loraScale) <= 1e-6)) {
            return;
        }
        payload = adapters.map((a) => ({ id: a.id, scale: loraScale }));
    }

    const postRes = await fetchImpl(adaptersUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
    });
    if (!postRes?.ok) {
        const errText = typeof postRes?.text === 'function' ? await postRes.text().catch(() => '') : '';
        throw new Error(`System One LoRA adapter HTTP ${postRes?.status ?? 'error'}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
    }
}

/**
 * Execute a native Jev / System One request (`POST /v1/systemone`) over a single shared state
 * (plus optional multimodal `images` / `videos`) and one or more typed questions (`choice`, `noul`, `score`)
 * in one prefill-only forward pass.
 *
 * @param {object} params
 * @param {string|object} params.state - Context or structured state payload
 * @param {Record<string, { type: 'choice'|'noul'|'score', instructions?: string, criteria?: Record<string, string|null>|string[] }>} params.questions
 * @param {Array<string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }>} [params.images] - Optional image inputs
 * @param {string[]} [params.videos] - Optional base64 video data URLs
 * @param {string} [params.model] - Model alias/name (defaults to SYSTEM_ONE_MODEL or vllm-d3:q4_k_m)
 * @param {string} [params.endpoint] - Base URL or `/v1/systemone` URL (defaults to SYSTEM_ONE_URL or http://127.0.0.1:18080)
 * @param {number} [params.timeoutMs=30000] - Request timeout in milliseconds
 * @param {number|null} [params.loraScale] - Optional LoRA scale to sync idempotently via `/lora-adapters` under the exclusive `d3` lease
 * @param {number} [params.loraAdapterId] - Optional specific LoRA adapter ID to target when syncing `loraScale`
 * @param {AbortSignal} [params.signal] - Cancel queueing and inference together.
 * @param {Function} [params.fetchImpl] - Optional custom fetch implementation for testing
 * @returns {Promise<{ ok: true, model: string, answers: Record<string, any>, usage: { input_tokens: number, output_tokens: number }, latencyMs: number, mode: 'systemone' }>}
 */
function validateLoraOptions(loraScale, loraAdapterId, label = 'systemOne()') {
    let normalizedLoraScale = null;
    if (loraScale !== undefined && loraScale !== null) {
        if (typeof loraScale !== 'number' || !Number.isFinite(loraScale) || loraScale < 0) {
            throw new RangeError(`${label} loraScale must be a finite number >= 0`);
        }
        normalizedLoraScale = Object.is(loraScale, -0) ? 0 : loraScale;
    }
    let normalizedLoraAdapterId = null;
    if (loraAdapterId !== undefined && loraAdapterId !== null) {
        if (!Number.isInteger(loraAdapterId) || loraAdapterId < 0) {
            throw new RangeError(`${label} loraAdapterId must be a non-negative integer`);
        }
        normalizedLoraAdapterId = loraAdapterId;
    }
    return { loraScale: normalizedLoraScale, loraAdapterId: normalizedLoraAdapterId };
}

export async function systemOne({
    state,
    context,
    liveInput,
    inputKey = null,
    questions,
    images,
    videos,
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 30_000,
    orders = 1,
    loraScale,
    loraAdapterId,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    const t0 = performance.now();
    if (!questions || typeof questions !== 'object' || Array.isArray(questions) || Object.keys(questions).length === 0) {
        throw new Error('systemOne() requires a non-empty questions map');
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error('systemOne() requires a fetch implementation');
    }
    if (orders !== 1 && orders !== 2) {
        throw new RangeError('systemOne() orders must be 1 or 2');
    }
    const { loraScale: normalizedLoraScale, loraAdapterId: normalizedLoraAdapterId } = validateLoraOptions(
        loraScale,
        loraAdapterId,
        'systemOne()'
    );

    const twoOrder = orders === 2 ? buildTwoOrderWireQuestions(questions) : null;
    const wireQuestions = twoOrder ? twoOrder.wireQuestions : questions;

    const normalizedImages = Array.isArray(images) && images.length > 0
        ? images.map(toSystemOneImageDataUrl)
        : null;
    const normalizedVideos = Array.isArray(videos) && videos.length > 0
        ? videos.map((v) => String(v).trim()).filter(Boolean)
        : null;

    const activeSignal = inferenceCallerSignal(signal);
    activeSignal?.throwIfAborted();
    const effectiveState = state === undefined && liveInput !== undefined
        ? formatLiveLastState({ context, input: liveInput, inputKey })
        : state;
    const statePayload = safeSerializeState(effectiveState, {});
    const url = normalizeSystemOneUrl(endpoint);
    const controller = new AbortController();
    const timer = createInferenceTimer(timeoutMs, () => controller.abort());

    try {
        const deadline = activeSignal ? AbortSignal.any([activeSignal, controller.signal]) : controller.signal;
        return await scheduleInference({
            resource: 'd3', signal: deadline, onReviewPause: timer.setPaused
        }, async leaseSignal => {
            leaseSignal.throwIfAborted();
            if (normalizedLoraScale !== null) {
                await syncSystemOneLoraScale({
                    baseUrl: url,
                    loraScale: normalizedLoraScale,
                    loraAdapterId: normalizedLoraAdapterId,
                    signal: leaseSignal,
                    fetchImpl
                });
                leaseSignal.throwIfAborted();
            }
            const res = await fetchImpl(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(model ? { model } : {}),
                    state: statePayload,
                    ...(normalizedImages ? { images: normalizedImages } : {}),
                    ...(normalizedVideos ? { videos: normalizedVideos } : {}),
                    questions: wireQuestions
                }),
                signal: leaseSignal
            });
            if (!res.ok) {
                const errText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
                throw new Error(`System One HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
            }
            const data = await res.json();
            leaseSignal.throwIfAborted();
            if (!data || typeof data.answers !== 'object' || data.answers === null || Array.isArray(data.answers)) {
                throw new Error('System One response missing required "answers" object');
            }
            const finalAnswers = twoOrder
                ? mergeTwoOrderWireAnswers(twoOrder.plan, data.answers)
                : data.answers;
            return {
                ok: true,
                model: String(data.model || model || ''),
                answers: finalAnswers,
                usage: {
                    input_tokens: Number(data.usage?.input_tokens ?? 0),
                    output_tokens: Number(data.usage?.output_tokens ?? 0)
                },
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                mode: 'systemone',
                ...(orders === 2 ? { orders: 2 } : {})
            };
        });
    } finally {
        timer.clear();
    }
}

/**
 * Classify an architectural blueprint sheet, CAD elevation/plan drawing, or 3D house render
 * in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
 *
 * Simultaneously resolves view/angle type, cardinal/elevation angle, trade discipline,
 * scan rotation (`0°/90°/180°/270°`), 2D-vs-3D modality, and visual defect/clipping risk.
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image - Blueprint/render image
 * @param {string} [params.state] - Optional sheet metadata / title-block hint
 * @param {string} [params.model] - System One multimodal model (defaults to SYSTEM_ONE_MODEL or vllm-d3:q4_k_m)
 * @param {string} [params.endpoint] - System One endpoint (defaults to SYSTEM_ONE_URL or http://127.0.0.1:18080)
 * @param {number} [params.timeoutMs=45000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyArchitecturalSheet({
    image,
    state = 'Inspect this architectural sheet, blueprint page, or 3D building render.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyArchitecturalSheet() requires an image');
    }
    const questions = {
        view_type: {
            type: 'choice',
            instructions: 'What primary architectural view or projection does this image show?',
            criteria: {
                floor_plan: '2D top-down orthographic floor plan showing rooms, walls, doors, and dimensions',
                exterior_elevation: '2D flat orthographic exterior building elevation views (Front/Rear/Left/Right or North/South/East/West)',
                cross_section: '2D vertical building cross-section cut showing floor levels, roof framing, and wall heights',
                roof_plan: '2D top-down roof plan showing ridges, valleys, hips, and roof pitch slopes',
                site_plan: '2D site/lot plan showing property lines, setbacks, grading, driveway, or landscaping',
                isometric_3d_render: '3D perspective, isometric, or cutaway shaded architectural model render',
                detail_or_callout: 'Enlarged construction assembly detail (foundation footing, stair section, flashing, framing joint)',
                schedule_or_cover: 'Cover sheet, general code notes, legend, or tabular door/window/finish schedule'
            }
        },
        elevation_angle: {
            type: 'choice',
            instructions: 'If this image shows exterior elevation(s) or a 3D exterior view, which facade angle is depicted?',
            criteria: {
                north_or_front: 'Single front or North facade view (main entry / street-facing)',
                south_or_rear: 'Single rear or South backyard facade view',
                east_or_right: 'Single right-side or East facade view',
                west_or_left: 'Single left-side or West facade view',
                multi_elevation_sheet: 'Sheet containing multiple stacked or side-by-side elevation angles (e.g. North, South, East, West)',
                oblique_3d_corner: '3D oblique corner/isometric angle showing two facades and roof simultaneously',
                not_an_elevation: 'Top-down plan, interior section, schedule, or cover sheet with no exterior facade view'
            }
        },
        discipline: {
            type: 'choice',
            instructions: 'Which AEC trade discipline does this drawing or render primarily belong to?',
            criteria: {
                architectural: 'Architectural layout, elevations, sections, renderings, or door/window schedules (A-sheets)',
                structural: 'Foundation slab/footings, framing plans, beams, shear walls, or structural details (S-sheets)',
                electrical: 'Lighting, receptacles, circuits, panel schedules, or conduit routing (E-sheets)',
                plumbing: 'Supply/DWV piping, fixtures, water heater, or riser diagrams (P-sheets)',
                mechanical_hvac: 'HVAC ductwork, equipment, vents, or thermal zones (M-sheets)',
                civil_site: 'Grading, storm drainage, utilities, or site survey (C-sheets)'
            }
        },
        orientation: {
            type: 'choice',
            instructions: 'How is the image oriented relative to normal upright reading position?',
            criteria: {
                upright_0: 'Upright and readable without rotation (0 degrees)',
                rotated_90_cw: 'Sideways, rotated 90 degrees clockwise',
                upside_down_180: 'Upside down (180 degrees)',
                rotated_270_cw: 'Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)'
            }
        },
        is_2d_blueprint: {
            type: 'noul',
            instructions: 'Is this a flat 2D orthographic CAD/blueprint line drawing rather than a 3D shaded render or photograph?'
        },
        has_visual_defect: {
            type: 'noul',
            instructions: 'Are there obvious visual defects such as severe geometry clipping, floating building parts, corrupted/illegible scan lines, or missing roof/walls?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        ...(signal ? { signal } : {}),
        fetchImpl,
        questions
    });

    const a = res.answers;
    const view = extractSafeMultimodalChoice(a.view_type, questions.view_type.criteria);
    const elevation = extractSafeMultimodalChoice(a.elevation_angle, questions.elevation_angle.criteria);
    const discipline = extractSafeMultimodalChoice(a.discipline, questions.discipline.criteria);
    const orientation = extractSafeMultimodalChoice(a.orientation, questions.orientation.criteria);
    return {
        ok: true,
        model: res.model,
        viewType: view.choice,
        viewProbabilities: view.probabilities,
        viewConfidence: view.confidence,
        elevationAngle: elevation.choice,
        elevationProbabilities: elevation.probabilities,
        discipline: discipline.choice,
        disciplineProbabilities: discipline.probabilities,
        orientation: orientation.choice,
        is2dBlueprintProb: toFiniteProb(a.is_2d_blueprint?.noul, 0),
        hasVisualDefectProb: toFiniteProb(a.has_visual_defect?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Classify a construction jobsite photo or room capture in a single zero-CoT `/v1/systemone`
 * multimodal pass (`output_tokens: 0`).
 *
 * Simultaneously resolves primary trade, construction phase, capture quality, blur/unusable risk,
 * code/safety hazard probability, and exposed MEP rough-in visibility.
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image
 * @param {string} [params.state]
 * @param {string} [params.model]
 * @param {string} [params.endpoint]
 * @param {number} [params.timeoutMs=120000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyJobsitePhoto({
    image,
    state = 'Inspect this construction jobsite photograph or room capture.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyJobsitePhoto() requires an image');
    }
    const questions = {
        trade: {
            type: 'choice',
            instructions: 'Which primary construction trade does this jobsite photo depict?',
            criteria: {
                electrical: 'Electrical panels, wiring, conduit, junction boxes, lighting rough-in, or receptacles',
                plumbing: 'Supply/DWV drain pipes, valves, manifolds, water heaters, tubs, or plumbing rough-in',
                framing_structural: 'Wood/steel wall studs, joists, rafters, trusses, beams, sheathing, or foundation rebar/concrete',
                hvac_mechanical: 'Ductwork, air handlers, furnaces, heat pumps, condensers, vents, or refrigerant lines',
                drywall_finishes: 'Drywall hanging/taping, paint, tile, cabinetry, flooring, trim, or interior finish carpentry',
                exterior_site: 'Roofing, siding, windows/doors exterior envelope, grading, trenching, or hardscape',
                general: 'General room overview, material staging, or multi-trade jobsite condition'
            }
        },
        phase: {
            type: 'choice',
            instructions: 'Which construction phase is shown in this photo?',
            criteria: {
                pre_construction: 'Existing condition prior to demolition, or active demolition/site clearing',
                foundation_slab: 'Excavation, footings, rebar, under-slab plumbing, or concrete slab pour',
                rough_in: 'Open wall/ceiling framing with exposed rough-in electrical, plumbing, or HVAC',
                insulation_drywall: 'Installed batt/spray-foam insulation, vapor barrier, or unfinished drywall boarding/mudding',
                trim_finishes: 'Painted walls, finished flooring, fixtures, trim, cabinets, or final punch-list state'
            }
        },
        capture_quality: {
            type: 'choice',
            instructions: 'Evaluate the visual clarity and framing quality of this capture.',
            criteria: {
                usable_sharp: 'Sharp, adequately lit, and clearly framed for inspection or estimating',
                motion_blur: 'Severely blurred due to camera shake or motion',
                underexposed_or_glare: 'Too dark, blown-out flash glare, or illegible contrast',
                occluded_or_too_close: 'Blocked by fingers/obstacles or extreme close-up lacking spatial context'
            }
        },
        is_blurry_or_unusable: {
            type: 'noul',
            instructions: 'Is this photo too blurry, dark, glared, or occluded to reliably inspect construction work?'
        },
        has_code_or_safety_hazard: {
            type: 'noul',
            instructions: 'Are there visible safety or building-code hazards (e.g., unguarded openings, exposed live wires, missing nail plates, over-notched joists, water intrusion, or improper support)?'
        },
        shows_exposed_mep: {
            type: 'noul',
            instructions: 'Are exposed behind-the-wall MEP utilities (pipes, wires, conduits, or ducts) directly visible inside open framing cavities?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        ...(signal ? { signal } : {}),
        fetchImpl,
        questions
    });

    const a = res.answers;
    const trade = extractSafeMultimodalChoice(a.trade, questions.trade.criteria);
    const phase = extractSafeMultimodalChoice(a.phase, questions.phase.criteria);
    const quality = extractSafeMultimodalChoice(a.capture_quality, questions.capture_quality.criteria);

    return {
        ok: true,
        model: res.model,
        trade: trade.choice,
        tradeProbabilities: trade.probabilities,
        tradeConfidence: trade.confidence,
        phase: phase.choice,
        phaseProbabilities: phase.probabilities,
        captureQuality: quality.choice,
        captureQualityProbabilities: quality.probabilities,
        isBlurryOrUnusableProb: toFiniteProb(a.is_blurry_or_unusable?.noul, 0),
        hasSafetyOrCodeHazardProb: toFiniteProb(a.has_code_or_safety_hazard?.noul, 0),
        showsExposedMepProb: toFiniteProb(a.shows_exposed_mep?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Classify a cropped region or callout from an architectural/engineering blueprint sheet
 * in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image
 * @param {string} [params.state]
 * @param {string} [params.model]
 * @param {string} [params.endpoint]
 * @param {number} [params.timeoutMs=120000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyBlueprintCrop({
    image,
    state = 'Inspect this cropped region or callout extracted from an architectural or engineering drawing sheet.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyBlueprintCrop() requires an image');
    }
    const questions = {
        crop_kind: {
            type: 'choice',
            instructions: 'What type of architectural drawing region or callout is shown in this crop?',
            criteria: {
                detail_callout: 'Enlarged construction assembly detail, section detail, footing/framing/flashing callout',
                schedule_table: 'Tabular door, window, finish, fixture, panel, or structural schedule grid',
                title_block: 'Sheet title block containing project name, architect stamp, revision dates, and sheet number (e.g. A1.01)',
                north_arrow_or_scale: 'Graphic scale bar, architectural scale notation (e.g. 1/4" = 1\'-0"), or North arrow symbol',
                room_plan_region: 'Cropped 2D floor-plan room/zone layout showing walls, door swings, fixtures, and room labels',
                elevation_facade_region: 'Cropped 2D exterior or interior elevation view showing facade materials, windows, or cabinetry',
                general_notes: 'Text-heavy code compliance notes, abbreviations legend, or specification paragraphs'
            }
        },
        orientation: {
            type: 'choice',
            instructions: 'How is this crop oriented relative to normal upright reading position?',
            criteria: {
                upright_0: 'Upright and readable without rotation (0 degrees)',
                rotated_90_cw: 'Sideways, rotated 90 degrees clockwise',
                upside_down_180: 'Upside down (180 degrees)',
                rotated_270_cw: 'Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)'
            }
        },
        has_scale_bar_or_text: {
            type: 'noul',
            instructions: 'Does this crop contain an explicit graphic scale bar or printed architectural scale ratio (such as 1/4" = 1\'-0" or 1:50)?'
        },
        has_dimension_strings: {
            type: 'noul',
            instructions: 'Does this crop contain explicit numeric architectural dimension callouts or tick-marked dimension lines?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        ...(signal ? { signal } : {}),
        fetchImpl,
        questions
    });

    const a = res.answers;
    const crop = extractSafeMultimodalChoice(a.crop_kind, questions.crop_kind.criteria);
    const orientation = extractSafeMultimodalChoice(a.orientation, questions.orientation.criteria);

    return {
        ok: true,
        model: res.model,
        cropKind: crop.choice,
        cropProbabilities: crop.probabilities,
        cropConfidence: crop.confidence,
        orientation: orientation.choice,
        hasScaleBarOrTextProb: toFiniteProb(a.has_scale_bar_or_text?.noul, 0),
        hasDimensionStringsProb: toFiniteProb(a.has_dimension_strings?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Numerically stable softmax over log-probabilities for a fixed set of choices.
 * Matches raw tokens (e.g., " yes", "Yes", "1", "A") to canonical choice labels by normalized prefix.
 *
 * @param {Array<{token: string, logprob: number}>} topLogprobs - Raw top token logprobs from vLLM/Ollama
 * @param {string[]} choices - Canonical choice labels (e.g., ['YES', 'NO'])
 * @returns {{ choice: string, confidence: number, probabilities: Record<string, number>, matchedLogprobs: boolean }}
 */
function calibrateChoiceLogprobsDetailed(topLogprobs = [], choices) {
    const { validChoices } = resolveChoiceSpec(choices, null, { ErrorClass: RangeError, label: 'calibrateChoiceLogprobs()' });
    const logprobMap = new Map();

    if (Array.isArray(topLogprobs)) {
        const normChoices = validChoices.map(raw => ({
            raw,
            norm: raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '')
        }));
        for (const entry of topLogprobs) {
            if (!entry || typeof entry.token !== 'string' || typeof entry.logprob !== 'number' || !Number.isFinite(entry.logprob)) continue;
            const cleanToken = entry.token.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
            if (!cleanToken) continue;

            const exact = normChoices.filter(({ norm }) => norm.length > 0 && cleanToken === norm);
            const superMatches = normChoices.filter(({ norm }) => norm.length > 0 && cleanToken.startsWith(norm));
            let targets = exact;
            if (targets.length === 0 && superMatches.length > 0) {
                const maxLen = Math.max(...superMatches.map(({ norm }) => norm.length));
                targets = superMatches.filter(({ norm }) => norm.length === maxLen);
            } else if (targets.length === 0) {
                targets = normChoices.filter(({ norm }) => norm.length > 0 && norm.startsWith(cleanToken));
            }

            for (const { raw: c } of targets) {
                const prev = logprobMap.get(c);
                if (prev === undefined) {
                    logprobMap.set(c, entry.logprob);
                } else {
                    // Log-sum-exp to marginalize over casing/whitespace token variants ("YES", "Yes", " YES")
                    const m = Math.max(prev, entry.logprob);
                    logprobMap.set(c, m + Math.log(Math.exp(prev - m) + Math.exp(entry.logprob - m)));
                }
            }
        }
    }

    if (logprobMap.size === 0) {
        const uniform = Number((1 / validChoices.length).toFixed(4));
        const probabilities = fromSafeEntries(validChoices.map(c => [c, uniform]));
        const rawProbabilities = fromSafeEntries(validChoices.map(c => [c, 1 / validChoices.length]));
        return {
            choice: validChoices[0],
            confidence: 0,
            probabilities,
            rawProbabilities,
            margin: 0,
            rawLogprobs: {},
            matchedLogprobs: false
        };
    }

    // Assign -Infinity to unmatched choices so observed low logprobs always outrank absent tokens
    const rawLogits = validChoices.map(c => logprobMap.has(c) ? logprobMap.get(c) : -Infinity);
    const maxLogit = Math.max(...rawLogits);
    const exps = rawLogits.map(l => Math.exp(l - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;

    const probEntries = [];
    const rawProbEntries = [];
    const rawProbs = [];
    let bestIdx = 0;
    let bestProb = -1;

    for (let i = 0; i < validChoices.length; i++) {
        const p = exps[i] / sumExp;
        rawProbs.push(p);
        rawProbEntries.push([validChoices[i], p]);
        probEntries.push([validChoices[i], Number(p.toFixed(4))]);
        if (p > bestProb) {
            bestProb = p;
            bestIdx = i;
        }
    }

    const sortedProbs = [...rawProbs].sort((a, b) => b - a);
    const margin = Number(Math.max(0, (sortedProbs[0] ?? 0) - (sortedProbs[1] ?? 0)).toFixed(4));
    const rawLogprobs = fromSafeEntries(logprobMap.entries());

    return {
        choice: validChoices[bestIdx],
        confidence: Number(bestProb.toFixed(4)),
        probabilities: fromSafeEntries(probEntries),
        rawProbabilities: fromSafeEntries(rawProbEntries),
        margin,
        rawLogprobs,
        matchedLogprobs: true
    };
}

export function calibrateChoiceLogprobs(topLogprobs = [], choices) {
    const { rawProbabilities: _r, ...publicResult } = calibrateChoiceLogprobsDetailed(topLogprobs, choices);
    return publicResult;
}

/**
 * Deterministic sub-millisecond lexical/rule fallback when LLM is offline or CI=true / MOCK_LLM=1.
 *
 * @param {string|object} state
 * @param {string} question
 * @param {string[]} choices
 * @returns {{ choice: string, confidence: number, probabilities: Record<string, number> }}
 */
export function evaluateDeterministicDecision(state, question, choices) {
    const { validChoices } = resolveChoiceSpec(choices, null, { ErrorClass: RangeError, label: 'evaluateDeterministicDecision()' });
    const stateStr = safeSerializeState(state, {});
    const combined = `${stateStr}\n${question || ''}`.toLowerCase();

    // Score each choice by lexical token overlap with state + question
    const scores = validChoices.map((choice) => {
        const lowerChoice = choice.toLowerCase();
        if (lowerChoice === 'yes' || lowerChoice === 'true') {
            const qTokens = String(question || '')
                .toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter(t => t.length > 3 && !['does', 'this', 'that', 'with', 'from', 'have', 'what', 'when', 'where', 'should'].includes(t));
            if (qTokens.length === 0) return 0.5;
            const lowerState = stateStr.toLowerCase();
            const hits = qTokens.filter(t => lowerState.includes(t)).length;
            const hasNegation = /\b(not|never|prohibited|void|invalid|missing|false)\b/.test(lowerState) &&
                !/\b(not|never|prohibited|void|invalid)\b/.test(String(question || '').toLowerCase());
            const ratio = hits / qTokens.length;
            return hasNegation ? Math.max(0.1, ratio - 0.45) : ratio;
        }
        if (lowerChoice === 'no' || lowerChoice === 'false') {
            return 0.45;
        }
        const tokens = lowerChoice.split(/[^a-z0-9]+/).filter(Boolean);
        let matchScore = 0.1;
        for (const t of tokens) {
            if (t.length >= 2 && combined.includes(t)) matchScore += 0.6;
        }
        return matchScore;
    });

    const maxScore = Math.max(...scores);
    const exps = scores.map(s => Math.exp((s - maxScore) * 3.0));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
    const probEntries = [];
    let bestIdx = 0;
    let bestProb = -1;
    for (let i = 0; i < validChoices.length; i++) {
        const p = exps[i] / sumExp;
        probEntries.push([validChoices[i], Number(p.toFixed(4))]);
        if (p > bestProb) {
            bestProb = p;
            bestIdx = i;
        }
    }

    return {
        choice: validChoices[bestIdx],
        confidence: Number(bestProb.toFixed(4)),
        probabilities: fromSafeEntries(probEntries)
    };
}

async function runOpenAiSingleOrderDecide({
    stateText,
    question,
    choices,
    choiceDescriptions = null,
    resolvedModel,
    url,
    timeoutMs,
    activeSignal,
    fetchImpl
}) {
    const descLines = isPlainRecord(choiceDescriptions)
        ? choices
            .filter((c) => Object.hasOwn(choiceDescriptions, c) && choiceDescriptions[c] !== null && choiceDescriptions[c] !== undefined && String(choiceDescriptions[c]).trim() !== '')
            .map((c) => `- ${c}: ${String(choiceDescriptions[c]).trim()}`)
        : [];
    const criteriaBlock = descLines.length > 0 ? `\nCriteria:\n${descLines.join('\n')}` : '';
    const systemPrompt = `Respond with ONLY one word from the allowed choices: ${choices.join(', ')}.`;
    const userPrompt = `Context: ${stateText}\nQuestion: ${question}\nChoices: ${choices.join(', ')}${criteriaBlock}\nAnswer:`;

    const controller = new AbortController();
    const timer = createInferenceTimer(timeoutMs, () => controller.abort());
    try {
        const deadline = activeSignal ? AbortSignal.any([activeSignal, controller.signal]) : controller.signal;
        const data = await scheduleInference({
            model: resolvedModel, provider: 'ollama', apiUrl: url, signal: deadline,
            onReviewPause: timer.setPaused
        }, async leaseSignal => {
            leaseSignal.throwIfAborted();
            const res = await fetchImpl(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: resolvedModel,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt }
                    ],
                    max_tokens: 1,
                    temperature: 0,
                    logprobs: true,
                    top_logprobs: Math.min(10, Math.max(5, choices.length * 2)),
                    keep_alive: -1
                }),
                signal: leaseSignal
            });

            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }

            const body = await res.json();
            leaseSignal.throwIfAborted();
            return body;
        });
        activeSignal?.throwIfAborted();
        const respondingModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : null;
        const firstChoice = data?.choices?.[0];
        const topLogprobs =
            firstChoice?.logprobs?.content?.[0]?.top_logprobs ||
            firstChoice?.logprobs?.top_logprobs?.[0] ||
            null;

        if (Array.isArray(topLogprobs) && topLogprobs.length > 0) {
            const calibrated = calibrateChoiceLogprobsDetailed(topLogprobs, choices);
            if (calibrated.matchedLogprobs) {
                return {
                    choice: calibrated.choice,
                    confidence: calibrated.confidence,
                    probabilities: calibrated.probabilities,
                    rawProbabilities: calibrated.rawProbabilities,
                    respondingModel,
                    mode: 'logprobs'
                };
            }
        }

        const rawText = String(firstChoice?.message?.content || firstChoice?.text || '').trim().toUpperCase();
        const matched = rawText.length > 0
            ? (
                choices.find(c => c.trim().length > 0 && rawText === c.trim().toUpperCase()) ||
                [...choices]
                    .sort((a, b) => b.trim().length - a.trim().length)
                    .find(c => c.trim().length > 0 && rawText.startsWith(c.trim().toUpperCase()))
            )
            : undefined;
        if (matched) {
            const rawRem = 0.1 / (choices.length - 1);
            const probabilities = fromSafeEntries(
                choices.map(c => [c, c === matched ? 0.9 : Number(rawRem.toFixed(4))])
            );
            const rawProbabilities = fromSafeEntries(
                choices.map(c => [c, c === matched ? 0.9 : rawRem])
            );
            return {
                choice: matched,
                confidence: 0.9,
                probabilities,
                rawProbabilities,
                respondingModel,
                mode: 'token'
            };
        }
        return null;
    } finally {
        timer.clear();
    }
}

function isFailClosedDecisionError(err) {
    return (
        err instanceof CalibrationError ||
        err instanceof LowConfidenceError ||
        err instanceof EscalationError ||
        err instanceof EscalationBudgetError
    );
}

function resolveChoiceSpec(choices, criteria, { ErrorClass = RangeError, label = 'choices' } = {}) {
    if (criteria !== undefined && criteria !== null) {
        if (!isPlainRecord(criteria)) {
            throw new ErrorClass(`${label}: criteria must be a plain object mapping choice labels to descriptions`);
        }
        const keys = Object.keys(criteria);
        if (keys.length < 2) {
            throw new ErrorClass(`${label}: criteria must define at least 2 distinct choices`);
        }
        assertUniqueChoiceKeys(keys, label, ErrorClass);
        return { validChoices: keys, criteriaMap: criteria };
    }
    if (choices !== undefined) {
        if (!Array.isArray(choices) || choices.length < 2) {
            throw new ErrorClass(`${label}: choices must be an array of at least 2 distinct strings`);
        }
        const keys = choices.map(String);
        assertUniqueChoiceKeys(keys, label, ErrorClass);
        return { validChoices: keys, criteriaMap: null };
    }
    return { validChoices: ['YES', 'NO'], criteriaMap: null };
}

function resolveRoutingForCall({ provider = null, model, endpoint } = {}) {
    const useSystemOne = shouldUseSystemOne({ provider, endpoint, model });
    if (useSystemOne) {
        const resolvedModel = model || envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m');
        const resolvedEndpoint = normalizeSystemOneUrl(endpoint || envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'));
        return { useSystemOne: true, resolvedProvider: 'systemone', resolvedModel, resolvedEndpoint };
    }
    const resolvedModel = model || envOr('OLLAMA_FAST_MODEL', null, 'gemma4:e2b');
    const rawEndpoint = endpoint || envOr('OLLAMA_URL', null, 'http://127.0.0.1:11434');
    const firstEndpoint = selectPreferredNicEndpoint(rawEndpoint) || 'http://127.0.0.1:11434';
    const baseUrl = firstEndpoint.replace(/\/+$/, '') || 'http://127.0.0.1:11434';
    const resolvedEndpoint = baseUrl.endsWith('/v1/chat/completions')
        ? baseUrl
        : `${baseUrl}/v1/chat/completions`;
    return {
        useSystemOne: false,
        resolvedProvider: provider ? String(provider).toLowerCase() : 'openai',
        resolvedModel,
        resolvedEndpoint
    };
}

function resolveEffectiveCalibrationAndPolicy({
    calibration,
    confidenceThreshold,
    abstainLabels,
    onLowConfidence,
    escalateFn,
    formatId,
    model,
    allowCalibrationFallback
}) {
    if (escalateFn !== undefined && escalateFn !== null && typeof escalateFn !== 'function') {
        throw new TypeError('escalateFn must be a function');
    }
    if (abstainLabels !== undefined && abstainLabels !== null && !Array.isArray(abstainLabels)) {
        throw new TypeError('abstainLabels must be an array of choice strings');
    }

    const rawCalibration = calibration !== undefined && calibration !== null
        ? calibration
        : (confidenceThreshold !== undefined && confidenceThreshold !== null ? confidenceThreshold : null);

    // Pre-validate calibration profile and policy before calling any model.
    const resolvedProfile = rawCalibration !== null
        ? resolveCalibrationProfile(rawCalibration, {
            formatId: formatId || null,
            model: model || null,
            allowFallback: Boolean(allowCalibrationFallback)
        })
        : null;

    let effectivePolicy = onLowConfidence;
    if ((effectivePolicy === undefined || effectivePolicy === null) && typeof escalateFn === 'function') {
        effectivePolicy = escalate([escalationStep('escalateFn', escalateFn)]);
    }
    const validatedPolicy = validateLowConfidencePolicy(effectivePolicy);

    const hasAbstainLabels = Array.isArray(abstainLabels) && abstainLabels.length > 0;
    const active = Boolean(
        resolvedProfile !== null ||
        hasAbstainLabels ||
        validatedPolicy !== 'return'
    );

    return {
        active,
        rawCalibration,
        resolvedProfile,
        abstainLabels: hasAbstainLabels ? abstainLabels.map(String) : [],
        policy: validatedPolicy
    };
}

function isFormatKeyedCalibration(rawCalibration) {
    return isPlainRecord(rawCalibration) && (isPlainRecord(rawCalibration.byFormat) || Boolean(rawCalibration.formatId));
}

async function finalizeDecisionResult({
    rawResult,
    respondingModel,
    respondingModels = null,
    requestedModel,
    postProcess,
    formatId,
    allowCalibrationFallback,
    question,
    state,
    choices,
    activeSignal
}) {
    if (!postProcess.active) return rawResult;
    const observedModels = [
        ...new Set(
            (Array.isArray(respondingModels) && respondingModels.length > 0
                ? respondingModels
                : (respondingModel ? [respondingModel] : [])
            ).filter((m) => typeof m === 'string' && m.trim().length > 0)
        )
    ];

    let calibrated;
    if (
        postProcess.rawCalibration !== null &&
        observedModels.length > 1 &&
        isFormatKeyedCalibration(postProcess.rawCalibration)
    ) {
        if (allowCalibrationFallback && typeof postProcess.rawCalibration.threshold === 'number') {
            calibrated = applyCalibration(rawResult, postProcess.rawCalibration.threshold, {
                abstainLabels: postProcess.abstainLabels
            });
        } else {
            throw new CalibrationError(
                `Mixed responding models (${observedModels.join(', ')}) across multi-order passes cannot share a single model-keyed calibration`,
                { respondingModels: observedModels }
            );
        }
    } else {
        const modelForCal = observedModels[0] || requestedModel;
        calibrated = applyCalibration(rawResult, postProcess.rawCalibration, {
            abstainLabels: postProcess.abstainLabels,
            formatId: formatId || null,
            model: modelForCal,
            allowFallback: Boolean(allowCalibrationFallback)
        });
    }

    const decidedByModel = observedModels.length === 1
        ? observedModels[0]
        : (observedModels.length > 1 ? observedModels.join('+') : null);
    return await applyLowConfidencePolicy({
        decision: calibrated,
        policy: postProcess.policy,
        question,
        state,
        choices,
        decidedBy: decidedByModel || (rawResult.mode === 'deterministic_fallback' ? 'deterministic_fallback' : requestedModel) || rawResult.mode,
        signal: activeSignal
    });
}

function normalizeMediaIdentity(images, videos) {
    const normalizedImages = Array.isArray(images) && images.length > 0
        ? images.map(toSystemOneImageDataUrl)
        : null;
    const rawVideos = Array.isArray(videos) && videos.length > 0
        ? videos.map((v) => String(v).trim()).filter(Boolean)
        : [];
    const normalizedVideos = rawVideos.length > 0 ? rawVideos : null;
    return { images: normalizedImages, videos: normalizedVideos };
}

function normalizeMediaIdentitySafe(images, videos, fallbackTag) {
    try {
        return { ...normalizeMediaIdentity(images, videos), valid: true };
    } catch {
        return { images: null, videos: null, valid: false, fallbackTag };
    }
}

async function runDecideRaw({
    effectiveState,
    question,
    validChoices,
    criteriaMap,
    orders,
    loraScale,
    loraAdapterId,
    images,
    videos,
    routing,
    model,
    endpoint,
    timeoutMs,
    activeSignal,
    fetchImpl
}) {
    const t0 = performance.now();
    const hasCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;

    if ((!hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true')) || !fetchImpl) {
        const det = evaluateDeterministicDecision(effectiveState, question, validChoices);
        return {
            result: {
                ...det,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                mode: 'deterministic_fallback',
                ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {})
            },
            respondingModel: null
        };
    }

    if (routing.useSystemOne) {
        try {
            const wireCriteria = criteriaMap
                || (orders === 2 && needsOrderPreservingWireKeys(validChoices)
                    ? validChoices
                    : fromSafeEntries(validChoices.map((c) => [c, null])));
            const res = await systemOne({
                state: effectiveState,
                questions: {
                    decision: {
                        type: 'choice',
                        instructions: question,
                        criteria: wireCriteria
                    }
                },
                orders,
                ...(loraScale !== undefined && loraScale !== null ? { loraScale } : {}),
                ...(loraAdapterId !== undefined && loraAdapterId !== null ? { loraAdapterId } : {}),
                ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
                ...(Array.isArray(videos) && videos.length > 0 ? { videos } : {}),
                model: routing.resolvedModel,
                endpoint: routing.resolvedEndpoint,
                timeoutMs,
                signal: activeSignal,
                fetchImpl
            });
            activeSignal?.throwIfAborted();
            const ans = res.answers?.decision;
            const parsed = extractSafeChoiceResult(ans, validChoices);
            if (parsed) {
                return {
                    result: {
                        ...parsed,
                        ...(typeof ans?.orderDelta === 'number' ? { orderDelta: ans.orderDelta } : {}),
                        ...(orders === 2 ? { orders: 2 } : {}),
                        latencyMs: res.latencyMs,
                        mode: 'systemone'
                    },
                    respondingModel: res.model || null,
                    respondingModels: res.model ? [res.model] : []
                };
            }
        } catch (err) {
            activeSignal?.throwIfAborted();
            if (isFailClosedDecisionError(err)) {
                throw err;
            }
            // Fall through to deterministic fallback on endpoint failure
        }
        const det = evaluateDeterministicDecision(effectiveState, question, validChoices);
        return {
            result: {
                ...det,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                mode: 'deterministic_fallback',
                ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {})
            },
            respondingModel: null,
            respondingModels: []
        };
    }

    const stateText = safeSerializeState(effectiveState, {});
    try {
        const fwd = await runOpenAiSingleOrderDecide({
            stateText,
            question,
            choices: validChoices,
            choiceDescriptions: criteriaMap,
            resolvedModel: routing.resolvedModel,
            url: routing.resolvedEndpoint,
            timeoutMs,
            activeSignal,
            fetchImpl
        });
        if (fwd) {
            if (orders === 2) {
                const rev = await runOpenAiSingleOrderDecide({
                    stateText,
                    question,
                    choices: [...validChoices].reverse(),
                    choiceDescriptions: criteriaMap,
                    resolvedModel: routing.resolvedModel,
                    url: routing.resolvedEndpoint,
                    timeoutMs,
                    activeSignal,
                    fetchImpl
                });
                if (rev) {
                    const avg = averageOrderProbabilitiesDetailed(
                        fwd.rawProbabilities || fwd.probabilities,
                        rev.rawProbabilities || rev.probabilities,
                        validChoices
                    );
                    const respModels = [fwd.respondingModel, rev.respondingModel].filter(Boolean);
                    const uniqueResp = [...new Set(respModels)];
                    const respModel = uniqueResp.length === 1 ? uniqueResp[0] : null;
                    const twoOrderResult = {
                        choice: avg.choice,
                        confidence: avg.confidence,
                        probabilities: avg.probabilities,
                        margin: avg.margin,
                        orderDelta: avg.orderDelta,
                        orders: 2,
                        latencyMs: Number((performance.now() - t0).toFixed(2)),
                        mode: fwd.mode === 'logprobs' && rev.mode === 'logprobs' ? 'logprobs' : 'token'
                    };
                    INTERNAL_PRECISION_META.set(twoOrderResult, {
                        rawProbabilities: fromSafeEntries(validChoices.map((k, i) => [k, avg.rawAvg[i]]))
                    });
                    return {
                        result: twoOrderResult,
                        respondingModel: respModel,
                        respondingModels: uniqueResp
                    };
                }
            } else {
                const { rawProbabilities, respondingModel, ...cleanFwd } = fwd;
                const oneOrderResult = {
                    ...cleanFwd,
                    latencyMs: Number((performance.now() - t0).toFixed(2))
                };
                if (rawProbabilities) {
                    INTERNAL_PRECISION_META.set(oneOrderResult, { rawProbabilities });
                }
                return {
                    result: oneOrderResult,
                    respondingModel: respondingModel || null,
                    respondingModels: respondingModel ? [respondingModel] : []
                };
            }
        }
    } catch (err) {
        activeSignal?.throwIfAborted();
        if (isFailClosedDecisionError(err)) {
            throw err;
        }
        // Fall through to deterministic fallback
    }

    const det = evaluateDeterministicDecision(effectiveState, question, validChoices);
    return {
        result: {
            ...det,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'deterministic_fallback',
            ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {})
        },
        respondingModel: null,
        respondingModels: []
    };
}

/**
 * Executes a single-token System 1 decision against an OpenAI-compatible vLLM/Ollama endpoint
 * or native `/v1/systemone` endpoint, with optional 2-order position debiasing, `live-last`
 * prefix formatting, precision-calibrated abstention, and fail-closed escalation chains.
 *
 * @param {object} params
 * @param {string|object} [params.state] - Context or structured state object
 * @param {unknown} [params.context] - Static context for `live-last` formatting (used with `liveInput`)
 * @param {unknown} [params.liveInput] - Dynamic per-request payload for `live-last` formatting
 * @param {string|null} [params.inputKey=null] - Optional field key for `liveInput`
 * @param {string} params.question - Decision question to evaluate
 * @param {string[]} [params.choices] - Allowed single-token / label choices (defaults to `['YES', 'NO']` when omitted)
 * @param {Record<string, string|null>} [params.criteria] - Optional choice descriptions map for `/v1/systemone`
 * @param {1|2} [params.orders=1] - `2` averages forward and reversed option order to remove position bias
 * @param {number|object|null} [params.calibration] - Calibration threshold or format-keyed profile
 * @param {number|null} [params.confidenceThreshold] - Shorthand calibration threshold in `[0, 1]`
 * @param {string|null} [params.formatId] - Model/quantization format key for `calibration.byFormat`
 * @param {boolean} [params.allowCalibrationFallback=false] - Allow fallback threshold when formatId is absent
 * @param {string[]} [params.abstainLabels] - Choice labels that always mark the decision as `abstained: true`
 * @param {'return'|'error'|object} [params.onLowConfidence='return'] - Abstention policy or `escalate(...)` chain
 * @param {Function|null} [params.escalateFn] - Legacy single-step escalation callback
 * @param {number|null} [params.loraScale] - Optional scheduler-gated D3 LoRA scale
 * @param {number} [params.loraAdapterId] - Optional specific D3 LoRA adapter ID
 * @param {string} [params.model] - Target model (defaults to OLLAMA_FAST_MODEL or gemma4:e2b)
 * @param {string} [params.endpoint] - Base URL (defaults to OLLAMA_URL or http://127.0.0.1:11434)
 * @param {number} [params.timeoutMs=2500] - Request timeout in milliseconds
 * @param {AbortSignal} [params.signal] - Caller cancellation remains active while parked.
 * @param {Function} [params.fetchImpl] - Optional custom fetch implementation for testing
 * @returns {Promise<{ choice: string, confidence: number, probabilities: Record<string, number>, latencyMs: number, mode: string }>}
 */
export async function decide({
    state,
    context,
    liveInput,
    inputKey = null,
    question,
    choices,
    criteria = null,
    orders = 1,
    calibration = null,
    confidenceThreshold = null,
    formatId = null,
    allowCalibrationFallback = false,
    abstainLabels = [],
    onLowConfidence,
    escalateFn = null,
    loraScale,
    loraAdapterId,
    images,
    videos,
    provider = null,
    model,
    endpoint,
    timeoutMs = 2500,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!question || typeof question !== 'string' || !question.trim()) {
        throw new Error('decide() requires a non-empty question string');
    }
    if (orders !== 1 && orders !== 2) {
        throw new RangeError('decide() orders must be 1 or 2');
    }

    const { validChoices, criteriaMap } = resolveChoiceSpec(choices, criteria, { ErrorClass: RangeError, label: 'decide()' });
    const validatedLora = validateLoraOptions(loraScale, loraAdapterId, 'decide()');
    const routing = resolveRoutingForCall({ provider, model, endpoint });

    const postProcess = resolveEffectiveCalibrationAndPolicy({
        calibration,
        confidenceThreshold,
        abstainLabels,
        onLowConfidence,
        escalateFn,
        formatId,
        model: routing.resolvedModel,
        allowCalibrationFallback
    });

    const activeSignal = inferenceCallerSignal(signal);
    activeSignal?.throwIfAborted();

    const effectiveState = state === undefined && liveInput !== undefined
        ? formatLiveLastState({ context, input: liveInput, inputKey })
        : state;
    const dispatchedState = safeSerializeState(effectiveState, {});
    const escalationState = postProcess.policy?.kind === 'escalate_policy'
        ? snapshotStateForEscalation(effectiveState)
        : effectiveState;

    const { result: rawResult, respondingModel, respondingModels } = await runDecideRaw({
        effectiveState: dispatchedState,
        question,
        validChoices,
        criteriaMap,
        orders,
        loraScale: validatedLora.loraScale,
        loraAdapterId: validatedLora.loraAdapterId,
        images,
        videos,
        routing,
        model: routing.resolvedModel,
        endpoint: routing.resolvedEndpoint,
        timeoutMs,
        activeSignal,
        fetchImpl
    });

    return await finalizeDecisionResult({
        rawResult,
        respondingModel,
        respondingModels,
        requestedModel: routing.resolvedModel,
        postProcess,
        formatId,
        allowCalibrationFallback,
        question,
        state: escalationState,
        choices: validChoices,
        activeSignal
    });
}

async function executeSystemOneMixedOrderBatch({
    state,
    items,
    options,
    activeSignal
}) {
    const wireQuestions = {};
    const decodePlan = [];
    const usedWireKeys = new Set();
    const reservedOneOrderIndices = new Map();

    // Reserve unique, non-reserved 1-order keys upfront so synthetic 2-order keys never collide.
    for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const orders = item.orders ?? 1;
        if (orders === 1 && typeof item.key === 'string' && item.key.length > 0 && !RESERVED_KEYS.has(item.key) && !usedWireKeys.has(item.key)) {
            usedWireKeys.add(item.key);
            reservedOneOrderIndices.set(idx, item.key);
        }
    }

    const allocateUniqueWireKey = (preferred) => {
        if (!RESERVED_KEYS.has(preferred) && !usedWireKeys.has(preferred)) {
            usedWireKeys.add(preferred);
            return preferred;
        }
        let nonce = 1;
        while (usedWireKeys.has(`${preferred}_${nonce}`)) {
            nonce++;
        }
        const chosen = `${preferred}_${nonce}`;
        usedWireKeys.add(chosen);
        return chosen;
    };

    for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const q = item.wireQuestion;
        const orders = item.orders ?? 1;
        if (orders !== 1 && orders !== 2) {
            throw new RangeError(`Invalid orders value "${orders}" for question "${item.key}" (expected 1 or 2)`);
        }
        if (orders === 2) {
            const sub = buildTwoOrderWireQuestions(fromSafeEntries([[item.key, q]]));
            const renamedFwd = allocateUniqueWireKey(`__b_${idx}_f`);
            const renamedRev = sub.plan[0].revKey ? allocateUniqueWireKey(`__b_${idx}_r`) : null;
            Object.defineProperty(wireQuestions, renamedFwd, {
                value: sub.wireQuestions[sub.plan[0].fwdKey],
                enumerable: true,
                writable: true,
                configurable: true
            });
            if (renamedRev) {
                Object.defineProperty(wireQuestions, renamedRev, {
                    value: sub.wireQuestions[sub.plan[0].revKey],
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
            decodePlan.push({
                item,
                orders: 2,
                subPlan: [{ ...sub.plan[0], fwdKey: renamedFwd, revKey: renamedRev }]
            });
        } else {
            const wireKey = reservedOneOrderIndices.has(idx)
                ? reservedOneOrderIndices.get(idx)
                : allocateUniqueWireKey(`__s1w_${idx}_0`);
            Object.defineProperty(wireQuestions, wireKey, {
                value: q,
                enumerable: true,
                writable: true,
                configurable: true
            });
            decodePlan.push({ item, orders: 1, wireKey });
        }
    }

    const res = await systemOne({
        state,
        questions: wireQuestions,
        orders: 1,
        ...(options.images ? { images: options.images } : {}),
        ...(options.videos ? { videos: options.videos } : {}),
        ...(options.loraScale !== undefined ? { loraScale: options.loraScale } : {}),
        ...(options.loraAdapterId !== undefined ? { loraAdapterId: options.loraAdapterId } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        timeoutMs: options.timeoutMs ?? 15_000,
        signal: activeSignal,
        fetchImpl: options.fetchImpl
    });

    const decoded = new Map();
    for (const entry of decodePlan) {
        if (entry.orders === 2) {
            try {
                const merged = mergeTwoOrderWireAnswers(entry.subPlan, res.answers);
                decoded.set(entry.item.key, merged[entry.item.key]);
            } catch {
                // Isolate single malformed 2-order response so valid sibling answers are preserved.
                decoded.set(entry.item.key, null);
            }
        } else {
            decoded.set(entry.item.key, res.answers?.[entry.wireKey] ?? null);
        }
    }
    return { res, decoded };
}

function resolveBatchItemChoiceSpec(qObj, batchOptions) {
    const hasItemCriteria = Boolean(qObj && Object.hasOwn(qObj, 'criteria') && qObj.criteria !== undefined && qObj.criteria !== null);
    const hasItemChoices = Boolean(qObj && Object.hasOwn(qObj, 'choices') && qObj.choices !== undefined);
    if (hasItemCriteria) {
        return resolveChoiceSpec(undefined, qObj.criteria, { ErrorClass: RangeError, label: 'decideBatch()' });
    }
    if (hasItemChoices) {
        return resolveChoiceSpec(qObj.choices, null, { ErrorClass: RangeError, label: 'decideBatch()' });
    }
    const hasBatchCriteria = batchOptions.criteria !== undefined && batchOptions.criteria !== null;
    if (hasBatchCriteria) {
        return resolveChoiceSpec(undefined, batchOptions.criteria, { ErrorClass: RangeError, label: 'decideBatch()' });
    }
    if (batchOptions.choices !== undefined) {
        return resolveChoiceSpec(batchOptions.choices, null, { ErrorClass: RangeError, label: 'decideBatch()' });
    }
    return { validChoices: ['YES', 'NO'], criteriaMap: null };
}

/**
 * Evaluates a batch of System 1 questions against a shared state concurrently
 * (or in a single `/v1/systemone` forward pass per routing group when `provider="systemone"`).
 *
 * @param {object} params
 * @param {string|object} [params.state] - Shared state context
 * @param {Array<string|{question: string, choices?: string[], criteria?: Record<string, string|null>, orders?: 1|2, calibration?: number|object, confidenceThreshold?: number, abstainLabels?: string[], onLowConfidence?: any}>} params.questions - Questions to evaluate
 * @param {AbortSignal} [params.signal] - Cancel all decisions in this batch.
 * @returns {Promise<Array<{ question: string, choice: string, confidence: number, probabilities: Record<string, number>, latencyMs: number, mode: string }>>}
 */
export async function decideBatch({ state, context, liveInput, inputKey = null, questions = [], ...options } = {}) {
    const activeSignal = inferenceCallerSignal(options.signal);
    activeSignal?.throwIfAborted();
    if (!Array.isArray(questions) || questions.length === 0) return [];
    const defaultOrders = options.orders ?? 1;
    if (defaultOrders !== 1 && defaultOrders !== 2) {
        throw new RangeError('decideBatch() orders must be 1 or 2');
    }

    const effectiveState = state === undefined && liveInput !== undefined
        ? formatLiveLastState({ context, input: liveInput, inputKey })
        : state;

    const hasCustomFetch = typeof options.fetchImpl === 'function' && options.fetchImpl !== globalThis.fetch;
    const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');

    // Normalize and pre-validate every question upfront before dispatching any network calls.
    const prepared = questions.map((q, idx) => {
        const qObj = isPlainRecord(q) ? q : null;
        const questionText = typeof q === 'string' ? q : qObj?.question;
        if (!questionText || typeof questionText !== 'string' || !questionText.trim()) {
            throw new Error('decideBatch() requires non-empty question strings');
        }
        const { validChoices, criteriaMap } = resolveBatchItemChoiceSpec(qObj, options);
        const qOrders = qObj?.orders ?? defaultOrders;
        if (qOrders !== 1 && qOrders !== 2) {
            throw new RangeError('decideBatch() orders must be 1 or 2');
        }
        const itemProvider = qObj?.provider !== undefined ? qObj.provider : options.provider;
        const itemModel = qObj?.model !== undefined ? qObj.model : options.model;
        const itemEndpoint = qObj?.endpoint !== undefined ? qObj.endpoint : options.endpoint;
        const itemLoraScale = qObj?.loraScale !== undefined ? qObj.loraScale : options.loraScale;
        const itemLoraAdapterId = qObj?.loraAdapterId !== undefined ? qObj.loraAdapterId : options.loraAdapterId;
        const itemImages = qObj?.images !== undefined ? qObj.images : options.images;
        const itemVideos = qObj?.videos !== undefined ? qObj.videos : options.videos;
        const validatedLora = validateLoraOptions(itemLoraScale, itemLoraAdapterId, 'decideBatch()');
        const itemTimeoutMs = qObj?.timeoutMs !== undefined ? qObj.timeoutMs : options.timeoutMs;
        const routing = resolveRoutingForCall({ provider: itemProvider, model: itemModel, endpoint: itemEndpoint });
        const media = routing.useSystemOne ? normalizeMediaIdentitySafe(itemImages, itemVideos, idx) : { images: null, videos: null, valid: true };
        const postProcess = resolveEffectiveCalibrationAndPolicy({
            calibration: qObj?.calibration !== undefined ? qObj.calibration : options.calibration,
            confidenceThreshold: qObj?.confidenceThreshold !== undefined ? qObj.confidenceThreshold : options.confidenceThreshold,
            abstainLabels: qObj?.abstainLabels !== undefined ? qObj.abstainLabels : options.abstainLabels,
            onLowConfidence: qObj?.onLowConfidence !== undefined ? qObj.onLowConfidence : options.onLowConfidence,
            escalateFn: qObj?.escalateFn !== undefined ? qObj.escalateFn : options.escalateFn,
            formatId: qObj?.formatId !== undefined ? qObj.formatId : options.formatId,
            model: routing.resolvedModel,
            allowCalibrationFallback: qObj?.allowCalibrationFallback !== undefined
                ? qObj.allowCalibrationFallback
                : options.allowCalibrationFallback
        });
        return {
            idx,
            key: `q_${idx}`,
            qObj,
            questionText,
            choices: validChoices,
            criteriaMap,
            orders: qOrders,
            provider: itemProvider,
            model: itemModel,
            endpoint: itemEndpoint,
            loraScale: validatedLora.loraScale,
            loraAdapterId: validatedLora.loraAdapterId,
            images: itemImages,
            videos: itemVideos,
            media,
            timeoutMs: itemTimeoutMs,
            formatId: qObj?.formatId !== undefined ? qObj.formatId : (options.formatId ?? null),
            allowCalibrationFallback: Boolean(
                qObj?.allowCalibrationFallback !== undefined
                    ? qObj.allowCalibrationFallback
                    : options.allowCalibrationFallback
            ),
            routing,
            postProcess,
            wireQuestion: {
                type: 'choice',
                instructions: questionText,
                criteria: criteriaMap
                    || (qOrders === 2 && needsOrderPreservingWireKeys(validChoices)
                        ? validChoices
                        : fromSafeEntries(validChoices.map((c) => [c, null])))
            }
        };
    });

    const dispatchedState = safeSerializeState(effectiveState, {});
    const escalationStateBase = prepared.some((item) => item.postProcess.policy?.kind === 'escalate_policy')
        ? snapshotStateForEscalation(effectiveState)
        : effectiveState;
    const results = new Array(prepared.length);
    const systemOneGroups = new Map();
    const otherItems = [];

    for (const item of prepared) {
        if (item.routing.useSystemOne && !isOfflineMock) {
            const routeKey = safeCanonicalJson([
                item.routing.resolvedEndpoint,
                item.routing.resolvedModel,
                item.loraScale ?? null,
                item.loraAdapterId ?? null,
                item.media.valid ? item.media.images : { invalidMediaIdx: item.media.fallbackTag },
                item.media.valid ? item.media.videos : null
            ]);
            if (!systemOneGroups.has(routeKey)) {
                systemOneGroups.set(routeKey, []);
            }
            systemOneGroups.get(routeKey).push(item);
        } else {
            otherItems.push(item);
        }
    }

    for (const group of systemOneGroups.values()) {
        const first = group[0];
        let batchRes = null;
        let decoded = null;
        try {
            const out = await executeSystemOneMixedOrderBatch({
                state: dispatchedState,
                items: group,
                options: {
                    ...options,
                    model: first.routing.resolvedModel,
                    endpoint: first.routing.resolvedEndpoint,
                    loraScale: first.loraScale,
                    loraAdapterId: first.loraAdapterId,
                    images: first.media.valid ? first.media.images : first.images,
                    videos: first.media.valid ? first.media.videos : first.videos,
                    timeoutMs: first.timeoutMs ?? 15_000,
                    fetchImpl: options.fetchImpl ?? globalThis.fetch
                },
                activeSignal
            });
            batchRes = out.res;
            decoded = out.decoded;
            activeSignal?.throwIfAborted();
        } catch (err) {
            activeSignal?.throwIfAborted();
            if (isFailClosedDecisionError(err)) {
                throw err;
            }
        }

        for (const item of group) {
            const rawAns = decoded ? decoded.get(item.key) : null;
            const parsed = rawAns ? extractSafeChoiceResult(rawAns, item.choices) : null;
            let rawEntry;
            let respondingModel = null;
            if (parsed) {
                rawEntry = {
                    ...parsed,
                    ...(typeof rawAns?.orderDelta === 'number' ? { orderDelta: rawAns.orderDelta } : {}),
                    ...(item.orders === 2 ? { orders: 2 } : {}),
                    latencyMs: batchRes.latencyMs,
                    mode: 'systemone'
                };
                respondingModel = batchRes.model || null;
            } else {
                const det = evaluateDeterministicDecision(dispatchedState, item.questionText, item.choices);
                rawEntry = {
                    ...det,
                    ...(item.orders === 2 ? { orders: 2, orderDelta: 0 } : {}),
                    latencyMs: batchRes ? batchRes.latencyMs : 0,
                    mode: 'deterministic_fallback'
                };
            }

            const finalized = await finalizeDecisionResult({
                rawResult: rawEntry,
                respondingModel,
                requestedModel: item.routing.resolvedModel,
                postProcess: item.postProcess,
                formatId: item.formatId,
                allowCalibrationFallback: item.allowCalibrationFallback,
                question: item.questionText,
                state: escalationStateBase,
                choices: item.choices,
                activeSignal
            });
            results[item.idx] = { question: item.questionText, ...finalized };
        }
    }

    if (otherItems.length > 0) {
        await Promise.all(
            otherItems.map(async (item) => {
                const { result: rawEntry, respondingModel, respondingModels } = await runDecideRaw({
                    effectiveState: dispatchedState,
                    question: item.questionText,
                    validChoices: item.choices,
                    criteriaMap: item.criteriaMap,
                    orders: item.orders,
                    loraScale: item.loraScale,
                    loraAdapterId: item.loraAdapterId,
                    images: item.media.valid ? item.media.images : item.images,
                    videos: item.media.valid ? item.media.videos : item.videos,
                    routing: item.routing,
                    model: item.routing.resolvedModel,
                    endpoint: item.routing.resolvedEndpoint,
                    timeoutMs: item.timeoutMs ?? 2500,
                    activeSignal,
                    fetchImpl: options.fetchImpl ?? globalThis.fetch
                });
                const finalized = await finalizeDecisionResult({
                    rawResult: rawEntry,
                    respondingModel,
                    respondingModels,
                    requestedModel: item.routing.resolvedModel,
                    postProcess: item.postProcess,
                    formatId: item.formatId,
                    allowCalibrationFallback: item.allowCalibrationFallback,
                    question: item.questionText,
                    state: escalationStateBase,
                    choices: item.choices,
                    activeSignal
                });
                results[item.idx] = { question: item.questionText, ...finalized };
            })
        );
    }

    return results;
}

/**
 * Creates a stateful System 1 decider with bounded LRU caching for O(1) sub-millisecond repeat checks.
 * Caches raw inference outputs keyed by resolved routing and canonical cycle-safe state, while
 * always running calibration and `onLowConfidence` escalation policies live on every call (including hits).
 *
 * @param {object} [defaultConfig]
 * @param {number} [defaultConfig.maxCacheSize=256]
 */
export function createSystem1Decider(defaultConfig = {}) {
    const rawMax = defaultConfig.maxCacheSize ?? 256;
    const maxCacheSize = Number.isInteger(rawMax) && rawMax >= 0 ? rawMax : 256;
    const cache = new Map();

    function mergeCallOptions(base, override) {
        const merged = { ...omitUndefined(base), ...omitUndefined(override) };
        const overrideHasChoices = Boolean(override && Object.hasOwn(override, 'choices') && override.choices !== undefined);
        const overrideHasCriteria = Boolean(override && Object.hasOwn(override, 'criteria') && override.criteria !== undefined && override.criteria !== null);
        if (overrideHasChoices && !overrideHasCriteria) {
            merged.criteria = null;
        }
        return merged;
    }

    function computeRawCacheKey(merged, effectiveState, wireState, validChoices, criteriaMap, routing, validatedLora, media) {
        try {
            if (routing.useSystemOne && media && !media.valid) {
                return null;
            }
            const cycleMeta = { hasCycle: false };
            const canonicalState = normalizeByValue(effectiveState ?? null, new WeakSet(), 0, cycleMeta);
            const raw = safeCanonicalJson({
                wireState,
                canonicalState,
                hasCycle: cycleMeta.hasCycle,
                question: merged.question,
                choices: validChoices,
                criteria: criteriaMap || null,
                provider: routing.resolvedProvider,
                model: routing.resolvedModel,
                endpoint: routing.resolvedEndpoint,
                orders: merged.orders ?? 1,
                loraScale: validatedLora.loraScale,
                loraAdapterId: validatedLora.loraAdapterId,
                images: routing.useSystemOne ? (media?.images ?? null) : null,
                videos: routing.useSystemOne ? (media?.videos ?? null) : null
            });
            return crypto.createHash('sha256').update(raw).digest('hex');
        } catch {
            // Bypass cache rather than collapsing distinct states or media to a colliding key.
            return null;
        }
    }

    function shouldCacheRaw(rawResult, merged) {
        if (maxCacheSize <= 0 || !rawResult) return false;
        const hasCustomFetch = typeof merged?.fetchImpl === 'function' && merged.fetchImpl !== globalThis.fetch;
        const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');
        if (rawResult.mode === 'deterministic_fallback' && !isOfflineMock) return false;
        return true;
    }

    function storeInCache(key, entry) {
        if (!key) return;
        if (cache.has(key)) {
            cache.delete(key);
        } else if (cache.size >= maxCacheSize) {
            const oldestKey = cache.keys().next().value;
            cache.delete(oldestKey);
        }
        cache.set(key, {
            result: cloneDecisionResult(entry.result),
            respondingModel: entry.respondingModel || null,
            respondingModels: Array.isArray(entry.respondingModels) ? [...entry.respondingModels] : null
        });
    }

    return {
        async decide(params = {}) {
            const merged = mergeCallOptions(defaultConfig, params);
            if (!merged.question || typeof merged.question !== 'string' || !merged.question.trim()) {
                throw new Error('decide() requires a non-empty question string');
            }
            const orders = merged.orders ?? 1;
            if (orders !== 1 && orders !== 2) {
                throw new RangeError('decide() orders must be 1 or 2');
            }

            const { validChoices, criteriaMap } = resolveChoiceSpec(merged.choices, merged.criteria, { ErrorClass: RangeError, label: 'decide()' });
            const validatedLora = validateLoraOptions(merged.loraScale, merged.loraAdapterId, 'decide()');
            const routing = resolveRoutingForCall({ provider: merged.provider, model: merged.model, endpoint: merged.endpoint });
            const postProcess = resolveEffectiveCalibrationAndPolicy({
                calibration: merged.calibration,
                confidenceThreshold: merged.confidenceThreshold,
                abstainLabels: merged.abstainLabels,
                onLowConfidence: merged.onLowConfidence,
                escalateFn: merged.escalateFn,
                formatId: merged.formatId,
                model: routing.resolvedModel,
                allowCalibrationFallback: merged.allowCalibrationFallback
            });

            const activeSignal = inferenceCallerSignal(merged.signal);
            activeSignal?.throwIfAborted();

            const effectiveState = merged.state === undefined && merged.liveInput !== undefined
                ? formatLiveLastState({ context: merged.context, input: merged.liveInput, inputKey: merged.inputKey ?? null })
                : merged.state;
            const dispatchedState = safeSerializeState(effectiveState, {});
            const escalationState = postProcess.policy?.kind === 'escalate_policy'
                ? snapshotStateForEscalation(effectiveState)
                : effectiveState;
            const media = routing.useSystemOne
                ? normalizeMediaIdentitySafe(merged.images, merged.videos, 0)
                : { images: null, videos: null, valid: true };

            const key = maxCacheSize > 0
                ? computeRawCacheKey(merged, effectiveState, dispatchedState, validChoices, criteriaMap, routing, validatedLora, media)
                : null;

            if (key && cache.has(key)) {
                const hit = cache.get(key);
                cache.delete(key);
                cache.set(key, hit);
                const rawHit = cloneDecisionResult(hit.result);
                rawHit.latencyMs = 0;
                const finalized = await finalizeDecisionResult({
                    rawResult: rawHit,
                    respondingModel: hit.respondingModel,
                    respondingModels: hit.respondingModels,
                    requestedModel: routing.resolvedModel,
                    postProcess,
                    formatId: merged.formatId,
                    allowCalibrationFallback: merged.allowCalibrationFallback,
                    question: merged.question,
                    state: escalationState,
                    choices: validChoices,
                    activeSignal
                });
                return { ...cloneDecisionResult(finalized), cached: !finalized.escalated };
            }

            const rawOut = await runDecideRaw({
                effectiveState: dispatchedState,
                question: merged.question,
                validChoices,
                criteriaMap,
                orders,
                loraScale: validatedLora.loraScale,
                loraAdapterId: validatedLora.loraAdapterId,
                images: media.valid ? media.images : merged.images,
                videos: media.valid ? media.videos : merged.videos,
                routing,
                model: routing.resolvedModel,
                endpoint: routing.resolvedEndpoint,
                timeoutMs: merged.timeoutMs ?? 2500,
                activeSignal,
                fetchImpl: merged.fetchImpl ?? globalThis.fetch
            });
            activeSignal?.throwIfAborted();

            const finalized = await finalizeDecisionResult({
                rawResult: rawOut.result,
                respondingModel: rawOut.respondingModel,
                respondingModels: rawOut.respondingModels,
                requestedModel: routing.resolvedModel,
                postProcess,
                formatId: merged.formatId,
                allowCalibrationFallback: merged.allowCalibrationFallback,
                question: merged.question,
                state: escalationState,
                choices: validChoices,
                activeSignal
            });
            if (key && !finalized.escalated && shouldCacheRaw(rawOut.result, merged)) {
                storeInCache(key, rawOut);
            }
            return { ...cloneDecisionResult(finalized), cached: false };
        },
        async decideBatch(params = {}) {
            const { questions = [], ...restOpts } = params || {};
            const batchBase = mergeCallOptions(defaultConfig, restOpts);
            const activeSignal = inferenceCallerSignal(batchBase.signal);
            activeSignal?.throwIfAborted();
            if (!Array.isArray(questions) || questions.length === 0) return [];
            const defaultOrders = batchBase.orders ?? 1;
            if (defaultOrders !== 1 && defaultOrders !== 2) {
                throw new RangeError('decideBatch() orders must be 1 or 2');
            }

            const effectiveState = batchBase.state === undefined && batchBase.liveInput !== undefined
                ? formatLiveLastState({ context: batchBase.context, input: batchBase.liveInput, inputKey: batchBase.inputKey ?? null })
                : batchBase.state;
            // Snapshot wire state upfront so mutations during one routing group cannot alter another group's payload.
            const dispatchedState = safeSerializeState(effectiveState, {});
            const escalationStateBase = snapshotStateForEscalation(effectiveState);

            const hasCustomFetch = typeof batchBase.fetchImpl === 'function' && batchBase.fetchImpl !== globalThis.fetch;
            const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');

            const results = new Array(questions.length);
            const preparedItems = [];

            for (let i = 0; i < questions.length; i++) {
                const q = questions[i];
                const qObj = isPlainRecord(q) ? q : null;
                const questionText = typeof q === 'string' ? q : qObj?.question;
                if (!questionText || typeof questionText !== 'string' || !questionText.trim()) {
                    throw new Error('decideBatch() requires non-empty question strings');
                }
                const merged = mergeCallOptions(batchBase, qObj ? { ...qObj, question: questionText } : { question: questionText });
                const orders = merged.orders ?? defaultOrders;
                if (orders !== 1 && orders !== 2) {
                    throw new RangeError('decideBatch() orders must be 1 or 2');
                }
                const { validChoices, criteriaMap } = resolveChoiceSpec(merged.choices, merged.criteria, { ErrorClass: RangeError, label: 'decideBatch()' });
                const validatedLora = validateLoraOptions(merged.loraScale, merged.loraAdapterId, 'decideBatch()');
                const routing = resolveRoutingForCall({ provider: merged.provider, model: merged.model, endpoint: merged.endpoint });
                const media = routing.useSystemOne
                    ? normalizeMediaIdentitySafe(merged.images, merged.videos, i)
                    : { images: null, videos: null, valid: true };
                const postProcess = resolveEffectiveCalibrationAndPolicy({
                    calibration: merged.calibration,
                    confidenceThreshold: merged.confidenceThreshold,
                    abstainLabels: merged.abstainLabels,
                    onLowConfidence: merged.onLowConfidence,
                    escalateFn: merged.escalateFn,
                    formatId: merged.formatId,
                    model: routing.resolvedModel,
                    allowCalibrationFallback: merged.allowCalibrationFallback
                });
                const key = maxCacheSize > 0
                    ? computeRawCacheKey(merged, effectiveState, dispatchedState, validChoices, criteriaMap, routing, validatedLora, media)
                    : null;
                preparedItems.push({
                    idx: i,
                    key,
                    questionText,
                    merged,
                    orders,
                    validChoices,
                    criteriaMap,
                    validatedLora,
                    media,
                    routing,
                    postProcess
                });
            }

            const misses = [];
            for (const item of preparedItems) {
                if (item.key && cache.has(item.key)) {
                    const hit = cache.get(item.key);
                    cache.delete(item.key);
                    cache.set(item.key, hit);
                    const rawHit = cloneDecisionResult(hit.result);
                    rawHit.latencyMs = 0;
                    const finalized = await finalizeDecisionResult({
                        rawResult: rawHit,
                        respondingModel: hit.respondingModel,
                        respondingModels: hit.respondingModels,
                        requestedModel: item.routing.resolvedModel,
                        postProcess: item.postProcess,
                        formatId: item.merged.formatId,
                        allowCalibrationFallback: item.merged.allowCalibrationFallback,
                        question: item.questionText,
                        state: escalationStateBase,
                        choices: item.validChoices,
                        activeSignal
                    });
                    results[item.idx] = { question: item.questionText, ...cloneDecisionResult(finalized), cached: !finalized.escalated };
                } else {
                    misses.push(item);
                }
            }

            if (misses.length > 0) {
                const systemOneGroups = new Map();
                const otherMisses = [];

                for (const item of misses) {
                    if (item.routing.useSystemOne && !isOfflineMock) {
                        const routeKey = safeCanonicalJson([
                            item.routing.resolvedEndpoint,
                            item.routing.resolvedModel,
                            item.validatedLora.loraScale,
                            item.validatedLora.loraAdapterId,
                            item.media.valid ? item.media.images : { invalidMediaIdx: item.media.fallbackTag },
                            item.media.valid ? item.media.videos : null
                        ]);
                        if (!systemOneGroups.has(routeKey)) {
                            systemOneGroups.set(routeKey, []);
                        }
                        systemOneGroups.get(routeKey).push(item);
                    } else {
                        otherMisses.push(item);
                    }
                }

                for (const group of systemOneGroups.values()) {
                    const first = group[0];
                    let batchRes = null;
                    let decoded = null;
                    const wireItems = group.map((item, gIdx) => ({
                        key: `m_${gIdx}`,
                        item,
                        orders: item.orders,
                        wireQuestion: {
                            type: 'choice',
                            instructions: item.questionText,
                            criteria: item.criteriaMap
                                || (item.orders === 2 && needsOrderPreservingWireKeys(item.validChoices)
                                    ? item.validChoices
                                    : fromSafeEntries(item.validChoices.map((c) => [c, null])))
                        }
                    }));
                    try {
                        const out = await executeSystemOneMixedOrderBatch({
                            state: dispatchedState,
                            items: wireItems,
                            options: {
                                ...batchBase,
                                model: first.routing.resolvedModel,
                                endpoint: first.routing.resolvedEndpoint,
                                loraScale: first.validatedLora.loraScale,
                                loraAdapterId: first.validatedLora.loraAdapterId,
                                images: first.media.valid ? first.media.images : first.merged.images,
                                videos: first.media.valid ? first.media.videos : first.merged.videos,
                                timeoutMs: first.merged.timeoutMs ?? 15_000,
                                fetchImpl: batchBase.fetchImpl ?? globalThis.fetch
                            },
                            activeSignal
                        });
                        batchRes = out.res;
                        decoded = out.decoded;
                        activeSignal?.throwIfAborted();
                    } catch (err) {
                        activeSignal?.throwIfAborted();
                        if (isFailClosedDecisionError(err)) {
                            throw err;
                        }
                    }

                    for (const w of wireItems) {
                        const { item } = w;
                        const rawAns = decoded ? decoded.get(w.key) : null;
                        const parsed = rawAns ? extractSafeChoiceResult(rawAns, item.validChoices) : null;
                        let rawEntry;
                        let respondingModel = null;
                        if (parsed) {
                            rawEntry = {
                                ...parsed,
                                ...(typeof rawAns?.orderDelta === 'number' ? { orderDelta: rawAns.orderDelta } : {}),
                                ...(item.orders === 2 ? { orders: 2 } : {}),
                                latencyMs: batchRes.latencyMs,
                                mode: 'systemone'
                            };
                            respondingModel = batchRes.model || null;
                        } else {
                            const det = evaluateDeterministicDecision(dispatchedState, item.questionText, item.validChoices);
                            rawEntry = {
                                ...det,
                                ...(item.orders === 2 ? { orders: 2, orderDelta: 0 } : {}),
                                latencyMs: batchRes ? batchRes.latencyMs : 0,
                                mode: 'deterministic_fallback'
                            };
                        }
                        const finalized = await finalizeDecisionResult({
                            rawResult: rawEntry,
                            respondingModel,
                            requestedModel: item.routing.resolvedModel,
                            postProcess: item.postProcess,
                            formatId: item.merged.formatId,
                            allowCalibrationFallback: item.merged.allowCalibrationFallback,
                            question: item.questionText,
                            state: escalationStateBase,
                            choices: item.validChoices,
                            activeSignal
                        });
                        if (item.key && !finalized.escalated && shouldCacheRaw(rawEntry, item.merged)) {
                            storeInCache(item.key, { result: rawEntry, respondingModel });
                        }
                        results[item.idx] = { question: item.questionText, ...cloneDecisionResult(finalized), cached: false };
                    }
                }

                if (otherMisses.length > 0) {
                    await Promise.all(
                        otherMisses.map(async (item) => {
                            const rawOut = await runDecideRaw({
                                effectiveState: dispatchedState,
                                question: item.questionText,
                                validChoices: item.validChoices,
                                criteriaMap: item.criteriaMap,
                                orders: item.orders,
                                loraScale: item.validatedLora.loraScale,
                                loraAdapterId: item.validatedLora.loraAdapterId,
                                images: item.media.valid ? item.media.images : item.merged.images,
                                videos: item.media.valid ? item.media.videos : item.merged.videos,
                                routing: item.routing,
                                model: item.routing.resolvedModel,
                                endpoint: item.routing.resolvedEndpoint,
                                timeoutMs: item.merged.timeoutMs ?? 2500,
                                activeSignal,
                                fetchImpl: item.merged.fetchImpl ?? globalThis.fetch
                            });
                            const finalized = await finalizeDecisionResult({
                                rawResult: rawOut.result,
                                respondingModel: rawOut.respondingModel,
                                respondingModels: rawOut.respondingModels,
                                requestedModel: item.routing.resolvedModel,
                                postProcess: item.postProcess,
                                formatId: item.merged.formatId,
                                allowCalibrationFallback: item.merged.allowCalibrationFallback,
                                question: item.questionText,
                                state: escalationStateBase,
                                choices: item.validChoices,
                                activeSignal
                            });
                            if (item.key && !finalized.escalated && shouldCacheRaw(rawOut.result, item.merged)) {
                                storeInCache(item.key, rawOut);
                            }
                            results[item.idx] = { question: item.questionText, ...cloneDecisionResult(finalized), cached: false };
                        })
                    );
                }
            }
            return results;
        },
        clearCache() {
            cache.clear();
        },
        getCacheSize() {
            return cache.size;
        }
    };
}

// ============================================================================
// Declarative Short-Circuit Decision Graphs (Batched Stage Execution)
// ============================================================================

const COMPILED_GRAPH_INTERNALS = new WeakMap();

function cloneTypedBufferView(view) {
    if (Buffer.isBuffer(view)) {
        return Buffer.from(view);
    }
    const copyBuf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    return new view.constructor(copyBuf);
}

const LITERAL_SNAPSHOT_OBJECTS = new WeakSet();

function snapshotStateForEscalation(value) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    try {
        return cloneRuntimeSnapshotValue(value);
    } catch {
        const serialized = safeSerializeState(value, {});
        try {
            return JSON.parse(serialized);
        } catch {
            return serialized;
        }
    }
}

function cloneNonPlainAsDataSnapshot(value, cloneChild, seen, depth, { freeze = false, memo = null } = {}) {
    const out = {};
    LITERAL_SNAPSHOT_OBJECTS.add(out);
    if (seen instanceof WeakMap) {
        seen.set(value, out);
    }
    if (memo instanceof WeakMap) {
        memo.set(value, out);
    }
    const keys = new Set(Object.keys(value));
    let proto = Object.getPrototypeOf(value);
    while (proto && proto !== Object.prototype) {
        for (const name of Object.getOwnPropertyNames(proto)) {
            if (name === 'constructor' || RESERVED_KEYS.has(name)) continue;
            const desc = Object.getOwnPropertyDescriptor(proto, name);
            if (desc && typeof desc.get === 'function') {
                keys.add(name);
            }
        }
        proto = Object.getPrototypeOf(proto);
    }
    for (const k of keys) {
        let propVal;
        try {
            propVal = value[k];
        } catch {
            continue;
        }
        if (typeof propVal === 'function') continue;
        Object.defineProperty(out, k, {
            value: cloneChild(propVal, seen, depth + 1, memo),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return freeze ? Object.freeze(out) : out;
}

function deepCloneFrozenData(value, active = new WeakSet(), depth = 0, memo = new WeakMap()) {
    if (depth > MAX_NORMALIZE_DEPTH) {
        throw new DecisionGraphError(`Decision graph definition exceeds maximum nesting depth (${MAX_NORMALIZE_DEPTH})`);
    }
    if (typeof value === 'function') return undefined;
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (active.has(value)) {
        throw new DecisionGraphError('Decision graph definition must not contain circular references');
    }
    if (memo.has(value)) return memo.get(value);
    active.add(value);
    try {
        if (value instanceof Date) {
            const copy = new Date(value.getTime());
            memo.set(value, copy);
            return copy;
        }
        if (value instanceof RegExp) {
            const copy = new RegExp(value.source, value.flags);
            memo.set(value, copy);
            return copy;
        }
        if (value instanceof URL) {
            const copy = new URL(value.href);
            memo.set(value, copy);
            return copy;
        }
        if (value instanceof Error) {
            const errCopy = new Error(value.message);
            errCopy.name = value.name;
            if (Object.hasOwn(value, 'cause')) {
                Object.defineProperty(errCopy, 'cause', {
                    value: deepCloneFrozenData(value.cause, active, depth + 1, memo),
                    enumerable: false,
                    writable: true,
                    configurable: true
                });
            }
            for (const k of Object.keys(value)) {
                const propVal = value[k];
                if (typeof propVal === 'function') continue;
                Object.defineProperty(errCopy, k, {
                    value: deepCloneFrozenData(propVal, active, depth + 1, memo),
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
            const frozen = Object.freeze(errCopy);
            memo.set(value, frozen);
            return frozen;
        }
        if (value instanceof ArrayBuffer) {
            const copy = value.slice(0);
            memo.set(value, copy);
            return copy;
        }
        if (ArrayBuffer.isView(value)) {
            const copy = cloneTypedBufferView(value);
            memo.set(value, copy);
            return copy;
        }
        if (value instanceof Map) {
            const out = new Map();
            for (const [k, v] of value.entries()) {
                if (typeof k === 'function' || typeof v === 'function') continue;
                out.set(deepCloneFrozenData(k, active, depth + 1, memo), deepCloneFrozenData(v, active, depth + 1, memo));
            }
            memo.set(value, out);
            return out;
        }
        if (value instanceof Set) {
            const out = new Set();
            for (const v of value.values()) {
                if (typeof v === 'function') continue;
                out.add(deepCloneFrozenData(v, active, depth + 1, memo));
            }
            memo.set(value, out);
            return out;
        }
        if (Array.isArray(value)) {
            const frozen = Object.freeze(
                value.map((item) => (typeof item === 'function' ? undefined : deepCloneFrozenData(item, active, depth + 1, memo)))
            );
            memo.set(value, frozen);
            return frozen;
        }
        if (isPlainRecord(value)) {
            const entries = [];
            let omittedFunction = false;
            for (const k of Object.keys(value)) {
                const propVal = value[k];
                if (typeof propVal === 'function') {
                    omittedFunction = true;
                    continue;
                }
                entries.push([k, deepCloneFrozenData(propVal, active, depth + 1, memo)]);
            }
            const frozen = Object.freeze(fromSafeEntries(entries));
            if (LITERAL_SNAPSHOT_OBJECTS.has(value) || omittedFunction) {
                LITERAL_SNAPSHOT_OBJECTS.add(frozen);
            }
            memo.set(value, frozen);
            return frozen;
        }
        const snapped = cloneNonPlainAsDataSnapshot(value, deepCloneFrozenData, active, depth, { freeze: true, memo });
        memo.set(value, snapped);
        return snapped;
    } finally {
        active.delete(value);
    }
}

function cloneRuntimeSnapshotValue(value, seen = new WeakMap(), depth = 0) {
    if (typeof value === 'function') {
        return undefined;
    }
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (depth > MAX_NORMALIZE_DEPTH) {
        throw new RangeError(`Runtime snapshot exceeded maximum nesting depth (${MAX_NORMALIZE_DEPTH})`);
    }
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) {
        const copy = new Date(value.getTime());
        seen.set(value, copy);
        return copy;
    }
    if (value instanceof RegExp) {
        const copy = new RegExp(value.source, value.flags);
        seen.set(value, copy);
        return copy;
    }
    if (value instanceof URL) {
        const copy = new URL(value.href);
        seen.set(value, copy);
        return copy;
    }
    if (value instanceof Error) {
        const errCopy = new Error(value.message);
        errCopy.name = value.name;
        seen.set(value, errCopy);
        if (Object.hasOwn(value, 'cause')) {
            Object.defineProperty(errCopy, 'cause', {
                value: cloneRuntimeSnapshotValue(value.cause, seen, depth + 1),
                enumerable: false,
                writable: true,
                configurable: true
            });
        }
        for (const k of Object.keys(value)) {
            const propVal = value[k];
            if (typeof propVal === 'function') continue;
            Object.defineProperty(errCopy, k, {
                value: cloneRuntimeSnapshotValue(propVal, seen, depth + 1),
                enumerable: true,
                writable: true,
                configurable: true
            });
        }
        return errCopy;
    }
    if (value instanceof ArrayBuffer) {
        const copy = value.slice(0);
        seen.set(value, copy);
        return copy;
    }
    if (ArrayBuffer.isView(value)) {
        const copy = cloneTypedBufferView(value);
        seen.set(value, copy);
        return copy;
    }
    if (value instanceof Map) {
        const out = new Map();
        seen.set(value, out);
        for (const [k, v] of value.entries()) {
            if (typeof k === 'function' || typeof v === 'function') continue;
            out.set(cloneRuntimeSnapshotValue(k, seen, depth + 1), cloneRuntimeSnapshotValue(v, seen, depth + 1));
        }
        return out;
    }
    if (value instanceof Set) {
        const out = new Set();
        seen.set(value, out);
        for (const v of value.values()) {
            if (typeof v === 'function') continue;
            out.add(cloneRuntimeSnapshotValue(v, seen, depth + 1));
        }
        return out;
    }
    if (Array.isArray(value)) {
        const out = [];
        seen.set(value, out);
        for (const item of value) {
            out.push(typeof item === 'function' ? undefined : cloneRuntimeSnapshotValue(item, seen, depth + 1));
        }
        return out;
    }
    if (isPlainRecord(value)) {
        const out = {};
        seen.set(value, out);
        for (const k of Object.keys(value)) {
            const propVal = value[k];
            if (typeof propVal === 'function') continue;
            Object.defineProperty(out, k, {
                value: cloneRuntimeSnapshotValue(propVal, seen, depth + 1),
                enumerable: true,
                writable: true,
                configurable: true
            });
        }
        return out;
    }
    return cloneNonPlainAsDataSnapshot(value, cloneRuntimeSnapshotValue, seen, depth, { freeze: false });
}

function formatDiagValue(value) {
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (typeof value === 'string') return JSON.stringify(value.length > 80 ? `${value.slice(0, 77)}...` : value);
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    try {
        const json = safeCanonicalJson(value);
        return json.length > 100 ? `${json.slice(0, 97)}...` : json;
    } catch {
        return Object.prototype.toString.call(value);
    }
}

function validateConditionSpec(condition, where, outNodes = new Set(), decisionOnlyNodes = new Set(), depth = 0) {
    if (depth > MAX_NORMALIZE_DEPTH) {
        throw new DecisionGraphError(`${where}: "when" condition exceeds maximum nesting depth (${MAX_NORMALIZE_DEPTH})`);
    }
    if (!isPlainRecord(condition)) {
        throw new DecisionGraphError(`${where}: "when" condition must be a plain object`);
    }
    const keys = Object.keys(condition);
    const hasAll = Object.hasOwn(condition, 'all');
    const hasAny = Object.hasOwn(condition, 'any');
    const hasNot = Object.hasOwn(condition, 'not');
    const hasNode = Object.hasOwn(condition, 'node');
    const familyCount = (hasAll ? 1 : 0) + (hasAny ? 1 : 0) + (hasNot ? 1 : 0) + (hasNode ? 1 : 0);

    if (familyCount !== 1) {
        throw new DecisionGraphError(`${where}: "when" condition must specify exactly one of all, any, not, or node`);
    }

    if (hasAll) {
        if (keys.length !== 1 || !Array.isArray(condition.all) || condition.all.length === 0) {
            throw new DecisionGraphError(`${where}: "when.all" must be the sole key and a non-empty array`);
        }
        for (const sub of condition.all) {
            validateConditionSpec(sub, where, outNodes, decisionOnlyNodes, depth + 1);
        }
        return outNodes;
    }
    if (hasAny) {
        if (keys.length !== 1 || !Array.isArray(condition.any) || condition.any.length === 0) {
            throw new DecisionGraphError(`${where}: "when.any" must be the sole key and a non-empty array`);
        }
        for (const sub of condition.any) {
            validateConditionSpec(sub, where, outNodes, decisionOnlyNodes, depth + 1);
        }
        return outNodes;
    }
    if (hasNot) {
        if (keys.length !== 1) {
            throw new DecisionGraphError(`${where}: "when.not" must be the sole key`);
        }
        validateConditionSpec(condition.not, where, outNodes, decisionOnlyNodes, depth + 1);
        return outNodes;
    }

    if (typeof condition.node !== 'string' || !condition.node.trim() || RESERVED_KEYS.has(condition.node)) {
        throw new DecisionGraphError(`${where}: leaf "when" condition requires a valid string "node"`);
    }
    const allowedPreds = ['is', 'in', 'abstained', 'confidenceBelow'];
    const extraKeys = keys.filter((k) => k !== 'node' && !allowedPreds.includes(k));
    if (extraKeys.length > 0) {
        throw new DecisionGraphError(`${where}: leaf "when" condition has unknown key(s): ${extraKeys.join(', ')}`);
    }
    const predicates = allowedPreds.filter((k) => Object.hasOwn(condition, k));
    if (predicates.length !== 1) {
        throw new DecisionGraphError(
            `${where}: leaf "when" condition on "${condition.node}" must specify exactly one of is, in, abstained, or confidenceBelow`
        );
    }
    const pred = predicates[0];
    if (pred === 'in' && !Array.isArray(condition.in)) {
        throw new DecisionGraphError(`${where}: "when.in" must be an array`);
    }
    if (pred === 'abstained') {
        if (typeof condition.abstained !== 'boolean') {
            throw new DecisionGraphError(`${where}: "when.abstained" must be a boolean`);
        }
        decisionOnlyNodes.add(condition.node);
    }
    if (pred === 'confidenceBelow') {
        if (typeof condition.confidenceBelow !== 'number' || !Number.isFinite(condition.confidenceBelow)) {
            throw new DecisionGraphError(`${where}: "when.confidenceBelow" must be a finite number`);
        }
        decisionOnlyNodes.add(condition.node);
    }
    outNodes.add(condition.node);
    return outNodes;
}

function assertValidParamName(name, where) {
    if (typeof name !== 'string' || !name.trim() || RESERVED_KEYS.has(name.trim())) {
        throw new DecisionGraphError(`${where}: invalid param name "${String(name)}"`);
    }
}

function isGraphParamRef(value) {
    return isPlainRecord(value) && !LITERAL_SNAPSHOT_OBJECTS.has(value) && Object.hasOwn(value, 'param') && Object.keys(value).length === 1;
}

function collectNodeParamRefs(nodeDef, where) {
    const refs = new Set();
    if (isPlainRecord(nodeDef.context)) {
        for (const [k, v] of Object.entries(nodeDef.context)) {
            if (isGraphParamRef(v)) {
                assertValidParamName(v.param, `${where}.context.${k}`);
                refs.add(v.param);
            }
        }
    }
    for (const field of ['labels', 'choices', 'criteria']) {
        const v = nodeDef[field];
        if (isGraphParamRef(v)) {
            assertValidParamName(v.param, `${where}.${field}`);
            refs.add(v.param);
        }
    }
    return refs;
}

/**
 * Validate and compile a declarative decision graph object, checking node schemas,
 * parameter declarations, predicate-to-node-kind compatibility, dependency references,
 * and iterative topological acyclicity (safe on arbitrarily deep DAGs).
 *
 * @param {object} raw
 * @param {string} [sourceName='graph']
 */
export function validateDecisionGraph(raw, sourceName = 'graph') {
    if (!isPlainRecord(raw)) {
        throw new DecisionGraphError(`${sourceName}: decision graph must be a plain object`);
    }
    const id = typeof raw.graph === 'string' && raw.graph.trim() ? raw.graph.trim() : null;
    if (!id) {
        throw new DecisionGraphError(`${sourceName}: graph requires a non-empty string "graph" identifier`);
    }
    const version = raw.version === undefined ? '1.0.0' : String(raw.version);
    const params = [];
    if (raw.params !== undefined) {
        if (!Array.isArray(raw.params)) {
            throw new DecisionGraphError(`${id}: "params" must be an array of parameter names`);
        }
        for (const p of raw.params) {
            assertValidParamName(p, id);
            if (!params.includes(p)) params.push(p);
        }
    }
    const paramSet = new Set(params);

    if (!isPlainRecord(raw.nodes) || Object.keys(raw.nodes).length === 0) {
        throw new DecisionGraphError(`${id}: graph requires a non-empty "nodes" map`);
    }

    const nodeNames = Object.keys(raw.nodes);
    const nodeNameSet = new Set(nodeNames);
    for (const name of nodeNames) {
        if (!name.trim() || RESERVED_KEYS.has(name)) {
            throw new DecisionGraphError(`${id}: invalid node name "${name}"`);
        }
    }

    const nodes = Object.create(null);
    const depsByNode = new Map();
    const decisionPredChecks = [];

    for (const name of nodeNames) {
        const body = raw.nodes[name];
        const where = `${id}.nodes.${name}`;
        if (!isPlainRecord(body)) {
            throw new DecisionGraphError(`${where}: node definition must be a plain object`);
        }
        const hasQuestion = typeof body.question === 'string' && body.question.trim().length > 0;
        const hasCode = typeof body.code === 'string' && body.code.trim().length > 0;
        if (hasQuestion && hasCode) {
            throw new DecisionGraphError(`${where}: node cannot define both "question" and "code"`);
        }
        if (!hasQuestion && !hasCode) {
            throw new DecisionGraphError(`${where}: node must define either "question" or "code"`);
        }

        const after = [];
        if (body.after !== undefined) {
            if (!Array.isArray(body.after)) {
                throw new DecisionGraphError(`${where}: "after" must be an array of node names`);
            }
            for (const dep of body.after) {
                if (typeof dep !== 'string' || !nodeNameSet.has(dep)) {
                    throw new DecisionGraphError(`${where}: "after" references unknown node "${String(dep)}"`);
                }
                after.push(dep);
            }
        }

        const condNodes = new Set();
        const decisionOnlyNodes = new Set();
        if (body.when !== undefined && body.when !== null) {
            validateConditionSpec(body.when, where, condNodes, decisionOnlyNodes);
        }
        for (const dep of condNodes) {
            if (!nodeNameSet.has(dep)) {
                throw new DecisionGraphError(`${where}: "when" references unknown node "${dep}"`);
            }
        }
        for (const dep of decisionOnlyNodes) {
            decisionPredChecks.push({ where, dep });
        }

        if (body.context !== undefined && body.context !== null && !isPlainRecord(body.context)) {
            throw new DecisionGraphError(`${where}: "context" must be a plain object`);
        }
        if (body.abstainLabels !== undefined && body.abstainLabels !== null && !Array.isArray(body.abstainLabels)) {
            throw new DecisionGraphError(`${where}: "abstainLabels" must be an array of strings`);
        }

        const usedParams = collectNodeParamRefs(body, where);
        if (raw.params !== undefined) {
            for (const p of usedParams) {
                if (!paramSet.has(p)) {
                    throw new DecisionGraphError(`${where}: uses undeclared param "${p}"`);
                }
            }
        } else {
            for (const p of usedParams) {
                if (!paramSet.has(p)) {
                    paramSet.add(p);
                    params.push(p);
                }
            }
        }

        const frozenWhen = body.when !== undefined && body.when !== null ? deepCloneFrozenData(body.when) : null;

        if (hasQuestion) {
            const qType = body.type || 'choice';
            if (qType !== 'choice' && qType !== 'noul' && qType !== 'score') {
                throw new DecisionGraphError(`${where}: unsupported question type "${String(qType)}"`);
            }
            if (body.orders !== undefined && body.orders !== 1 && body.orders !== 2) {
                throw new DecisionGraphError(`${where}: "orders" must be 1 or 2`);
            }
            const nodePolicy = body.onLowConfidence ?? body.on_low_confidence ?? 'return';
            if (nodePolicy !== 'return' && nodePolicy !== 'error') {
                throw new DecisionGraphError(`${where}: inline onLowConfidence must be "return" or "error" (pass escalate() via options.policies)`);
            }
            nodes[name] = Object.freeze({
                name,
                kind: 'decision',
                type: qType,
                question: body.question.trim(),
                choices: body.choices !== undefined && body.choices !== null ? deepCloneFrozenData(body.choices) : null,
                criteria: body.criteria !== undefined && body.criteria !== null ? deepCloneFrozenData(body.criteria) : null,
                labels: body.labels !== undefined && body.labels !== null ? deepCloneFrozenData(body.labels) : null,
                context: body.context !== undefined && body.context !== null ? deepCloneFrozenData(body.context) : null,
                orders: body.orders ?? null,
                calibration: body.calibration !== undefined && body.calibration !== null ? deepCloneFrozenData(body.calibration) : null,
                confidenceThreshold: body.confidenceThreshold ?? null,
                abstainLabels: Array.isArray(body.abstainLabels) ? Object.freeze(body.abstainLabels.map(String)) : Object.freeze([]),
                onLowConfidence: nodePolicy,
                when: frozenWhen,
                after: Object.freeze(after)
            });
        } else {
            const codeName = body.code.trim();
            if (RESERVED_KEYS.has(codeName)) {
                throw new DecisionGraphError(`${where}: reserved code handler name "${codeName}" is not allowed`);
            }
            nodes[name] = Object.freeze({
                name,
                kind: 'code',
                code: codeName,
                when: frozenWhen,
                after: Object.freeze(after)
            });
        }

        depsByNode.set(name, Object.freeze([...new Set([...condNodes, ...after])].sort()));
    }

    // Verify decision-only predicates (`abstained`, `confidenceBelow`) never reference code nodes
    for (const { where, dep } of decisionPredChecks) {
        if (nodes[dep]?.kind !== 'decision') {
            throw new DecisionGraphError(`${where}: "when" predicate on "${dep}" requires a decision node, but "${dep}" is a code node`);
        }
    }

    const outputs = raw.outputs === undefined ? [...nodeNames] : raw.outputs;
    if (!Array.isArray(outputs) || outputs.length === 0) {
        throw new DecisionGraphError(`${id}: "outputs" must be a non-empty array of node names`);
    }
    for (const outName of outputs) {
        if (typeof outName !== 'string' || !nodeNameSet.has(outName)) {
            throw new DecisionGraphError(`${id}: "outputs" references unknown node "${String(outName)}"`);
        }
    }

    // Iterative DFS topological sort (O(V+E), stack-safe on arbitrarily deep DAGs)
    const order = [];
    const visitState = new Map();
    const activePath = [];
    const activeIndex = new Map();

    for (const startNode of nodeNames) {
        if (visitState.get(startNode) === 'done') continue;
        const stack = [{ name: startNode, deps: depsByNode.get(startNode), idx: 0 }];
        visitState.set(startNode, 'active');
        activeIndex.set(startNode, activePath.length);
        activePath.push(startNode);

        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            if (frame.idx < frame.deps.length) {
                const dep = frame.deps[frame.idx++];
                const st = visitState.get(dep);
                if (st === 'done') continue;
                if (st === 'active') {
                    const cycleStart = activeIndex.get(dep) ?? 0;
                    const cyclePath = [...activePath.slice(cycleStart), dep].join(' -> ');
                    throw new DecisionGraphError(`${id}: decision graph contains a cycle: ${cyclePath}`, { cycle: cyclePath });
                }
                visitState.set(dep, 'active');
                activeIndex.set(dep, activePath.length);
                activePath.push(dep);
                stack.push({ name: dep, deps: depsByNode.get(dep), idx: 0 });
            } else {
                stack.pop();
                activePath.pop();
                activeIndex.delete(frame.name);
                visitState.set(frame.name, 'done');
                order.push(frame.name);
            }
        }
    }

    const privateNodes = Object.create(null);
    for (const name of nodeNames) {
        privateNodes[name] = deepCloneFrozenData(nodes[name]);
    }
    const publicDeps = new Map(Array.from(depsByNode.entries(), ([k, v]) => [k, new Set(v)]));
    const compiled = Object.freeze({
        id,
        version,
        params: Object.freeze([...params]),
        nodes: Object.freeze(nodes),
        outputs: Object.freeze([...outputs]),
        order: Object.freeze(order),
        dependencies: publicDeps
    });
    COMPILED_GRAPH_INTERNALS.set(compiled, {
        depsByNode: new Map(Array.from(depsByNode.entries(), ([k, v]) => [k, v])),
        nodes: Object.freeze(privateNodes)
    });
    return compiled;
}

/**
 * Parse and validate a declarative decision graph from a YAML string or plain object.
 *
 * @param {string|object} source
 * @param {string} [sourceName='graph']
 */
export function parseDecisionGraph(source, sourceName = 'graph') {
    if (typeof source === 'string') {
        const parsed = parseSafeYaml(source);
        if (!parsed.ok) {
            throw new DecisionGraphError(
                `${sourceName}: failed to parse YAML graph: ${parsed.error?.message || 'invalid YAML'}`,
                { yamlError: parsed.error }
            );
        }
        return validateDecisionGraph(parsed.data?.value, sourceName);
    }
    return validateDecisionGraph(source, sourceName);
}

function resolveGraphParamValue(spec, params) {
    if (isGraphParamRef(spec)) {
        return params[spec.param];
    }
    return spec;
}

function evaluateGraphCondition(condition, results, nodesDef) {
    if (!condition) return { ok: true, skipped: false, reason: null };
    if (Object.hasOwn(condition, 'all')) {
        let firstSkipped = null;
        for (const sub of condition.all) {
            const r = evaluateGraphCondition(sub, results, nodesDef);
            if (!r.ok && !r.skipped) {
                return r;
            }
            if (r.skipped && !firstSkipped) {
                firstSkipped = r;
            }
        }
        if (firstSkipped) return firstSkipped;
        return { ok: true, skipped: false, reason: null };
    }
    if (Object.hasOwn(condition, 'any')) {
        const reasons = [];
        let firstSkipped = null;
        for (const sub of condition.any) {
            const r = evaluateGraphCondition(sub, results, nodesDef);
            if (r.ok) return { ok: true, skipped: false, reason: null };
            if (r.skipped && !firstSkipped) firstSkipped = r;
            if (r.reason) reasons.push(r.reason);
        }
        if (firstSkipped) {
            return { ok: false, skipped: true, reason: firstSkipped.reason || reasons.join(' and ') || 'dependency was skipped' };
        }
        return { ok: false, skipped: false, reason: reasons.join(' and ') || 'no branch matched' };
    }
    if (Object.hasOwn(condition, 'not')) {
        const inner = evaluateGraphCondition(condition.not, results, nodesDef);
        if (inner.skipped) {
            return { ok: false, skipped: true, reason: inner.reason };
        }
        return inner.ok
            ? { ok: false, skipped: false, reason: 'negated condition held' }
            : { ok: true, skipped: false, reason: null };
    }

    const depName = condition.node;
    const depResult = results[depName];
    if (!depResult || depResult.skipped) {
        return { ok: false, skipped: true, reason: `dependency "${depName}" was skipped` };
    }

    const depDef = nodesDef[depName];
    const depValue = depDef?.kind === 'code'
        ? depResult.value
        : (depResult.value !== undefined ? depResult.value : depResult.choice);

    if (Object.hasOwn(condition, 'is')) {
        const ok = depValue === condition.is;
        return {
            ok,
            skipped: false,
            reason: ok ? null : `${depName} was ${formatDiagValue(depValue)}, expected ${formatDiagValue(condition.is)}`
        };
    }
    if (Object.hasOwn(condition, 'in')) {
        const ok = condition.in.includes(depValue);
        return {
            ok,
            skipped: false,
            reason: ok ? null : `${depName} (${formatDiagValue(depValue)}) not in allowed set`
        };
    }
    if (depDef?.kind !== 'decision') {
        throw new DecisionGraphError(`Condition on "${depName}" requires a decision node, but "${depName}" is a code node`);
    }
    if (Object.hasOwn(condition, 'abstained')) {
        const ok = Boolean(depResult.abstained) === condition.abstained;
        return { ok, skipped: false, reason: ok ? null : `${depName}.abstained was ${Boolean(depResult.abstained)}` };
    }
    const conf = typeof depResult.confidence === 'number' ? depResult.confidence : 0;
    const ok = conf < condition.confidenceBelow;
    return { ok, skipped: false, reason: ok ? null : `${depName}.confidence (${conf}) >= ${condition.confidenceBelow}` };
}

function buildGraphNodeQuestionSpec(node, params, effectiveOrders = node.orders ?? 1) {
    const resolvedLabels = node.labels !== null ? resolveGraphParamValue(node.labels, params) : null;
    const resolvedCriteria = node.criteria !== null ? resolveGraphParamValue(node.criteria, params) : null;
    const resolvedChoices = node.choices !== null ? resolveGraphParamValue(node.choices, params) : null;

    if (node.type === 'noul') {
        const crit = isPlainRecord(resolvedCriteria)
            ? Object.freeze(
                fromSafeEntries(
                    Object.keys(resolvedCriteria).map((k) => [k, resolvedCriteria[k] === undefined ? null : resolvedCriteria[k]])
                )
            )
            : undefined;
        return {
            wireQuestion: {
                type: 'noul',
                instructions: node.question,
                ...(crit ? { criteria: crit } : {})
            },
            choices: ['false', 'true'],
            scoreLevels: null,
            scoreLegend: null
        };
    }

    if (node.type === 'score') {
        const rawLevels = Array.isArray(resolvedCriteria)
            ? resolvedCriteria.map(String)
            : (Array.isArray(resolvedLabels)
                ? resolvedLabels.map(String)
                : (Array.isArray(resolvedChoices) ? resolvedChoices.map(String) : null));
        if (!rawLevels || rawLevels.length < 2) {
            throw new DecisionGraphError(`Node "${node.name}" (score) requires at least 2 level descriptions`);
        }
        const levels = Object.freeze([...rawLevels]);
        return {
            wireQuestion: {
                type: 'score',
                instructions: node.question,
                criteria: levels
            },
            choices: levels.map((_, i) => String(i)),
            scoreLevels: levels,
            scoreLegend: fromSafeEntries(levels.map((desc, i) => [String(i), desc]))
        };
    }

    // type === 'choice'
    const hasExplicitLabelConfig = node.criteria !== null || node.labels !== null || node.choices !== null;
    const labelSource = resolvedCriteria ?? resolvedLabels ?? resolvedChoices;

    if (hasExplicitLabelConfig) {
        if (isPlainRecord(labelSource)) {
            const keys = Object.keys(labelSource);
            if (keys.length < 2) {
                throw new DecisionGraphError(`Node "${node.name}" requires at least 2 choice labels`);
            }
            assertUniqueChoiceKeys(keys, `node "${node.name}"`, DecisionGraphError);
            const clonedCriteria = Object.freeze(
                fromSafeEntries(keys.map((k) => [k, labelSource[k] === undefined ? null : labelSource[k]]))
            );
            return {
                wireQuestion: {
                    type: 'choice',
                    instructions: node.question,
                    criteria: clonedCriteria
                },
                choices: keys,
                scoreLevels: null,
                scoreLegend: null
            };
        }
        if (Array.isArray(labelSource)) {
            if (labelSource.length < 2) {
                throw new DecisionGraphError(`Node "${node.name}" requires at least 2 choice labels`);
            }
            const keys = Object.freeze(labelSource.map(String));
            assertUniqueChoiceKeys(keys, `node "${node.name}"`, DecisionGraphError);
            return {
                wireQuestion: {
                    type: 'choice',
                    instructions: node.question,
                    criteria: effectiveOrders === 2 && needsOrderPreservingWireKeys(keys)
                        ? keys
                        : Object.freeze(fromSafeEntries(keys.map((k) => [k, null])))
                },
                choices: [...keys],
                scoreLevels: null,
                scoreLegend: null
            };
        }
        throw new DecisionGraphError(`Node "${node.name}" resolved invalid choice labels (expected object or array with >= 2 labels)`);
    }

    return {
        wireQuestion: {
            type: 'choice',
            instructions: node.question,
            criteria: { YES: null, NO: null }
        },
        choices: ['YES', 'NO'],
        scoreLevels: null,
        scoreLegend: null
    };
}

function buildGraphNodeEffectiveState(node, { state, input, context, params }) {
    if (!node.context && context === undefined && input === undefined) {
        return state;
    }
    let effectiveContext = context;
    if (node.context) {
        const overriddenKeys = new Set();
        const nodeEntries = [];
        for (const [k, spec] of Object.entries(node.context)) {
            overriddenKeys.add(k);
            const normVal = normalizeByValue(resolveGraphParamValue(spec, params), new WeakSet(), 0, null, k, false);
            if (normVal !== undefined) {
                nodeEntries.push([k, normVal]);
            }
        }
        if (isPlainRecord(context)) {
            // Materialize caller context before merging node-specific overrides so caller toJSON()
            // cannot discard node.context fields and a node.context "toJSON" key cannot leak excluded fields.
            const materialized = normalizeByValue(context, new WeakSet(), 0, null, '', false);
            if (isPlainRecord(materialized)) {
                const baseEntries = Object.entries(materialized).filter(([k]) => !overriddenKeys.has(k));
                effectiveContext = fromSafeEntries([...baseEntries, ...nodeEntries]);
            } else if (materialized !== undefined && materialized !== null) {
                effectiveContext = overriddenKeys.has('context')
                    ? fromSafeEntries(nodeEntries)
                    : fromSafeEntries([['context', materialized], ...nodeEntries]);
            } else {
                effectiveContext = fromSafeEntries(nodeEntries);
            }
        } else if (context !== undefined && context !== null) {
            const normBase = normalizeByValue(context, new WeakSet(), 0, null, 'context', false);
            effectiveContext = (normBase !== undefined && !overriddenKeys.has('context'))
                ? fromSafeEntries([['context', normBase], ...nodeEntries])
                : fromSafeEntries(nodeEntries);
        } else {
            effectiveContext = fromSafeEntries(nodeEntries);
        }
    }
    const payload = input !== undefined ? input : state;
    if (payload === undefined) {
        if (effectiveContext === undefined || effectiveContext === null) return effectiveContext;
        return typeof effectiveContext === 'string' ? effectiveContext : safeCanonicalJson(effectiveContext);
    }
    const hasEffectiveContext = effectiveContext !== undefined && effectiveContext !== null && (
        !isPlainRecord(effectiveContext) ||
        Object.keys(effectiveContext).length > 0 ||
        typeof effectiveContext.toJSON === 'function'
    );
    return formatLiveLastState({
        context: hasEffectiveContext ? effectiveContext : null,
        input: payload
    });
}

function computeExpectedScoreFromProbs(probabilities, choices) {
    let expected = 0;
    let sum = 0;
    for (let i = 0; i < choices.length; i++) {
        const k = choices[i];
        const p = Object.hasOwn(probabilities, k) && typeof probabilities[k] === 'number' && Number.isFinite(probabilities[k])
            ? probabilities[k]
            : 0;
        expected += i * p;
        sum += p;
    }
    if (sum <= 0) return 0;
    const normalized = expected / sum;
    return Number(Math.max(0, Math.min(choices.length - 1, normalized)).toFixed(6));
}

function evaluateGraphFallbackDecision(node, effState, questionSpec, latencyMs, orders) {
    if (node.type === 'score' && Array.isArray(questionSpec.scoreLevels)) {
        // Score level descriptions carry the lexical signal; map scores back to index labels ("0", "1", ...).
        const levels = questionSpec.scoreLevels;
        const levelSet = new Set(levels);
        const det = levelSet.size === levels.length
            ? evaluateDeterministicDecision(effState, node.question, levels)
            : evaluateDeterministicDecision(effState, node.question, questionSpec.choices);
        let probabilities;
        let bestIdx = 0;
        if (levelSet.size === levels.length) {
            probabilities = fromSafeEntries(levels.map((lvl, i) => [String(i), det.probabilities[lvl] ?? 0]));
            bestIdx = Math.max(0, levels.indexOf(det.choice));
        } else {
            probabilities = det.probabilities;
            bestIdx = Math.max(0, questionSpec.choices.indexOf(det.choice));
        }
        const bestKey = String(bestIdx);
        return {
            choice: bestKey,
            value: bestIdx,
            score: computeExpectedScoreFromProbs(probabilities, questionSpec.choices),
            legend: cloneSafeMap(questionSpec.scoreLegend),
            confidence: probabilities[bestKey] ?? det.confidence,
            probabilities,
            ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {}),
            latencyMs,
            mode: 'deterministic_fallback'
        };
    }

    const det = evaluateDeterministicDecision(effState, node.question, questionSpec.choices);
    if (node.type === 'noul') {
        const probTrue = toFiniteProb(det.probabilities?.true, det.choice === 'true' ? det.confidence : 1 - det.confidence);
        const boolVal = probTrue >= 0.5;
        return {
            ...det,
            choice: boolVal ? 'true' : 'false',
            value: boolVal,
            noul: Number(probTrue.toFixed(4)),
            confidence: Number(Math.max(probTrue, 1 - probTrue).toFixed(4)),
            ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {}),
            latencyMs,
            mode: 'deterministic_fallback'
        };
    }
    return {
        ...det,
        value: det.choice,
        ...(orders === 2 ? { orders: 2, orderDelta: 0 } : {}),
        latencyMs,
        mode: 'deterministic_fallback'
    };
}

function finalizeTypedGraphNodeResult(node, res, questionSpec) {
    const meta = res.escalated ? null : INTERNAL_PRECISION_META.get(res);

    if (node.type === 'noul') {
        if (res.escalated) {
            const boolVal = res.choice === 'true';
            const probTrue = Object.hasOwn(res.probabilities || {}, 'true') && typeof res.probabilities.true === 'number'
                ? toFiniteProb(res.probabilities.true, boolVal ? 1 : 0)
                : (boolVal ? 1 : 0);
            const out = {
                ...cloneDecisionResult(res, { stripPrecisionMeta: true }),
                choice: boolVal ? 'true' : 'false',
                value: boolVal,
                noul: Number(probTrue.toFixed(4)),
                abstained: Boolean(res.abstained),
                escalated: true,
                skipped: false
            };
            delete out.rawNoul;
            return out;
        }
        const rawProbTrue = typeof meta?.rawNoul === 'number' && Number.isFinite(meta.rawNoul)
            ? meta.rawNoul
            : (typeof res.rawNoul === 'number' && Number.isFinite(res.rawNoul)
                ? res.rawNoul
                : (meta?.rawProbabilities && Object.hasOwn(meta.rawProbabilities, 'true') && typeof meta.rawProbabilities.true === 'number'
                    ? meta.rawProbabilities.true
                    : (typeof res.noul === 'number' && Number.isFinite(res.noul)
                        ? res.noul
                        : (Object.hasOwn(res.probabilities || {}, 'true') && typeof res.probabilities.true === 'number'
                            ? res.probabilities.true
                            : (res.choice === 'true' ? 1 : 0)))));
        const probTrue = toFiniteProb(rawProbTrue, 0);
        const boolVal = probTrue >= 0.5;
        const out = {
            ...cloneDecisionResult(res),
            choice: boolVal ? 'true' : 'false',
            value: boolVal,
            noul: Number(probTrue.toFixed(4)),
            abstained: Boolean(res.abstained),
            escalated: false,
            skipped: false
        };
        delete out.rawNoul;
        return out;
    }

    if (node.type === 'score') {
        const numVal = Number(res.choice);
        const probSource = (!res.escalated && meta?.rawProbabilities)
            ? meta.rawProbabilities
            : (isPlainRecord(res.probabilities) ? res.probabilities : null);
        let hasProbMass = false;
        if (probSource) {
            for (const c of questionSpec.choices) {
                if (Object.hasOwn(probSource, c) && typeof probSource[c] === 'number' && Number.isFinite(probSource[c]) && probSource[c] > 0) {
                    hasProbMass = true;
                    break;
                }
            }
        }
        const score = (!res.escalated && typeof res.score === 'number' && Number.isFinite(res.score))
            ? res.score
            : (hasProbMass
                ? computeExpectedScoreFromProbs(probSource, questionSpec.choices)
                : (Number.isFinite(numVal) ? numVal : 0));
        return {
            ...cloneDecisionResult(res),
            value: Number.isFinite(numVal) ? numVal : 0,
            score,
            legend: res.legend ? cloneSafeMap(res.legend) : cloneSafeMap(questionSpec.scoreLegend),
            abstained: Boolean(res.abstained),
            escalated: Boolean(res.escalated),
            skipped: false
        };
    }

    return {
        ...cloneDecisionResult(res),
        value: res.choice,
        abstained: Boolean(res.abstained),
        escalated: Boolean(res.escalated),
        skipped: false
    };
}

function normalizeSystemOneGraphAnswer(node, rawAns, questionSpec, latencyMs) {
    const { choices, scoreLegend } = questionSpec;
    const ansMeta = rawAns && typeof rawAns === 'object' ? INTERNAL_PRECISION_META.get(rawAns) : null;
    if (node.type === 'noul') {
        const rawTrue = typeof ansMeta?.rawNoul === 'number' && Number.isFinite(ansMeta.rawNoul)
            ? ansMeta.rawNoul
            : (typeof rawAns?.rawNoul === 'number' && Number.isFinite(rawAns.rawNoul)
                ? rawAns.rawNoul
                : toFiniteProb(rawAns?.noul, NaN));
        if (!Number.isFinite(rawTrue)) return null;
        const boolVal = rawTrue >= 0.5;
        const confidence = Number(Math.max(rawTrue, 1 - rawTrue).toFixed(4));
        const out = {
            choice: boolVal ? 'true' : 'false',
            value: boolVal,
            noul: Number(rawTrue.toFixed(4)),
            rawNoul: rawTrue,
            confidence,
            probabilities: { false: Number((1 - rawTrue).toFixed(4)), true: Number(rawTrue.toFixed(4)) },
            ...(typeof rawAns?.orderDelta === 'number' ? { orderDelta: rawAns.orderDelta } : {}),
            ...(rawAns?.orders === 2 ? { orders: 2 } : {}),
            latencyMs,
            mode: 'systemone'
        };
        INTERNAL_PRECISION_META.set(out, { rawNoul: rawTrue });
        return out;
    }
    if (node.type === 'score') {
        if (!isPlainRecord(rawAns) || !isPlainRecord(rawAns.probabilities)) return null;
        const rawProbMap = ansMeta?.rawProbabilities || rawAns.probabilities;
        const rawArr = choices.map((k) => toFiniteProb(Object.hasOwn(rawProbMap, k) ? rawProbMap[k] : 0, 0));
        let bestIdx = 0;
        if (Number.isInteger(ansMeta?.rawBestIdx) && ansMeta.rawBestIdx >= 0 && ansMeta.rawBestIdx < choices.length) {
            bestIdx = ansMeta.rawBestIdx;
        } else {
            for (let i = 1; i < choices.length; i++) {
                if (rawArr[i] > rawArr[bestIdx]) bestIdx = i;
            }
        }
        const bestKey = choices[bestIdx];
        const probs = fromSafeEntries(choices.map((k, i) => [k, Number(rawArr[i].toFixed(4))]));
        const score = typeof rawAns.score === 'number' && Number.isFinite(rawAns.score)
            ? Math.max(0, Math.min(choices.length - 1, rawAns.score))
            : computeExpectedScoreFromProbs(rawProbMap, choices);
        const confidence = typeof rawAns.confidence === 'number' && Number.isFinite(rawAns.confidence)
            ? Number(toFiniteProb(rawAns.confidence, rawArr[bestIdx]).toFixed(4))
            : Number(rawArr[bestIdx].toFixed(4));
        const out = {
            choice: bestKey,
            value: Number(bestKey),
            score,
            confidence,
            probabilities: probs,
            legend: rawAns.legend ? cloneSafeMap(rawAns.legend) : cloneSafeMap(scoreLegend),
            ...(typeof rawAns?.orderDelta === 'number' ? { orderDelta: rawAns.orderDelta } : {}),
            ...(rawAns?.orders === 2 ? { orders: 2 } : {}),
            latencyMs,
            mode: 'systemone'
        };
        if (ansMeta?.rawProbabilities) {
            INTERNAL_PRECISION_META.set(out, { rawProbabilities: ansMeta.rawProbabilities, rawBestIdx: bestIdx });
        }
        return out;
    }
    const parsed = extractSafeChoiceResult(rawAns, choices);
    if (!parsed) return null;
    return {
        ...parsed,
        value: parsed.choice,
        ...(typeof rawAns?.orderDelta === 'number' ? { orderDelta: rawAns.orderDelta } : {}),
        ...(rawAns?.orders === 2 ? { orders: 2 } : {}),
        latencyMs,
        mode: 'systemone'
    };
}

/**
 * Execute a declarative short-circuit decision graph in batched topological stages.
 * Independent ready decision nodes in each stage are coalesced into a single `/v1/systemone`
 * forward pass (supporting per-node `orders: 2`, calibration, and fail-closed escalation).
 *
 * @param {string|object} graphOrYaml - Compiled graph, plain graph object, or YAML string
 * @param {object} [options]
 */
export async function runDecisionGraph(graphOrYaml, {
    state,
    input,
    context,
    params = {},
    code = {},
    policies = {},
    provider = 'systemone',
    model,
    endpoint,
    timeoutMs = 15_000,
    orders = 1,
    loraScale,
    loraAdapterId,
    images,
    videos,
    formatId = null,
    allowCalibrationFallback = false,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    const t0 = performance.now();
    const graph = COMPILED_GRAPH_INTERNALS.has(graphOrYaml)
        ? graphOrYaml
        : parseDecisionGraph(graphOrYaml);
    const internals = COMPILED_GRAPH_INTERNALS.get(graph);

    if (orders !== 1 && orders !== 2) {
        throw new RangeError('runDecisionGraph() orders must be 1 or 2');
    }
    if (!isPlainRecord(params)) {
        throw new DecisionGraphError(`${graph.id}: "params" must be a plain object`);
    }
    if (!isPlainRecord(code)) {
        throw new DecisionGraphError(`${graph.id}: "code" must be a plain object`);
    }
    if (!isPlainRecord(policies)) {
        throw new DecisionGraphError(`${graph.id}: "policies" must be a plain object`);
    }

    const graphNodes = internals.nodes;
    const validatedLora = validateLoraOptions(loraScale, loraAdapterId, 'runDecisionGraph()');

    // Pre-flight validation BEFORE any inference runs (fail fast on typos/missing handlers/policies)
    const missingParams = graph.params.filter((p) => !Object.hasOwn(params, p));
    if (missingParams.length > 0) {
        throw new DecisionGraphError(`${graph.id}: missing required param(s): ${missingParams.join(', ')}`);
    }

    const usedCodeHandlers = new Set();
    for (const name of graph.order) {
        const n = graphNodes[name];
        if (n.kind === 'code') usedCodeHandlers.add(n.code);
    }
    const missingCode = [...usedCodeHandlers].filter((fn) => !Object.hasOwn(code, fn) || typeof code[fn] !== 'function');
    if (missingCode.length > 0) {
        throw new DecisionGraphError(`${graph.id}: missing code handler(s): ${missingCode.join(', ')}`);
    }
    const unusedCode = Object.keys(code).filter((fn) => !usedCodeHandlers.has(fn));
    if (unusedCode.length > 0) {
        throw new DecisionGraphError(`${graph.id}: unused code handler(s): ${unusedCode.join(', ')}`);
    }

    const unknownPolicies = Object.keys(policies).filter((name) => !Object.hasOwn(graphNodes, name));
    if (unknownPolicies.length > 0) {
        throw new DecisionGraphError(`${graph.id}: policies names unknown node(s): ${unknownPolicies.join(', ')}`);
    }
    const codePolicies = Object.keys(policies).filter((name) => graphNodes[name]?.kind === 'code');
    if (codePolicies.length > 0) {
        throw new DecisionGraphError(`${graph.id}: policies cannot target code node(s): ${codePolicies.join(', ')}`);
    }

    const routing = resolveRoutingForCall({ provider, model, endpoint });

    // Compute immutable wire states synchronously from raw caller inputs (preserving toJSON()
    // and context typing identically to decide()/formatLiveLastState()), while keeping
    // independent escalation and code-handler snapshots isolated from mid-flight caller mutations.
    let defaultDecisionState = null;
    const prepareDecisionNodeState = (node) => {
        if (!node.context && defaultDecisionState !== null) {
            return defaultDecisionState;
        }
        const effState = buildGraphNodeEffectiveState(node, { state, input, context, params });
        const entry = {
            stateKey: safeCanonicalJson(effState ?? null),
            dispatchedState: safeSerializeState(effState, {}),
            escalationState: snapshotStateForEscalation(effState)
        };
        if (!node.context) {
            defaultDecisionState = entry;
        }
        return entry;
    };

    const nodePlans = new Map();
    for (const name of graph.order) {
        const node = graphNodes[name];
        if (node.kind !== 'decision') continue;
        const overridePolicy = Object.hasOwn(policies, name) ? policies[name] : node.onLowConfidence;
        const postProcess = resolveEffectiveCalibrationAndPolicy({
            calibration: node.calibration,
            confidenceThreshold: node.confidenceThreshold,
            abstainLabels: node.abstainLabels,
            onLowConfidence: overridePolicy,
            escalateFn: null,
            formatId,
            model: routing.resolvedModel,
            allowCalibrationFallback
        });
        const effectiveOrders = node.orders ?? orders;
        const questionSpec = buildGraphNodeQuestionSpec(node, params, effectiveOrders);
        const nodeState = prepareDecisionNodeState(node);
        nodePlans.set(name, { node, postProcess, questionSpec, effectiveOrders, nodeState });
    }

    const activeSignal = inferenceCallerSignal(signal);
    activeSignal?.throwIfAborted();

    const hasCodeNodes = usedCodeHandlers.size > 0;
    const snapState = hasCodeNodes ? snapshotStateForEscalation(state) : state;
    const snapInput = hasCodeNodes ? snapshotStateForEscalation(input) : input;
    const snapContext = hasCodeNodes ? snapshotStateForEscalation(context) : context;
    const snapParams = hasCodeNodes ? snapshotStateForEscalation(params) : params;
    const graphMedia = routing.useSystemOne
        ? normalizeMediaIdentitySafe(images, videos, 0)
        : { images: null, videos: null, valid: true };

    const results = Object.create(null);
    const pending = new Set(graph.order);
    let stages = 0;
    let systemOneCalls = 0;

    const hasCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;
    const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');

    while (pending.size > 0) {
        activeSignal?.throwIfAborted();
        const ready = [];
        for (const name of graph.order) {
            if (!pending.has(name)) continue;
            const deps = internals.depsByNode.get(name);
            let allDone = true;
            for (const dep of deps) {
                if (!Object.hasOwn(results, dep)) {
                    allDone = false;
                    break;
                }
            }
            if (allDone) ready.push(name);
        }
        if (ready.length === 0) {
            throw new DecisionGraphError(`${graph.id}: stalled graph execution with unresolved nodes: ${[...pending].join(', ')}`);
        }

        const runDecisions = [];
        const runCode = [];
        for (const name of ready) {
            pending.delete(name);
            const node = graphNodes[name];
            const cond = evaluateGraphCondition(node.when, results, graphNodes);
            if (!cond.ok) {
                results[name] = { skipped: true, reason: cond.reason || 'condition not met' };
            } else if (node.kind === 'decision') {
                runDecisions.push(name);
            } else {
                runCode.push(name);
            }
        }

        if (runDecisions.length > 0 || runCode.length > 0) {
            stages++;
        }

        // Batch ready decision nodes sharing an identical effective state into ONE /v1/systemone call
        if (runDecisions.length > 0) {
            if (routing.useSystemOne && !isOfflineMock) {
                const stateGroups = new Map();
                for (const name of runDecisions) {
                    const plan = nodePlans.get(name);
                    const { stateKey, dispatchedState, escalationState } = plan.nodeState;
                    if (!stateGroups.has(stateKey)) {
                        stateGroups.set(stateKey, {
                            dispatchedState,
                            escalationState,
                            items: []
                        });
                    }
                    stateGroups.get(stateKey).items.push({
                        key: name,
                        plan,
                        orders: plan.node.orders ?? orders,
                        wireQuestion: plan.questionSpec.wireQuestion
                    });
                }

                for (const group of stateGroups.values()) {
                    let batchRes = null;
                    let decoded = null;
                    try {
                        systemOneCalls++;
                        const out = await executeSystemOneMixedOrderBatch({
                            state: group.dispatchedState,
                            items: group.items,
                            options: {
                                model: routing.resolvedModel,
                                endpoint: routing.resolvedEndpoint,
                                timeoutMs,
                                loraScale: validatedLora.loraScale,
                                loraAdapterId: validatedLora.loraAdapterId,
                                images: graphMedia.valid ? graphMedia.images : images,
                                videos: graphMedia.valid ? graphMedia.videos : videos,
                                fetchImpl
                            },
                            activeSignal
                        });
                        batchRes = out.res;
                        decoded = out.decoded;
                        activeSignal?.throwIfAborted();
                    } catch (err) {
                        activeSignal?.throwIfAborted();
                        if (isFailClosedDecisionError(err)) {
                            throw err;
                        }
                    }

                    for (const item of group.items) {
                        const { node, postProcess, questionSpec } = item.plan;
                        const rawAns = decoded ? decoded.get(item.key) : null;
                        let baseDecision = rawAns
                            ? normalizeSystemOneGraphAnswer(node, rawAns, questionSpec, batchRes.latencyMs)
                            : null;
                        let respondingModel = baseDecision ? (batchRes?.model || null) : null;

                        if (!baseDecision) {
                            baseDecision = evaluateGraphFallbackDecision(
                                node,
                                group.dispatchedState,
                                questionSpec,
                                batchRes ? batchRes.latencyMs : 0,
                                item.orders
                            );
                        }

                        const finalized = await finalizeDecisionResult({
                            rawResult: baseDecision,
                            respondingModel,
                            requestedModel: routing.resolvedModel,
                            postProcess,
                            formatId,
                            allowCalibrationFallback,
                            question: node.question,
                            state: group.escalationState,
                            choices: questionSpec.choices,
                            activeSignal
                        });
                        results[item.key] = finalizeTypedGraphNodeResult(node, finalized, questionSpec);
                    }
                }
            } else {
                const decidedEntries = await Promise.all(
                    runDecisions.map(async (name) => {
                        const { node, postProcess, questionSpec, effectiveOrders, nodeState } = nodePlans.get(name);
                        const dispatchedEffState = nodeState.dispatchedState;
                        const escalationEffState = nodeState.escalationState;
                        const nodeOrders = effectiveOrders;
                        let rawDecision;
                        let respondingModel = null;
                        let respondingModels = null;

                        if (isOfflineMock || !fetchImpl) {
                            rawDecision = evaluateGraphFallbackDecision(node, dispatchedEffState, questionSpec, 0, nodeOrders);
                        } else {
                            const openAiCriteria = questionSpec.scoreLegend
                                || (isPlainRecord(questionSpec.wireQuestion?.criteria) ? questionSpec.wireQuestion.criteria : null);
                            const rawOut = await runDecideRaw({
                                effectiveState: dispatchedEffState,
                                question: node.question,
                                validChoices: questionSpec.choices,
                                criteriaMap: openAiCriteria,
                                orders: nodeOrders,
                                loraScale: validatedLora.loraScale,
                                loraAdapterId: validatedLora.loraAdapterId,
                                routing,
                                model: routing.resolvedModel,
                                endpoint: routing.resolvedEndpoint,
                                timeoutMs,
                                activeSignal,
                                fetchImpl
                            });
                            if (rawOut.result.mode === 'deterministic_fallback') {
                                rawDecision = evaluateGraphFallbackDecision(
                                    node,
                                    dispatchedEffState,
                                    questionSpec,
                                    rawOut.result.latencyMs,
                                    nodeOrders
                                );
                            } else {
                                // Normalize typed noul/score winner BEFORE calibration/abstention runs so tie-breaks match typed output.
                                const rawMeta = INTERNAL_PRECISION_META.get(rawOut.result);
                                if (node.type === 'noul') {
                                    const rawProbTrue = (rawMeta?.rawProbabilities && Object.hasOwn(rawMeta.rawProbabilities, 'true') && typeof rawMeta.rawProbabilities.true === 'number')
                                        ? rawMeta.rawProbabilities.true
                                        : (Object.hasOwn(rawOut.result.probabilities || {}, 'true') && typeof rawOut.result.probabilities.true === 'number'
                                            ? rawOut.result.probabilities.true
                                            : (rawOut.result.choice === 'true' ? 1 : 0));
                                    const probTrue = toFiniteProb(rawProbTrue, 0);
                                    const boolVal = probTrue >= 0.5;
                                    rawDecision = preservePrecisionMeta(rawOut.result, {
                                        ...cloneDecisionResult(rawOut.result),
                                        choice: boolVal ? 'true' : 'false',
                                        value: boolVal,
                                        noul: Number(probTrue.toFixed(4)),
                                        confidence: Number(Math.max(probTrue, 1 - probTrue).toFixed(4))
                                    });
                                    INTERNAL_PRECISION_META.set(rawDecision, {
                                        ...(rawMeta || {}),
                                        rawNoul: probTrue
                                    });
                                } else if (node.type === 'score') {
                                    const probSource = rawMeta?.rawProbabilities || rawOut.result.probabilities || {};
                                    const numVal = Number(rawOut.result.choice);
                                    rawDecision = preservePrecisionMeta(rawOut.result, {
                                        ...cloneDecisionResult(rawOut.result),
                                        value: Number.isFinite(numVal) ? numVal : 0,
                                        score: computeExpectedScoreFromProbs(probSource, questionSpec.choices),
                                        legend: cloneSafeMap(questionSpec.scoreLegend)
                                    });
                                } else {
                                    rawDecision = rawOut.result;
                                }
                                respondingModel = rawOut.respondingModel;
                                respondingModels = rawOut.respondingModels;
                            }
                        }

                        const finalized = await finalizeDecisionResult({
                            rawResult: rawDecision,
                            respondingModel,
                            respondingModels,
                            requestedModel: routing.resolvedModel,
                            postProcess,
                            formatId,
                            allowCalibrationFallback,
                            question: node.question,
                            state: escalationEffState,
                            choices: questionSpec.choices,
                            activeSignal
                        });
                        return [name, finalizeTypedGraphNodeResult(node, finalized, questionSpec)];
                    })
                );
                for (const [name, val] of decidedEntries) {
                    results[name] = val;
                }
            }
        }

        for (const name of runCode) {
            activeSignal?.throwIfAborted();
            const node = graphNodes[name];
            const snapshot = fromSafeEntries(
                Object.keys(results).map((k) => [k, cloneRuntimeSnapshotValue(results[k])])
            );
            const value = await code[node.code]({
                state: snapshotStateForEscalation(snapState),
                input: snapshotStateForEscalation(snapInput),
                context: snapshotStateForEscalation(snapContext),
                params: snapshotStateForEscalation(snapParams),
                nodes: snapshot,
                signal: activeSignal
            });
            activeSignal?.throwIfAborted();
            results[name] = { skipped: false, code: node.code, value };
        }
    }

    activeSignal?.throwIfAborted();
    const finalNodes = fromSafeEntries(graph.order.map((name) => [name, results[name]]));
    const finalOutputs = fromSafeEntries(graph.outputs.map((name) => [name, results[name]]));

    return {
        ok: true,
        graph: graph.id,
        version: graph.version,
        stages,
        systemOneCalls,
        nodes: finalNodes,
        outputs: finalOutputs,
        latencyMs: Number((performance.now() - t0).toFixed(2))
    };
}

const VALID_THINK_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
const THINK_GATE_DEFAULTS_SYM = Symbol.for('krusch.thinkGate.defaults');
const NATIVE_GLOBAL_FETCH_THINK_GATE = globalThis.fetch;
const THINK_GATE_FETCH_IMPL_IDS = new WeakMap();
let nextThinkGateFetchImplId = 1;

function normalizeThinkEffortValue(value) {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    return VALID_THINK_EFFORTS.has(normalized) ? normalized : undefined;
}

function resolveThinkGateThreshold(confidenceThreshold) {
    const parsed = Number(confidenceThreshold);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.75;
}

function resolveThinkGateModel(model) {
    return typeof model === 'string' && model.trim()
        ? model.trim()
        : envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m');
}

function resolveThinkGateEndpoint(endpoint) {
    return typeof endpoint === 'string' && endpoint.trim()
        ? endpoint.trim()
        : envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080');
}

function getThinkGateFetchCacheKey(fetchImpl) {
    const resolved = fetchImpl === undefined ? globalThis.fetch : fetchImpl;
    if (resolved === NATIVE_GLOBAL_FETCH_THINK_GATE) return 'global';
    if (typeof resolved !== 'function') return `invalid:${typeof resolved}`;
    let id = THINK_GATE_FETCH_IMPL_IDS.get(resolved);
    if (id === undefined) {
        id = nextThinkGateFetchImplId++;
        THINK_GATE_FETCH_IMPL_IDS.set(resolved, id);
    }
    return `custom:${id}`;
}

function truncateLiveText(text, head = 1500, tail = 400) {
    const str = String(text ?? '').trim();
    if (str.length <= head + tail) return str;
    return `${str.slice(0, head)}\n...\n${str.slice(-tail)}`;
}

function extractContentText(content) {
    if (typeof content === 'string') return content.trim();
    if (!Array.isArray(content)) return '';
    const chunks = [];
    for (const part of content) {
        if (typeof part === 'string') {
            const trimmed = part.trim();
            if (trimmed) chunks.push(trimmed);
        } else if (part && typeof part === 'object') {
            if (
                (part.type === 'text' || part.type === 'input_text' || part.type === undefined) &&
                typeof part.text === 'string'
            ) {
                const trimmed = part.text.trim();
                if (trimmed) chunks.push(trimmed);
            }
        }
    }
    return chunks.join('\n').trim();
}

function extractToolNames(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return [];
    const names = [];
    for (const item of tools) {
        const fn = item?.function && typeof item.function === 'object' ? item.function : item;
        const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
        if (name) names.push(name);
    }
    return names.slice(0, 32);
}

function buildLiveLastThinkGateState({ state, systemPrompt, tools, messages, userMessage }) {
    if (state !== undefined && state !== null) {
        return {
            unclassifiable: false,
            state: truncateLiveText(safeSerializeState(state, {}), 2400, 600)
        };
    }
    const parts = [];
    let sysText = extractContentText(systemPrompt);
    if (!sysText && Array.isArray(messages) && messages.length > 0) {
        const sysChunks = [];
        for (const m of messages) {
            if (m && (m.role === 'system' || m.role === 'developer')) {
                const text = extractContentText(m.content);
                if (text) sysChunks.push(text);
            }
        }
        sysText = sysChunks.join('\n').trim();
    }
    if (sysText) {
        parts.push(`System role: ${truncateLiveText(sysText, 300, 100)}`);
    }
    const toolNames = extractToolNames(tools);
    if (toolNames.length > 0) {
        parts.push(`Available tools (${toolNames.length}): ${toolNames.join(', ')}`);
    }
    let latestUser = extractContentText(userMessage);
    if (!latestUser && Array.isArray(userMessage) && userMessage.length > 0) {
        return { unclassifiable: true, state: '' };
    }
    if (Array.isArray(messages)) {
        let rawLastUserIdx = -1;
        if (!latestUser) {
            for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i] && messages[i].role === 'user') {
                    rawLastUserIdx = i;
                    break;
                }
            }
            if (rawLastUserIdx === -1) {
                return { unclassifiable: true, state: '' };
            }
            const lastUserText = extractContentText(messages[rawLastUserIdx].content);
            if (!lastUserText) {
                return { unclassifiable: true, state: '' };
            }
            latestUser = lastUserText;
        }
        const prior = [];
        for (let i = 0; i < messages.length; i++) {
            if (i === rawLastUserIdx) continue;
            const m = messages[i];
            if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
            const text = extractContentText(m.content);
            if (!text) continue;
            prior.push(`${m.role}: ${truncateLiveText(text, 240, 80)}`);
        }
        const recentPrior = prior.slice(-4);
        if (recentPrior.length > 0) {
            parts.push(`Recent context:\n${recentPrior.join('\n')}`);
        }
    }
    // Live-last layout: static system/tool prefix first, volatile user query last for KV prefix caching.
    parts.push(`User message: ${truncateLiveText(latestUser, 1500, 400)}`);
    return { unclassifiable: false, state: parts.join('\n\n') };
}

function extractStrictThinkGateAnswer(ans) {
    if (!ans || typeof ans !== 'object' || Array.isArray(ans)) return null;
    const rawChoice = ans.choice;
    if (rawChoice !== 'direct' && rawChoice !== 'think') return null;
    const rawProbs = ans.probabilities;
    if (!isPlainRecord(rawProbs)) return null;
    if (Object.keys(rawProbs).length !== 2) return null;
    if (!Object.hasOwn(rawProbs, 'direct') || !Object.hasOwn(rawProbs, 'think')) return null;
    const rawDirect = rawProbs.direct;
    const rawThink = rawProbs.think;
    if (
        typeof rawDirect !== 'number' || !Number.isFinite(rawDirect) || rawDirect < 0 || rawDirect > 1 ||
        typeof rawThink !== 'number' || !Number.isFinite(rawThink) || rawThink < 0 || rawThink > 1
    ) {
        return null;
    }
    const probSum = rawDirect + rawThink;
    if (probSum < 0.95 || probSum > 1.05) return null;
    const otherChoice = rawChoice === 'direct' ? 'think' : 'direct';
    if (rawProbs[rawChoice] < rawProbs[otherChoice]) return null;
    return {
        choice: rawChoice,
        rawDirect,
        rawThink
    };
}

function cloneThinkGateResult(res) {
    if (!res || typeof res !== 'object') return res;
    return {
        ...res,
        ...(res.probabilities && typeof res.probabilities === 'object'
            ? { probabilities: { ...res.probabilities } }
            : {})
    };
}

/**
 * Single-pass zero-output-token System-1 Think-Budget Gate (`direct` vs. `think`) via `/v1/systemone`.
 *
 * Uses a live-last state layout (static system/tool context first, dynamic user turn last)
 * and fails safe toward `think` whenever confidence is below `confidenceThreshold`, the
 * System-1 endpoint errors/times out, or offline mock/CI mode is active.
 *
 * When `decision === 'direct'`, emits `reasoningEffort: 'none'` (compatible with llama-server
 * Qwen4 and Ollama without triggering Jinja `enable_thinking`/`reasoning_effort` conflicts).
 *
 * @param {object} [params={}]
 * @param {string} [params.userMessage] - Latest user message
 * @param {string} [params.systemPrompt] - Optional system instruction context
 * @param {Array<object>} [params.messages] - Optional chat message history
 * @param {Array<object>} [params.tools] - Optional tool declarations
 * @param {unknown} [params.state] - Explicit pre-formatted state override
 * @param {string} [params.model] - System-1 classifier model (defaults to SYSTEM_ONE_MODEL or vllm-d3:q4_k_m)
 * @param {string} [params.endpoint] - System-1 base URL (defaults to SYSTEM_ONE_URL or http://127.0.0.1:18080)
 * @param {number} [params.confidenceThreshold=0.75] - Minimum `P(direct)` required to suppress thinking
 * @param {'minimal'|'low'|'medium'|'high'|'xhigh'} [params.thinkEffort] - Optional explicit `reasoning_effort` when `decision === 'think'`
 * @param {boolean} [params.skipWhenTools=false] - Force `think` without calling System-1 when tools are attached
 * @param {number} [params.timeoutMs=15000] - System-1 request timeout in milliseconds
 * @param {AbortSignal} [params.signal] - Optional cancellation signal
 * @param {Function} [params.fetchImpl=globalThis.fetch] - Custom fetch implementation
 */
export async function gateThinkingBudget({
    userMessage = '',
    systemPrompt = '',
    messages,
    tools,
    state,
    model,
    endpoint,
    confidenceThreshold = 0.75,
    thinkEffort,
    skipWhenTools = false,
    timeoutMs = 15_000,
    signal,
    fetchImpl = globalThis.fetch
} = {}) {
    const t0 = performance.now();
    const activeSignal = inferenceCallerSignal(signal);
    activeSignal?.throwIfAborted();

    const resolvedModel = resolveThinkGateModel(model);
    const resolvedEndpoint = resolveThinkGateEndpoint(endpoint);
    const threshold = resolveThinkGateThreshold(confidenceThreshold);
    const resolvedThinkEffort = normalizeThinkEffortValue(thinkEffort);
    const hasTools = Array.isArray(tools) && tools.length > 0;

    if (skipWhenTools && hasTools) {
        return {
            ok: true,
            decision: 'think',
            enableThinking: true,
            reasoningEffort: resolvedThinkEffort,
            confidence: 1,
            probabilities: { direct: 0, think: 1 },
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'explicit',
            model: String(resolvedModel || '')
        };
    }

    const hasCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;
    const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');
    if (isOfflineMock) {
        return {
            ok: true,
            decision: 'think',
            enableThinking: true,
            reasoningEffort: resolvedThinkEffort,
            confidence: 0.5,
            probabilities: { direct: 0.5, think: 0.5 },
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'fail_open_think',
            model: String(resolvedModel || '')
        };
    }

    const builtState = buildLiveLastThinkGateState({ state, systemPrompt, tools, messages, userMessage });
    if (builtState.unclassifiable) {
        return {
            ok: true,
            decision: 'think',
            enableThinking: true,
            reasoningEffort: resolvedThinkEffort,
            confidence: 0.5,
            probabilities: { direct: 0.5, think: 0.5 },
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'fail_open_think',
            model: String(resolvedModel || '')
        };
    }
    const gateState = builtState.state;
    const questions = {
        think_gate: {
            type: 'choice',
            instructions:
                'Should the assistant spend chain-of-thought reasoning tokens before answering, or answer directly without thinking?',
            criteria: {
                direct:
                    'Simple lookup, greeting, syntax recall, single fact, short translation, or trivial formatting that needs no multi-step reasoning.',
                think:
                    'Multi-step logic, debugging, code synthesis, architecture, security audit, math proof, tool planning, or ambiguous requirements.'
            }
        }
    };

    try {
        const res = await systemOne({
            state: gateState,
            questions,
            model: resolvedModel,
            endpoint: resolvedEndpoint,
            timeoutMs,
            ...(activeSignal ? { signal: activeSignal } : {}),
            fetchImpl
        });
        activeSignal?.throwIfAborted();
        const parsed = extractStrictThinkGateAnswer(res.answers?.think_gate);
        if (!parsed) {
            return {
                ok: true,
                decision: 'think',
                enableThinking: true,
                reasoningEffort: resolvedThinkEffort,
                confidence: 0.5,
                probabilities: { direct: 0.5, think: 0.5 },
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                mode: 'fail_open_think',
                model: String(res.model || resolvedModel || '')
            };
        }
        const allowDirect = parsed.choice === 'direct' && parsed.rawDirect >= threshold;
        const directProb = Number(parsed.rawDirect.toFixed(4));
        const thinkProb = Number(parsed.rawThink.toFixed(4));
        return {
            ok: true,
            decision: allowDirect ? 'direct' : 'think',
            enableThinking: !allowDirect,
            reasoningEffort: allowDirect ? 'none' : resolvedThinkEffort,
            confidence: Number((allowDirect ? parsed.rawDirect : parsed.rawThink).toFixed(4)),
            probabilities: { direct: directProb, think: thinkProb },
            latencyMs: res.latencyMs,
            mode: 'systemone',
            model: String(res.model || resolvedModel || '')
        };
    } catch {
        activeSignal?.throwIfAborted();
        return {
            ok: true,
            decision: 'think',
            enableThinking: true,
            reasoningEffort: resolvedThinkEffort,
            confidence: 0.5,
            probabilities: { direct: 0.5, think: 0.5 },
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'fail_open_think',
            model: String(resolvedModel || '')
        };
    }
}

/**
 * Creates a stateful System-1 Think-Budget Gate with bounded LRU caching (`maxCacheSize=256`).
 * Only live `systemone` verdicts are cached; transient `fail_open_think` fallbacks are never pinned.
 *
 * @param {object} [defaultConfig={}]
 * @param {number} [defaultConfig.maxCacheSize=256]
 */
export function createThinkingBudgetGate(defaultConfig = {}) {
    const frozenDefaults = Object.freeze(omitUndefined(defaultConfig));
    const rawMax = frozenDefaults.maxCacheSize ?? 256;
    const maxCacheSize = Number.isInteger(rawMax) && rawMax >= 0 ? rawMax : 256;
    const cache = new Map();

    function makeKey(merged, keyState, effectiveModel, effectiveEndpoint, hasTools) {
        const raw = safeCanonicalJson({
            state: keyState,
            model: effectiveModel,
            endpoint: effectiveEndpoint,
            fetchId: getThinkGateFetchCacheKey(merged.fetchImpl),
            confidenceThreshold: resolveThinkGateThreshold(merged.confidenceThreshold),
            thinkEffort: normalizeThinkEffortValue(merged.thinkEffort) ?? null,
            skipWhenTools: Boolean(merged.skipWhenTools),
            hasTools
        });
        return crypto.createHash('sha256').update(raw).digest('hex');
    }

    function storeInCache(key, res) {
        if (maxCacheSize <= 0 || !res || res.mode !== 'systemone') return;
        if (cache.has(key)) {
            cache.delete(key);
        } else if (cache.size >= maxCacheSize) {
            const oldestKey = cache.keys().next().value;
            cache.delete(oldestKey);
        }
        cache.set(key, cloneThinkGateResult(res));
    }

    const handle = {
        async gate(params = {}) {
            const merged = {
                ...frozenDefaults,
                ...omitUndefined(params)
            };
            const hasExplicitParamState = params?.state !== undefined && params?.state !== null;
            if (Array.isArray(params?.messages) && !hasExplicitParamState) {
                if (params?.userMessage === undefined) {
                    merged.userMessage = '';
                }
                if (
                    params?.systemPrompt === undefined &&
                    params.messages.some(
                        (m) => m && (m.role === 'system' || m.role === 'developer') && extractContentText(m.content)
                    )
                ) {
                    merged.systemPrompt = '';
                }
            }
            const baseSig = inferenceCallerSignal(frozenDefaults.signal);
            const callSig = inferenceCallerSignal(params?.signal);
            const activeSignal = baseSig && callSig
                ? (baseSig === callSig ? baseSig : AbortSignal.any([baseSig, callSig]))
                : (callSig || baseSig || undefined);
            activeSignal?.throwIfAborted();

            const hasTools = Array.isArray(merged.tools) && merged.tools.length > 0;
            const hasCustomFetch = typeof merged.fetchImpl === 'function' && merged.fetchImpl !== globalThis.fetch;
            const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');
            if ((merged.skipWhenTools && hasTools) || isOfflineMock) {
                const res = await gateThinkingBudget({ ...merged, signal: activeSignal });
                activeSignal?.throwIfAborted();
                return { ...cloneThinkGateResult(res), cached: false };
            }

            const builtState = buildLiveLastThinkGateState({
                state: merged.state,
                systemPrompt: merged.systemPrompt,
                tools: merged.tools,
                messages: merged.messages,
                userMessage: merged.userMessage
            });
            if (builtState.unclassifiable) {
                const res = await gateThinkingBudget({ ...merged, signal: activeSignal });
                activeSignal?.throwIfAborted();
                return { ...cloneThinkGateResult(res), cached: false };
            }

            const effectiveModel = resolveThinkGateModel(merged.model);
            const effectiveEndpoint = normalizeSystemOneUrl(
                selectPreferredNicEndpoint(resolveThinkGateEndpoint(merged.endpoint))
            );
            const key = makeKey(merged, builtState.state, effectiveModel, effectiveEndpoint, hasTools);
            if (maxCacheSize > 0 && cache.has(key)) {
                const hit = cache.get(key);
                cache.delete(key);
                cache.set(key, hit);
                return { ...cloneThinkGateResult(hit), cached: true, latencyMs: 0 };
            }
            const res = await gateThinkingBudget({
                ...merged,
                model: effectiveModel,
                endpoint: effectiveEndpoint,
                signal: activeSignal
            });
            activeSignal?.throwIfAborted();
            storeInCache(key, res);
            return { ...cloneThinkGateResult(res), cached: false };
        },
        clearCache() {
            cache.clear();
        },
        getCacheSize() {
            return cache.size;
        }
    };
    Object.defineProperty(handle, THINK_GATE_DEFAULTS_SYM, {
        value: frozenDefaults,
        enumerable: false,
        configurable: false,
        writable: false
    });
    return handle;
}
