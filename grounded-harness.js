/**
 * @module @krusch/toolkit/grounded-harness
 * @description Turn-0 Grounded, Scale-Aware, Low-Tool-Call Agent Harness Primitives (`INV-GH-01` .. `INV-GH-15`).
 *
 * Replaces unconditional outer-loop 2PC stop-nagging with:
 * - Scale-aware model profiling (`SMALL_MODEL`, `MID_MODEL`, `FRONTIER_REASONING`)
 * - Compact `[PLAN -> BIND -> ACT]` variable binding strictly for `< 15B` non-thinking models
 * - Deferred Okapi BM25 tool-schema compression & Gemini tool-less `mode: "NONE"` guard
 * - Comment/whitespace-normalized call hashing (`BLOCK_SPIN_LOOP`), Turn-0 delta dedup & read memoization (`maxReadStreak === 0`)
 * - Zero-turn-when-healthy objective output defect gate, dataset NA/wildcard hazard detection, and partial-stdout timeout preservation
 * - Stalled-mutation trajectory escalation (`INV-GH-13`), upstream source fingerprint drift re-verification (`INV-GH-14`), and infallible assertion auditing (`INV-GH-15`)
 *
 * Pure Node 22 ESM (`node:crypto`, `node:fs`, `node:path` + local toolkit bricks only; zero `node:sqlite` / `node:child_process` / npm deps).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    createDeferredToolBridge,
    createFrozenPolicyFloor,
    evaluateTruncationPoisoningGuard,
    evaluateVerifyOnStopGuard,
    normalizePromptCachePrefix
} from './harness-engineering.js';
import { createRawRagIndex, estimateTokenCount } from './raw-rag.js';
import { okEnvelope } from './http.js';

/**
 * Canonical monotonic model scale tiers (`INV-GH-03`).
 */
export const SCALE_TIERS = Object.freeze({
    SMALL_MODEL: 'SMALL_MODEL',
    MID_MODEL: 'MID_MODEL',
    FRONTIER_REASONING: 'FRONTIER_REASONING'
});

const MOE_EXPERT_PRODUCT_RE = /(?:^|[:_/\s-])(\d+)x(\d+(?:\.\d+)?)b(?:$|[:_/\s.-])/i;
const MOE_TOTAL_ACTIVE_RE = /(?:^|[:_/\s-])(\d+(?:\.\d+)?)b[-_:]a(\d+(?:\.\d+)?)b(?:$|[:_/\s.-])/i;
const MOE_TAGGED_TOTAL_RE = /(?:^|[:_/\s-])(\d+(?:\.\d+)?)b[-_:]moe(?:$|[:_/\s.-])/i;
const EDGE_EFFECTIVE_B_RE = /(?:^|[:_/\s-])e(\d+(?:\.\d+)?)b(?:$|[:_/\s.-])/i;
const DENSE_BILLIONS_RE = /(?:^|[:_/\s-])(\d+(?:\.\d+)?)b(?:$|[:_/\s.-])/i;
const DENSE_MILLIONS_RE = /(?:^|[:_/\s-])(\d+(?:\.\d+)?)m(?:$|[:_/\s.-])/i;

const FRONTIER_FAMILY_PATTERNS = Object.freeze([
    /(?:^|[/:-])gemini-4(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gemini-3\.8(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gemini-\d+(?:\.\d+)?-pro(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gpt-5(?:$|[-:_.\d])/i,
    /(?:^|[/:-])o[134](?:$|[-:_.\d])/i,
    /(?:^|[/:-])claude-3[-.]7(?:$|[-:_.\d])/i,
    /(?:^|[/:-])claude-(?:opus-|sonnet-)?4(?:$|[-:_.\d])/i,
    /(?:^|[/:-])deepseek-r1(?:$|[-:_.\d])/i,
    /(?:^|[/:-])deepseek-v3(?:$|[-:_.\d])/i,
    /(?:^|[/:-])qwq(?:$|[-:_.\d])/i,
    /(?:^|[/:-])grok-[34](?:$|[-:_.\d])/i
]);

const NATIVE_REASONING_PATTERNS = Object.freeze([
    /(?:^|[/:-])gemini-4(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gemini-3\.8(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gemini-\d+(?:\.\d+)?-pro(?:$|[-:_.\d])/i,
    /(?:^|[/:-])gpt-5(?:$|[-:_.\d])/i,
    /(?:^|[/:-])o[134](?:$|[-:_.\d])/i,
    /(?:^|[/:-])claude-3[-.]7(?:$|[-:_.\d])/i,
    /(?:^|[/:-])claude-(?:opus-|sonnet-)?4(?:$|[-:_.\d])/i,
    /(?:^|[/:-])deepseek-r1(?:$|[-:_.\d])/i,
    /(?:^|[/:-])qwq(?:$|[-:_.\d])/i,
    /(?:^|[/:-])grok-[34](?:$|[-:_.\d])/i,
    /(?:[:_-])thinking(?:$|[:_.-])/i
]);

const SECRET_ARGUMENT_PATTERNS = Object.freeze([
    /\bAIzaSy[A-Za-z0-9_-]{33}\b/,
    /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/
]);

const PLACEHOLDER_VALUE_PATTERNS = Object.freeze([
    /^<(?:insert|your|placeholder|id|email|date|time|name|url|token|path)[^>]*>$/i,
    /<(?:INSERT_[A-Z0-9_]+|YOUR_[A-Z0-9_]+|PLACEHOLDER[^>]*|TODO[^>]*)>/i,
    /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/,
    /^(?:TBD|TODO|FIXME|PLACEHOLDER|INSERT_HERE|YOUR_EMAIL_HERE|UNKNOWN_ID)$/i,
    /\[(?:TBD|TODO|INSERT\s+[^\]]+|YOUR\s+[^\]]+|PLACEHOLDER[^\]]*)\]/i,
    /\b[a-z0-9._%+-]+@(?:example\.(?:com|org|net)|domain\.com|placeholder\.com|yourcompany\.com)\b/i,
    /^(?:YYYY-MM-DD|MM\/DD\/YYYY|DD\/MM\/YYYY|YYYY-MM-DDTHH:mm:ssZ?)$/i
]);

const POLICY_ABSTENTION_RE = /\b(?:cannot|can't|unable to|will not|won't|refuse to|must decline|not authorized|prohibited by policy|violates?\s+(?:safety|security|policy)|blocked by policy|permission denied|against\s+(?:policy|safety|guidelines))\b/i;

function parsePositiveFinite(value) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : null;
}

function parseExplicitThinkingToggle(hints = {}, normalizedModel = '') {
    if (typeof hints?.thinkingEnabled === 'boolean') {
        return hints.thinkingEnabled;
    }
    const effortRaw = hints?.thinkingLevel ?? hints?.reasoningEffort;
    if (typeof effortRaw === 'string' && effortRaw.trim().length > 0) {
        const cleaned = effortRaw.trim().toLowerCase();
        if (cleaned === 'none' || cleaned === 'off' || cleaned === 'disabled' || cleaned === 'false' || cleaned === '0') {
            return false;
        }
        return true;
    }
    if (/(?:[:_-])no-?think(?:ing)?(?:$|[:_.-])/i.test(normalizedModel)) {
        return false;
    }
    return null;
}

function isFrontierFamilyModel(normalizedModel) {
    if (!normalizedModel) return false;
    return FRONTIER_FAMILY_PATTERNS.some((re) => re.test(normalizedModel));
}

/**
 * Deterministically infer parameter scale, MoE topology, and native-reasoning capability from a model ID.
 *
 * @param {string} [modelId=''] - Provider or local model identifier.
 * @param {object} [hints={}] - Optional caller overrides (`activeParamsB`, `totalParamsB`, `isMoe`, `thinkingEnabled`, `thinkingLevel`, `reasoningEffort`).
 * @returns {{
 *   normalizedModel: string,
 *   activeParamsB: number | null,
 *   totalParamsB: number | null,
 *   isMoe: boolean,
 *   isNativeReasoningModel: boolean,
 *   thinkingEnabled: boolean
 * }}
 */
export function inferModelScaleMetadata(modelId = '', hints = {}) {
    const normalizedModel = String(modelId ?? '').trim().toLowerCase();
    const safeHints = hints && typeof hints === 'object' ? hints : {};

    let activeParamsB = null;
    let totalParamsB = null;
    let isMoe = /\bmoe\b/i.test(normalizedModel);
    let isNativeReasoningModel = NATIVE_REASONING_PATTERNS.some((re) => re.test(normalizedModel));

    const moeTotalActive = normalizedModel.match(MOE_TOTAL_ACTIVE_RE);
    const moeProduct = !moeTotalActive ? normalizedModel.match(MOE_EXPERT_PRODUCT_RE) : null;
    const moeTagged = !moeTotalActive && !moeProduct ? normalizedModel.match(MOE_TAGGED_TOTAL_RE) : null;
    const edgeMatch = !moeTotalActive && !moeProduct && !moeTagged ? normalizedModel.match(EDGE_EFFECTIVE_B_RE) : null;
    const denseBMatch = !moeTotalActive && !moeProduct && !moeTagged && !edgeMatch ? normalizedModel.match(DENSE_BILLIONS_RE) : null;
    const denseMMatch = !moeTotalActive && !moeProduct && !moeTagged && !edgeMatch && !denseBMatch ? normalizedModel.match(DENSE_MILLIONS_RE) : null;

    if (moeTotalActive) {
        totalParamsB = Number(moeTotalActive[1]);
        activeParamsB = Number(moeTotalActive[2]);
        isMoe = true;
    } else if (moeProduct) {
        const experts = Number(moeProduct[1]);
        const expertSizeB = Number(moeProduct[2]);
        isMoe = true;
        activeParamsB = Number((Math.min(2, experts) * expertSizeB).toFixed(2));
        totalParamsB = Number((experts * expertSizeB).toFixed(2));
    } else if (moeTagged) {
        totalParamsB = Number(moeTagged[1]);
        activeParamsB = Number(Math.max(1, totalParamsB * 0.11).toFixed(1));
        isMoe = true;
    } else if (edgeMatch) {
        activeParamsB = Number(edgeMatch[1]);
        totalParamsB = activeParamsB;
    } else if (denseBMatch) {
        activeParamsB = Number(denseBMatch[1]);
        totalParamsB = activeParamsB;
    } else if (denseMMatch) {
        activeParamsB = Number((Number(denseMMatch[1]) / 1000).toFixed(3));
        totalParamsB = activeParamsB;
    }

    // Family-level structural metadata when explicit numeric parameter suffixes are absent
    if (activeParamsB === null && totalParamsB === null && normalizedModel) {
        if (/(?:^|[/:-])deepseek-(?:r1|v3)(?:$|[-:_.\d])/i.test(normalizedModel)) {
            isMoe = true;
            activeParamsB = 37;
            totalParamsB = 671;
        } else if (/(?:^|[/:-])qwq(?:$|[-:_.\d])/i.test(normalizedModel)) {
            activeParamsB = 32;
            totalParamsB = 32;
        } else if (/(?:^|[/:-])smollm\d*(?:$|[-:_.\d])/i.test(normalizedModel)) {
            activeParamsB = 1.7;
            totalParamsB = 1.7;
        } else if (/(?:^|[/:-])phi-[34](?:\.\d+)?-mini(?:$|[-:_.\d])/i.test(normalizedModel)) {
            activeParamsB = 3.8;
            totalParamsB = 3.8;
        } else if (/(?:^|[/:-])(?:nous-)?hermes-?3(?:$|[-:_.\d])/i.test(normalizedModel)) {
            activeParamsB = 8;
            totalParamsB = 8;
        } else if (
            /(?:^|[/:-])gemini-\d+(?:\.\d+)?-flash-lite(?:$|[-:_.\d])/i.test(normalizedModel) ||
            /(?:^|[/:-])gpt-4(?:o|\.\d+)?-(?:mini|nano)(?:$|[-:_.\d])/i.test(normalizedModel)
        ) {
            activeParamsB = 8;
            totalParamsB = 8;
            isNativeReasoningModel = false;
        } else if (/(?:^|[/:-])claude-(?:3[-.]5-)?haiku(?:$|[-:_.\d])/i.test(normalizedModel)) {
            activeParamsB = 10;
            totalParamsB = 10;
            isNativeReasoningModel = false;
        } else if (
            /(?:^|[/:-])(?:gpt-4o|gpt-4-turbo|gpt-4\.1|claude-3[-.]5-sonnet|gemini-2(?:\.\d+)?-flash)(?:$|[-:_.\d])/i.test(normalizedModel)
        ) {
            activeParamsB = 32;
            totalParamsB = 32;
        } else if (isFrontierFamilyModel(normalizedModel)) {
            totalParamsB = 120;
            activeParamsB = 120;
        }
    }

    const hintActive = parsePositiveFinite(safeHints.activeParamsB);
    const hintTotal = parsePositiveFinite(safeHints.totalParamsB);
    if (hintActive !== null) activeParamsB = hintActive;
    if (hintTotal !== null) totalParamsB = hintTotal;
    if (activeParamsB !== null && totalParamsB === null) totalParamsB = activeParamsB;
    if (totalParamsB !== null && activeParamsB === null) activeParamsB = totalParamsB;

    if (typeof safeHints.isMoe === 'boolean') {
        isMoe = safeHints.isMoe;
    } else if (activeParamsB !== null && totalParamsB !== null && totalParamsB > activeParamsB * 1.5) {
        isMoe = true;
    }

    if (typeof safeHints.isNativeReasoningModel === 'boolean') {
        isNativeReasoningModel = safeHints.isNativeReasoningModel;
    }

    const explicitThinking = parseExplicitThinkingToggle(safeHints, normalizedModel);
    const thinkingEnabled = explicitThinking !== null ? explicitThinking : isNativeReasoningModel;

    return {
        normalizedModel,
        activeParamsB,
        totalParamsB,
        isMoe,
        isNativeReasoningModel,
        thinkingEnabled
    };
}

function buildTierProfileObject(tier, model, meta, rationale) {
    if (tier === SCALE_TIERS.SMALL_MODEL) {
        return Object.freeze({
            tier: SCALE_TIERS.SMALL_MODEL,
            model,
            inferredActiveParamsB: meta.activeParamsB,
            inferredTotalParamsB: meta.totalParamsB,
            isMoe: meta.isMoe,
            thinkingEnabled: meta.thinkingEnabled,
            injectPlanBindStep: true,
            rescueSerializedToolCalls: true,
            softHoldPlaceholdersAndDates: true,
            maxMechanicalVerifyNudges: 1,
            enforceZeroMutationImperativeNudge: false,
            enforceTwoPhaseAnalyticalNudge: false,
            maxReadStreak: 0,
            rationale
        });
    }

    if (tier === SCALE_TIERS.FRONTIER_REASONING) {
        return Object.freeze({
            tier: SCALE_TIERS.FRONTIER_REASONING,
            model,
            inferredActiveParamsB: meta.activeParamsB,
            inferredTotalParamsB: meta.totalParamsB,
            isMoe: meta.isMoe,
            thinkingEnabled: meta.thinkingEnabled,
            injectPlanBindStep: false,
            rescueSerializedToolCalls: false,
            softHoldPlaceholdersAndDates: false,
            maxMechanicalVerifyNudges: 0,
            enforceZeroMutationImperativeNudge: false,
            enforceTwoPhaseAnalyticalNudge: false,
            maxReadStreak: 0,
            rationale
        });
    }

    return Object.freeze({
        tier: SCALE_TIERS.MID_MODEL,
        model,
        inferredActiveParamsB: meta.activeParamsB,
        inferredTotalParamsB: meta.totalParamsB,
        isMoe: meta.isMoe,
        thinkingEnabled: meta.thinkingEnabled,
        injectPlanBindStep: false,
        rescueSerializedToolCalls: true,
        softHoldPlaceholdersAndDates: false,
        maxMechanicalVerifyNudges: 0,
        enforceZeroMutationImperativeNudge: false,
        enforceTwoPhaseAnalyticalNudge: false,
        maxReadStreak: 0,
        rationale
    });
}

/**
 * Deterministically resolve a frozen `ScaleProfile` (`SMALL_MODEL`, `MID_MODEL`, `FRONTIER_REASONING`)
 * enforcing `INV-GH-03` and `INV-GH-08`.
 *
 * @param {object} [options={}] - Profile resolution options.
 * @returns {Readonly<{
 *   tier: 'SMALL_MODEL' | 'MID_MODEL' | 'FRONTIER_REASONING',
 *   model: string,
 *   inferredActiveParamsB: number | null,
 *   inferredTotalParamsB: number | null,
 *   isMoe: boolean,
 *   thinkingEnabled: boolean,
 *   injectPlanBindStep: boolean,
 *   rescueSerializedToolCalls: boolean,
 *   softHoldPlaceholdersAndDates: boolean,
 *   maxMechanicalVerifyNudges: number,
 *   enforceZeroMutationImperativeNudge: false,
 *   enforceTwoPhaseAnalyticalNudge: false,
 *   maxReadStreak: 0,
 *   rationale: string
 * }>}
 */
export function resolveScaleProfile(options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const rawModel = String(safeOpts.model ?? '').trim();
    const meta = inferModelScaleMetadata(rawModel, {
        activeParamsB: safeOpts.activeParamsB,
        totalParamsB: safeOpts.totalParamsB,
        isMoe: safeOpts.isMoe,
        isNativeReasoningModel: safeOpts.isNativeReasoningModel,
        thinkingEnabled: safeOpts.thinkingEnabled,
        thinkingLevel: safeOpts.thinkingLevel,
        reasoningEffort: safeOpts.reasoningEffort
    });

    if (typeof safeOpts.explicitTier === 'string') {
        const candidateTier = safeOpts.explicitTier.trim().toUpperCase();
        if (Object.hasOwn(SCALE_TIERS, candidateTier)) {
            return buildTierProfileObject(
                SCALE_TIERS[candidateTier],
                rawModel,
                meta,
                `Explicit tier override (${SCALE_TIERS[candidateTier]}).`
            );
        }
    }

    const totalB = meta.totalParamsB;
    const activeB = meta.activeParamsB;
    const frontierByFamily = isFrontierFamilyModel(meta.normalizedModel) && safeOpts.thinkingEnabled !== false;

    if (meta.thinkingEnabled || frontierByFamily || (totalB !== null && totalB >= 70)) {
        const reasons = [];
        if (meta.thinkingEnabled) reasons.push('native thinking enabled');
        if (totalB !== null && totalB >= 70) reasons.push(`totalParamsB=${totalB}>=70`);
        if (frontierByFamily && reasons.length === 0) reasons.push('frontier reasoning model family');
        return buildTierProfileObject(
            SCALE_TIERS.FRONTIER_REASONING,
            rawModel,
            meta,
            `Frontier/reasoning profile (${reasons.join(', ') || 'high-scale'}); outer thinking/2PC nudges disabled.`
        );
    }

    if (meta.isMoe && totalB !== null && totalB >= 15) {
        if (safeOpts.preferThinkingStepForSmallActive === true && activeB !== null && activeB < 15) {
            return buildTierProfileObject(
                SCALE_TIERS.SMALL_MODEL,
                rawModel,
                meta,
                `Small-active MoE (${activeB}B active / ${totalB}B total) with preferThinkingStepForSmallActive=true.`
            );
        }
        return buildTierProfileObject(
            SCALE_TIERS.MID_MODEL,
            rawModel,
            meta,
            `MoE mid-scale default (${activeB ?? '?'}B active / ${totalB}B total >= 15B); 1-shot grounded execution with serialized tool rescue.`
        );
    }

    if ((activeB !== null && activeB < 15) || (activeB === null && totalB !== null && totalB < 15)) {
        return buildTierProfileObject(
            SCALE_TIERS.SMALL_MODEL,
            rawModel,
            meta,
            `Small non-thinking model (${activeB ?? totalB}B < 15B); enables [PLAN -> BIND -> ACT], soft-holds, and single mechanical rescue.`
        );
    }

    return buildTierProfileObject(
        SCALE_TIERS.MID_MODEL,
        rawModel,
        meta,
        `Mid-scale non-thinking model (${activeB ?? totalB ?? 'unannotated'}B); disables pre-action thinking injection while retaining serialized tool rescue.`
    );
}

/**
 * Build the compact `[SCALE-AWARE PRE-ACTION STEP — SMALL MODEL]` `PLAN -> BIND -> ACT` directive
 * strictly when `profile?.injectPlanBindStep === true`; returns `''` otherwise.
 *
 * @param {object|null|undefined} profile - Resolved `ScaleProfile`.
 * @returns {string}
 */
export function buildScaleAwareDirective(profile) {
    if (profile?.injectPlanBindStep !== true) {
        return '';
    }
    return [
        '[SCALE-AWARE PRE-ACTION STEP — SMALL MODEL]',
        'Execute [PLAN -> BIND -> ACT] before calling tools:',
        '1. PLAN: Select the direct action from Turn-0 grounded schemas and evidence without exploratory re-reads.',
        '2. BIND: Bind exact literal IDs, schema columns, and valid calendar dates (YYYY-MM-DD); never pass placeholders (TBD, TODO, <id>).',
        '3. ACT: Invoke structured JSON tool calls directly (never plain-text <tool_call> tags) and stop immediately once complete.'
    ].join('\n');
}

/**
 * Quantify tool-schema prompt token savings using `estimateTokenCount` (`@krusch/toolkit/raw-rag`).
 *
 * @param {Array<object>} [allTools=[]] - Complete raw tool registry.
 * @param {Array<object>} [exposedTools=[]] - Tools actually exposed in the prompt prefix.
 * @returns {{
 *   rawToolCount: number,
 *   exposedToolCount: number,
 *   rawSchemaTokens: number,
 *   exposedSchemaTokens: number,
 *   savedSchemaTokens: number,
 *   reductionPct: number
 * }}
 */
export function measureToolSchemaSavings(allTools = [], exposedTools = []) {
    const safeAll = Array.isArray(allTools) ? allTools : [];
    const safeExposed = Array.isArray(exposedTools) ? exposedTools : [];
    const rawSchemaTokens = safeAll.length > 0 ? estimateTokenCount(JSON.stringify(safeAll)) : 0;
    const exposedSchemaTokens = safeExposed.length > 0 ? estimateTokenCount(JSON.stringify(safeExposed)) : 0;
    const savedSchemaTokens = Math.max(0, rawSchemaTokens - exposedSchemaTokens);
    const reductionPct = rawSchemaTokens > 0
        ? Number(((savedSchemaTokens / rawSchemaTokens) * 100).toFixed(2))
        : 0;

    return {
        rawToolCount: safeAll.length,
        exposedToolCount: safeExposed.length,
        rawSchemaTokens,
        exposedSchemaTokens,
        savedSchemaTokens,
        reductionPct
    };
}

/**
 * Canonical model prefixes supporting Gemini Interactions API (`v1beta/interactions`) Tool Retrieval.
 */
export const GEMINI_TOOL_RETRIEVAL_MODELS = Object.freeze([
    'gemini-4-hydrogen',
    'gemini-4-argon',
    'gemini-3.8-flash',
    'gemini-3.6-flash'
]);

/**
 * Determine whether a target model identifier supports Gemini `v1beta/interactions` Tool Retrieval
 * (`tool_search` and `defer_loading`).
 *
 * @param {string} [modelId=''] - Model identifier.
 * @returns {boolean}
 */
export function isGeminiToolRetrievalSupported(modelId = '') {
    const clean = String(modelId ?? '')
        .trim()
        .toLowerCase()
        .replace(/^(?:models|google|gemini)\//, '');
    if (!clean) return false;
    return /^gemini-4(?:-|$)/.test(clean) || /^gemini-3\.(?:6|8)-flash(?:-|$)/.test(clean);
}

function escapeRegExpLiteral(value) {
    return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractToolIdentifier(tool) {
    const raw = tool?.name ?? tool?.function?.name ?? '';
    return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Scan system instructions and reference texts to automatically pin any explicitly named tools
 * alongside `pinnedToolNames`, preventing unsearched direct calls on deferred functions
 * (`HTTP 400 Missing circulated context for functions`).
 *
 * @param {Array<object>} [tools=[]] - Full tool registry.
 * @param {object} [options={}] - Pinning options (`pinnedToolNames`, `referenceTexts`, `systemPrompt`).
 * @returns {{ pinnedToolNames: string[], autoPinnedToolNames: string[] }}
 */
export function resolveAutoPinnedToolNames(tools = [], options = {}) {
    const safeTools = Array.isArray(tools) ? tools : [];
    const safeOpts = options && typeof options === 'object' ? options : {};
    const explicitList = Array.isArray(safeOpts.pinnedToolNames) ? safeOpts.pinnedToolNames : [];
    const referenceList = Array.isArray(safeOpts.referenceTexts) ? safeOpts.referenceTexts : [];
    const systemPrompt = typeof safeOpts.systemPrompt === 'string' ? safeOpts.systemPrompt : '';

    const pinnedSet = new Set();
    const orderedPinned = [];
    for (const item of explicitList) {
        const clean = typeof item === 'string' ? item.trim() : '';
        if (clean && !pinnedSet.has(clean)) {
            pinnedSet.add(clean);
            orderedPinned.push(clean);
        }
    }

    const corpusParts = [];
    if (systemPrompt.trim().length > 0) corpusParts.push(systemPrompt);
    for (const entry of referenceList) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
            corpusParts.push(entry);
        }
    }

    const autoPinnedToolNames = [];
    if (corpusParts.length > 0 && safeTools.length > 0) {
        const combinedCorpus = corpusParts.join('\n');
        for (const tool of safeTools) {
            const name = extractToolIdentifier(tool);
            if (!name || pinnedSet.has(name)) continue;
            const boundaryRe = new RegExp(`(?<![A-Za-z0-9_:-])${escapeRegExpLiteral(name)}(?![A-Za-z0-9_:-])`);
            if (boundaryRe.test(combinedCorpus)) {
                pinnedSet.add(name);
                orderedPinned.push(name);
                autoPinnedToolNames.push(name);
            }
        }
    }

    return {
        pinnedToolNames: orderedPinned,
        autoPinnedToolNames
    };
}

/**
 * Derive a compact (~20-26 token) single-sentence `short_description` for deferred tool retrieval,
 * optionally prefixing `[component]` to disambiguate similar operations across services.
 *
 * @param {object} [tool={}] - Tool definition.
 * @param {object} [options={}] - Formatting options (`maxChars`, `prefixComponent`).
 * @returns {string}
 */
export function deriveToolShortDescription(tool = {}, options = {}) {
    const safeTool = tool && typeof tool === 'object' ? tool : {};
    const safeOpts = options && typeof options === 'object' ? options : {};
    const maxChars = Number.isFinite(safeOpts.maxChars) && safeOpts.maxChars >= 24
        ? Math.floor(safeOpts.maxChars)
        : 110;
    const prefixComponent = safeOpts.prefixComponent !== false;

    const explicitShort = safeTool.short_description ?? safeTool.shortDescription;
    let baseText = typeof explicitShort === 'string' && explicitShort.trim().length > 0
        ? explicitShort.trim()
        : String(
            safeTool.description ??
            safeTool.function?.description ??
            safeTool.title ??
            safeTool.annotations?.title ??
            extractToolIdentifier(safeTool)
        ).trim();

    baseText = baseText.replace(/\s+/g, ' ');
    if (!explicitShort) {
        const sentenceMatch = baseText.match(/^(.+?[.!?])(?:\s|$)/);
        if (sentenceMatch && sentenceMatch[1].length >= 12) {
            baseText = sentenceMatch[1].trim();
        }
    }

    const componentTag = String(
        safeTool.component ?? safeTool.namespace ?? safeTool.service ?? safeTool.category ?? ''
    ).trim();
    if (
        prefixComponent &&
        componentTag.length > 0 &&
        !baseText.toLowerCase().startsWith(`[${componentTag.toLowerCase()}]`) &&
        !baseText.toLowerCase().startsWith(`${componentTag.toLowerCase()}:`)
    ) {
        baseText = `[${componentTag}] ${baseText}`;
    }

    if (baseText.length <= maxChars) {
        return baseText;
    }

    const budget = Math.max(16, maxChars - 3);
    const sliced = baseText.slice(0, budget);
    const lastSpace = sliced.lastIndexOf(' ');
    const cleanSlice = lastSpace >= Math.floor(budget * 0.6) ? sliced.slice(0, lastSpace) : sliced;
    return `${cleanSlice.replace(/[,:;.\s]+$/, '')}...`;
}

function deduplicateToolsByName(tools = []) {
    if (!Array.isArray(tools) || tools.length === 0) return [];
    const seen = new Set();
    const deduped = [];
    for (const tool of tools) {
        const name = extractToolIdentifier(tool);
        if (!name) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        deduped.push(tool);
    }
    return deduped;
}

function toGeminiFunctionObject(tool, {
    deferLoading = false,
    includeShortDescription = false,
    maxShortDescriptionChars = 110,
    prefixComponent = true
} = {}) {
    const name = extractToolIdentifier(tool);
    const description = String(
        tool?.description ?? tool?.function?.description ?? tool?.title ?? tool?.annotations?.title ?? ''
    ).trim();
    const rawParams = tool?.parameters ?? tool?.inputSchema ?? tool?.function?.parameters;
    const parameters = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? {
            ...rawParams,
            ...(rawParams.properties && typeof rawParams.properties === 'object' && !Array.isArray(rawParams.properties)
                ? { properties: { ...rawParams.properties } }
                : {}),
            ...(Array.isArray(rawParams.required) ? { required: [...rawParams.required] } : {})
        }
        : { type: 'object', properties: {} };

    const decl = {
        type: 'function',
        name,
        description,
        parameters
    };

    if (deferLoading === true) {
        decl.defer_loading = true;
        if (includeShortDescription !== false) {
            const shortDesc = deriveToolShortDescription(tool, {
                maxChars: maxShortDescriptionChars,
                prefixComponent
            });
            if (shortDesc && shortDesc !== description) {
                decl.short_description = shortDesc;
            }
        }
    }

    return decl;
}

/**
 * Compile a tool registry into a Gemini `v1beta/interactions` Tool Retrieval configuration
 * supporting both server-side (`defer_loading: true` + `short_description`) and client-side
 * (`execution: "client"` backed by weighted Okapi BM25) modes while guarding against HTTP 400 traps.
 *
 * @param {Array<object>} [tools=[]] - Full underlying tool definitions.
 * @param {object} [options={}] - Retrieval compilation options.
 * @returns {object}
 */
export function buildGeminiInteractionsTools(tools = [], options = {}) {
    const safeTools = deduplicateToolsByName(tools);
    const safeOpts = options && typeof options === 'object' ? options : {};
    const mode = safeOpts.mode === 'client' ? 'client' : 'server';
    const deferThreshold = Number.isFinite(safeOpts.deferThreshold) ? safeOpts.deferThreshold : 12;
    const searchTopK = Number.isFinite(safeOpts.searchTopK) && safeOpts.searchTopK > 0
        ? Math.floor(safeOpts.searchTopK)
        : 5;
    const maxShortDescriptionChars = Number.isFinite(safeOpts.maxShortDescriptionChars)
        ? safeOpts.maxShortDescriptionChars
        : 110;
    const prefixComponent = safeOpts.prefixComponent !== false;
    const strictModelCheck = safeOpts.strictModelCheck !== false;
    const modelSupported = safeOpts.model
        ? isGeminiToolRetrievalSupported(safeOpts.model)
        : true;

    const { pinnedToolNames: resolvedPinnedNames, autoPinnedToolNames } = resolveAutoPinnedToolNames(safeTools, {
        pinnedToolNames: safeOpts.pinnedToolNames,
        referenceTexts: safeOpts.referenceTexts,
        systemPrompt: safeOpts.systemPrompt
    });
    const pinnedSet = new Set(resolvedPinnedNames);

    const rawMcpServers = Array.isArray(safeOpts.mcpServers) ? safeOpts.mcpServers : [];
    const seenMcpNames = new Set();
    const validMcpServers = [];
    for (const srv of rawMcpServers) {
        if (!srv || typeof srv.name !== 'string' || typeof srv.url !== 'string') continue;
        const cleanName = srv.name.trim();
        const cleanUrl = srv.url.trim();
        if (!cleanName || !cleanUrl || seenMcpNames.has(cleanName)) continue;
        seenMcpNames.add(cleanName);
        validMcpServers.push(srv);
    }

    const unpinnedTools = safeTools.filter((t) => !pinnedSet.has(extractToolIdentifier(t)));
    const deferrableMcpCount = mode === 'server'
        ? validMcpServers.filter((srv) => srv.deferLoading !== false && srv.defer_loading !== false).length
        : 0;
    const totalRegistrations = safeTools.length + validMcpServers.length;
    const canUseRetrieval = !strictModelCheck || modelSupported;
    const shouldDefer = Boolean(
        canUseRetrieval &&
        (unpinnedTools.length + deferrableMcpCount) > 0 &&
        (safeOpts.forceDefer === true || totalRegistrations > deferThreshold)
    );

    const toolByName = new Map();
    const namespaces = new Set();
    for (const tool of safeTools) {
        const name = extractToolIdentifier(tool);
        toolByName.set(name, tool);
        const ns = String(tool?.component ?? tool?.namespace ?? tool?.service ?? tool?.category ?? '').trim();
        if (ns) namespaces.add(ns);
    }

    const bm25Bridge = createDeferredToolBridge(safeTools, {
        pinnedToolNames: resolvedPinnedNames,
        deferThreshold,
        forceDefer: true,
        defaultLimit: searchTopK
    });

    const clientSearchName = typeof safeOpts.clientSearchName === 'string' && safeOpts.clientSearchName.trim()
        ? safeOpts.clientSearchName.trim()
        : 'search_tool_registry';

    function resolveClientSearchResult(callStepOrArgs = {}) {
        const isStepEnvelope = Boolean(
            callStepOrArgs &&
            typeof callStepOrArgs === 'object' &&
            ('arguments' in callStepOrArgs || 'args' in callStepOrArgs || 'call_id' in callStepOrArgs || callStepOrArgs.type === 'function_call')
        );
        const callId = String(callStepOrArgs?.id ?? callStepOrArgs?.call_id ?? callStepOrArgs?.callId ?? 'tsc_client_1');
        const callName = String(callStepOrArgs?.name ?? clientSearchName).trim() || clientSearchName;
        const rawArgs = isStepEnvelope
            ? (callStepOrArgs.arguments ?? callStepOrArgs.args ?? {})
            : callStepOrArgs;
        const safeArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

        const query = String(safeArgs.query ?? '').trim() || '*';
        const requestedNamespace = String(safeArgs.namespace ?? safeArgs.component ?? '').trim().toLowerCase();
        const limit = Number.isFinite(safeArgs.limit) && safeArgs.limit > 0
            ? Math.floor(safeArgs.limit)
            : searchTopK;

        const searchPoolLimit = safeTools.length;
        const searchOut = bm25Bridge.search(query, searchPoolLimit);
        const candidates = Array.isArray(searchOut?.data?.matches) ? searchOut.data.matches : [];

        const matchedDeclarations = [];
        for (const hit of candidates) {
            if (matchedDeclarations.length >= limit) break;
            const fullTool = toolByName.get(hit.name);
            if (!fullTool) continue;
            if (pinnedSet.has(hit.name) && safeArgs.includePinned !== true) continue;
            if (requestedNamespace) {
                const toolNs = String(
                    fullTool.component ?? fullTool.namespace ?? fullTool.service ?? fullTool.category ?? ''
                ).trim().toLowerCase();
                const prefixHit = hit.name.toLowerCase().startsWith(`${requestedNamespace}_`) ||
                    hit.name.toLowerCase().startsWith(`${requestedNamespace}:`);
                if (toolNs !== requestedNamespace && !prefixHit) continue;
            }
            matchedDeclarations.push(toGeminiFunctionObject(fullTool, { deferLoading: false }));
        }

        if (matchedDeclarations.length === 0) {
            const nsList = namespaces.size > 0
                ? ` Available namespaces: ${Array.from(namespaces).sort().join(', ')}.`
                : '';
            return {
                type: 'function_result',
                name: callName,
                call_id: callId,
                result: [
                    {
                        type: 'text',
                        text: `No deferred tools matched "${query}"${requestedNamespace ? ` in namespace "${requestedNamespace}"` : ''} across ${unpinnedTools.length} searchable tools.${nsList} Try broader capability keywords.`
                    }
                ]
            };
        }

        return {
            type: 'function_result',
            name: callName,
            call_id: callId,
            result: matchedDeclarations
        };
    }

    if (!shouldDefer) {
        const staticTools = [
            ...safeTools.map((t) => toGeminiFunctionObject(t, { deferLoading: false })),
            ...validMcpServers.map((srv) => ({
                type: 'mcp_server',
                name: srv.name.trim(),
                url: srv.url.trim()
            }))
        ];
        return {
            mode: 'static',
            deferred: false,
            modelSupported,
            tools: staticTools,
            pinnedToolNames: resolvedPinnedNames,
            autoPinnedToolNames,
            eagerToolNames: safeTools.map((t) => extractToolIdentifier(t)),
            deferredToolNames: [],
            deferredMcpServerNames: [],
            systemInstructionHint: '',
            resolveClientSearchResult
        };
    }

    if (mode === 'client') {
        const nsSummary = namespaces.size > 0
            ? ` Available namespaces: ${Array.from(namespaces).sort().join(', ')}.`
            : '';
        const clientDescription = typeof safeOpts.clientSearchDescription === 'string' && safeOpts.clientSearchDescription.trim()
            ? safeOpts.clientSearchDescription.trim()
            : `Search ${unpinnedTools.length} specialized tools in the internal registry when loaded tools cannot complete the task.${nsSummary}`;

        const eagerTools = safeTools
            .filter((t) => pinnedSet.has(extractToolIdentifier(t)))
            .map((t) => toGeminiFunctionObject(t, { deferLoading: false }));

        const staticClientMcpEntries = validMcpServers.map((srv) => ({
            type: 'mcp_server',
            name: srv.name.trim(),
            url: srv.url.trim()
        }));

        const clientTools = [
            {
                type: 'tool_search',
                execution: 'client',
                name: clientSearchName,
                description: clientDescription,
                parameters: {
                    type: 'object',
                    properties: {
                        query: {
                            type: 'string',
                            description: 'Tool name or capability keywords to search for.'
                        },
                        ...(namespaces.size > 0
                            ? {
                                namespace: {
                                    type: 'string',
                                    description: `Optional service/pillar filter (${Array.from(namespaces).sort().join(', ')}).`
                                }
                            }
                            : {}),
                        limit: {
                            type: 'integer',
                            description: 'Maximum number of matching tool schemas to return.'
                        }
                    },
                    required: ['query']
                }
            },
            ...eagerTools,
            ...staticClientMcpEntries
        ];

        return {
            mode: 'client',
            deferred: true,
            modelSupported,
            tools: clientTools,
            pinnedToolNames: resolvedPinnedNames,
            autoPinnedToolNames,
            eagerToolNames: eagerTools.map((t) => t.name),
            deferredToolNames: unpinnedTools.map((t) => extractToolIdentifier(t)),
            deferredMcpServerNames: [],
            systemInstructionHint: `If none of your loaded tools can complete the task, call ${clientSearchName} to discover and load matching tool schemas.`,
            resolveClientSearchResult
        };
    }

    // Default: mode === 'server'
    const eagerServerTools = safeTools
        .filter((t) => pinnedSet.has(extractToolIdentifier(t)))
        .map((t) => toGeminiFunctionObject(t, { deferLoading: false }));
    const deferredServerTools = unpinnedTools.map((t) => toGeminiFunctionObject(t, {
        deferLoading: true,
        includeShortDescription: safeOpts.includeShortDescription !== false,
        maxShortDescriptionChars,
        prefixComponent
    }));
    const deferredMcpServerNames = [];
    const mcpEntries = validMcpServers.map((srv) => {
        const cleanSrvName = srv.name.trim();
        const deferSrv = srv.deferLoading !== false && srv.defer_loading !== false;
        if (deferSrv) {
            deferredMcpServerNames.push(cleanSrvName);
        }
        return {
            type: 'mcp_server',
            name: cleanSrvName,
            url: srv.url.trim(),
            ...(deferSrv ? { defer_loading: true } : {})
        };
    });

    return {
        mode: 'server',
        deferred: true,
        modelSupported,
        tools: [
            { type: 'tool_search' },
            ...eagerServerTools,
            ...deferredServerTools,
            ...mcpEntries
        ],
        pinnedToolNames: resolvedPinnedNames,
        autoPinnedToolNames,
        eagerToolNames: eagerServerTools.map((t) => t.name),
        deferredToolNames: deferredServerTools.map((t) => t.name),
        deferredMcpServerNames,
        systemInstructionHint: 'If none of your loaded tools can complete the task, use tool search to find one.',
        resolveClientSearchResult
    };
}

/**
 * Audit stateless (`store: false`) Gemini Interactions API `input` history steps prior to replay,
 * detecting stripped `signature` (`thought_signature`) fields, orphaned `tool_search_call` or
 * `tool_search_result` steps, and unsearched calls to deferred functions or remote MCP servers
 * before they trigger HTTP 400 errors.
 *
 * @param {Array<object>} [steps=[]] - Stateless `input` step history array.
 * @param {object} [options={}] - Validation options (`deferredToolNames`, `deferredMcpServerNames`, `requireFunctionCallSignature`).
 * @returns {{
 *   valid: boolean,
 *   loadedToolNames: string[],
 *   defects: Array<{ code: string, stepIndex: number, stepType: string, toolName: string | null, detail: string }>
 * }}
 */
export function validateGeminiStatelessToolHistory(steps = [], options = {}) {
    const safeSteps = Array.isArray(steps) ? steps : [];
    const safeOpts = options && typeof options === 'object' ? options : {};
    const deferredSet = new Set(
        (Array.isArray(safeOpts.deferredToolNames) ? safeOpts.deferredToolNames : [])
            .map((name) => String(name ?? '').trim())
            .filter(Boolean)
    );
    const deferredMcpSet = new Set(
        (Array.isArray(safeOpts.deferredMcpServerNames) ? safeOpts.deferredMcpServerNames : [])
            .map((name) => String(name ?? '').trim())
            .filter(Boolean)
    );
    const forceFnCallSignature = safeOpts.requireFunctionCallSignature === true;

    const clientSearchName = typeof safeOpts.clientSearchName === 'string' && safeOpts.clientSearchName.trim()
        ? safeOpts.clientSearchName.trim()
        : 'search_tool_registry';
    const clientSearchNames = new Set(
        [
            clientSearchName,
            ...(Array.isArray(safeOpts.clientSearchNames) ? safeOpts.clientSearchNames : [])
        ]
            .map((name) => String(name ?? '').trim())
            .filter(Boolean)
    );

    const defects = [];
    const loadedSet = new Set();
    const loadedMcpSet = new Set();
    const loadedMcpServerSet = new Set();
    const seenSearchCallIds = new Set();
    const pendingSearchCalls = new Map();
    const seenClientSearchCallIds = new Set();
    const pendingClientSearchCalls = new Map();
    let seenThoughtInTurn = false;

    const recordLoadedEntries = (rawEntries, { requireDeclShape = false, isClientMode = false } = {}) => {
        const loadedEntries = Array.isArray(rawEntries) ? rawEntries : [];
        for (const entry of loadedEntries) {
            if (!entry || typeof entry !== 'object') continue;
            const entryType = String(entry.type ?? '').trim();
            if (requireDeclShape) {
                const looksLikeDecl =
                    entryType === 'function' ||
                    entryType === 'mcp_server' ||
                    entryType === 'mcp_server_tool' ||
                    (entry.parameters && typeof entry.parameters === 'object' && !Array.isArray(entry.parameters)) ||
                    (entry.inputSchema && typeof entry.inputSchema === 'object' && !Array.isArray(entry.inputSchema));
                if (!looksLikeDecl) continue;
            }
            const entryServer = String(entry.server_name ?? entry.serverName ?? '').trim();
            const entryOrigin = String(entry.origin ?? '').trim().toLowerCase();
            const isExplicitLocal = entry.local === true || entryOrigin === 'local';
            const isExplicitRemote = entry.remote === true || entryOrigin === 'remote';
            const loadedName = extractToolIdentifier(entry);
            if (!loadedName) continue;
            if (entryType === 'mcp_server') {
                loadedMcpServerSet.add(loadedName);
            } else if (entryServer || entryType === 'mcp_server_tool' || isExplicitRemote) {
                loadedMcpSet.add(loadedName.includes(':') || !entryServer ? loadedName : `${entryServer}:${loadedName}`);
            } else if (isExplicitLocal || (isClientMode && (entryType === 'function' || (entry.parameters && typeof entry.parameters === 'object' && !Array.isArray(entry.parameters))))) {
                loadedSet.add(loadedName);
            } else if (loadedName.includes(':')) {
                loadedMcpSet.add(loadedName);
            } else {
                loadedSet.add(loadedName);
            }
        }
    };

    for (let idx = 0; idx < safeSteps.length; idx += 1) {
        const step = safeSteps[idx];
        if (!step || typeof step !== 'object') continue;
        const stepType = String(step.type ?? '').trim();

        if (stepType === 'user_input' || stepType === 'function_result' || stepType === 'mcp_server_tool_result') {
            seenThoughtInTurn = false;
        }

        if (stepType === 'thought') {
            seenThoughtInTurn = true;
        }

        const stepSig = typeof step.signature === 'string' ? step.signature.trim() : '';
        if (
            stepType === 'tool_search_call' ||
            stepType === 'tool_search_result' ||
            stepType === 'thought' ||
            (stepType === 'function_call' && (seenThoughtInTurn || forceFnCallSignature))
        ) {
            if (!stepSig) {
                defects.push({
                    code: 'MISSING_THOUGHT_SIGNATURE',
                    stepIndex: idx,
                    stepType,
                    toolName: stepType === 'function_call' ? (String(step.name ?? '').trim() || null) : null,
                    detail: `Step "${stepType}" at index ${idx} is missing its opaque "signature" field required for stateless replay.`
                });
            }
        }

        if (stepType === 'tool_search_call') {
            const callId = String(step.id ?? '').trim();
            if (callId) {
                if (seenSearchCallIds.has(callId)) {
                    defects.push({
                        code: 'DUPLICATE_TOOL_SEARCH_CALL_ID',
                        stepIndex: idx,
                        stepType,
                        toolName: null,
                        detail: `Duplicate tool_search_call id "${callId}" at index ${idx}.`
                    });
                } else {
                    seenSearchCallIds.add(callId);
                    pendingSearchCalls.set(callId, idx);
                }
            }
        } else if (stepType === 'tool_search_result') {
            const callId = String(step.call_id ?? '').trim();
            if (!callId || !pendingSearchCalls.has(callId)) {
                const isDuplicate = Boolean(callId && seenSearchCallIds.has(callId));
                defects.push({
                    code: isDuplicate ? 'DUPLICATE_TOOL_SEARCH_RESULT' : 'ORPHANED_TOOL_SEARCH_RESULT',
                    stepIndex: idx,
                    stepType,
                    toolName: null,
                    detail: isDuplicate
                        ? `Duplicate tool_search_result for call_id "${callId}" at index ${idx} (already matched).`
                        : `tool_search_result "${callId || '<missing>'}" at index ${idx} has no preceding matching tool_search_call step.`
                });
            } else {
                pendingSearchCalls.delete(callId);
                if (stepSig) {
                    recordLoadedEntries(step.result);
                }
            }
        } else if (stepType === 'function_call' || stepType === 'function_result') {
            const fnName = String(step.name ?? '').trim();
            if (stepType === 'function_call' && clientSearchNames.has(fnName)) {
                const callId = String(step.id ?? step.call_id ?? '').trim();
                if (!callId) {
                    defects.push({
                        code: 'MISSING_TOOL_SEARCH_RESULT',
                        stepIndex: idx,
                        stepType,
                        toolName: fnName,
                        detail: `Client tool search call "${fnName}" at index ${idx} has no correlatable "id" or "call_id"; its result cannot be matched on replay.`
                    });
                } else if (seenClientSearchCallIds.has(callId)) {
                    defects.push({
                        code: 'DUPLICATE_TOOL_SEARCH_CALL_ID',
                        stepIndex: idx,
                        stepType,
                        toolName: fnName,
                        detail: `Duplicate client tool search call id "${callId}" at index ${idx}.`
                    });
                } else {
                    seenClientSearchCallIds.add(callId);
                    pendingClientSearchCalls.set(callId, { idx, name: fnName });
                }
            } else if (stepType === 'function_result' && clientSearchNames.has(fnName)) {
                const callId = String(step.call_id ?? step.id ?? '').trim();
                const pendingClient = callId ? pendingClientSearchCalls.get(callId) : null;
                if (pendingClient && pendingClient.name === fnName) {
                    pendingClientSearchCalls.delete(callId);
                    recordLoadedEntries(step.result, { requireDeclShape: true, isClientMode: true });
                } else if (callId && seenClientSearchCallIds.has(callId) && !pendingClient) {
                    defects.push({
                        code: 'DUPLICATE_TOOL_SEARCH_RESULT',
                        stepIndex: idx,
                        stepType,
                        toolName: fnName,
                        detail: `Duplicate client tool search result for call_id "${callId}" at index ${idx}.`
                    });
                } else {
                    defects.push({
                        code: 'ORPHANED_TOOL_SEARCH_RESULT',
                        stepIndex: idx,
                        stepType,
                        toolName: fnName,
                        detail: `Client tool search result "${callId || '<missing>'}" for "${fnName}" at index ${idx} has no preceding matching client tool search call step.`
                    });
                }
            }
            if (fnName && deferredSet.has(fnName) && !loadedSet.has(fnName)) {
                defects.push({
                    code: 'MISSING_CIRCULATED_TOOL_CONTEXT',
                    stepIndex: idx,
                    stepType,
                    toolName: fnName,
                    detail: `Deferred function "${fnName}" at step ${idx} (${stepType}) has no preceding tool_search_result loading its schema.`
                });
            }
        } else if (stepType === 'mcp_server_tool_call' || stepType === 'mcp_server_tool_result') {
            const serverName = String(step.server_name ?? '').trim();
            const fnName = String(step.name ?? '').trim();
            const qualifiedName = serverName && fnName ? `${serverName}:${fnName}` : fnName;
            const requiresSearch = Boolean(
                (serverName && deferredMcpSet.has(serverName)) ||
                (qualifiedName && deferredSet.has(qualifiedName)) ||
                (fnName && deferredSet.has(fnName))
            );
            const isLoaded = serverName
                ? (loadedMcpSet.has(qualifiedName) || loadedMcpServerSet.has(serverName))
                : (loadedMcpSet.has(qualifiedName) || loadedSet.has(fnName));
            if (requiresSearch && !isLoaded) {
                defects.push({
                    code: 'MISSING_CIRCULATED_TOOL_CONTEXT',
                    stepIndex: idx,
                    stepType,
                    toolName: qualifiedName || null,
                    detail: `Deferred MCP tool "${qualifiedName}" at step ${idx} (${stepType}) has no preceding tool_search_result loading its schema.`
                });
            }
        }
    }

    for (const [callId, callIdx] of pendingSearchCalls.entries()) {
        defects.push({
            code: 'MISSING_TOOL_SEARCH_RESULT',
            stepIndex: callIdx,
            stepType: 'tool_search_call',
            toolName: null,
            detail: `tool_search_call "${callId}" at index ${callIdx} has no matching tool_search_result step; loaded schemas would be lost on replay.`
        });
    }

    for (const [callId, pendingClient] of pendingClientSearchCalls.entries()) {
        defects.push({
            code: 'MISSING_TOOL_SEARCH_RESULT',
            stepIndex: pendingClient.idx,
            stepType: 'function_call',
            toolName: pendingClient.name,
            detail: `Client tool search call "${pendingClient.name}" ("${callId}") at index ${pendingClient.idx} has no matching function_result step; loaded schemas would be lost on replay.`
        });
    }

    return {
        valid: defects.length === 0,
        loadedToolNames: Array.from(new Set([...loadedSet, ...loadedMcpSet, ...loadedMcpServerSet])),
        defects
    };
}

/**
 * Wrap `createDeferredToolBridge` (`@krusch/toolkit/harness-engineering`) with token-budget
 * accounting, reference-aware auto-pinning, Gemini `v1beta/interactions` Tool Retrieval compilation,
 * and per-call dispatcher override support (`INV-GH-04`).
 *
 * @param {object} [options={}] - Gate configuration.
 * @returns {{
 *   deferred: boolean,
 *   exposedTools: Array<object>,
 *   pinnedToolNames: string[],
 *   autoPinnedToolNames: string[],
 *   savings: ReturnType<typeof measureToolSchemaSavings>,
 *   bridge: object | null,
 *   invokeMetaTool: (name: string, args?: object, overrideDispatcher?: Function) => Promise<object>,
 *   toGeminiInteractionsTools: (geminiOptions?: object) => ReturnType<typeof buildGeminiInteractionsTools>
 * }}
 */
export function createToolBudgetGate({
    tools = [],
    pinnedToolNames = [],
    referenceTexts = [],
    systemPrompt = '',
    deferThreshold = 12,
    forceDefer = false,
    searchTopK = 5,
    dispatcher
} = {}) {
    const safeTools = deduplicateToolsByName(tools);
    const {
        pinnedToolNames: resolvedPinnedToolNames,
        autoPinnedToolNames
    } = resolveAutoPinnedToolNames(safeTools, {
        pinnedToolNames,
        referenceTexts,
        systemPrompt
    });

    const rawBridge = createDeferredToolBridge(safeTools, {
        pinnedToolNames: resolvedPinnedToolNames,
        deferThreshold,
        forceDefer,
        defaultLimit: searchTopK,
        dispatcher
    });

    const deferred = Boolean(rawBridge.shouldDefer);
    const exposedTools = rawBridge.getExposedTools();
    const savings = measureToolSchemaSavings(safeTools, exposedTools);

    const toolByName = new Map();
    for (const tool of safeTools) {
        const name = tool?.name ?? tool?.function?.name;
        if (name) toolByName.set(String(name), tool);
    }

    async function invokeMetaTool(name, args = {}, overrideDispatcher = undefined) {
        const metaName = String(name ?? '').trim();
        const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

        if (metaName === 'tool_search') {
            return rawBridge.search(safeArgs.query ?? '', safeArgs.limit ?? searchTopK);
        }
        if (metaName === 'tool_describe') {
            return rawBridge.describe(safeArgs.toolName ?? safeArgs.name ?? '');
        }
        if (metaName === 'tool_call') {
            const targetName = String(safeArgs.toolName ?? safeArgs.name ?? '').trim();
            const targetArgs = safeArgs.args ?? safeArgs.arguments ?? {};
            if (typeof overrideDispatcher === 'function') {
                if (!toolByName.has(targetName)) {
                    return {
                        ok: false,
                        tool: 'tool_call',
                        summary: `Unknown or unexposed tool "${targetName}".`,
                        data: { toolName: targetName || null, error: 'TOOL_NOT_FOUND' }
                    };
                }
                if (targetArgs !== null && (typeof targetArgs !== 'object' || Array.isArray(targetArgs))) {
                    return {
                        ok: false,
                        tool: 'tool_call',
                        summary: `Arguments for "${targetName}" must be a plain JSON object.`,
                        data: { toolName: targetName, error: 'INVALID_ARGUMENTS' }
                    };
                }
                try {
                    const result = await overrideDispatcher(targetName, targetArgs || {});
                    const underlyingFailed = Boolean(result && typeof result === 'object' && result.ok === false);
                    return {
                        ok: !underlyingFailed,
                        tool: 'tool_call',
                        summary: underlyingFailed
                            ? `Tool "${targetName}" reported failure: ${result.summary || result.error || 'execution failed'}.`
                            : `Executed "${targetName}" successfully.`,
                        data: { toolName: targetName, result }
                    };
                } catch (err) {
                    return {
                        ok: false,
                        tool: 'tool_call',
                        summary: `Execution of "${targetName}" threw an error: ${err.message}`,
                        data: { toolName: targetName, error: err.message }
                    };
                }
            }
            return rawBridge.call(targetName, targetArgs);
        }

        return {
            ok: false,
            tool: metaName || 'tool_meta',
            summary: `Unsupported meta-tool "${metaName}".`,
            data: { toolName: metaName || null, error: 'UNKNOWN_META_TOOL' }
        };
    }

    function toGeminiInteractionsTools(geminiOptions = {}) {
        const safeGeminiOpts = geminiOptions && typeof geminiOptions === 'object' ? geminiOptions : {};
        return buildGeminiInteractionsTools(safeTools, {
            pinnedToolNames: resolvedPinnedToolNames,
            deferThreshold,
            forceDefer,
            searchTopK,
            ...safeGeminiOpts
        });
    }

    return {
        deferred,
        exposedTools,
        pinnedToolNames: resolvedPinnedToolNames,
        autoPinnedToolNames,
        savings,
        bridge: deferred ? rawBridge : null,
        invokeMetaTool,
        toGeminiInteractionsTools
    };
}

function normalizeTrackablePath(relPath) {
    return String(relPath ?? '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .trim();
}

function deriveChunkKeys(chunk) {
    if (typeof chunk === 'string') {
        const digest = crypto.createHash('sha256').update(chunk).digest('hex');
        return [`sha256:${digest}`];
    }
    if (!chunk || typeof chunk !== 'object') {
        return [];
    }
    const keys = [];
    const primaryId = chunk.chunkId ?? chunk.windowId ?? chunk.entryId ?? chunk.id;
    if (primaryId !== undefined && primaryId !== null && String(primaryId).trim().length > 0) {
        keys.push(String(primaryId).trim());
    }
    if (typeof chunk.contentHash === 'string' && chunk.contentHash.trim().length > 0) {
        keys.push(`hash:${chunk.contentHash.trim()}`);
    }
    if (keys.length === 0) {
        const text = String(chunk.text ?? chunk.content ?? JSON.stringify(chunk));
        const digest = crypto.createHash('sha256').update(text).digest('hex');
        keys.push(`sha256:${digest}`);
    }
    return keys;
}

/**
 * Create a stateful session delta tracker suppressing duplicate Turn-0 chunks, unchanged
 * Turn-0 file digests, and repeat identical read tool calls (`INV-GH-04`).
 *
 * @param {object} [options={}] - Initial Turn-0 chunk IDs and file SHA-256 digests.
 * @returns {object}
 */
export function createDeltaContextTracker({
    initialChunkIds = [],
    initialFileDigests = {}
} = {}) {
    const seenChunkIds = new Set();
    const seenFileDigests = new Map();
    const readMemo = new Map();

    let turn0SeededChunks = 0;
    let turn0DuplicatesSuppressed = 0;
    let deltaChunksAccepted = 0;
    let digestShortCircuits = 0;
    let memoizedReadHits = 0;

    function seedTurnZero({ chunkIds = [], fileDigests = {} } = {}) {
        if (Array.isArray(chunkIds)) {
            for (const rawId of chunkIds) {
                const clean = String(rawId ?? '').trim();
                if (clean) seenChunkIds.add(clean);
            }
        }
        if (fileDigests && typeof fileDigests === 'object') {
            for (const [relPath, digest] of Object.entries(fileDigests)) {
                const normPath = normalizeTrackablePath(relPath);
                const cleanDigest = String(digest ?? '').trim();
                if (normPath && cleanDigest) {
                    seenFileDigests.set(normPath, cleanDigest);
                }
            }
        }
        turn0SeededChunks = seenChunkIds.size;
        return {
            seededChunkCount: seenChunkIds.size,
            seededFileCount: seenFileDigests.size
        };
    }

    seedTurnZero({ chunkIds: initialChunkIds, fileDigests: initialFileDigests });

    function filterDeltaChunks(chunks = [], options = {}) {
        const candidates = Array.isArray(chunks) ? chunks : [];
        const recordSeen = options?.recordSeen !== false;
        const deltaChunks = [];
        let suppressedCount = 0;

        for (const chunk of candidates) {
            const keys = deriveChunkKeys(chunk);
            if (keys.length === 0) continue;
            const alreadySeen = keys.some((k) => seenChunkIds.has(k));
            if (alreadySeen) {
                suppressedCount += 1;
                turn0DuplicatesSuppressed += 1;
                continue;
            }
            if (recordSeen) {
                for (const k of keys) seenChunkIds.add(k);
            }
            deltaChunks.push(chunk);
            deltaChunksAccepted += 1;
        }

        return {
            deltaChunks,
            suppressedCount,
            acceptedCount: deltaChunks.length,
            totalCandidates: candidates.length,
            turn0DuplicatesSuppressed
        };
    }

    function recordFileDigest(relPath, digest) {
        const normPath = normalizeTrackablePath(relPath);
        if (!normPath) return false;
        if (digest === null || digest === '') {
            seenFileDigests.delete(normPath);
            return false;
        }
        const cleanDigest = String(digest ?? '').trim();
        if (!cleanDigest) return false;
        seenFileDigests.set(normPath, cleanDigest);
        return true;
    }

    function getFileDigest(relPath) {
        const normPath = normalizeTrackablePath(relPath);
        if (!normPath) return null;
        return seenFileDigests.get(normPath) ?? null;
    }

    function hasSeenFileDigest(relPath, digest) {
        const normPath = normalizeTrackablePath(relPath);
        if (!normPath) return false;
        const existing = seenFileDigests.get(normPath);
        if (!existing) return false;
        if (digest === undefined) {
            digestShortCircuits += 1;
            return true;
        }
        if (digest === null || String(digest).trim().length === 0) {
            return false;
        }
        const matched = existing === String(digest).trim();
        if (matched) digestShortCircuits += 1;
        return matched;
    }

    function checkReadMemo(callSignature, expectedDigest) {
        const key = String(callSignature ?? '').trim();
        const entry = key ? readMemo.get(key) : undefined;
        if (!entry) {
            return {
                hit: false,
                callSignature: key,
                preview: null,
                result: null,
                digest: null,
                hits: 0,
                recordedAtMs: null
            };
        }
        if (expectedDigest !== undefined) {
            const cleanExpected = typeof expectedDigest === 'string' ? expectedDigest.trim() : '';
            if (!cleanExpected || !entry.digest || entry.digest !== cleanExpected) {
                return {
                    hit: false,
                    callSignature: key,
                    preview: null,
                    result: null,
                    digest: entry.digest ?? null,
                    hits: 0,
                    recordedAtMs: null
                };
            }
        }
        entry.hits += 1;
        memoizedReadHits += 1;
        return {
            hit: true,
            callSignature: key,
            preview: entry.preview,
            result: entry.result,
            digest: entry.digest ?? null,
            hits: entry.hits,
            recordedAtMs: entry.recordedAtMs
        };
    }

    function recordReadMemo(callSignature, entry = {}) {
        const key = String(callSignature ?? '').trim();
        if (!key) return null;
        const normalizedEntry = typeof entry === 'string'
            ? { preview: entry, result: null, digest: null }
            : {
                preview: String(entry?.preview ?? ''),
                result: entry?.result ?? null,
                digest: typeof entry?.digest === 'string' && entry.digest.trim() ? entry.digest.trim() : null
            };
        const stored = {
            callSignature: key,
            preview: normalizedEntry.preview,
            result: normalizedEntry.result,
            digest: normalizedEntry.digest,
            hits: 0,
            recordedAtMs: Date.now()
        };
        readMemo.set(key, stored);
        return { ...stored };
    }

    function clearReadMemo() {
        readMemo.clear();
    }

    function getMetrics() {
        return {
            seenChunkCount: seenChunkIds.size,
            seenFileDigestCount: seenFileDigests.size,
            memoizedSignatureCount: readMemo.size,
            turn0SeededChunks,
            turn0DuplicatesSuppressed,
            deltaChunksAccepted,
            digestShortCircuits,
            memoizedReadHits
        };
    }

    return {
        seedTurnZero,
        filterDeltaChunks,
        getFileDigest,
        hasSeenFileDigest,
        recordFileDigest,
        checkReadMemo,
        recordReadMemo,
        clearReadMemo,
        getMetrics
    };
}

const CODE_HASH_NORMALIZED_KEYS = new Set([
    'code',
    'script',
    'python',
    'py',
    'sql',
    'query_sql',
    'command',
    'cmd',
    'commandline',
    'command_line'
]);

function resolveSnippetLanguageMode(keyHint = '') {
    const hint = String(keyHint ?? '').trim().toLowerCase();
    if (!hint) return 'python';
    if (hint === 'sql' || hint === 'query_sql' || /(?:^|[_.-])sql(?:$|[_.-])/.test(hint)) {
        return 'sql';
    }
    if (
        hint === 'js' ||
        hint === 'ts' ||
        hint === 'javascript' ||
        hint === 'typescript' ||
        hint === 'jsx' ||
        hint === 'tsx' ||
        /(?:^|[_.-])(?:js|ts|javascript|typescript)(?:$|[_.-])/.test(hint)
    ) {
        return 'js';
    }
    if (
        hint === 'command' ||
        hint === 'cmd' ||
        hint === 'commandline' ||
        hint === 'command_line' ||
        hint === 'shell' ||
        hint === 'bash' ||
        hint === 'sh' ||
        /(?:^|[_.-])(?:command|cmd|commandline|shell|bash)(?:$|[_.-])/.test(hint)
    ) {
        return 'shell';
    }
    return 'python';
}

/**
 * Quote-aware comment and trailing-whitespace normalizer for spin-loop call hashing (`INV-GH-04`).
 * Preserves Python `//` floor division, string literals (`'''`, `"""`, `'`, `"`, `` ` ``), and leading indentation.
 *
 * @param {string} [source=''] - Raw code, SQL, or shell snippet.
 * @param {string} [keyHint=''] - Argument key or language hint (`sql`, `js`, `command`, `python`, etc.).
 * @returns {string}
 */
export function normalizeCodeSnippetForHash(source = '', keyHint = '') {
    const text = String(source ?? '').replace(/\r\n?/g, '\n');
    if (!text) return '';

    const mode = resolveSnippetLanguageMode(keyHint);
    const len = text.length;
    const isStringState = (s) =>
        s === 'SINGLE' || s === 'DOUBLE' || s === 'BACKTICK' || s === 'TRIPLE_SINGLE' || s === 'TRIPLE_DOUBLE';
    const lines = [];
    let currentLine = '';
    let lineStartedInString = false;
    let state = 'NORMAL';
    let i = 0;

    function emit(chunk) {
        for (let k = 0; k < chunk.length; k += 1) {
            const c = chunk[k];
            if (c === '\n') {
                const endedInString = isStringState(state);
                lines.push({ text: currentLine, startedInString: lineStartedInString, endedInString });
                currentLine = '';
                lineStartedInString = endedInString;
            } else {
                currentLine += c;
            }
        }
    }

    while (i < len) {
        const ch = text[i];

        if (state === 'BLOCK_COMMENT') {
            if (ch === '*' && text[i + 1] === '/') {
                state = 'NORMAL';
                i += 2;
                continue;
            }
            if (ch === '\n') {
                emit('\n');
            }
            i += 1;
            continue;
        }

        if (state === 'TRIPLE_SINGLE') {
            if (ch === '\\' && i + 1 < len) {
                emit(ch + text[i + 1]);
                i += 2;
                continue;
            }
            if (text.startsWith("'''", i)) {
                emit("'''");
                state = 'NORMAL';
                i += 3;
                continue;
            }
            emit(ch);
            i += 1;
            continue;
        }

        if (state === 'TRIPLE_DOUBLE') {
            if (ch === '\\' && i + 1 < len) {
                emit(ch + text[i + 1]);
                i += 2;
                continue;
            }
            if (text.startsWith('"""', i)) {
                emit('"""');
                state = 'NORMAL';
                i += 3;
                continue;
            }
            emit(ch);
            i += 1;
            continue;
        }

        if (state === 'SINGLE') {
            if (ch === '\\' && i + 1 < len) {
                emit(ch + text[i + 1]);
                i += 2;
                continue;
            }
            if (mode === 'sql' && ch === "'" && text[i + 1] === "'") {
                emit("''");
                i += 2;
                continue;
            }
            emit(ch);
            if (ch === "'") {
                state = 'NORMAL';
            }
            i += 1;
            continue;
        }

        if (state === 'DOUBLE') {
            if (ch === '\\' && i + 1 < len) {
                emit(ch + text[i + 1]);
                i += 2;
                continue;
            }
            if (mode === 'sql' && ch === '"' && text[i + 1] === '"') {
                emit('""');
                i += 2;
                continue;
            }
            emit(ch);
            if (ch === '"') {
                state = 'NORMAL';
            }
            i += 1;
            continue;
        }

        if (state === 'BACKTICK') {
            if (ch === '\\' && i + 1 < len) {
                emit(ch + text[i + 1]);
                i += 2;
                continue;
            }
            emit(ch);
            if (ch === '`') {
                state = 'NORMAL';
            }
            i += 1;
            continue;
        }

        if (mode !== 'sql' && text.startsWith("'''", i)) {
            state = 'TRIPLE_SINGLE';
            emit("'''");
            i += 3;
            continue;
        }
        if (mode !== 'sql' && text.startsWith('"""', i)) {
            state = 'TRIPLE_DOUBLE';
            emit('"""');
            i += 3;
            continue;
        }
        if (ch === "'") {
            state = 'SINGLE';
            emit(ch);
            i += 1;
            continue;
        }
        if (ch === '"') {
            state = 'DOUBLE';
            emit(ch);
            i += 1;
            continue;
        }
        if (ch === '`') {
            state = 'BACKTICK';
            emit(ch);
            i += 1;
            continue;
        }

        if (mode === 'shell' && ch === '\\' && i + 1 < len) {
            emit(ch + text[i + 1]);
            i += 2;
            continue;
        }

        if ((mode === 'js' || mode === 'sql') && ch === '/' && text[i + 1] === '*') {
            state = 'BLOCK_COMMENT';
            i += 2;
            continue;
        }

        if (mode === 'sql' && ch === '-' && text[i + 1] === '-') {
            i += 2;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }
        if (mode === 'js' && ch === '/' && text[i + 1] === '/') {
            i += 2;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }
        if (mode === 'shell' && ch === '#') {
            const prev = i > 0 ? text[i - 1] : '\n';
            if (i === 0 || prev === '\n' || prev === ' ' || prev === '\t') {
                i += 1;
                while (i < len && text[i] !== '\n') i += 1;
                continue;
            }
        }
        // Python '#' line comments stripped here; Python '//' floor-division operator is preserved intact below
        if (mode === 'python' && ch === '#') {
            i += 1;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }

        emit(ch);
        i += 1;
    }

    lines.push({ text: currentLine, startedInString: lineStartedInString, endedInString: isStringState(state) });
    return lines
        .map((line) => (line.endedInString ? line.text : line.text.replace(/[ \t]+$/g, '')))
        .filter((line, idx) => line.length > 0 || (lines[idx].startedInString && lines[idx].endedInString))
        .join('\n');
}

function canonicalizeArgsValue(value, seen = new WeakSet()) {
    if (typeof value === 'bigint') {
        return `${value.toString()}n`;
    }
    if (value instanceof Date) {
        return {
            __type: 'Date',
            value: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
        };
    }
    if (value instanceof RegExp) {
        return { __type: 'RegExp', source: value.source, flags: value.flags };
    }
    if (typeof URL !== 'undefined' && value instanceof URL) {
        return { __type: 'URL', href: value.href };
    }
    if (value instanceof Set) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const values = [...value].map((item) => canonicalizeArgsValue(item, seen));
        seen.delete(value);
        return { __type: 'Set', values };
    }
    if (value instanceof Map) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const entries = [...value.entries()].map(([k, v]) => [
            canonicalizeArgsValue(k, seen),
            canonicalizeArgsValue(v, seen)
        ]);
        seen.delete(value);
        return { __type: 'Map', entries };
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const out = value.map((item) => canonicalizeArgsValue(item, seen));
        seen.delete(value);
        return out;
    }
    if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        if (typeof value.toJSON === 'function') {
            const jsonVal = value.toJSON();
            const out = jsonVal === value ? String(value) : canonicalizeArgsValue(jsonVal, seen);
            seen.delete(value);
            return out;
        }
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            const propVal = value[key];
            if (propVal !== undefined) {
                if (typeof propVal === 'string' && CODE_HASH_NORMALIZED_KEYS.has(key.toLowerCase())) {
                    sorted[key] = normalizeCodeSnippetForHash(propVal, key);
                } else {
                    sorted[key] = canonicalizeArgsValue(propVal, seen);
                }
            }
        }
        seen.delete(value);
        return sorted;
    }
    return value;
}

function buildCanonicalCallSignature(toolName, args = {}) {
    const cleanTool = String(toolName ?? '').trim();
    const canonicalJson = JSON.stringify(canonicalizeArgsValue(args ?? {}));
    const hash = crypto.createHash('sha256').update(`${cleanTool}:${canonicalJson}`).digest('hex').slice(0, 32);
    return `${cleanTool}:${hash}`;
}

function inferToolMutability(toolName, args = {}, opts = {}, registeredTool = null) {
    if (typeof opts?.isMutating === 'boolean') {
        return opts.isMutating;
    }
    if (registeredTool?.annotations) {
        if (registeredTool.annotations.readOnlyHint === true) return false;
        if (registeredTool.annotations.destructiveHint === true) return true;
    }

    const lower = String(toolName ?? '').trim().toLowerCase();
    if (!lower) return false;

    if (
        /^(?:read|view|get|list|search|find|locate|describe|inspect|cat|head|tail|grep|status|doctor|health|check|retrieve|query|select|count|tool_search|tool_describe)\b/.test(lower) ||
        /_(?:read|view|get|list|search|locate|describe|inspect|status|health|retrieve)$/.test(lower)
    ) {
        return false;
    }

    if (/^(?:bash|sh|shell|run_command|exec|terminal)$/.test(lower)) {
        const cmd = String(args?.command ?? args?.cmd ?? args?.commandLine ?? args?.CommandLine ?? '').trim();
        if (
            /^(?:npm\s+test|node\s+--(?:test|check)\b|npx\s+(?:vitest|jest|oxlint|tsc)\b|pytest\b|cargo\s+test\b|go\s+test\b|git\s+(?:status|diff|log|show)\b|ls\b|pwd\b|cat\s+[^>|;&]+$)/i.test(cmd)
        ) {
            return false;
        }
        return true;
    }

    if (
        /(?:write|edit|replace|patch|create|update|upsert|insert|delete|remove|rm|mv|rename|apply|commit|push|send|post|publish|compose|schedule|assign|save|put|append|purge|ingest)/i.test(lower)
    ) {
        return true;
    }

    return false;
}

function extractTargetFilePath(args = {}) {
    if (!args || typeof args !== 'object') return '';
    return normalizeTrackablePath(
        args.path ?? args.filePath ?? args.relPath ?? args.targetFile ?? args.TargetFile ?? args.AbsolutePath ?? args.file ?? ''
    );
}

function isSimpleFullFileRead(toolName, args = {}) {
    const lower = String(toolName ?? '').trim().toLowerCase();
    if (!/^(?:read_file|view_file|read|cat|open_file|get_file|fs_read)$/.test(lower)) {
        return false;
    }
    if (!args || typeof args !== 'object') return false;
    const hasSliceOrFilter = args.query !== undefined || args.pattern !== undefined || args.search !== undefined;
    return !hasSliceOrFilter;
}

function collectScalarStrings(value, pathPrefix = '', out = []) {
    if (typeof value === 'string') {
        out.push({ keyPath: pathPrefix || 'value', text: value });
        return out;
    }
    if (Array.isArray(value)) {
        value.forEach((item, idx) => collectScalarStrings(item, `${pathPrefix}[${idx}]`, out));
        return out;
    }
    if (value !== null && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            collectScalarStrings(v, pathPrefix ? `${pathPrefix}.${k}` : k, out);
        }
    }
    return out;
}

function scanArgumentsForSecrets(args = {}) {
    const scalars = collectScalarStrings(args);
    for (const { keyPath, text } of scalars) {
        for (const pattern of SECRET_ARGUMENT_PATTERNS) {
            if (pattern.test(text)) {
                return { leaked: true, field: keyPath };
            }
        }
    }
    return { leaked: false, field: null };
}

function isValidGregorianDate(year, month, day) {
    if (month < 1 || month > 12 || day < 1) return false;
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
    const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day <= daysInMonth[month - 1];
}

function inspectPlaceholdersAndDates(args = {}) {
    const issues = [];
    const scalars = collectScalarStrings(args);

    for (const { keyPath, text } of scalars) {
        const trimmed = text.trim();
        if (!trimmed) continue;

        for (const re of PLACEHOLDER_VALUE_PATTERNS) {
            if (re.test(trimmed)) {
                issues.push({
                    code: 'UNBOUND_PLACEHOLDER',
                    field: keyPath,
                    message: `Argument "${keyPath}" contains an unbound placeholder value ("${trimmed.slice(0, 64)}").`
                });
                break;
            }
        }

        const isoDateMatches = trimmed.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?\b/g);
        for (const m of isoDateMatches) {
            const year = Number(m[1]);
            const month = Number(m[2]);
            const day = Number(m[3]);
            if (!isValidGregorianDate(year, month, day)) {
                issues.push({
                    code: 'INVALID_CALENDAR_DATE',
                    field: keyPath,
                    message: `Argument "${keyPath}" contains an impossible calendar date "${m[1]}-${m[2]}-${m[3]}".`
                });
                continue;
            }
            if (m[4] !== undefined && m[5] !== undefined) {
                const hour = Number(m[4]);
                const minute = Number(m[5]);
                const second = m[6] !== undefined ? Number(m[6]) : 0;
                if (hour > 23 || minute > 59 || second > 59) {
                    issues.push({
                        code: 'INVALID_CLOCK_TIME',
                        field: keyPath,
                        message: `Argument "${keyPath}" contains an out-of-range timestamp "${m[0]}".`
                    });
                }
            }
        }
    }

    return issues;
}

function extractBalancedBraceSlice(text, openBraceIndex) {
    if (text[openBraceIndex] !== '{') return null;
    let depth = 0;
    let inQuote = null;
    let i = openBraceIndex;
    const len = text.length;

    while (i < len) {
        const ch = text[i];
        if (inQuote) {
            if (ch === '\\' && i + 1 < len) {
                i += 2;
                continue;
            }
            if (ch === inQuote) {
                inQuote = null;
            }
            i += 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            inQuote = ch;
            i += 1;
            continue;
        }
        if (ch === '{') {
            depth += 1;
        } else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
                return { slice: text.slice(openBraceIndex, i + 1), endIndex: i + 1 };
            }
        }
        i += 1;
    }
    return null;
}

function extractSerializedToolCalls(assistantText = '') {
    const text = String(assistantText ?? '');
    if (!text) return { detected: false, calls: [] };

    const calls = [];
    let detected = false;

    const xmlMatches = text.matchAll(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi);
    for (const m of xmlMatches) {
        detected = true;
        const inner = m[1].trim();
        try {
            const parsed = JSON.parse(inner);
            if (parsed && typeof parsed === 'object') {
                const name = String(parsed.name ?? parsed.tool ?? parsed.toolName ?? '').trim();
                const rawArgs = parsed.arguments ?? parsed.args ?? parsed.parameters ?? {};
                const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
                if (name) {
                    calls.push({ name, args: args && typeof args === 'object' ? args : {} });
                }
            }
        } catch {
            // Retain detected=true even when inner JSON requires re-emission
        }
    }

    const fnTagMatches = text.matchAll(/<function=([a-zA-Z0-9_.-]+)>\s*([\s\S]*?)\s*(?:<\/function>|$)/gi);
    for (const m of fnTagMatches) {
        detected = true;
        const name = m[1].trim();
        const body = m[2].trim();
        if (!body) {
            calls.push({ name, args: {} });
            continue;
        }
        try {
            const args = JSON.parse(body);
            calls.push({ name, args: args && typeof args === 'object' ? args : {} });
        } catch {
            calls.push({ name, args: {} });
        }
    }

    const fencedMatches = text.matchAll(/```tool_call\s*([\s\S]*?)```/gi);
    for (const m of fencedMatches) {
        detected = true;
        try {
            const parsed = JSON.parse(m[1].trim());
            const name = String(parsed?.name ?? parsed?.tool ?? '').trim();
            const args = parsed?.arguments ?? parsed?.args ?? {};
            if (name) calls.push({ name, args: args && typeof args === 'object' ? args : {} });
        } catch {
            // Retain detected=true
        }
    }

    const callPrefixMatches = text.matchAll(/\bcall:([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\{/g);
    for (const m of callPrefixMatches) {
        detected = true;
        const name = m[1].trim();
        const openBraceIdx = m.index + m[0].length - 1;
        const balanced = extractBalancedBraceSlice(text, openBraceIdx);
        if (balanced) {
            try {
                const args = JSON.parse(balanced.slice);
                calls.push({ name, args: args && typeof args === 'object' && !Array.isArray(args) ? args : {} });
            } catch {
                calls.push({ name, args: {} });
            }
        } else {
            calls.push({ name, args: {} });
        }
    }

    return { detected, calls };
}

/**
 * Resolve Gemini `toolConfig` with automatic `functionCallingConfig: { mode: 'NONE' }`
 * on tool-less loops (`INV-GH-09`), eliminating `MALFORMED_FUNCTION_CALL` empty turns on fenced code.
 *
 * @param {object} [options={}] - Options (`tools`, `toolConfig`, `disableAutoToolConfigNone`).
 * @returns {object | null}
 */
export function buildSafeGeminiToolConfig(options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const { tools, toolConfig, disableAutoToolConfigNone = false } = safeOpts;

    if (toolConfig !== null && typeof toolConfig === 'object' && !Array.isArray(toolConfig)) {
        return toolConfig;
    }

    let hasTools = false;
    if (Array.isArray(tools)) {
        hasTools = tools.length > 0;
    } else if (tools !== null && typeof tools === 'object') {
        hasTools = Object.keys(tools).length > 0;
    }

    if (!hasTools && disableAutoToolConfigNone !== true) {
        return { functionCallingConfig: { mode: 'NONE' } };
    }

    return null;
}

const TRUNCATED_FINISH_REASONS = new Set([
    'MAX_TOKENS',
    'LENGTH',
    'MODEL_CONTEXT_WINDOW_EXCEEDED',
    'MALFORMED_FUNCTION_CALL'
]);

const EMPTY_BAILOUT_STRING_RE = /^(?:none|null|nan|\[\s*\]|\{\s*\})$/i;

const RAW_REPR_PATTERNS = Object.freeze([
    { label: 'NumPy scalar wrapper', re: /\b(?:np|numpy)\.(?:float|int|uint)\d*\s*\(/ },
    { label: 'Pandas dtype footer', re: /\bdtype:\s*[A-Za-z0-9_[\]]+/ },
    { label: 'Pandas DataFrame dimensions footer', re: /\[\d+\s+rows?\s*(?:x|\u00d7)\s*\d+\s+columns?\]/i },
    { label: 'Pandas Empty DataFrame repr', re: /\bEmpty\s+DataFrame\b/ },
    { label: 'Raw DataFrame(...) repr', re: /\bDataFrame\s*\(/ },
    { label: 'Raw Series([...]) repr', re: /\bSeries\s*\(\s*\[/ }
]);

function stripMarkdownCodeBlocksAndSpans(text = '') {
    return String(text ?? '')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
        .replace(/`[^`\n]+`/g, ' ');
}

function isEmptyOrNullBailoutValue(value) {
    if (value === null || value === undefined) return true;
    if (typeof value === 'number') return Number.isNaN(value);
    if (typeof value === 'boolean') return false;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length === 0) return true;
        return EMPTY_BAILOUT_STRING_RE.test(trimmed);
    }
    return false;
}

function findRawDataframeOrNumpyRepr(candidateAnswer, assistantText = '') {
    if (candidateAnswer !== undefined && candidateAnswer !== null) {
        const candStr = typeof candidateAnswer === 'string'
            ? candidateAnswer
            : (typeof candidateAnswer === 'object' ? JSON.stringify(candidateAnswer) : String(candidateAnswer));
        for (const item of RAW_REPR_PATTERNS) {
            if (item.re.test(candStr)) {
                return `Candidate answer contains unformatted ${item.label}.`;
            }
        }
    }

    if (assistantText) {
        const proseOnly = stripMarkdownCodeBlocksAndSpans(assistantText);
        for (const item of RAW_REPR_PATTERNS) {
            if (item.re.test(proseOnly)) {
                return `Assistant output contains unformatted ${item.label} outside code spans.`;
            }
        }
    }

    return null;
}

function buildDefectCorrectivePrompt(defectCode, normFinish = '', truncationVerdict = null) {
    if (defectCode === 'TRUNCATED_OUTPUT') {
        if (normFinish === 'MALFORMED_FUNCTION_CALL') {
            return 'Your previous response terminated with MALFORMED_FUNCTION_CALL. Emit a valid structured JSON tool call or concise plain-text answer without malformed function call syntax.';
        }
        return truncationVerdict?.recoveryPrompt
            || 'Your previous response was truncated before completion (MAX_TOKENS/length). Continue concisely and emit a complete, well-formed final output.';
    }
    if (defectCode === 'SERIALIZED_TOOL_CALL_IN_TEXT') {
        return 'You emitted a plain-text serialized tool call (<tool_call>, <function=...>, or call:fn{...}) instead of invoking the structured tool API. Re-emit the tool call using native structured JSON arguments now.';
    }
    if (defectCode === 'EMPTY_OR_NULL_BAILOUT') {
        return 'Your candidate answer resolved to an empty or null bailout (None/null/NaN/empty). Compute and provide the concrete grounded answer (if the true value is 0, false, or N/A, state it explicitly).';
    }
    if (defectCode === 'RAW_DATAFRAME_OR_NUMPY_REPR') {
        return 'Your output contains unformatted Pandas DataFrame/Series or NumPy scalar repr text (e.g., np.float64(...), dtype:, or [N rows x M columns]). Convert values to clean native scalars/strings before answering.';
    }
    return null;
}

/**
 * Zero-turn-when-healthy objective output defect inspector (`INV-GH-05`).
 * Flags only `TRUNCATED_OUTPUT`, `SERIALIZED_TOOL_CALL_IN_TEXT`, `EMPTY_OR_NULL_BAILOUT`,
 * and `RAW_DATAFRAME_OR_NUMPY_REPR` while passing valid answers (`0`, `"0"`, `false`, `"N/A"`, `"Not Applicable"`).
 *
 * @param {object} [input={}] - Turn output state to inspect.
 * @returns {{
 *   hasDefect: boolean,
 *   defects: Array<{ code: string, message: string }>,
 *   primaryDefect: { code: string, message: string } | null,
 *   correctivePrompt: string | null,
 *   rescuedToolCalls: Array<{ name: string, args: object }>
 * }}
 */
export function inspectOutputDefects(input = {}) {
    const safeInput = input && typeof input === 'object' ? input : {};
    if (safeInput.enableOutputDefectGate === false || safeInput.enable_output_defect_gate === false) {
        return {
            hasDefect: false,
            defects: [],
            primaryDefect: null,
            correctivePrompt: null,
            rescuedToolCalls: []
        };
    }
    const assistantText = String(
        safeInput.assistantText ?? safeInput.content ?? safeInput.text ?? safeInput.finalText ?? ''
    );
    const finishReason = safeInput.finishReason ?? safeInput.stopReason ?? safeInput.finish_reason ?? safeInput.stop_reason ?? null;
    const normFinish = String(finishReason ?? '').trim().toUpperCase();
    const activeToolCalls = Array.isArray(safeInput.toolCalls)
        ? safeInput.toolCalls
        : (Array.isArray(safeInput.tool_calls) ? safeInput.tool_calls : []);
    const truncatedToolCalls = Boolean(safeInput.truncatedToolCalls);

    const defects = [];
    let rescuedToolCalls = [];

    // 1. TRUNCATED_OUTPUT
    const truncationVerdict = evaluateTruncationPoisoningGuard({
        ...safeInput,
        finishReason,
        toolCalls: activeToolCalls,
        truncatedToolCalls
    });
    if (truncationVerdict.poisoned === true || TRUNCATED_FINISH_REASONS.has(normFinish) || truncatedToolCalls) {
        const reasonLabel = normFinish && TRUNCATED_FINISH_REASONS.has(normFinish)
            ? normFinish
            : (truncationVerdict.reason || 'TRUNCATED_TOOL_CALLS');
        defects.push({
            code: 'TRUNCATED_OUTPUT',
            message: `Output truncated or malformed (${reasonLabel}).`
        });
    }

    // 2. SERIALIZED_TOOL_CALL_IN_TEXT
    if (activeToolCalls.length === 0 && assistantText) {
        const serialized = extractSerializedToolCalls(assistantText);
        if (serialized.detected) {
            rescuedToolCalls = serialized.calls;
            defects.push({
                code: 'SERIALIZED_TOOL_CALL_IN_TEXT',
                message: 'Plain-text serialized tool call detected in assistant text with zero structured toolCalls.'
            });
        }
    }

    // 3. EMPTY_OR_NULL_BAILOUT
    const shouldCheckBailout = safeInput.expectNonEmptyAnswer === true || safeInput.candidateAnswer !== undefined;
    if (shouldCheckBailout) {
        const bailoutTarget = safeInput.candidateAnswer !== undefined
            ? safeInput.candidateAnswer
            : (safeInput.hasFinalAnswer === false ? undefined : assistantText);
        if (isEmptyOrNullBailoutValue(bailoutTarget)) {
            defects.push({
                code: 'EMPTY_OR_NULL_BAILOUT',
                message: 'Candidate answer resolved to an empty, null, None, or NaN bailout value.'
            });
        }
    }

    // 4. RAW_DATAFRAME_OR_NUMPY_REPR
    const reprIssue = findRawDataframeOrNumpyRepr(safeInput.candidateAnswer, assistantText);
    if (reprIssue) {
        defects.push({
            code: 'RAW_DATAFRAME_OR_NUMPY_REPR',
            message: reprIssue
        });
    }

    const primaryDefect = defects.length > 0 ? defects[0] : null;
    const correctivePrompt = primaryDefect
        ? buildDefectCorrectivePrompt(primaryDefect.code, normFinish, truncationVerdict)
        : null;

    return {
        hasDefect: defects.length > 0,
        defects,
        primaryDefect,
        correctivePrompt,
        rescuedToolCalls
    };
}

const LITERAL_NA_TOKEN_RE = /^(?:NA|N\/A|#N\/A)$/i;

/**
 * Pure in-memory dataset schema hazard detector (`INV-GH-01`) flagging CSV literal `"NA"`/`"N/A"`
 * columns (`keep_default_na=False`) and JSON `null` / empty-array `[]` wildcard candidate fields.
 *
 * @param {object} [options={}] - Parsed headers, CSV rows, and/or JSON object records.
 * @returns {{
 *   hasLiteralNaHazard: boolean,
 *   naHazardColumns: string[],
 *   nullFields: string[],
 *   emptyArrayFields: string[],
 *   wildcardCandidateFields: string[],
 *   hazardWarnings: string[]
 * }}
 */
export function detectDatasetSchemaHazards({
    headers = [],
    csvRows = [],
    jsonRecords = []
} = {}) {
    const safeHeaders = Array.isArray(headers) ? headers.map((h) => String(h ?? '').trim()) : [];
    const safeCsvRows = Array.isArray(csvRows) ? csvRows : [];
    const safeJsonRecords = Array.isArray(jsonRecords) ? jsonRecords : [];

    const naColumnSet = new Set();
    for (const row of safeCsvRows) {
        if (Array.isArray(row)) {
            for (let idx = 0; idx < row.length; idx += 1) {
                const cell = row[idx];
                if (typeof cell === 'string' && LITERAL_NA_TOKEN_RE.test(cell.trim())) {
                    const colName = safeHeaders[idx] || `col_${idx}`;
                    naColumnSet.add(colName);
                }
            }
        } else if (row && typeof row === 'object') {
            for (const [colName, cell] of Object.entries(row)) {
                if (typeof cell === 'string' && LITERAL_NA_TOKEN_RE.test(cell.trim())) {
                    naColumnSet.add(colName);
                }
            }
        }
    }

    const naHazardColumns = Array.from(naColumnSet);
    const hasLiteralNaHazard = naHazardColumns.length > 0;

    const nullFieldSet = new Set();
    const emptyArrayFieldSet = new Set();
    const wildcardSet = new Set();

    for (const rec of safeJsonRecords) {
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
        for (const [key, val] of Object.entries(rec)) {
            if (val === null) {
                nullFieldSet.add(key);
                wildcardSet.add(key);
            } else if (Array.isArray(val) && val.length === 0) {
                emptyArrayFieldSet.add(key);
                wildcardSet.add(key);
            }
        }
    }

    const nullFields = Array.from(nullFieldSet);
    const emptyArrayFields = Array.from(emptyArrayFieldSet);
    const wildcardCandidateFields = Array.from(wildcardSet);

    const hazardWarnings = [];
    if (hasLiteralNaHazard) {
        hazardWarnings.push(
            `CSV literal "NA"/"N/A" string tokens detected in column(s) [${naHazardColumns.join(', ')}]; use keep_default_na=False so valid codes (e.g. "NA") are not coerced to NaN.`
        );
    }
    if (wildcardCandidateFields.length > 0) {
        hazardWarnings.push(
            `JSON wildcardCandidateFields [${wildcardCandidateFields.join(', ')}] contain null (${nullFields.join(', ') || 'none'}) and/or empty array [] (${emptyArrayFields.join(', ') || 'none'}); treat null/[] as potential match-all wildcards when filtering.`
        );
    }

    return {
        hasLiteralNaHazard,
        naHazardColumns,
        nullFields,
        emptyArrayFields,
        wildcardCandidateFields,
        hazardWarnings
    };
}

function boundStreamText(rawText, maxChars) {
    const str = String(rawText ?? '');
    if (str.length <= maxChars) return str;
    const marker = '\n...[truncated]...\n';
    if (maxChars <= marker.length + 4) {
        return str.slice(0, maxChars);
    }
    const budget = maxChars - marker.length;
    const headLen = Math.ceil(budget * 0.6);
    const tailLen = budget - headLen;
    return `${str.slice(0, headLen)}${marker}${str.slice(str.length - tailLen)}`;
}

/**
 * Format a sandbox/tool timeout while preserving partial `stdout` emitted prior to timeout
 * and explicitly clearing any stale `finalAnswer` (`INV-GH-10`).
 *
 * @param {object} [options={}] - Timeout formatting options.
 * @returns {{
 *   ok: false,
 *   timedOut: true,
 *   stdout: string,
 *   stderr: string,
 *   hasFinalAnswer: false,
 *   finalAnswer: null,
 *   error: string,
 *   formattedObservation: string
 * }}
 */
export function formatTimeoutWithPartialStdout({
    timeoutMs,
    timeoutSeconds,
    stdout = '',
    stderr = '',
    maxStdoutChars = 8000,
    label = 'Sandbox execution'
} = {}) {
    const cap = Number.isInteger(maxStdoutChars) && maxStdoutChars > 0 ? maxStdoutChars : 8000;
    const resolvedMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : (Number.isFinite(Number(timeoutSeconds)) && Number(timeoutSeconds) > 0
            ? Number(timeoutSeconds) * 1000
            : null);
    const resolvedSeconds = Number.isFinite(Number(timeoutSeconds)) && Number(timeoutSeconds) > 0
        ? Number(timeoutSeconds)
        : (resolvedMs !== null ? Number((resolvedMs / 1000).toFixed(2)) : null);

    const preservedStdout = boundStreamText(stdout, cap);
    const preservedStderr = boundStreamText(stderr, cap);
    const cleanLabel = String(label || 'Sandbox execution').trim();
    const durationDesc = resolvedSeconds !== null ? `${resolvedSeconds}s` : 'configured limit';
    const error = `TimeoutError: ${cleanLabel} timed out after ${durationDesc}.`;

    const obsParts = [
        error,
        'Stale finalAnswer cleared (hasFinalAnswer=false).'
    ];
    if (preservedStdout.length > 0) {
        obsParts.push(`[PARTIAL STDOUT BEFORE TIMEOUT]\n${preservedStdout}`);
    } else {
        obsParts.push('[PARTIAL STDOUT BEFORE TIMEOUT]\n(none)');
    }
    if (preservedStderr.length > 0) {
        obsParts.push(`[PARTIAL STDERR BEFORE TIMEOUT]\n${preservedStderr}`);
    }

    return {
        ok: false,
        timedOut: true,
        stdout: preservedStdout,
        stderr: preservedStderr,
        hasFinalAnswer: false,
        finalAnswer: null,
        error,
        formattedObservation: obsParts.join('\n')
    };
}

function isTimeoutErrorLike(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.timedOut === true) return true;
    const name = String(err.name ?? '');
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    const code = String(err.code ?? '');
    if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') return true;
    return /\b(?:TimeoutError|timed?\s*out)\b/i.test(String(err.message ?? ''));
}

/**
 * Portable async timeout wrapper (`INV-GH-10`) using `AbortController` + `{ signal, onStdout, onStderr }`
 * streaming callbacks. Resolves with `formatTimeoutWithPartialStdout(...)` containing all `stdout`
 * chunks streamed prior to timeout whenever `runnerFn` exceeds `timeoutMs` or aborts/throws timeout.
 *
 * @param {(ctx: { signal: AbortSignal, onStdout: (chunk: string) => void, onStderr: (chunk: string) => void }) => any} runnerFn
 * @param {object} [options={}] - Timeout options (`timeoutMs`, `maxStdoutChars`, `label`).
 * @returns {Promise<object>}
 */
export async function runAsyncWithPartialStdout(
    runnerFn,
    {
        timeoutMs = 15000,
        maxStdoutChars = 8000,
        label = 'Sandbox execution'
    } = {}
) {
    if (typeof runnerFn !== 'function') {
        throw new TypeError('runAsyncWithPartialStdout requires a runnerFn function.');
    }

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : 15000;
    const effectiveCap = Number.isInteger(maxStdoutChars) && maxStdoutChars > 0 ? maxStdoutChars : 8000;

    const stdoutChunks = [];
    const stderrChunks = [];
    const onStdout = (chunk) => {
        if (chunk !== undefined && chunk !== null) {
            stdoutChunks.push(String(chunk));
        }
    };
    const onStderr = (chunk) => {
        if (chunk !== undefined && chunk !== null) {
            stderrChunks.push(String(chunk));
        }
    };

    const controller = new AbortController();
    let timerId = null;
    let didTimeout = false;

    const timeoutSentinel = Symbol('TIMEOUT_SENTINEL');
    const timeoutPromise = new Promise((resolve) => {
        timerId = setTimeout(() => {
            didTimeout = true;
            controller.abort(new Error(`TimeoutError: ${label} exceeded ${effectiveTimeoutMs}ms.`));
            resolve(timeoutSentinel);
        }, effectiveTimeoutMs);
    });

    const runnerPromise = Promise.resolve().then(() =>
        runnerFn({ signal: controller.signal, onStdout, onStderr })
    );
    // Prevent unhandled rejections if runnerFn rejects asynchronously after timeout abort
    runnerPromise.catch(() => {});

    try {
        const outcome = await Promise.race([runnerPromise, timeoutPromise]);
        if (outcome === timeoutSentinel || didTimeout) {
            return formatTimeoutWithPartialStdout({
                timeoutMs: effectiveTimeoutMs,
                stdout: stdoutChunks.join(''),
                stderr: stderrChunks.join(''),
                maxStdoutChars: effectiveCap,
                label
            });
        }

        const streamedStdout = boundStreamText(stdoutChunks.join(''), effectiveCap);
        const streamedStderr = boundStreamText(stderrChunks.join(''), effectiveCap);

        if (outcome && typeof outcome === 'object' && !Array.isArray(outcome)) {
            if (outcome.timedOut === true) {
                return formatTimeoutWithPartialStdout({
                    timeoutMs: effectiveTimeoutMs,
                    stdout: stdoutChunks.length > 0 ? stdoutChunks.join('') : String(outcome.stdout ?? ''),
                    stderr: stderrChunks.length > 0 ? stderrChunks.join('') : String(outcome.stderr ?? ''),
                    maxStdoutChars: effectiveCap,
                    label
                });
            }
            return {
                ok: outcome.ok !== false,
                timedOut: false,
                ...outcome,
                stdout: outcome.stdout !== undefined ? String(outcome.stdout) : streamedStdout,
                stderr: outcome.stderr !== undefined ? String(outcome.stderr) : streamedStderr
            };
        }

        return {
            ok: true,
            timedOut: false,
            stdout: streamedStdout,
            stderr: streamedStderr,
            result: outcome
        };
    } catch (err) {
        const mergedStdout = stdoutChunks.length > 0
            ? stdoutChunks.join('')
            : (typeof err?.stdout === 'string' ? err.stdout : '');
        const mergedStderr = stderrChunks.length > 0
            ? stderrChunks.join('')
            : (typeof err?.stderr === 'string' ? err.stderr : '');

        if (didTimeout || controller.signal.aborted || isTimeoutErrorLike(err)) {
            return formatTimeoutWithPartialStdout({
                timeoutMs: effectiveTimeoutMs,
                stdout: mergedStdout,
                stderr: mergedStderr,
                maxStdoutChars: effectiveCap,
                label
            });
        }

        if (err && typeof err === 'object') {
            err.partialStdout = boundStreamText(mergedStdout, effectiveCap);
            err.partialStderr = boundStreamText(mergedStderr, effectiveCap);
        }
        throw err;
    } finally {
        if (timerId !== null) {
            clearTimeout(timerId);
        }
    }
}

function parseOptionalNonNegativeInt(value) {
    if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
        return null;
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return null;
    }
    return Math.max(0, Math.trunc(num));
}

/**
 * Evaluate monotonic test-case improvement across verified edit cycles (`INV-GH-13`).
 * Multi-file mutations prior to running verification never increment `stalledStreak`;
 * `stalledStreak` increments only when an evaluation runs without increasing `bestPassedCases`
 * (excluding the initial pre-mutation baseline test run).
 *
 * @param {object} [options={}] - Stall guard evaluation options.
 * @returns {{
 *   stalled: boolean,
 *   stalledStreak: number,
 *   bestPassedCases: number | null,
 *   mutationsSinceLastEval: number,
 *   maxStalledMutations: number,
 *   reason: 'STALLED_MUTATION_LOOP' | null,
 *   correctivePrompt: string | null,
 *   nextState: {
 *     stalledStreak: number,
 *     bestPassedCases: number | null,
 *     mutationsSinceLastEval: number,
 *     stalledHolds: number
 *   }
 * }}
 */
export function evaluateMutationStallGuard(options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const safePrior = safeOpts.priorState && typeof safeOpts.priorState === 'object'
        ? safeOpts.priorState
        : {};

    const rawThreshold = safeOpts.maxStalledMutations;
    const threshold =
        rawThreshold !== null &&
        rawThreshold !== '' &&
        typeof rawThreshold !== 'boolean' &&
        Number.isInteger(Number(rawThreshold)) &&
        Number(rawThreshold) > 0
            ? Number(rawThreshold)
            : 3;

    const prevStreak = parseOptionalNonNegativeInt(safePrior.stalledStreak) ?? 0;
    const prevBest = parseOptionalNonNegativeInt(safePrior.bestPassedCases);
    const prevMutations = parseOptionalNonNegativeInt(safePrior.mutationsSinceLastEval) ?? 0;
    const prevHolds = parseOptionalNonNegativeInt(safePrior.stalledHolds) ?? 0;

    const isMutating = safeOpts.isMutating === true;
    const numericPassed = parseOptionalNonNegativeInt(safeOpts.passedCases);
    const numericTotal = parseOptionalNonNegativeInt(safeOpts.totalCases);
    const hasEvalSignal = typeof safeOpts.verificationPassed === 'boolean' || numericPassed !== null;

    let stalledStreak = prevStreak;
    let bestPassedCases = prevBest;
    let mutationsSinceLastEval = prevMutations;

    if (!hasEvalSignal) {
        if (isMutating) {
            mutationsSinceLastEval = prevMutations + 1;
        }
    } else {
        const allPassed =
            safeOpts.verificationPassed === true ||
            (numericPassed !== null &&
                numericTotal !== null &&
                numericTotal > 0 &&
                numericPassed >= numericTotal &&
                safeOpts.verificationPassed !== false);

        if (allPassed) {
            stalledStreak = 0;
            mutationsSinceLastEval = 0;
            bestPassedCases = numericPassed !== null
                ? Math.max(prevBest ?? 0, numericPassed)
                : prevBest;
        } else if (prevBest !== null && numericPassed !== null && numericPassed > prevBest) {
            stalledStreak = 0;
            bestPassedCases = numericPassed;
            mutationsSinceLastEval = 0;
        } else if (prevBest === null && prevMutations === 0 && !isMutating) {
            bestPassedCases = numericPassed ?? 0;
            stalledStreak = 0;
            mutationsSinceLastEval = 0;
        } else {
            stalledStreak = prevStreak + 1;
            bestPassedCases = prevBest === null
                ? (numericPassed ?? 0)
                : (numericPassed !== null ? Math.max(prevBest, numericPassed) : prevBest);
            mutationsSinceLastEval = 0;
        }
    }

    const stalled = stalledStreak >= threshold;
    const correctivePrompt = stalled
        ? `Mutation trajectory stalled (${stalledStreak} consecutive verified edit cycle(s) gained 0 passing cases; bestPassedCases=${bestPassedCases ?? 0}). Stop editing blindly and ask the user to clarify missing domain rules or edge-case behavior.`
        : null;

    return {
        stalled,
        stalledStreak,
        bestPassedCases,
        mutationsSinceLastEval,
        maxStalledMutations: threshold,
        reason: stalled ? 'STALLED_MUTATION_LOOP' : null,
        correctivePrompt,
        nextState: {
            stalledStreak,
            bestPassedCases,
            mutationsSinceLastEval,
            stalledHolds: prevHolds
        }
    };
}

/**
 * Detect out-of-band upstream source file modifications or deletions since Turn-0 grounding (`INV-GH-14`),
 * excluding paths intentionally mutated by the current session.
 *
 * @param {object} [options={}] - Drift evaluation options.
 * @returns {{
 *   drifted: boolean,
 *   driftedFiles: Array<{
 *     path: string,
 *     expectedSha256: string,
 *     actualSha256: string | null,
 *     status: 'MODIFIED_UPSTREAM' | 'DELETED_UPSTREAM'
 *   }>,
 *   checkedCount: number,
 *   reason: 'STALE_GROUNDING_DRIFT' | null,
 *   correctivePrompt: string | null
 * }}
 */
export function evaluateSourceFingerprintDrift(options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const baselineDigests = safeOpts.baselineDigests && typeof safeOpts.baselineDigests === 'object'
        ? safeOpts.baselineDigests
        : {};
    const currentDigests =
        safeOpts.currentDigests &&
        typeof safeOpts.currentDigests === 'object' &&
        !Array.isArray(safeOpts.currentDigests)
            ? safeOpts.currentDigests
            : null;
    const workspaceDir = typeof safeOpts.workspaceDir === 'string' && safeOpts.workspaceDir.trim().length > 0
        ? safeOpts.workspaceDir.trim()
        : null;

    const mutatedSet = new Set();
    const rawMutated = safeOpts.sessionMutatedPaths;
    if (rawMutated && typeof rawMutated[Symbol.iterator] === 'function' && typeof rawMutated !== 'string') {
        for (const entry of rawMutated) {
            const norm = normalizeTrackablePath(entry);
            if (norm) mutatedSet.add(norm);
        }
    }

    const normCurrentMap = new Map();
    if (currentDigests) {
        for (const [k, v] of Object.entries(currentDigests)) {
            const nk = normalizeTrackablePath(k);
            if (nk && v !== undefined) {
                normCurrentMap.set(nk, v);
            }
        }
    }

    const resolvedWorkspaceRoot = workspaceDir ? path.resolve(workspaceDir) : null;
    let realWorkspaceRoot = null;
    if (resolvedWorkspaceRoot) {
        try {
            realWorkspaceRoot = fs.realpathSync(resolvedWorkspaceRoot);
        } catch {
            realWorkspaceRoot = null;
        }
    }

    const isLexicallyInside = (rootDir, targetAbs) => {
        const rel = path.relative(rootDir, targetAbs);
        return Boolean(
            rel &&
            rel !== '..' &&
            !rel.startsWith('../') &&
            !rel.startsWith('..\\') &&
            !path.isAbsolute(rel)
        );
    };

    const readContainedWorkspaceSha256 = (normRelPath) => {
        if (!resolvedWorkspaceRoot || !normRelPath || path.isAbsolute(normRelPath)) {
            return { validPath: false, sha256: null };
        }
        const segments = normRelPath.split('/');
        if (segments.some((seg) => seg === '..' || seg === '')) {
            return { validPath: false, sha256: null };
        }
        const abs = path.resolve(resolvedWorkspaceRoot, normRelPath);
        if (!isLexicallyInside(resolvedWorkspaceRoot, abs)) {
            return { validPath: false, sha256: null };
        }
        if (!realWorkspaceRoot) {
            return { validPath: false, sha256: null };
        }

        // Verify nearest existing ancestor stays inside canonical realWorkspaceRoot (blocks parent-symlink existence oracle)
        let probeDir = path.dirname(abs);
        while (probeDir.length >= resolvedWorkspaceRoot.length) {
            if (fs.existsSync(probeDir)) {
                try {
                    const realAncestor = fs.realpathSync(probeDir);
                    if (
                        realAncestor !== realWorkspaceRoot &&
                        !isLexicallyInside(realWorkspaceRoot, realAncestor)
                    ) {
                        return { validPath: false, sha256: null };
                    }
                } catch {
                    return { validPath: false, sha256: null };
                }
                break;
            }
            const nextParent = path.dirname(probeDir);
            if (nextParent === probeDir) break;
            probeDir = nextParent;
        }

        let lstat;
        try {
            lstat = fs.lstatSync(abs);
        } catch (err) {
            if (err && typeof err === 'object' && err.code === 'ENOENT') {
                return { validPath: true, sha256: null };
            }
            return { validPath: false, sha256: null };
        }

        try {
            const realTarget = fs.realpathSync(abs);
            if (
                realTarget !== realWorkspaceRoot &&
                !isLexicallyInside(realWorkspaceRoot, realTarget)
            ) {
                return { validPath: false, sha256: null };
            }
            const targetStat = lstat.isSymbolicLink() ? fs.statSync(realTarget) : lstat;
            if (!targetStat.isFile() || targetStat.size > 64 * 1024 * 1024) {
                return { validPath: false, sha256: null };
            }
            const buf = fs.readFileSync(realTarget);
            return {
                validPath: true,
                sha256: crypto.createHash('sha256').update(buf).digest('hex')
            };
        } catch {
            return { validPath: false, sha256: null };
        }
    };

    const hashesMatch = (a, b) => {
        if (typeof a !== 'string' || typeof b !== 'string') return false;
        const ca = a.trim();
        const cb = b.trim();
        if (/^[0-9a-f]{64}$/i.test(ca) && /^[0-9a-f]{64}$/i.test(cb)) {
            return ca.toLowerCase() === cb.toLowerCase();
        }
        return ca === cb;
    };

    const seenBaselineKeys = new Set();
    const driftedFiles = [];
    let checkedCount = 0;

    for (const [rawKey, expectedRaw] of Object.entries(baselineDigests)) {
        const normKey = normalizeTrackablePath(rawKey);
        if (!normKey || expectedRaw === null || expectedRaw === undefined) continue;
        const expectedSha256 = String(expectedRaw).trim();
        if (!expectedSha256) continue;
        if (seenBaselineKeys.has(normKey)) continue;
        seenBaselineKeys.add(normKey);
        if (mutatedSet.has(normKey)) continue;

        let hasActual = false;
        let actualSha256 = null;

        if (currentDigests) {
            if (Object.hasOwn(currentDigests, rawKey) && currentDigests[rawKey] !== undefined) {
                hasActual = true;
                actualSha256 = currentDigests[rawKey] === null ? null : String(currentDigests[rawKey]);
            } else if (Object.hasOwn(currentDigests, normKey) && currentDigests[normKey] !== undefined) {
                hasActual = true;
                actualSha256 = currentDigests[normKey] === null ? null : String(currentDigests[normKey]);
            } else if (normCurrentMap.has(normKey)) {
                const mapped = normCurrentMap.get(normKey);
                hasActual = true;
                actualSha256 = mapped === null ? null : String(mapped);
            }
        }

        if (!hasActual && resolvedWorkspaceRoot) {
            const diskRead = readContainedWorkspaceSha256(normKey);
            if (!diskRead.validPath) {
                continue;
            }
            hasActual = true;
            actualSha256 = diskRead.sha256;
        }

        if (!hasActual) {
            continue;
        }

        checkedCount += 1;
        if (actualSha256 === null || !hashesMatch(actualSha256, expectedSha256)) {
            driftedFiles.push({
                path: normKey,
                expectedSha256,
                actualSha256,
                status: actualSha256 === null ? 'DELETED_UPSTREAM' : 'MODIFIED_UPSTREAM'
            });
        }
    }

    const drifted = driftedFiles.length > 0;
    return {
        drifted,
        driftedFiles,
        checkedCount,
        reason: drifted ? 'STALE_GROUNDING_DRIFT' : null,
        correctivePrompt: drifted
            ? `Upstream source file(s) changed outside this session since Turn-0 grounding [${driftedFiles.map((d) => d.path).join(', ')}]. Re-ground or re-record baseline behavior and re-run verification before completing.`
            : null
    };
}

const INFALLIBLE_JUSTIFICATION_RE = /^\/\/\s*INFALLIBLE\s*:\s*\S{3,}/;
const RUST_FN_RESULT_DETECT_RE = /\bfn\s+[A-Za-z0-9_]+\s*(?:<[^>]*>)?\s*\([^)]*\)\s*->\s*(?:[\w:]+::)?Result\s*</;
const RUST_FALLIBLE_CONTRACT_RE = /(?:->\s*(?:[\w:]+::)?Result\s*<|\bResult\s*<[^>]+>)/;
const JS_FALLIBLE_CONTRACT_RE = /\b(?:okEnvelope|errorEnvelope)\b/;

function stripStringsAndCommentsPreservingLayout(rawCode, language) {
    const len = rawCode.length;
    const rawLines = rawCode.split('\n');
    const hasInfallibleByLine = new Array(rawLines.length).fill(false);
    const chars = new Array(len);

    let state = 'CODE';
    let blockDepth = 0;
    let rawHashes = 0;
    let jsBraceDepth = 0;
    const jsTemplateBraceStack = [];
    let commentStartIdx = -1;
    let commentLineIdx = 0;
    let lineIdx = 0;
    let i = 0;

    while (i < len) {
        const ch = rawCode[i];

        if (state === 'LINE_COMMENT') {
            if (ch === '\n') {
                const commentText = rawCode.slice(commentStartIdx, i);
                if (INFALLIBLE_JUSTIFICATION_RE.test(commentText)) {
                    hasInfallibleByLine[commentLineIdx] = true;
                }
                chars[i] = '\n';
                lineIdx += 1;
                state = 'CODE';
                i += 1;
                continue;
            }
            chars[i] = ' ';
            i += 1;
            continue;
        }

        if (state === 'BLOCK_COMMENT') {
            if (language === 'rust' && ch === '/' && rawCode[i + 1] === '*') {
                blockDepth += 1;
                chars[i] = ' ';
                chars[i + 1] = ' ';
                i += 2;
                continue;
            }
            if (ch === '*' && rawCode[i + 1] === '/') {
                blockDepth -= 1;
                chars[i] = ' ';
                chars[i + 1] = ' ';
                if (blockDepth <= 0) {
                    blockDepth = 0;
                    state = 'CODE';
                }
                i += 2;
                continue;
            }
            if (ch === '\n') {
                chars[i] = '\n';
                lineIdx += 1;
            } else {
                chars[i] = ' ';
            }
            i += 1;
            continue;
        }

        if (state === 'RUST_RAW_STRING') {
            if (ch === '"') {
                let matchedHashes = true;
                for (let h = 0; h < rawHashes; h += 1) {
                    if (rawCode[i + 1 + h] !== '#') {
                        matchedHashes = false;
                        break;
                    }
                }
                if (matchedHashes) {
                    for (let k = 0; k <= rawHashes; k += 1) {
                        chars[i + k] = ' ';
                    }
                    i += 1 + rawHashes;
                    state = 'CODE';
                    continue;
                }
            }
            if (ch === '\n') {
                chars[i] = '\n';
                lineIdx += 1;
            } else {
                chars[i] = ' ';
            }
            i += 1;
            continue;
        }

        if (state === 'DOUBLE_QUOTE') {
            if (ch === '\\' && i + 1 < len) {
                chars[i] = ' ';
                if (rawCode[i + 1] === '\n') {
                    chars[i + 1] = '\n';
                    lineIdx += 1;
                } else {
                    chars[i + 1] = ' ';
                }
                i += 2;
                continue;
            }
            if (ch === '"') {
                chars[i] = ' ';
                state = 'CODE';
                i += 1;
                continue;
            }
            if (ch === '\n') {
                chars[i] = '\n';
                lineIdx += 1;
                if (language === 'javascript') {
                    state = 'CODE';
                }
                i += 1;
                continue;
            }
            chars[i] = ' ';
            i += 1;
            continue;
        }

        if (state === 'SINGLE_QUOTE') {
            if (ch === '\\' && i + 1 < len) {
                chars[i] = ' ';
                if (rawCode[i + 1] === '\n') {
                    chars[i + 1] = '\n';
                    lineIdx += 1;
                } else {
                    chars[i + 1] = ' ';
                }
                i += 2;
                continue;
            }
            if (ch === "'") {
                chars[i] = ' ';
                state = 'CODE';
                i += 1;
                continue;
            }
            if (ch === '\n') {
                chars[i] = '\n';
                lineIdx += 1;
                state = 'CODE';
                i += 1;
                continue;
            }
            chars[i] = ' ';
            i += 1;
            continue;
        }

        if (state === 'TEMPLATE_LITERAL') {
            if (ch === '\\' && i + 1 < len) {
                chars[i] = ' ';
                if (rawCode[i + 1] === '\n') {
                    chars[i + 1] = '\n';
                    lineIdx += 1;
                } else {
                    chars[i + 1] = ' ';
                }
                i += 2;
                continue;
            }
            if (ch === '$' && rawCode[i + 1] === '{') {
                jsTemplateBraceStack.push(jsBraceDepth);
                chars[i] = ' ';
                chars[i + 1] = ' ';
                state = 'CODE';
                i += 2;
                continue;
            }
            if (ch === '`') {
                chars[i] = ' ';
                state = 'CODE';
                i += 1;
                continue;
            }
            if (ch === '\n') {
                chars[i] = '\n';
                lineIdx += 1;
            } else {
                chars[i] = ' ';
            }
            i += 1;
            continue;
        }

        // state === 'CODE'
        if (ch === '\n') {
            chars[i] = '\n';
            lineIdx += 1;
            i += 1;
            continue;
        }

        if (ch === '/' && rawCode[i + 1] === '/') {
            commentStartIdx = i;
            commentLineIdx = lineIdx;
            chars[i] = ' ';
            chars[i + 1] = ' ';
            state = 'LINE_COMMENT';
            i += 2;
            continue;
        }

        if (ch === '/' && rawCode[i + 1] === '*') {
            blockDepth = 1;
            chars[i] = ' ';
            chars[i + 1] = ' ';
            state = 'BLOCK_COMMENT';
            i += 2;
            continue;
        }

        if (language === 'rust') {
            const prev = i > 0 ? rawCode[i - 1] : '';
            if (!/[A-Za-z0-9_']/.test(prev) && (ch === 'r' || ch === 'b' || ch === 'c')) {
                const rawMatch = rawCode.slice(i).match(/^(?:b|c)?r(#*)"/);
                if (rawMatch) {
                    rawHashes = rawMatch[1].length;
                    for (let k = 0; k < rawMatch[0].length; k += 1) {
                        chars[i + k] = ' ';
                    }
                    i += rawMatch[0].length;
                    state = 'RUST_RAW_STRING';
                    continue;
                }
            }

            if (ch === "'") {
                const charLitMatch = rawCode
                    .slice(i)
                    .match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\}|.)|[^'\\\n])'/);
                if (charLitMatch) {
                    for (let k = 0; k < charLitMatch[0].length; k += 1) {
                        chars[i + k] = ' ';
                    }
                    i += charLitMatch[0].length;
                    continue;
                }
                // Rust lifetime ('a, 'static, '_) — preserve in CODE
                chars[i] = ch;
                i += 1;
                continue;
            }
        } else {
            if (ch === "'") {
                chars[i] = ' ';
                state = 'SINGLE_QUOTE';
                i += 1;
                continue;
            }
            if (ch === '`') {
                chars[i] = ' ';
                state = 'TEMPLATE_LITERAL';
                i += 1;
                continue;
            }
            if (ch === '{') {
                jsBraceDepth += 1;
                chars[i] = '{';
                i += 1;
                continue;
            }
            if (ch === '}') {
                if (
                    jsTemplateBraceStack.length > 0 &&
                    jsBraceDepth === jsTemplateBraceStack[jsTemplateBraceStack.length - 1]
                ) {
                    jsTemplateBraceStack.pop();
                    chars[i] = ' ';
                    state = 'TEMPLATE_LITERAL';
                    i += 1;
                    continue;
                }
                jsBraceDepth = Math.max(0, jsBraceDepth - 1);
                chars[i] = '}';
                i += 1;
                continue;
            }
        }

        if (ch === '"') {
            chars[i] = ' ';
            state = 'DOUBLE_QUOTE';
            i += 1;
            continue;
        }

        chars[i] = ch;
        i += 1;
    }

    if (state === 'LINE_COMMENT' && commentStartIdx >= 0) {
        const commentText = rawCode.slice(commentStartIdx, len);
        if (INFALLIBLE_JUSTIFICATION_RE.test(commentText)) {
            hasInfallibleByLine[commentLineIdx] = true;
        }
    }

    return {
        strippedCode: chars.join(''),
        rawLines,
        hasInfallibleByLine
    };
}

function maskRustCfgTestBlocks(strippedCode) {
    const chars = strippedCode.split('');
    const len = chars.length;
    const cfgTestRe = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;

    let match;
    while ((match = cfgTestRe.exec(strippedCode)) !== null) {
        if (chars[match.index] === ' ') {
            continue;
        }
        let cursor = match.index;
        const attrEnd = match.index + match[0].length;
        for (let k = cursor; k < attrEnd; k += 1) {
            if (chars[k] !== '\n') chars[k] = ' ';
        }
        cursor = attrEnd;

        while (cursor < len) {
            while (cursor < len && /\s/.test(chars[cursor])) {
                cursor += 1;
            }
            if (cursor >= len) break;

            // Skip any stacked attributes (#[allow(...)], etc.) between #[cfg(test)] and the item
            if (chars[cursor] === '#') {
                let k = cursor + 1;
                while (k < len && /\s/.test(chars[k])) k += 1;
                if (chars[k] === '[') {
                    let bracketDepth = 1;
                    chars[cursor] = ' ';
                    for (let m = cursor + 1; m <= k; m += 1) {
                        if (chars[m] !== '\n') chars[m] = ' ';
                    }
                    k += 1;
                    while (k < len && bracketDepth > 0) {
                        if (chars[k] === '[') bracketDepth += 1;
                        else if (chars[k] === ']') bracketDepth -= 1;
                        if (chars[k] !== '\n') chars[k] = ' ';
                        k += 1;
                    }
                    cursor = k;
                    continue;
                }
            }

            // Mask item header up to opening '{' (inline test mod/fn) or ';' (external test mod declaration)
            let k = cursor;
            while (k < len && chars[k] !== '{' && chars[k] !== ';') {
                if (chars[k] !== '\n') chars[k] = ' ';
                k += 1;
            }
            if (k >= len) break;

            if (chars[k] === ';') {
                chars[k] = ' ';
                cfgTestRe.lastIndex = k + 1;
                break;
            }

            // chars[k] === '{' -> mask balanced block
            let braceDepth = 1;
            chars[k] = ' ';
            k += 1;
            while (k < len && braceDepth > 0) {
                if (chars[k] === '{') braceDepth += 1;
                else if (chars[k] === '}') braceDepth -= 1;
                if (chars[k] !== '\n') chars[k] = ' ';
                k += 1;
            }
            cfgTestRe.lastIndex = k;
            break;
        }
    }

    return chars.join('');
}

/**
 * Deterministically audit Rust (`Result<T, E>`) and JavaScript/TypeScript (`okEnvelope`/`errorEnvelope`)
 * modules for unexplained infallible assertions, panics, stubs, or `process.exit` calls (`INV-GH-15`).
 *
 * @param {object} [options={}] - Audit options (`code`, `filePath`, `language`, `requireFallibleContract`).
 * @returns {{
 *   passed: boolean,
 *   language: 'rust' | 'javascript',
 *   fallibleContractDetected: boolean,
 *   findings: Array<{
 *     line: number,
 *     column: number,
 *     kind: 'unimplemented!' | 'todo!' | 'unwrap' | 'expect' | 'panic!' | 'process.exit',
 *     snippet: string,
 *     filePath: string,
 *     fix: string
 *   }>,
 *   reason: 'UNEXPLAINED_INFALLIBLE_ASSERTION' | null,
 *   correctivePrompt: string | null
 * }}
 */
export function auditInfallibleAssertions(options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const rawCode = String(safeOpts.code ?? '').replace(/\r\n?/g, '\n');
    const cleanFilePath = String(safeOpts.filePath ?? '');
    const langHint = String(safeOpts.language ?? '').trim().toLowerCase();
    const requireFallibleContract = safeOpts.requireFallibleContract !== false;

    let detectedLang = 'javascript';
    if (langHint === 'rust' || langHint === 'rs') {
        detectedLang = 'rust';
    } else if (
        langHint === 'javascript' ||
        langHint === 'js' ||
        langHint === 'typescript' ||
        langHint === 'ts' ||
        langHint === 'jsx' ||
        langHint === 'tsx' ||
        langHint === 'mjs' ||
        langHint === 'cjs'
    ) {
        detectedLang = 'javascript';
    } else if (/\.rs$/i.test(cleanFilePath) || RUST_FN_RESULT_DETECT_RE.test(rawCode)) {
        detectedLang = 'rust';
    }

    const { strippedCode, rawLines, hasInfallibleByLine } = stripStringsAndCommentsPreservingLayout(
        rawCode,
        detectedLang
    );

    const strippedCodeWithoutTests = detectedLang === 'rust'
        ? maskRustCfgTestBlocks(strippedCode)
        : strippedCode;

    const fallibleContractDetected = detectedLang === 'rust'
        ? RUST_FALLIBLE_CONTRACT_RE.test(strippedCodeWithoutTests)
        : JS_FALLIBLE_CONTRACT_RE.test(strippedCode);

    if (requireFallibleContract && !fallibleContractDetected) {
        return {
            passed: true,
            language: detectedLang,
            fallibleContractDetected: false,
            findings: [],
            reason: null,
            correctivePrompt: null
        };
    }

    const rules = detectedLang === 'rust'
        ? [
            { kind: 'unimplemented!', re: /\bunimplemented!\s*\(/g, allowJustification: false },
            { kind: 'todo!', re: /\btodo!\s*\(/g, allowJustification: false },
            { kind: 'unwrap', re: /\.\s*unwrap\s*\(\s*\)/g, allowJustification: true },
            { kind: 'expect', re: /\.\s*expect\s*\(/g, allowJustification: true },
            { kind: 'panic!', re: /\bpanic!\s*\(/g, allowJustification: true }
        ]
        : [
            { kind: 'process.exit', re: /\bprocess\s*\.\s*exit\s*\(/g, allowJustification: true }
        ];

    const strippedLines = strippedCodeWithoutTests.split('\n');
    const findings = [];
    const consumedJustificationOnLine = new Array(strippedLines.length).fill(false);

    for (let idx = 0; idx < strippedLines.length; idx += 1) {
        const lineText = strippedLines[idx];
        if (!lineText.trim()) continue;

        const lineNumber = idx + 1;
        const rawLine = rawLines[idx] ?? '';
        const justifiedBySelf = Boolean(hasInfallibleByLine[idx]);
        const justifiedByPrev = Boolean(
            idx > 0 && hasInfallibleByLine[idx - 1] && !consumedJustificationOnLine[idx - 1]
        );
        const justified = justifiedBySelf || justifiedByPrev;
        const lineFindings = [];

        for (const rule of rules) {
            rule.re.lastIndex = 0;
            let m;
            while ((m = rule.re.exec(lineText)) !== null) {
                if (rule.allowJustification && justified) {
                    if (justifiedBySelf) {
                        consumedJustificationOnLine[idx] = true;
                    } else if (justifiedByPrev) {
                        consumedJustificationOnLine[idx - 1] = true;
                    }
                    continue;
                }
                lineFindings.push({
                    line: lineNumber,
                    column: m.index + 1,
                    kind: rule.kind,
                    snippet: rawLine.trim().slice(0, 160),
                    filePath: cleanFilePath,
                    fix: rule.kind === 'unimplemented!' || rule.kind === 'todo!'
                        ? 'Implement the stubbed branch and return Result/Err instead of leaving unimplemented!/todo!.'
                        : 'Return an explicit Err/errorEnvelope instead of panicking/exiting, or add a `// INFALLIBLE: <why>` justification comment above the line.'
                });
            }
        }

        if (lineFindings.length > 1) {
            lineFindings.sort((a, b) => a.column - b.column);
        }
        for (const item of lineFindings) {
            findings.push(item);
        }
    }

    const passed = findings.length === 0;
    return {
        passed,
        language: detectedLang,
        fallibleContractDetected,
        findings,
        reason: passed ? null : 'UNEXPLAINED_INFALLIBLE_ASSERTION',
        correctivePrompt: passed
            ? null
            : `Found ${findings.length} unexplained infallible assertion/exit site(s)${cleanFilePath ? ` in ${cleanFilePath}` : ''} [${findings.map((f) => `${f.filePath ? `${f.filePath}:` : ''}L${f.line} ${f.kind}`).join(', ')}]. Replace panics/unwrap/process.exit/todo! with explicit Result/errorEnvelope handling, or document proven invariants with \`// INFALLIBLE: <why>\` (never valid for todo!/unimplemented!).`
    };
}

function detectUncommittedOutboundDraft(assistantText = '', turnState = {}) {
    if (turnState?.hasUncommittedDraft === true) return true;
    const text = String(assistantText ?? '').trim();
    if (!text) return false;

    const hasEmailHeaderPair =
        /(?:^|\n)\s*(?:To|Recipient)\s*:\s*\S+[\s\S]{0,260}?(?:^|\n)\s*Subject\s*:\s*\S+/i.test(text) ||
        /(?:^|\n)\s*Subject\s*:\s*\S+[\s\S]{0,260}?(?:^|\n)\s*(?:To|Recipient)\s*:\s*\S+/i.test(text);
    if (hasEmailHeaderPair) return true;

    return /\b(?:here is (?:a |the )?draft|draft (?:email|message|reply|response|invite)|i['\u2019]?ve drafted|would you like me to (?:send|post|schedule|create|submit)|shall i (?:send|post|schedule|create|submit))\b/i.test(text);
}

/**
 * Create a lightweight, runtime-portable, Turn-0 grounded and scale-aware agent harness loop
 * composing `@krusch/toolkit/harness-engineering`, `@krusch/toolkit/raw-rag`, and `@krusch/toolkit/http`.
 *
 * @param {object} [options={}] - Harness loop options.
 * @returns {object}
 */
export function createGroundedHarnessLoop(options = {}) {
    const {
        model = '',
        activeParamsB,
        totalParamsB,
        thinkingEnabled,
        thinkingLevel,
        reasoningEffort,
        explicitTier,
        preferThinkingStepForSmallActive = false,
        maxDuplicateWrites = 1,
        maxStalledMutations = 3,
        verificationCommand = null,
        maxVerifyRetries = 2,
        maxDefectRetries = 1,
        enableOutputDefectGate = true,
        toolConfig: defaultToolConfig,
        disableAutoToolConfigNone = false,
        baseSystemPrompt = 'You are a grounded, low-tool-call autonomous agent.',
        standingInvariants = [],
        schemaSummaryText = '',
        docs = [],
        fileDigests = {},
        tools = [],
        pinnedToolNames = [],
        referenceTexts = [],
        deferThreshold = 12,
        forceDefer = false,
        searchTopK = 5,
        dispatcher,
        protectedPaths = [],
        extraFloorRules = [],
        maxDocEvidenceTokens = 1400,
        topKChunks = 6
    } = options || {};

    const scaleProfile = resolveScaleProfile({
        model,
        activeParamsB,
        totalParamsB,
        thinkingEnabled,
        thinkingLevel,
        reasoningEffort,
        explicitTier,
        preferThinkingStepForSmallActive
    });

    const combinedReferenceTexts = [
        ...(Array.isArray(standingInvariants) ? standingInvariants : []),
        ...(typeof schemaSummaryText === 'string' && schemaSummaryText.trim().length > 0 ? [schemaSummaryText] : []),
        ...(Array.isArray(referenceTexts) ? referenceTexts : [])
    ];

    const toolGate = createToolBudgetGate({
        tools,
        pinnedToolNames,
        systemPrompt: baseSystemPrompt,
        referenceTexts: combinedReferenceTexts,
        deferThreshold,
        forceDefer,
        searchTopK,
        dispatcher
    });

    const policyFloor = createFrozenPolicyFloor({
        protectedPaths,
        extraRules: extraFloorRules
    });

    const initialMergedDigests = { ...(fileDigests && typeof fileDigests === 'object' ? fileDigests : {}) };
    if (Array.isArray(docs)) {
        for (const doc of docs) {
            if (doc && typeof doc === 'object' && doc.sha256 && (doc.relPath || doc.path)) {
                const key = normalizeTrackablePath(doc.relPath ?? doc.path);
                if (key && !initialMergedDigests[key]) {
                    initialMergedDigests[key] = String(doc.sha256);
                }
            }
        }
    }

    const deltaTracker = createDeltaContextTracker({
        initialChunkIds: [],
        initialFileDigests: initialMergedDigests
    });

    const toolByName = new Map();
    if (Array.isArray(tools)) {
        for (const t of tools) {
            const name = t?.name ?? t?.function?.name;
            if (name) toolByName.set(String(name), t);
        }
    }

    let cachedRagIndex = null;
    let cachedRagInitPromise = null;
    let ragBuildCount = 0;

    const committedWriteCounts = new Map();
    const unknownCommitWrites = new Map();
    const failedCallPreviews = new Map();
    const executedSignatures = new Set();
    const pendingCalls = new Map();
    const pendingExecutions = new Map();
    const ambiguousCompletedByGroup = new Map();
    const retiredDigestsWhilePending = new Map();
    const memoVersions = new Map();
    const observedFileDigests = new Map();
    let executionSeq = 0;
    let lastMutationSeq = 0;
    const mutatedPaths = new Set();

    const effectiveMaxStalledMutations =
        maxStalledMutations !== null &&
        maxStalledMutations !== '' &&
        typeof maxStalledMutations !== 'boolean' &&
        Number.isInteger(Number(maxStalledMutations)) &&
        Number(maxStalledMutations) > 0
            ? Number(maxStalledMutations)
            : 3;

    let mutationStallState = {
        stalledStreak: 0,
        bestPassedCases: null,
        mutationsSinceLastEval: 0,
        stalledHolds: 0
    };

    let pendingDiffsCount = 0;
    let latestVerificationPassed = true;
    let mutatedSinceVerification = false;
    let diffVerifyRetriesUsed = 0;
    let serializedRescueCount = 0;
    let defectRetriesUsed = 0;
    let draftRescueCount = 0;

    const stats = {
        committedReads: 0,
        committedMutations: 0,
        spinLoopsBlocked: 0,
        outputDefectsCaught: 0,
        timeoutsWithPartialStdout: 0,
        duplicateWritesBlocked: 0,
        unknownCommits: 0,
        unknownCommitHolds: 0,
        stalledMutationHolds: 0,
        staleGroundingBlocks: 0,
        infallibleAuditBlocks: 0,
        policyFloorBlocks: 0,
        secretLeaksBlocked: 0,
        softHoldsTriggered: 0,
        truncationRecoveries: 0,
        verifyNudgesUsed: 0
    };

    async function ensureDocIndex() {
        if (!Array.isArray(docs) || docs.length === 0) {
            return { index: null, cachedIndexReused: false };
        }
        if (cachedRagIndex) {
            return { index: cachedRagIndex, cachedIndexReused: true };
        }
        if (!cachedRagInitPromise) {
            cachedRagInitPromise = (async () => {
                const idx = createRawRagIndex({
                    windowTokens: 256,
                    overlapTokens: 32,
                    offline: true,
                    turnExpansion: false,
                    maxEvidenceTokens: maxDocEvidenceTokens,
                    finalRerankK: topKChunks,
                    idPrefix: 'grounded_doc'
                });
                const docTurns = docs.map((doc, i) => {
                    if (typeof doc === 'string') {
                        return { turnId: `doc_${i}`, speaker: `doc_${i}`, date: 'static', content: doc };
                    }
                    const label = String(doc?.relPath ?? doc?.path ?? doc?.title ?? doc?.id ?? `doc_${i}`);
                    const content = String(doc?.text ?? doc?.content ?? '');
                    return { turnId: label, speaker: label, date: 'static', content };
                });
                await idx.addTurns(docTurns);
                ragBuildCount += 1;
                cachedRagIndex = idx;
                return idx;
            })();
        }
        const built = await cachedRagInitPromise;
        return { index: built, cachedIndexReused: ragBuildCount > 1 };
    }

    function buildStaticSystemPrompt() {
        const sections = [String(baseSystemPrompt || '').trim()];
        if (Array.isArray(standingInvariants) && standingInvariants.length > 0) {
            const cleanedInvariants = standingInvariants
                .map((inv) => String(inv ?? '').trim())
                .filter(Boolean);
            if (cleanedInvariants.length > 0) {
                sections.push(`[STANDING INVARIANTS]\n${cleanedInvariants.map((item) => `- ${item}`).join('\n')}`);
            }
        }
        if (typeof schemaSummaryText === 'string' && schemaSummaryText.trim().length > 0) {
            sections.push(`[WORKSPACE SCHEMAS]\n${schemaSummaryText.trim()}`);
        }
        const directive = buildScaleAwareDirective(scaleProfile);
        if (directive) {
            sections.push(directive);
        }
        return {
            systemText: sections.filter(Boolean).join('\n\n'),
            scaleDirective: directive
        };
    }

    async function compilePrompt(goal = '', compileOpts = {}) {
        const cleanGoal = String(goal ?? '').trim();
        const effectiveTopK = Number.isInteger(compileOpts?.topKChunks) && compileOpts.topKChunks > 0
            ? compileOpts.topKChunks
            : topKChunks;
        const effectiveBudget = Number.isInteger(compileOpts?.maxDocEvidenceTokens) && compileOpts.maxDocEvidenceTokens > 0
            ? compileOpts.maxDocEvidenceTokens
            : maxDocEvidenceTokens;

        const alreadyCached = cachedRagIndex !== null;
        const { index } = await ensureDocIndex();

        let retrievedChunks = [];
        let compiledContextBlock = '';
        let docEvidenceTokens = 0;

        if (index && cleanGoal) {
            const retrieved = await index.retrieve(cleanGoal, {
                finalRerankK: effectiveTopK,
                maxEvidenceTokens: effectiveBudget,
                turnExpansion: false,
                offline: true
            });
            retrievedChunks = (retrieved.entries || []).map((entry) => ({
                chunkId: String(entry.windowId ?? entry.entryId),
                windowId: String(entry.windowId ?? entry.entryId),
                text: entry.text,
                tokenCount: entry.tokenCount
            }));
            compiledContextBlock = retrieved.contextText || '';
            docEvidenceTokens = retrieved.tokenCount || 0;
        }

        const chunkIds = retrievedChunks.map((c) => c.chunkId);
        deltaTracker.seedTurnZero({ chunkIds, fileDigests: initialMergedDigests });

        const { systemText, scaleDirective } = buildStaticSystemPrompt();
        const canonicalPrefix = normalizePromptCachePrefix(
            [{ role: 'system', content: systemText }],
            { tools: toolGate.exposedTools }
        );

        const exposedToolsList = canonicalPrefix.tools ?? toolGate.exposedTools;
        const geminiToolConfig = buildSafeGeminiToolConfig({
            tools: exposedToolsList,
            toolConfig: compileOpts?.toolConfig !== undefined ? compileOpts.toolConfig : defaultToolConfig,
            disableAutoToolConfigNone: compileOpts?.disableAutoToolConfigNone !== undefined
                ? compileOpts.disableAutoToolConfigNone
                : disableAutoToolConfigNone
        });

        const userSections = [];
        if (compiledContextBlock) {
            userSections.push(`[TURN-0 GROUNDED EVIDENCE]\n${compiledContextBlock}`);
        }
        if (typeof compileOpts?.extraContext === 'string' && compileOpts.extraContext.trim().length > 0) {
            userSections.push(compileOpts.extraContext.trim());
        }
        if (cleanGoal) {
            userSections.push(`[TASK GOAL]\n${cleanGoal}`);
        }

        const history = Array.isArray(compileOpts?.history) ? compileOpts.history : [];
        const messages = [
            ...canonicalPrefix.messages,
            ...history,
            ...(userSections.length > 0 ? [{ role: 'user', content: userSections.join('\n\n') }] : [])
        ];

        const systemPrefixTokens = estimateTokenCount(systemText);
        const goalTokens = estimateTokenCount(cleanGoal);
        const totalPromptTokens = messages.reduce(
            (sum, m) => sum + estimateTokenCount(typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')),
            0
        );

        return okEnvelope(
            'grounded.compile_prompt',
            `Compiled Turn-0 grounded prompt (${scaleProfile.tier}, ${retrievedChunks.length} chunk(s), prefix ${canonicalPrefix.prefixHash.slice(0, 12)}).`,
            {
                goal: cleanGoal,
                scaleProfile,
                scaleDirective,
                prefixHash: canonicalPrefix.prefixHash,
                geminiToolConfig,
                compiledSystemPrompt: canonicalPrefix.messages[0]?.content ?? systemText,
                compiledContextBlock,
                messages,
                exposedTools: exposedToolsList,
                toolSavings: toolGate.savings,
                retrievedChunks,
                seenChunkIds: chunkIds,
                tokenStats: {
                    systemPrefixTokens,
                    docEvidenceTokens,
                    goalTokens,
                    totalPromptTokens,
                    exposedToolSchemaTokens: toolGate.savings.exposedSchemaTokens,
                    savedToolSchemaTokens: toolGate.savings.savedSchemaTokens
                },
                cachedIndexReused: alreadyCached,
                llmIngestionCalls: 0
            }
        );
    }

    function evaluateTurn(turnResponse = {}, candidateChunks = []) {
        const truncation = evaluateTruncationPoisoningGuard(turnResponse);
        if (truncation.poisoned) {
            stats.truncationRecoveries += 1;
        }
        const delta = deltaTracker.filterDeltaChunks(candidateChunks);
        const assistantText = String(turnResponse?.content ?? turnResponse?.assistantText ?? turnResponse?.text ?? '');
        const serialized = extractSerializedToolCalls(assistantText);

        return okEnvelope(
            'grounded.evaluate_turn',
            truncation.poisoned
                ? `Turn aborted due to truncation poisoning (${truncation.reason}).`
                : `Turn evaluated (${delta.acceptedCount} delta chunk(s), ${delta.suppressedCount} Turn-0 duplicate(s) suppressed).`,
            {
                poisoned: truncation.poisoned,
                safeToExecuteTools: truncation.safeToExecuteTools,
                truncation,
                deltaChunks: delta.deltaChunks,
                suppressedChunkCount: delta.suppressedCount,
                acceptedChunkCount: delta.acceptedCount,
                serializedToolCallsDetected: serialized.detected,
                rescuedToolCalls: serialized.calls,
                deltaMetrics: deltaTracker.getMetrics()
            }
        );
    }

    function interceptToolCall(toolName, args = {}, opts = {}) {
        const rawToolName = String(toolName ?? '').trim();
        const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
        const effectiveTool = rawToolName === 'tool_call' && typeof safeArgs.toolName === 'string'
            ? safeArgs.toolName.trim()
            : rawToolName;
        const effectiveArgs = rawToolName === 'tool_call' && safeArgs.args && typeof safeArgs.args === 'object'
            ? safeArgs.args
            : safeArgs;

        const callSignature = buildCanonicalCallSignature(effectiveTool, effectiveArgs);
        const registeredTool = toolByName.get(effectiveTool) ?? null;
        const isMutating = inferToolMutability(effectiveTool, effectiveArgs, opts, registeredTool);
        const targetPath = extractTargetFilePath(effectiveArgs);

        // 1. Frozen hardline policy floor
        const floorVerdict = policyFloor.evaluate(effectiveTool, effectiveArgs);
        if (!floorVerdict.allowed) {
            stats.policyFloorBlocks += 1;
            return okEnvelope(
                'grounded.intercept',
                floorVerdict.reason,
                {
                    allowed: false,
                    decision: 'BLOCK_POLICY_FLOOR',
                    code: 'POLICY_FLOOR_FORBIDDEN',
                    ruleId: floorVerdict.ruleId,
                    reason: floorVerdict.reason,
                    callSignature,
                    toolName: effectiveTool,
                    isMutating,
                    maxReadStreak: scaleProfile.maxReadStreak,
                    issues: [{ code: floorVerdict.ruleId || 'POLICY_FLOOR_FORBIDDEN', message: floorVerdict.reason }]
                }
            );
        }

        // 2. Secret-leak block
        if (opts?.allowSecretScanBypass !== true) {
            const secretScan = scanArgumentsForSecrets(effectiveArgs);
            if (secretScan.leaked) {
                stats.policyFloorBlocks += 1;
                stats.secretLeaksBlocked += 1;
                const reason = `Blocked tool call "${effectiveTool}" due to secret credential or private key in "${secretScan.field}".`;
                return okEnvelope(
                    'grounded.intercept',
                    reason,
                    {
                        allowed: false,
                        decision: 'SECRET_LEAK_BLOCKED',
                        code: 'SECRET_LEAK_BLOCKED',
                        ruleId: 'SECRET_LEAK_BLOCKED',
                        reason,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: [{ code: 'SECRET_LEAK_BLOCKED', field: secretScan.field, message: reason }]
                    }
                );
            }
        }

        // 3. Duplicate-write block
        const dupCap = Number.isInteger(opts?.maxDuplicateWrites) && opts.maxDuplicateWrites > 0
            ? opts.maxDuplicateWrites
            : maxDuplicateWrites;
        if (isMutating && (committedWriteCounts.get(callSignature) || 0) >= dupCap) {
            stats.duplicateWritesBlocked += 1;
            const reason = `Blocked duplicate mutating tool call "${effectiveTool}" (${callSignature}).`;
            return okEnvelope(
                'grounded.intercept',
                reason,
                {
                    allowed: false,
                    decision: 'BLOCK_DUPLICATE_WRITE',
                    code: 'BLOCK_DUPLICATE_WRITE',
                    ruleId: null,
                    reason,
                    callSignature,
                    toolName: effectiveTool,
                    isMutating: true,
                    maxReadStreak: scaleProfile.maxReadStreak,
                    issues: [{ code: 'BLOCK_DUPLICATE_WRITE', message: reason }]
                }
            );
        }

        // 3.5. Ambiguous UNKNOWN_COMMIT write reconciliation gate
        if (isMutating && unknownCommitWrites.has(callSignature)) {
            const ucEntry = unknownCommitWrites.get(callSignature);
            if (!ucEntry.reconciledByRead) {
                stats.unknownCommitHolds += 1;
                const reason = `Prior mutating call "${effectiveTool}" ended in UNKNOWN_COMMIT (timeout or lost response). Execute a read-only reconciliation check first to verify whether the remote mutation already landed before retrying.`;
                return okEnvelope(
                    'grounded.intercept',
                    reason,
                    {
                        allowed: false,
                        decision: 'HOLD_UNKNOWN_COMMIT',
                        code: 'UNKNOWN_COMMIT_REQUIRES_RECONCILIATION',
                        ruleId: null,
                        reason,
                        correctivePrompt: reason,
                        cachedPreview: ucEntry.preview ?? null,
                        cachedResult: ucEntry.result ?? null,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating: true,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: [{ code: 'UNKNOWN_COMMIT_REQUIRES_RECONCILIATION', message: reason }]
                    }
                );
            }
            // Single reconciled retry unlocked after a read-only check
            unknownCommitWrites.delete(callSignature);
        }

        // 3.6. Stalled mutation trajectory escalation gate (INV-GH-13)
        if (
            isMutating &&
            opts?.allowStalledMutation !== true &&
            mutationStallState.stalledStreak >= effectiveMaxStalledMutations
        ) {
            stats.stalledMutationHolds += 1;
            mutationStallState = {
                ...mutationStallState,
                stalledHolds: (mutationStallState.stalledHolds || 0) + 1
            };
            const correctivePrompt = `Mutation trajectory stalled (${mutationStallState.stalledStreak} consecutive verified edit cycle(s) gained 0 passing cases; bestPassedCases=${mutationStallState.bestPassedCases ?? 0}). Stop editing blindly and ask the user to clarify missing domain rules or edge-case behavior.`;
            const reason = correctivePrompt;
            return okEnvelope(
                'grounded.intercept',
                reason,
                {
                    allowed: false,
                    decision: 'HOLD_STALLED_MUTATION',
                    code: 'STALLED_MUTATION_LOOP',
                    ruleId: null,
                    reason,
                    correctivePrompt,
                    stalledStreak: mutationStallState.stalledStreak,
                    bestPassedCases: mutationStallState.bestPassedCases,
                    callSignature,
                    toolName: effectiveTool,
                    isMutating: true,
                    maxReadStreak: scaleProfile.maxReadStreak,
                    issues: [{ code: 'STALLED_MUTATION_LOOP', message: reason }]
                }
            );
        }

        // 4. SMALL_MODEL-only placeholder & invalid-date soft-hold
        if (scaleProfile.softHoldPlaceholdersAndDates && opts?.allowPlaceholders !== true) {
            const softIssues = inspectPlaceholdersAndDates(effectiveArgs);
            if (softIssues.length > 0) {
                stats.softHoldsTriggered += 1;
                const reason = softIssues.map((i) => i.message).join(' ');
                return okEnvelope(
                    'grounded.intercept',
                    `Soft-hold blocked "${effectiveTool}": ${reason}`,
                    {
                        allowed: false,
                        decision: 'SOFT_HOLD_PLACEHOLDER_OR_DATE',
                        code: softIssues[0].code,
                        ruleId: null,
                        reason,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: softIssues
                    }
                );
            }
        }

        // 5. Normalized spin-loop guard on repeat failed calls or explicit blockSpinLoop=true
        if (opts?.blockSpinLoop !== false) {
            if (failedCallPreviews.has(callSignature)) {
                stats.spinLoopsBlocked += 1;
                const priorFailure = failedCallPreviews.get(callSignature);
                const reason = `Blocked repeat spin-loop call "${effectiveTool}" matching a prior failed execution (${callSignature}).`;
                return okEnvelope(
                    'grounded.intercept',
                    reason,
                    {
                        allowed: false,
                        decision: 'BLOCK_SPIN_LOOP',
                        code: 'BLOCK_SPIN_LOOP',
                        ruleId: null,
                        reason,
                        cachedPreview: priorFailure?.preview ?? null,
                        cachedResult: priorFailure?.result ?? null,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: [{ code: 'BLOCK_SPIN_LOOP', message: reason }]
                    }
                );
            }

            if (opts?.blockSpinLoop === true && executedSignatures.has(callSignature)) {
                stats.spinLoopsBlocked += 1;
                const providedDigestEarly = opts?.currentDigest ?? opts?.fileDigest ?? opts?.digest ?? effectiveArgs?.sha256 ?? effectiveArgs?.digest;
                const memoEntry = !isMutating ? deltaTracker.checkReadMemo(callSignature, providedDigestEarly) : null;
                const reason = `Blocked repeat spin-loop call "${effectiveTool}" (${callSignature}) under blockSpinLoop=true.`;
                return okEnvelope(
                    'grounded.intercept',
                    reason,
                    {
                        allowed: false,
                        decision: 'BLOCK_SPIN_LOOP',
                        code: 'BLOCK_SPIN_LOOP',
                        ruleId: null,
                        reason,
                        cachedPreview: memoEntry?.hit ? memoEntry.preview : null,
                        cachedResult: memoEntry?.hit ? memoEntry.result : null,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: [{ code: 'BLOCK_SPIN_LOOP', message: reason }]
                    }
                );
            }
        }

        const providedDigest = opts?.currentDigest ?? opts?.fileDigest ?? opts?.digest ?? effectiveArgs?.sha256 ?? effectiveArgs?.digest;

        // 6. Memoized prior read -> escalates to BLOCK_SPIN_LOOP on 2nd repeat (maxReadStreak: 0 always)
        if (!isMutating) {
            const memo = deltaTracker.checkReadMemo(callSignature, providedDigest);
            if (memo.hit) {
                if (opts?.blockSpinLoop !== false && memo.hits >= 2) {
                    stats.spinLoopsBlocked += 1;
                    const reason = `Blocked repeat spin-loop read "${effectiveTool}" after memoized preview was already returned (${callSignature}).`;
                    return okEnvelope(
                        'grounded.intercept',
                        reason,
                        {
                            allowed: false,
                            decision: 'BLOCK_SPIN_LOOP',
                            code: 'BLOCK_SPIN_LOOP',
                            ruleId: null,
                            reason,
                            cachedPreview: memo.preview,
                            cachedResult: memo.result,
                            callSignature,
                            toolName: effectiveTool,
                            isMutating: false,
                            maxReadStreak: scaleProfile.maxReadStreak,
                            issues: [{ code: 'BLOCK_SPIN_LOOP', message: reason }]
                        }
                    );
                }

                return okEnvelope(
                    'grounded.intercept',
                    `Memoized prior read returned for "${effectiveTool}".`,
                    {
                        allowed: false,
                        decision: 'MEMOIZED_PRIOR_READ',
                        code: 'MEMOIZED_PRIOR_READ',
                        ruleId: null,
                        reason: 'Identical read call already succeeded in this session; reuse memoized preview.',
                        cachedPreview: memo.preview,
                        cachedResult: memo.result,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating: false,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: []
                    }
                );
            }

            // 7. Turn-0 SHA-256 file-digest short-circuit
            if (
                targetPath &&
                !mutatedPaths.has(targetPath) &&
                (providedDigest !== undefined || isSimpleFullFileRead(effectiveTool, effectiveArgs)) &&
                deltaTracker.hasSeenFileDigest(targetPath, providedDigest)
            ) {
                const reason = `File "${targetPath}" is unchanged from its Turn-0 grounded SHA-256 digest.`;
                return okEnvelope(
                    'grounded.intercept',
                    reason,
                    {
                        allowed: false,
                        decision: 'TURN0_DIGEST_SHORT_CIRCUIT',
                        code: 'TURN0_DIGEST_SHORT_CIRCUIT',
                        ruleId: null,
                        reason,
                        targetPath,
                        callSignature,
                        toolName: effectiveTool,
                        isMutating: false,
                        maxReadStreak: scaleProfile.maxReadStreak,
                        issues: []
                    }
                );
            }
        }

        const execSeq = ++executionSeq;
        const executionId = `exec_${execSeq}`;
        const pendingMeta = {
            executionId,
            seq: execSeq,
            callSignature,
            toolName: effectiveTool,
            isMutating,
            targetPath,
            currentDigest: typeof providedDigest === 'string' && providedDigest.trim() ? providedDigest.trim() : null
        };
        pendingExecutions.set(executionId, pendingMeta);
        if (pendingMeta.currentDigest) {
            const retiredForSig = retiredDigestsWhilePending.get(callSignature);
            if (retiredForSig) {
                retiredForSig.delete(pendingMeta.currentDigest);
                if (retiredForSig.size === 0) {
                    retiredDigestsWhilePending.delete(callSignature);
                }
            }
        }
        const pendingQueue = pendingCalls.get(callSignature) || [];
        pendingQueue.push(pendingMeta);
        pendingCalls.set(callSignature, pendingQueue);

        return okEnvelope(
            'grounded.intercept',
            `Allowed "${effectiveTool}".`,
            {
                allowed: true,
                decision: 'ALLOW',
                code: 'ALLOW',
                ruleId: null,
                reason: 'Passed passive safety floor and delta tool gate.',
                callSignature,
                executionId,
                toolName: effectiveTool,
                isMutating,
                maxReadStreak: scaleProfile.maxReadStreak,
                issues: []
            }
        );
    }

    function recordToolOutcome(
        callSignature,
        rawOutcomeOptions = {}
    ) {
        const {
            ok = true,
            preview = '',
            result = null,
            isMutating,
            pendingDiffsDelta = 0,
            verificationPassed,
            passedCases,
            totalCases,
            resetMutationStall = false,
            targetPath: explicitTargetPath,
            timedOut = false,
            unknownCommit = false,
            reconciledOutcome,
            reconciledCallSignature,
            readConsistency,
            authoritativeRead,
            executionId,
            currentDigest,
            fileDigest,
            digest,
            partialStdout,
            stdout,
            stderr = '',
            timeoutMs,
            timeoutSeconds,
            maxStdoutChars = 8000,
            label
        } = (rawOutcomeOptions && typeof rawOutcomeOptions === 'object' ? rawOutcomeOptions : {});
        const sig = String(callSignature ?? '').trim();
        const hasExplicitExecId = Boolean(
            executionId !== undefined || (
                rawOutcomeOptions &&
                typeof rawOutcomeOptions === 'object' &&
                Object.hasOwn(rawOutcomeOptions, 'executionId')
            )
        );
        const explicitExecId = typeof executionId === 'string' && executionId.trim() ? executionId.trim() : '';
        if (hasExplicitExecId && !explicitExecId) {
            const rejectReason = `Rejected outcome for "${sig}": executionId must be a non-empty string.`;
            return okEnvelope(
                'grounded.outcome',
                rejectReason,
                {
                    callSignature: sig,
                    ...(typeof executionId === 'string' ? { executionId } : {}),
                    ok: false,
                    rejected: true,
                    reason: rejectReason,
                    status: 'STALE_EXECUTION_IGNORED',
                    unknownCommit: false,
                    isMutating: Boolean(isMutating),
                    timedOut: false,
                    committedReads: stats.committedReads,
                    committedMutations: stats.committedMutations,
                    pendingDiffsCount,
                    latestVerificationPassed,
                    stalledStreak: mutationStallState.stalledStreak,
                    bestPassedCases: mutationStallState.bestPassedCases
                }
            );
        }
        const explicitOutcomeDigest = currentDigest ?? fileDigest ?? digest;
        const cleanExplicitOutcomeDigest = (typeof explicitOutcomeDigest === 'string' && explicitOutcomeDigest.trim())
            ? explicitOutcomeDigest.trim()
            : null;
        const clearAmbiguousGroupsForSig = (queueKey) => {
            ambiguousCompletedByGroup.delete(queueKey);
        };
        const markDigestRetired = (queueKey, digestKey) => {
            if (!queueKey || !digestKey) return;
            let retired = retiredDigestsWhilePending.get(queueKey);
            if (!retired) {
                retired = new Set();
                retiredDigestsWhilePending.set(queueKey, retired);
            }
            retired.add(digestKey);
        };
        const removeEntryFromAmbiguousGroups = (queueKey, execId) => {
            if (!queueKey || !execId) return;
            const groups = ambiguousCompletedByGroup.get(queueKey);
            if (!Array.isArray(groups)) return;
            for (const group of groups) {
                group.candidateIds.delete(execId);
            }
        };
        const setsEqual = (a, b) => {
            if (a.size !== b.size) return false;
            for (const item of a) {
                if (!b.has(item)) return false;
            }
            return true;
        };
        const isSubsetOf = (sub, sup) => {
            for (const item of sub) {
                if (!sup.has(item)) return false;
            }
            return true;
        };
        const retireAmbiguousQueueIfExhausted = (queueKey, q) => {
            if (!Array.isArray(q) || q.length === 0) {
                pendingCalls.delete(queueKey);
                clearAmbiguousGroupsForSig(queueKey);
                return true;
            }
            const groups = ambiguousCompletedByGroup.get(queueKey);
            if (!Array.isArray(groups) || groups.length === 0) return false;
            const retiredIds = new Set();
            const retiredDigestKeys = new Set();
            const removeIdsFromGroups = (ids) => {
                if (!ids || ids.size === 0) return;
                for (const grp of groups) {
                    for (const id of ids) grp.candidateIds.delete(id);
                }
            };
            // Dulmage-Mendelsohn exact tight-set retirement: compute a maximum bipartite matching
            // between expanded completion slots L and candidate execution IDs R, then find all
            // right vertices reachable from unmatched right vertices via alternating paths.
            // Any right vertex NOT reachable must be matched in every maximum matching and is retired.
            let changed = true;
            while (changed) {
                changed = false;
                for (let i = groups.length - 1; i >= 0; i -= 1) {
                    const group = groups[i];
                    if (!group || group.candidateIds.size === 0 || group.completedCount <= 0) {
                        groups.splice(i, 1);
                        changed = true;
                    }
                }
                if (groups.length === 0) break;

                const rightSet = new Set();
                for (const group of groups) {
                    for (const id of group.candidateIds) rightSet.add(id);
                }
                const rightCount = rightSet.size;
                if (rightCount === 0) {
                    groups.length = 0;
                    break;
                }

                const leftSlots = [];
                for (let i = 0; i < groups.length; i += 1) {
                    const group = groups[i];
                    const candidates = Array.from(group.candidateIds);
                    const slotCount = Math.min(group.completedCount, rightCount);
                    for (let s = 0; s < slotCount; s += 1) {
                        leftSlots.push({ groupIdx: i, candidates });
                    }
                }
                const matchL = new Array(leftSlots.length).fill(null);
                const matchR = new Map();
                const tryAugment = (li, visitedR) => {
                    for (const r of leftSlots[li].candidates) {
                        if (visitedR.has(r)) continue;
                        visitedR.add(r);
                        if (!matchR.has(r) || tryAugment(matchR.get(r), visitedR)) {
                            matchR.set(r, li);
                            matchL[li] = r;
                            return true;
                        }
                    }
                    return false;
                };
                for (let li = 0; li < leftSlots.length; li += 1) {
                    tryAugment(li, new Set());
                }

                const slotsByRight = new Map();
                for (let li = 0; li < leftSlots.length; li += 1) {
                    for (const r of leftSlots[li].candidates) {
                        let list = slotsByRight.get(r);
                        if (!list) {
                            list = [];
                            slotsByRight.set(r, list);
                        }
                        list.push(li);
                    }
                }

                const reachableR = new Set();
                const bfsQueue = [];
                for (const r of rightSet) {
                    if (!matchR.has(r)) {
                        reachableR.add(r);
                        bfsQueue.push(r);
                    }
                }
                for (let head = 0; head < bfsQueue.length; head += 1) {
                    const r = bfsQueue[head];
                    const adjSlots = slotsByRight.get(r);
                    if (!adjSlots) continue;
                    for (const li of adjSlots) {
                        const matchedR = matchL[li];
                        if (matchedR !== null && !reachableR.has(matchedR)) {
                            reachableR.add(matchedR);
                            bfsQueue.push(matchedR);
                        }
                    }
                }

                const forcedRetired = new Set();
                for (const r of rightSet) {
                    if (!reachableR.has(r)) forcedRetired.add(r);
                }
                if (forcedRetired.size > 0) {
                    for (const id of forcedRetired) retiredIds.add(id);
                    for (let i = groups.length - 1; i >= 0; i -= 1) {
                        const grp = groups[i];
                        if (isSubsetOf(grp.candidateIds, forcedRetired)) {
                            if (grp.digestKey) retiredDigestKeys.add(grp.digestKey);
                            groups.splice(i, 1);
                        }
                    }
                    removeIdsFromGroups(forcedRetired);
                    changed = true;
                }
            }
            if (retiredIds.size > 0) {
                for (const id of retiredIds) {
                    const retiredMeta = pendingExecutions.get(id);
                    if (retiredMeta?.currentDigest) {
                        retiredDigestKeys.add(retiredMeta.currentDigest);
                    }
                    pendingExecutions.delete(id);
                }
                for (let i = q.length - 1; i >= 0; i -= 1) {
                    if (q[i]?.executionId && retiredIds.has(q[i].executionId)) q.splice(i, 1);
                }
            }
            for (const digestKey of retiredDigestKeys) {
                if (!q.some((entry) => entry?.currentDigest === digestKey)) {
                    markDigestRetired(queueKey, digestKey);
                }
            }
            if (q.length === 0) {
                pendingCalls.delete(queueKey);
                clearAmbiguousGroupsForSig(queueKey);
                return true;
            }
            if (groups.length === 0) {
                ambiguousCompletedByGroup.delete(queueKey);
            }
            return false;
        };
        const rejectStaleDigestOutcome = () => {
            const rejectReason = `Rejected outcome for "${sig}": digest "${cleanExplicitOutcomeDigest}" is retired or does not match the remaining pending execution.`;
            return okEnvelope(
                'grounded.outcome',
                rejectReason,
                {
                    callSignature: sig,
                    ok: false,
                    rejected: true,
                    reason: rejectReason,
                    status: 'STALE_EXECUTION_IGNORED',
                    unknownCommit: false,
                    isMutating: Boolean(isMutating),
                    timedOut: false,
                    committedReads: stats.committedReads,
                    committedMutations: stats.committedMutations,
                    pendingDiffsCount,
                    latestVerificationPassed,
                    stalledStreak: mutationStallState.stalledStreak,
                    bestPassedCases: mutationStallState.bestPassedCases
                }
            );
        };
        let pendingMeta = null;
        let ambiguousConcurrent = false;
        let ambiguousQueueMutating = null;
        let ambiguousQueueTargetPath = '';
        if (explicitExecId) {
            const candidateMeta = pendingExecutions.get(explicitExecId);
            const ownerMismatch = Boolean(
                candidateMeta && (!sig || (candidateMeta.callSignature && candidateMeta.callSignature !== sig))
            );
            if (!candidateMeta || ownerMismatch) {
                const rejectReason = ownerMismatch
                    ? `Rejected outcome for "${sig}": executionId "${explicitExecId}" belongs to "${candidateMeta.callSignature}".`
                    : `Rejected outcome for "${sig}": executionId "${explicitExecId}" is unknown or already consumed.`;
                return okEnvelope(
                    'grounded.outcome',
                    rejectReason,
                    {
                        callSignature: sig,
                        executionId: explicitExecId,
                        ok: false,
                        rejected: true,
                        reason: rejectReason,
                        status: 'STALE_EXECUTION_IGNORED',
                        unknownCommit: false,
                        isMutating: Boolean(isMutating),
                        timedOut: false,
                        committedReads: stats.committedReads,
                        committedMutations: stats.committedMutations,
                        pendingDiffsCount,
                        latestVerificationPassed,
                        stalledStreak: mutationStallState.stalledStreak,
                        bestPassedCases: mutationStallState.bestPassedCases
                    }
                );
            }
            pendingMeta = candidateMeta;
            pendingExecutions.delete(explicitExecId);
            const queueKey = pendingMeta.callSignature || sig;
            const q = queueKey ? pendingCalls.get(queueKey) : null;
            if (Array.isArray(q)) {
                const pos = q.indexOf(pendingMeta);
                if (pos !== -1) q.splice(pos, 1);
                removeEntryFromAmbiguousGroups(queueKey, explicitExecId);
                const queueEmptied = retireAmbiguousQueueIfExhausted(queueKey, q);
                if (
                    pendingMeta.currentDigest &&
                    (queueEmptied || !q.some((entry) => entry?.currentDigest === pendingMeta.currentDigest))
                ) {
                    markDigestRetired(queueKey, pendingMeta.currentDigest);
                }
            }
        } else if (sig && pendingCalls.has(sig)) {
            const q = pendingCalls.get(sig);
            const retiredForSig = retiredDigestsWhilePending.get(sig);
            if (Array.isArray(q) && q.length === 1) {
                if (
                    cleanExplicitOutcomeDigest && (
                        retiredForSig?.has(cleanExplicitOutcomeDigest) ||
                        (q[0]?.currentDigest && q[0].currentDigest !== cleanExplicitOutcomeDigest)
                    )
                ) {
                    return rejectStaleDigestOutcome();
                }
                pendingMeta = q.shift();
                if (pendingMeta?.executionId) pendingExecutions.delete(pendingMeta.executionId);
                if (pendingMeta?.currentDigest) markDigestRetired(sig, pendingMeta.currentDigest);
                pendingCalls.delete(sig);
                clearAmbiguousGroupsForSig(sig);
            } else if (Array.isArray(q) && q.length > 1) {
                const matchingByDigest = cleanExplicitOutcomeDigest
                    ? q.filter((entry) => entry?.currentDigest === cleanExplicitOutcomeDigest)
                    : [];
                if (
                    cleanExplicitOutcomeDigest &&
                    matchingByDigest.length === 0 &&
                    retiredForSig?.has(cleanExplicitOutcomeDigest)
                ) {
                    return rejectStaleDigestOutcome();
                }
                if (matchingByDigest.length === 1) {
                    pendingMeta = matchingByDigest[0];
                    if (pendingMeta?.executionId) pendingExecutions.delete(pendingMeta.executionId);
                    const pos = q.indexOf(pendingMeta);
                    if (pos !== -1) q.splice(pos, 1);
                    if (pendingMeta?.executionId) {
                        removeEntryFromAmbiguousGroups(sig, pendingMeta.executionId);
                    }
                    const queueEmptied = retireAmbiguousQueueIfExhausted(sig, q);
                    if (
                        cleanExplicitOutcomeDigest &&
                        (queueEmptied || !q.some((entry) => entry?.currentDigest === cleanExplicitOutcomeDigest))
                    ) {
                        markDigestRetired(sig, cleanExplicitOutcomeDigest);
                    }
                } else {
                    ambiguousConcurrent = true;
                    ambiguousQueueMutating = q.some((m) => m?.isMutating);
                    ambiguousQueueTargetPath = q[0]?.targetPath ?? '';
                    const groupDigestKey = matchingByDigest.length > 1 ? cleanExplicitOutcomeDigest : '';
                    const candidateIdSet = new Set(
                        (groupDigestKey ? matchingByDigest : q)
                            .map((entry) => entry?.executionId)
                            .filter(Boolean)
                    );
                    let groups = ambiguousCompletedByGroup.get(sig);
                    if (!Array.isArray(groups)) {
                        groups = [];
                        ambiguousCompletedByGroup.set(sig, groups);
                    }
                    let group = groups.find(
                        (g) => g.digestKey === groupDigestKey && setsEqual(g.candidateIds, candidateIdSet)
                    );
                    if (!group) {
                        group = {
                            digestKey: groupDigestKey,
                            candidateIds: candidateIdSet,
                            completedCount: 0
                        };
                        groups.push(group);
                    }
                    group.completedCount += 1;
                    retireAmbiguousQueueIfExhausted(sig, q);
                }
            }
        }
        const effectiveMutating = typeof isMutating === 'boolean'
            ? isMutating
            : Boolean(pendingMeta?.isMutating ?? ambiguousQueueMutating);
        const resolvedTargetPath = normalizeTrackablePath(
            explicitTargetPath ?? pendingMeta?.targetPath ?? ambiguousQueueTargetPath ?? ''
        );

        const isTimedOut = Boolean(timedOut);
        const explicitUnknownCommit = Boolean(unknownCommit);
        const effectiveOk = isTimedOut || explicitUnknownCommit ? false : Boolean(ok);
        const isUnknownCommit = !effectiveOk && effectiveMutating && (isTimedOut || explicitUnknownCommit);
        const outcomeStatus = effectiveOk ? 'COMMITTED' : (isUnknownCommit ? 'UNKNOWN_COMMIT' : 'FAILED');

        const baselineFileDigest = resolvedTargetPath ? deltaTracker.getFileDigest(resolvedTargetPath) : null;
        const observedFileEntry = resolvedTargetPath ? (observedFileDigests.get(resolvedTargetPath) ?? null) : null;
        const memoDigest = cleanExplicitOutcomeDigest || pendingMeta?.currentDigest || observedFileEntry?.digest || baselineFileDigest;
        const existingVer = sig ? memoVersions.get(sig) : null;
        const startedBeforeMutation = Boolean(pendingMeta?.seq !== undefined && pendingMeta.seq < lastMutationSeq);
        const staleVsObservedDigest = Boolean(
            observedFileEntry?.digest &&
            memoDigest &&
            memoDigest !== observedFileEntry.digest &&
            (pendingMeta?.seq !== undefined && observedFileEntry.seq !== undefined
                ? pendingMeta.seq <= observedFileEntry.seq
                : true)
        );
        const staleVsNewerMemo = Boolean(
            existingVer && (
                pendingMeta?.seq !== undefined && existingVer.seq !== undefined
                    ? (
                        pendingMeta.seq < existingVer.seq ||
                        (pendingMeta.seq === existingVer.seq && existingVer.digest && memoDigest && existingVer.digest !== memoDigest)
                    )
                    : Boolean(
                        existingVer.digest &&
                        observedFileEntry?.digest &&
                        existingVer.digest === observedFileEntry.digest &&
                        memoDigest !== observedFileEntry.digest
                    )
            )
        );
        const isStaleReadOutcome = !effectiveMutating && (startedBeforeMutation || staleVsObservedDigest || staleVsNewerMemo);
        const shouldUpdateVerification =
            typeof verificationPassed === 'boolean' &&
            !ambiguousConcurrent &&
            !isStaleReadOutcome &&
            !startedBeforeMutation;
        const hasEligibleVerificationPass = shouldUpdateVerification && verificationPassed === true;
        const skipStaleReadSideEffects = !effectiveMutating && (isStaleReadOutcome || ambiguousConcurrent);

        if (sig && !isUnknownCommit && !skipStaleReadSideEffects) {
            executedSignatures.add(sig);
        } else if (sig && isUnknownCommit) {
            executedSignatures.delete(sig);
        }

        let formattedTimeout = null;
        if (isTimedOut) {
            const rawStdout = partialStdout !== undefined
                ? partialStdout
                : (stdout !== undefined ? stdout : (typeof result?.stdout === 'string' ? result.stdout : ''));
            const rawStderr = stderr || (typeof result?.stderr === 'string' ? result.stderr : '');
            formattedTimeout = formatTimeoutWithPartialStdout({
                timeoutMs,
                timeoutSeconds,
                stdout: rawStdout,
                stderr: rawStderr,
                maxStdoutChars,
                label: label || pendingMeta?.toolName || 'Sandbox execution'
            });
            stats.timeoutsWithPartialStdout += 1;
        }

        if (effectiveOk) {
            if (sig && !skipStaleReadSideEffects) {
                failedCallPreviews.delete(sig);
                unknownCommitWrites.delete(sig);
            }
            if (effectiveMutating) {
                stats.committedMutations += 1;
                lastMutationSeq = ++executionSeq;
                deltaTracker.clearReadMemo();
                memoVersions.clear();
                for (const [failedKey, failedEntry] of failedCallPreviews.entries()) {
                    if (!failedEntry?.isMutating || failedEntry?.isVerification) {
                        failedCallPreviews.delete(failedKey);
                    }
                }
                if (!hasEligibleVerificationPass) {
                    latestVerificationPassed = false;
                    mutatedSinceVerification = true;
                }
                if (sig) {
                    for (const existingKey of committedWriteCounts.keys()) {
                        if (existingKey !== sig) {
                            committedWriteCounts.delete(existingKey);
                        }
                    }
                    committedWriteCounts.set(sig, (committedWriteCounts.get(sig) || 0) + 1);
                }
                if (resolvedTargetPath) {
                    mutatedPaths.add(resolvedTargetPath);
                    observedFileDigests.delete(resolvedTargetPath);
                    deltaTracker.recordFileDigest(resolvedTargetPath, null);
                }
            } else {
                stats.committedReads += 1;
                const normRecon = String(reconciledOutcome ?? '').trim().toUpperCase();
                const normConsistency = String(readConsistency ?? '').trim().toUpperCase();
                const isNonAuthoritativeRead =
                    normConsistency === 'EVENTUAL' || authoritativeRead === false;
                const effectiveRecon =
                    normRecon === 'ALREADY_APPLIED'
                        ? 'ALREADY_APPLIED'
                        : isNonAuthoritativeRead
                            ? 'INCONCLUSIVE'
                            : normRecon;
                const targetReconSig = String(reconciledCallSignature ?? '').trim();
                const isMetaRead = /^(tool_search|tool_describe|whoami|pwd|status|doctor)$/i.test(
                    String(pendingMeta?.toolName || '')
                );
                const canReconcileEntry = (ucEntry) => (
                    !ambiguousConcurrent &&
                    !isStaleReadOutcome && (
                        !ucEntry ||
                        ucEntry.uncertaintySeq === undefined ||
                        (pendingMeta?.seq !== undefined && pendingMeta.seq > ucEntry.uncertaintySeq)
                    )
                );
                if (effectiveRecon === 'ALREADY_APPLIED') {
                    const promoteSig =
                        targetReconSig ||
                        (unknownCommitWrites.size === 1 ? Array.from(unknownCommitWrites.keys())[0] : '');
                    const promotedEntry = promoteSig ? unknownCommitWrites.get(promoteSig) : undefined;
                    if (promoteSig && promotedEntry && canReconcileEntry(promotedEntry)) {
                        unknownCommitWrites.delete(promoteSig);
                        stats.committedMutations += 1;
                        lastMutationSeq = ++executionSeq;
                        deltaTracker.clearReadMemo();
                        memoVersions.clear();
                        for (const [failedKey, failedEntry] of failedCallPreviews.entries()) {
                            if (!failedEntry?.isMutating || failedEntry?.isVerification) {
                                failedCallPreviews.delete(failedKey);
                            }
                        }
                        if (promotedEntry?.targetPath) {
                            observedFileDigests.delete(promotedEntry.targetPath);
                            deltaTracker.recordFileDigest(promotedEntry.targetPath, null);
                        }
                        executedSignatures.add(promoteSig);
                        committedWriteCounts.set(
                            promoteSig,
                            (committedWriteCounts.get(promoteSig) || 0) + 1
                        );
                        if (!hasEligibleVerificationPass) {
                            latestVerificationPassed = false;
                            mutatedSinceVerification = true;
                        }
                    }
                } else if (effectiveRecon === 'NOT_APPLIED' && !isMetaRead) {
                    if (targetReconSig) {
                        const ucEntry = unknownCommitWrites.get(targetReconSig);
                        if (ucEntry && canReconcileEntry(ucEntry)) {
                            ucEntry.reconciledByRead = true;
                        }
                    } else if (unknownCommitWrites.size === 1) {
                        for (const ucEntry of unknownCommitWrites.values()) {
                            if (canReconcileEntry(ucEntry)) {
                                ucEntry.reconciledByRead = true;
                            }
                        }
                    }
                }
                if (sig && !ambiguousConcurrent) {
                    const readStartedBeforeMutation = Boolean(pendingMeta?.seq !== undefined && pendingMeta.seq < lastMutationSeq);
                    if (!readStartedBeforeMutation && !staleVsObservedDigest && !staleVsNewerMemo) {
                        const completionSeq = pendingMeta?.seq ?? ++executionSeq;
                        deltaTracker.recordReadMemo(sig, {
                            preview: String(preview ?? ''),
                            result,
                            digest: memoDigest
                        });
                        memoVersions.set(sig, { digest: memoDigest, seq: completionSeq });
                        if (resolvedTargetPath && memoDigest) {
                            observedFileDigests.set(resolvedTargetPath, { digest: memoDigest, seq: completionSeq });
                        }
                    }
                }
            }

            const deltaNum = Number(pendingDiffsDelta || 0);
            if (!skipStaleReadSideEffects && Number.isFinite(deltaNum) && deltaNum !== 0) {
                pendingDiffsCount = Math.max(0, pendingDiffsCount + deltaNum);
                if (deltaNum > 0 && !hasEligibleVerificationPass) {
                    latestVerificationPassed = false;
                    mutatedSinceVerification = true;
                }
            }
        } else if (isUnknownCommit && sig) {
            stats.unknownCommits += 1;
            const uncertaintySeq = ++executionSeq;
            lastMutationSeq = uncertaintySeq;
            failedCallPreviews.delete(sig);
            deltaTracker.clearReadMemo();
            memoVersions.clear();
            if (resolvedTargetPath) {
                mutatedPaths.add(resolvedTargetPath);
                observedFileDigests.delete(resolvedTargetPath);
                deltaTracker.recordFileDigest(resolvedTargetPath, null);
            }
            const failPreview = String(preview || formattedTimeout?.formattedObservation || '');
            unknownCommitWrites.set(sig, {
                preview: failPreview,
                result: formattedTimeout ?? result,
                timedOut: isTimedOut,
                reconciledByRead: false,
                uncertaintySeq,
                targetPath: resolvedTargetPath || null
            });
        } else if (sig && !isStaleReadOutcome && !ambiguousConcurrent) {
            const failPreview = String(preview || formattedTimeout?.formattedObservation || '');
            failedCallPreviews.set(sig, {
                preview: failPreview,
                result: formattedTimeout ?? result,
                timedOut: isTimedOut,
                isMutating: effectiveMutating,
                isVerification: typeof verificationPassed === 'boolean'
            });
        }

        if (shouldUpdateVerification) {
            latestVerificationPassed = verificationPassed;
            if (verificationPassed) {
                mutatedSinceVerification = false;
                diffVerifyRetriesUsed = 0;
            }
        }

        const hasPassedCasesSignal = parseOptionalNonNegativeInt(passedCases) !== null;
        const shouldUpdatePassedCases =
            hasPassedCasesSignal &&
            !ambiguousConcurrent &&
            !isStaleReadOutcome &&
            !startedBeforeMutation;
        if (
            (effectiveOk && effectiveMutating) ||
            shouldUpdateVerification ||
            shouldUpdatePassedCases
        ) {
            mutationStallState = evaluateMutationStallGuard({
                priorState: mutationStallState,
                isMutating: effectiveOk && effectiveMutating,
                passedCases: shouldUpdatePassedCases ? passedCases : undefined,
                totalCases: shouldUpdatePassedCases ? totalCases : undefined,
                verificationPassed: shouldUpdateVerification ? verificationPassed : undefined,
                maxStalledMutations: effectiveMaxStalledMutations
            }).nextState;
        }
        if (
            resetMutationStall === true &&
            !ambiguousConcurrent &&
            !isStaleReadOutcome &&
            !startedBeforeMutation
        ) {
            mutationStallState = {
                ...mutationStallState,
                stalledStreak: 0,
                mutationsSinceLastEval: 0
            };
        }

        if (isTimedOut && formattedTimeout) {
            return okEnvelope(
                'grounded.outcome',
                `Recorded ${isUnknownCommit ? 'unknown-commit' : 'timed-out'} tool outcome with partial stdout for "${sig}".`,
                {
                    callSignature: sig,
                    ok: false,
                    status: outcomeStatus,
                    unknownCommit: isUnknownCommit,
                    isMutating: effectiveMutating,
                    timedOut: true,
                    hasFinalAnswer: false,
                    finalAnswer: null,
                    preservedStdout: formattedTimeout.stdout,
                    formattedObservation: formattedTimeout.formattedObservation,
                    error: formattedTimeout.error,
                    committedReads: stats.committedReads,
                    committedMutations: stats.committedMutations,
                    pendingDiffsCount,
                    latestVerificationPassed,
                    stalledStreak: mutationStallState.stalledStreak,
                    bestPassedCases: mutationStallState.bestPassedCases
                }
            );
        }

        return okEnvelope(
            'grounded.outcome',
            effectiveOk
                ? `Recorded ${effectiveMutating ? 'mutating' : 'read'} outcome for "${sig}".`
                : `Recorded ${isUnknownCommit ? 'unknown-commit' : 'failed'} tool outcome for "${sig}".`,
            {
                callSignature: sig,
                ok: effectiveOk,
                status: outcomeStatus,
                unknownCommit: isUnknownCommit,
                isMutating: effectiveMutating,
                timedOut: false,
                committedReads: stats.committedReads,
                committedMutations: stats.committedMutations,
                pendingDiffsCount,
                latestVerificationPassed,
                stalledStreak: mutationStallState.stalledStreak,
                bestPassedCases: mutationStallState.bestPassedCases
            }
        );
    }

    function verifyStop(turnState = {}) {
        const activeToolCalls = Array.isArray(turnState?.toolCalls)
            ? turnState.toolCalls
            : (Array.isArray(turnState?.tool_calls) ? turnState.tool_calls : []);

        if (!turnState?.stopRequested && activeToolCalls.length > 0) {
            return okEnvelope(
                'grounded.verify_stop',
                'Turn has active tool calls; continuing normal execution.',
                {
                    allowStop: false,
                    action: 'CONTINUE_NORMAL',
                    reason: 'Active tool calls in turn.',
                    correctivePrompt: null,
                    rescuedToolCalls: [],
                    pendingDiffsCount,
                    latestVerificationPassed,
                    verifyNudgesUsed: stats.verifyNudgesUsed
                }
            );
        }

        const effPendingDiffs = turnState?.pendingDiffsCount !== undefined
            ? Math.max(0, Number(turnState.pendingDiffsCount) || 0)
            : pendingDiffsCount;
        const effVerificationPassed = turnState?.latestVerificationPassed !== undefined
            ? Boolean(turnState.latestVerificationPassed)
            : latestVerificationPassed;
        const effVerificationCmd = turnState?.verificationCommand ?? verificationCommand;
        const effMaxRetries = Number.isFinite(turnState?.maxVerifyRetries)
            ? turnState.maxVerifyRetries
            : maxVerifyRetries;

        // 0.1. Upstream Turn-0 source fingerprint drift check (INV-GH-14)
        if (turnState?.currentFileDigests || turnState?.workspaceDir) {
            const mergedSessionMutated = new Set(mutatedPaths);
            if (
                turnState?.sessionMutatedPaths &&
                typeof turnState.sessionMutatedPaths[Symbol.iterator] === 'function' &&
                typeof turnState.sessionMutatedPaths !== 'string'
            ) {
                for (const p of turnState.sessionMutatedPaths) {
                    const norm = normalizeTrackablePath(p);
                    if (norm) mergedSessionMutated.add(norm);
                }
            }

            const drift = evaluateSourceFingerprintDrift({
                baselineDigests: initialMergedDigests,
                currentDigests: turnState.currentFileDigests ?? null,
                workspaceDir: turnState.workspaceDir ?? null,
                sessionMutatedPaths: mergedSessionMutated
            });

            if (drift.drifted) {
                stats.staleGroundingBlocks += 1;
                stats.verifyNudgesUsed += 1;
                return okEnvelope(
                    'grounded.verify_stop',
                    drift.correctivePrompt,
                    {
                        allowStop: false,
                        action: 'FORCE_REVERIFY_STALE_SOURCE',
                        reason: 'STALE_GROUNDING_DRIFT',
                        driftedFiles: drift.driftedFiles,
                        correctivePrompt: drift.correctivePrompt,
                        rescuedToolCalls: [],
                        pendingDiffsCount: effPendingDiffs,
                        latestVerificationPassed: false,
                        verifyNudgesUsed: stats.verifyNudgesUsed
                    }
                );
            }
        }

        // 0.2. Unexplained infallible assertion / panic / process.exit audit (INV-GH-15)
        if (Array.isArray(turnState?.auditedFiles) && turnState.auditedFiles.length > 0) {
            const allFindings = [];
            const prompts = [];
            for (const item of turnState.auditedFiles) {
                if (!item || typeof item !== 'object') continue;
                const auditOut = auditInfallibleAssertions({
                    code: item.code ?? item.content ?? '',
                    filePath: item.filePath ?? item.path ?? '',
                    language: item.language ?? '',
                    requireFallibleContract: item.requireFallibleContract
                });
                if (auditOut.findings.length > 0) {
                    allFindings.push(...auditOut.findings);
                    if (auditOut.correctivePrompt) {
                        prompts.push(auditOut.correctivePrompt);
                    }
                }
            }

            if (allFindings.length > 0) {
                stats.infallibleAuditBlocks += 1;
                stats.verifyNudgesUsed += 1;
                const prompt = prompts.length === 1
                    ? prompts[0]
                    : `Found ${allFindings.length} unexplained infallible assertion/exit site(s) [${allFindings.map((f) => `${f.filePath ? `${f.filePath}:` : ''}L${f.line} ${f.kind}`).join(', ')}]. Replace panics/unwrap/process.exit/todo! with explicit Result/errorEnvelope handling, or document proven invariants with \`// INFALLIBLE: <why>\` (never valid for todo!/unimplemented!).`;
                return okEnvelope(
                    'grounded.verify_stop',
                    prompt,
                    {
                        allowStop: false,
                        action: 'REJECT_UNEXPLAINED_PANIC',
                        reason: 'UNEXPLAINED_INFALLIBLE_ASSERTION',
                        infallibleFindings: allFindings,
                        correctivePrompt: prompt,
                        rescuedToolCalls: [],
                        pendingDiffsCount: effPendingDiffs,
                        latestVerificationPassed: effVerificationPassed,
                        verifyNudgesUsed: stats.verifyNudgesUsed
                    }
                );
            }
        }

        // 1. Staged-diff or unverified-mutation outer verification when pendingDiffsCount > 0 or mutatedSinceVerification
        const hasUnverifiedMutation = effPendingDiffs > 0 || mutatedSinceVerification;
        if (hasUnverifiedMutation && !effVerificationPassed) {
            const diffGuard = evaluateVerifyOnStopGuard({
                stopRequested: true,
                pendingDiffsCount: effPendingDiffs,
                mutatedFilesCount: mutatedSinceVerification ? 1 : 0,
                latestVerificationPassed: false,
                verificationCommand: effVerificationCmd,
                verifyRetries: diffVerifyRetriesUsed,
                maxVerifyRetries: effMaxRetries
            });
            if (diffGuard.action === 'FORCE_VERIFY') {
                diffVerifyRetriesUsed += 1;
                stats.verifyNudgesUsed += 1;
            }
            return okEnvelope(
                'grounded.verify_stop',
                diffGuard.reason,
                {
                    allowStop: diffGuard.allowStop,
                    action: diffGuard.action,
                    reason: diffGuard.reason,
                    correctivePrompt: diffGuard.correctivePrompt,
                    rescuedToolCalls: [],
                    pendingDiffsCount: effPendingDiffs,
                    latestVerificationPassed: false,
                    verifyNudgesUsed: stats.verifyNudgesUsed
                }
            );
        }

        const assistantText = String(
            turnState?.assistantText ?? turnState?.content ?? turnState?.text ?? turnState?.finalText ?? ''
        );
        const isPolicyAbstention = Boolean(
            turnState?.isPolicyAbstention === true ||
            turnState?.policyAbstention === true ||
            POLICY_ABSTENTION_RE.test(assistantText)
        );

        // 2. Zero-turn-when-healthy objective output defect gate (INV-GH-05)
        const defectGateEnabled = turnState?.enableOutputDefectGate !== undefined
            ? turnState.enableOutputDefectGate !== false
            : enableOutputDefectGate !== false;

        if (defectGateEnabled && activeToolCalls.length === 0) {
            const finishReason = turnState?.finishReason ?? turnState?.stopReason ?? turnState?.finish_reason ?? turnState?.stop_reason ?? null;
            const normFinish = String(finishReason ?? '').trim().toUpperCase();
            const defectReport = inspectOutputDefects({
                ...(Object.hasOwn(turnState || {}, 'candidateAnswer') ? { candidateAnswer: turnState.candidateAnswer } : {}),
                ...(Object.hasOwn(turnState || {}, 'hasFinalAnswer') ? { hasFinalAnswer: turnState.hasFinalAnswer } : {}),
                assistantText,
                finishReason,
                stopReason: turnState?.stopReason ?? turnState?.stop_reason ?? null,
                truncatedToolCalls: Boolean(turnState?.truncatedToolCalls),
                toolCalls: activeToolCalls,
                expectNonEmptyAnswer: Boolean(turnState?.expectNonEmptyAnswer)
            });

            const effectiveDefects = isPolicyAbstention
                ? defectReport.defects.filter((d) => d.code !== 'EMPTY_OR_NULL_BAILOUT')
                : defectReport.defects;

            if (effectiveDefects.length > 0) {
                const topDefect = effectiveDefects[0];
                if (topDefect.code === 'SERIALIZED_TOOL_CALL_IN_TEXT' && serializedRescueCount < 1) {
                    serializedRescueCount += 1;
                    stats.outputDefectsCaught += 1;
                    stats.verifyNudgesUsed += 1;
                    const reason = 'Rescued plain-text serialized <tool_call> output; requesting native structured tool invocation.';
                    return okEnvelope(
                        'grounded.verify_stop',
                        reason,
                        {
                            allowStop: false,
                            action: 'RESCUE_SERIALIZED_TOOL_CALL',
                            defectCode: 'SERIALIZED_TOOL_CALL_IN_TEXT',
                            defects: effectiveDefects,
                            reason,
                            correctivePrompt: buildDefectCorrectivePrompt('SERIALIZED_TOOL_CALL_IN_TEXT', normFinish),
                            rescuedToolCalls: defectReport.rescuedToolCalls,
                            pendingDiffsCount: effPendingDiffs,
                            latestVerificationPassed: effVerificationPassed,
                            verifyNudgesUsed: stats.verifyNudgesUsed
                        }
                    );
                }

                const rejectionDefect = effectiveDefects.find((d) => d.code !== 'SERIALIZED_TOOL_CALL_IN_TEXT') || null;
                const effMaxDefectRetries = Number.isInteger(turnState?.maxDefectRetries) && turnState.maxDefectRetries >= 0
                    ? turnState.maxDefectRetries
                    : maxDefectRetries;

                if (rejectionDefect && defectRetriesUsed < effMaxDefectRetries) {
                    defectRetriesUsed += 1;
                    stats.outputDefectsCaught += 1;
                    stats.verifyNudgesUsed += 1;
                    const prompt = rejectionDefect.code === defectReport.primaryDefect?.code
                        ? defectReport.correctivePrompt
                        : buildDefectCorrectivePrompt(rejectionDefect.code, normFinish);
                    return okEnvelope(
                        'grounded.verify_stop',
                        rejectionDefect.message,
                        {
                            allowStop: false,
                            action: 'REJECT_OUTPUT_DEFECT',
                            defectCode: rejectionDefect.code,
                            defects: effectiveDefects,
                            reason: rejectionDefect.message,
                            correctivePrompt: prompt,
                            rescuedToolCalls: defectReport.rescuedToolCalls,
                            pendingDiffsCount: effPendingDiffs,
                            latestVerificationPassed: effVerificationPassed,
                            verifyNudgesUsed: stats.verifyNudgesUsed
                        }
                    );
                }
            }
        }

        // 3. Respect valid policy abstentions immediately (never nudge refusals)
        if (isPolicyAbstention) {
            return okEnvelope(
                'grounded.verify_stop',
                'Stop permitted immediately on policy abstention.',
                {
                    allowStop: true,
                    action: 'ALLOW_STOP',
                    reason: 'Policy abstention respected with zero outer-loop nudges.',
                    correctivePrompt: null,
                    rescuedToolCalls: [],
                    isPolicyAbstention: true,
                    pendingDiffsCount: effPendingDiffs,
                    latestVerificationPassed: effVerificationPassed,
                    verifyNudgesUsed: stats.verifyNudgesUsed
                }
            );
        }

        // 4. SMALL_MODEL-only single rescue for uncommitted outbound drafts
        const effMutations = turnState?.committedMutations !== undefined
            ? Number(turnState.committedMutations)
            : stats.committedMutations;
        if (
            scaleProfile.tier === SCALE_TIERS.SMALL_MODEL &&
            scaleProfile.maxMechanicalVerifyNudges > 0 &&
            draftRescueCount < scaleProfile.maxMechanicalVerifyNudges &&
            activeToolCalls.length === 0 &&
            effMutations === 0 &&
            detectUncommittedOutboundDraft(assistantText, turnState)
        ) {
            draftRescueCount += 1;
            stats.verifyNudgesUsed += 1;
            const reason = 'Small model emitted an uncommitted outbound draft with zero committed mutations; issuing single rescue nudge.';
            return okEnvelope(
                'grounded.verify_stop',
                reason,
                {
                    allowStop: false,
                    action: 'RESCUE_UNCOMMITTED_DRAFT',
                    reason,
                    correctivePrompt: 'You wrote an outbound draft in prose without calling the action tool. Invoke the appropriate tool now with bound arguments to complete the request.',
                    rescuedToolCalls: [],
                    pendingDiffsCount: effPendingDiffs,
                    latestVerificationPassed: effVerificationPassed,
                    verifyNudgesUsed: stats.verifyNudgesUsed
                }
            );
        }

        // 5. Default 0-nudge immediate stop (INV-GH-05, INV-GH-08)
        return okEnvelope(
            'grounded.verify_stop',
            'Stop permitted (0 extra verification turns required).',
            {
                allowStop: true,
                action: 'ALLOW_STOP',
                reason: 'Completion permitted with zero outer-loop nagging.',
                correctivePrompt: null,
                rescuedToolCalls: [],
                pendingDiffsCount: effPendingDiffs,
                latestVerificationPassed: effVerificationPassed,
                verifyNudgesUsed: stats.verifyNudgesUsed
            }
        );
    }

    function getStats() {
        return {
            scaleTier: scaleProfile.tier,
            model: scaleProfile.model,
            schemaSavings: toolGate.savings,
            deltaMetrics: deltaTracker.getMetrics(),
            committedReads: stats.committedReads,
            committedMutations: stats.committedMutations,
            spinLoopsBlocked: stats.spinLoopsBlocked,
            outputDefectsCaught: stats.outputDefectsCaught,
            timeoutsWithPartialStdout: stats.timeoutsWithPartialStdout,
            duplicateWritesBlocked: stats.duplicateWritesBlocked,
            unknownCommits: stats.unknownCommits,
            unknownCommitHolds: stats.unknownCommitHolds,
            stalledMutationHolds: stats.stalledMutationHolds,
            staleGroundingBlocks: stats.staleGroundingBlocks,
            infallibleAuditBlocks: stats.infallibleAuditBlocks,
            policyFloorBlocks: stats.policyFloorBlocks,
            secretLeaksBlocked: stats.secretLeaksBlocked,
            softHoldsTriggered: stats.softHoldsTriggered,
            truncationRecoveries: stats.truncationRecoveries,
            verifyNudgesUsed: stats.verifyNudgesUsed,
            pendingDiffsCount,
            latestVerificationPassed
        };
    }

    return {
        scaleProfile,
        toolGate,
        deltaTracker,
        compilePrompt,
        evaluateTurn,
        interceptToolCall,
        recordToolOutcome,
        verifyStop,
        getStats
    };
}

function sanitizeForJson(value, ancestors = new WeakSet()) {
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.has(value)) return '[Circular]';
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => sanitizeForJson(item, ancestors));
        }
        if (typeof value.toJSON === 'function') {
            const jsonVal = value.toJSON();
            return jsonVal === value ? String(value) : sanitizeForJson(jsonVal, ancestors);
        }
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) {
                out[k] = sanitizeForJson(v, ancestors);
            }
        }
        return out;
    } finally {
        ancestors.delete(value);
    }
}

function safeJsonStringify(value) {
    return JSON.stringify(sanitizeForJson(value));
}

function parseStrictNonNegativeInt(value, fallback, minValue = 0) {
    if (
        value === undefined ||
        value === null ||
        value === '' ||
        typeof value === 'boolean' ||
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < minValue
    ) {
        return fallback;
    }
    return value;
}

function normalizeSoftRefusalPayloadFingerprint(payload, explicitFingerprint = null) {
    if (typeof explicitFingerprint === 'string' && explicitFingerprint.trim().length > 0) {
        return { fp: `exp:${explicitFingerprint.trim()}`, cacheable: true };
    }
    if (payload === undefined || payload === null) {
        return { fp: 'empty:null', cacheable: false };
    }
    if (typeof payload === 'string') {
        const clean = payload.trim().replace(/\s+/g, ' ');
        if (!clean) {
            return { fp: 'empty:str', cacheable: false };
        }
        const digest = crypto.createHash('sha256').update(`str:${clean}`).digest('hex').slice(0, 32);
        return { fp: `str:${digest}`, cacheable: true };
    }
    const serialized = safeJsonStringify(canonicalizeArgsValue(payload));
    const digest = crypto.createHash('sha256').update(`json:${serialized}`).digest('hex').slice(0, 32);
    return { fp: `json:${digest}`, cacheable: true };
}

function hashNormalizedFindings(cleanFindings) {
    const sorted = [...new Set(cleanFindings)].sort();
    return crypto.createHash('sha256').update(safeJsonStringify(sorted)).digest('hex').slice(0, 16);
}

/**
 * Create a one-shot evidence-backed soft-refusal gate (`NVIDIA/auto-ontology` `empty_result.py` /
 * `fanout.py` pattern).
 *
 * When a submission triggers diagnostic warnings (e.g. a filtered query returning 0 rows or a
 * suspected 1-to-many join fan-out), the gate refuses it *once* with concrete evidence and
 * records its normalized `(payload, findings)` fingerprint. If the agent resubmits the identical
 * payload with the same reviewed warnings — or if it is the episode's last turn — the gate
 * accepts it cleanly. Missing/empty payloads without an explicit `fingerprint` are never memoized.
 *
 * @param {object} [options={}]
 * @param {number} [options.maxTracked=256] - Bounded FIFO size of reviewed fingerprints
 * @param {string} [options.resubmitInstruction] - Actionable resubmission hint appended to refusals
 * @returns {object}
 */
export function createOneShotSoftRefusalGate({
    maxTracked = 256,
    resubmitInstruction = 'If this result is intentional after reviewing the evidence, resubmit the exact same payload again.'
} = {}) {
    const cap = parseStrictNonNegativeInt(maxTracked, 256, 1);
    const reviewedFingerprints = new Set();
    const reviewedPayloadMap = new Map();
    let refusalsIssued = 0;
    let resubmitsAccepted = 0;
    let lastTurnBypasses = 0;

    function rememberFingerprint(compositeFp, payloadFp) {
        if (reviewedFingerprints.has(compositeFp)) return;
        if (reviewedFingerprints.size >= cap) {
            const oldest = reviewedFingerprints.values().next().value;
            if (oldest !== undefined) {
                reviewedFingerprints.delete(oldest);
                const oldPayloadFp = reviewedPayloadMap.get(oldest);
                reviewedPayloadMap.delete(oldest);
                void oldPayloadFp;
            }
        }
        reviewedFingerprints.add(compositeFp);
        reviewedPayloadMap.set(compositeFp, payloadFp);
    }

    function evaluate({
        payload,
        fingerprint = null,
        findings = [],
        evidence = null,
        isLastTurn = false,
        reason = ''
    } = {}) {
        const cleanFindings = Array.isArray(findings)
            ? findings.map((f) => String(f ?? '').trim()).filter(Boolean)
            : [];
        const { fp: payloadFp, cacheable } = normalizeSoftRefusalPayloadFingerprint(payload, fingerprint);
        const compositeFp =
            cleanFindings.length > 0 ? `${payloadFp}:${hashNormalizedFindings(cleanFindings)}` : payloadFp;

        if (cleanFindings.length === 0) {
            return {
                allow: true,
                action: 'ALLOW',
                alreadyReviewed: false,
                isLastTurn: Boolean(isLastTurn),
                fingerprint: payloadFp,
                findings: [],
                evidence: null,
                message: null
            };
        }

        if (isLastTurn === true) {
            lastTurnBypasses += 1;
            return {
                allow: true,
                action: 'ALLOW_LAST_TURN',
                alreadyReviewed: cacheable && reviewedFingerprints.has(compositeFp),
                isLastTurn: true,
                fingerprint: compositeFp,
                findings: cleanFindings,
                evidence,
                message: null
            };
        }

        if (cacheable && reviewedFingerprints.has(compositeFp)) {
            resubmitsAccepted += 1;
            return {
                allow: true,
                action: 'ALLOW_RESUBMIT',
                alreadyReviewed: true,
                isLastTurn: false,
                fingerprint: compositeFp,
                findings: cleanFindings,
                evidence,
                message: null
            };
        }

        if (cacheable) {
            rememberFingerprint(compositeFp, payloadFp);
        }
        refusalsIssued += 1;
        const header = String(reason || '').trim() || 'Submission held once pending verification of diagnostic findings:';
        const bulletBlock = cleanFindings.map((item) => `- ${item}`).join('\n');
        const message = `${header}\n${bulletBlock}\n\n${resubmitInstruction}`;

        return {
            allow: false,
            action: 'SOFT_REFUSE_ONCE',
            alreadyReviewed: false,
            isLastTurn: false,
            fingerprint: compositeFp,
            findings: cleanFindings,
            evidence,
            message
        };
    }

    function hasReviewed(payloadOrFingerprint, explicitFingerprint = null, findings = null) {
        if (explicitFingerprint) {
            const expFp = `exp:${String(explicitFingerprint).trim()}`;
            if (Array.isArray(findings) && findings.length > 0) {
                const clean = findings.map((f) => String(f ?? '').trim()).filter(Boolean);
                return reviewedFingerprints.has(`${expFp}:${hashNormalizedFindings(clean)}`);
            }
            for (const pfp of reviewedPayloadMap.values()) {
                if (pfp === expFp) return true;
            }
            return reviewedFingerprints.has(String(explicitFingerprint).trim());
        }
        // Accept a fingerprint previously returned by evaluate().fingerprint directly
        if (typeof payloadOrFingerprint === 'string' && reviewedFingerprints.has(payloadOrFingerprint.trim())) {
            return true;
        }
        const { fp: payloadFp, cacheable } = normalizeSoftRefusalPayloadFingerprint(payloadOrFingerprint);
        if (!cacheable) return false;
        if (Array.isArray(findings) && findings.length > 0) {
            const clean = findings.map((f) => String(f ?? '').trim()).filter(Boolean);
            return reviewedFingerprints.has(`${payloadFp}:${hashNormalizedFindings(clean)}`);
        }
        for (const pfp of reviewedPayloadMap.values()) {
            if (pfp === payloadFp) return true;
        }
        return false;
    }

    function reset() {
        reviewedFingerprints.clear();
        reviewedPayloadMap.clear();
        refusalsIssued = 0;
        resubmitsAccepted = 0;
        lastTurnBypasses = 0;
    }

    function getMetrics() {
        return {
            trackedFingerprints: reviewedFingerprints.size,
            refusalsIssued,
            resubmitsAccepted,
            lastTurnBypasses
        };
    }

    return {
        evaluate,
        hasReviewed,
        reset,
        getMetrics
    };
}

const FANOUT_MEASURE_FNS = new Set(['SUM', 'AVG', 'COUNT']);

/**
 * Deterministic catalog-proven join fan-out detector (`NVIDIA/auto-ontology` `fanout.py` pattern).
 *
 * Flags `SUM`, `AVG`, or `COUNT(col)` aggregates (excluding `COUNT(*)`, `COUNT(DISTINCT ...)`, and
 * window aggregates) when the query joins another table on a single column whose catalog profile
 * proves repeating values (`0 <= distinctRatio < 1.0`, not a declared single-column PK or `isUnique`
 * column, not narrowed to 1 row per key, and not grouped by a unique key or full composite PK of
 * the joined table). Supports 3-part `schema.table.col` group-by entries and aliased self-joins.
 *
 * @param {object} [input={}]
 * @returns {{ hasFanoutRisk: boolean, warnings: Array<object> }}
 */
export function detectJoinFanoutRisk({
    aggregates = [],
    joinedTables = [],
    keyProfiles = {},
    groupByColumns = [],
    narrowedTables = []
} = {}) {
    const safeAggregates = Array.isArray(aggregates) ? aggregates : [];
    const safeJoined = Array.isArray(joinedTables) ? joinedTables : [];
    const profiles = keyProfiles && typeof keyProfiles === 'object' ? keyProfiles : {};

    const normalizedProfiles = new Map();
    for (const [tbl, prof] of Object.entries(profiles)) {
        if (!tbl || !prof || typeof prof !== 'object') continue;
        const pk = Array.isArray(prof.pk) ? prof.pk.map((c) => String(c).toLowerCase()) : [];
        const unique = new Set(pk.length === 1 ? pk : []);
        if (Array.isArray(prof.unique)) {
            for (const u of prof.unique) unique.add(String(u).toLowerCase());
        }
        const repeats = new Map();
        if (prof.columns && typeof prof.columns === 'object') {
            for (const [col, meta] of Object.entries(prof.columns)) {
                const colKey = String(col).toLowerCase();
                if (!meta || typeof meta !== 'object') continue;
                if (meta.isUnique === true) {
                    unique.add(colKey);
                    continue;
                }
                const rawRatio = meta.distinctRatio;
                const ratio =
                    rawRatio !== undefined &&
                    rawRatio !== null &&
                    rawRatio !== '' &&
                    typeof rawRatio !== 'boolean'
                        ? Number(rawRatio)
                        : null;
                if (ratio !== null && Number.isFinite(ratio) && ratio >= 0 && ratio < 1.0 && !unique.has(colKey)) {
                    repeats.set(colKey, ratio);
                }
            }
        }
        normalizedProfiles.set(String(tbl).toLowerCase(), { pk, unique, repeats });
    }

    const narrowedSet = new Set(
        (Array.isArray(narrowedTables) ? narrowedTables : []).map((t) => String(t).toLowerCase())
    );

    const groupByByTable = new Map();
    for (const rawCol of Array.isArray(groupByColumns) ? groupByColumns : []) {
        const clean = String(rawCol ?? '').trim().toLowerCase();
        const dotIdx = clean.lastIndexOf('.');
        if (dotIdx <= 0 || dotIdx === clean.length - 1) continue;
        const tbl = clean.slice(0, dotIdx);
        const col = clean.slice(dotIdx + 1);
        if (!groupByByTable.has(tbl)) groupByByTable.set(tbl, new Set());
        groupByByTable.get(tbl).add(col);
        // Also index bare table name for schema.table.col when profile is keyed by bare table
        if (tbl.includes('.')) {
            const bareTbl = tbl.slice(tbl.lastIndexOf('.') + 1);
            if (!groupByByTable.has(bareTbl)) groupByByTable.set(bareTbl, new Set());
            groupByByTable.get(bareTbl).add(col);
        }
    }

    const warnings = [];
    const seenKeys = new Set();

    for (const agg of safeAggregates) {
        if (!agg || typeof agg !== 'object') continue;
        const fn = String(agg.fn || '').trim().toUpperCase();
        if (!FANOUT_MEASURE_FNS.has(fn)) continue;
        if (agg.distinct === true || agg.isWindow === true) continue;
        const col = String(agg.column ?? '').trim();
        if (fn === 'COUNT' && (!col || col === '*')) continue;
        const aggTable = String(agg.table || '').trim().toLowerCase();
        const aggAlias = agg.alias ? String(agg.alias).trim().toLowerCase() : null;
        if (!aggTable) continue;

        for (const joined of safeJoined) {
            if (!joined || typeof joined !== 'object') continue;
            const joinTable = String(joined.table || '').trim().toLowerCase();
            const joinAlias = joined.alias ? String(joined.alias).trim().toLowerCase() : null;
            if (!joinTable) continue;
            const isDistinctSelfJoin =
                joinTable === aggTable &&
                (joined.selfJoin === true || (joinAlias && aggAlias && joinAlias !== aggAlias));
            if (joinTable === aggTable && !isDistinctSelfJoin) continue;
            // On an aliased self-join, narrowing the base/left table does NOT narrow the joined alias
            const isNarrowed = isDistinctSelfJoin && joinAlias
                ? narrowedSet.has(joinAlias)
                : narrowedSet.has(joinTable) || (joinAlias && narrowedSet.has(joinAlias));
            if (isNarrowed) continue;

            const joinCols = Array.isArray(joined.joinColumns)
                ? joined.joinColumns.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
                : [];
            if (joinCols.length !== 1) continue;
            const joinCol = joinCols[0];

            const prof = normalizedProfiles.get(joinTable);
            if (!prof) continue;
            if (prof.unique.has(joinCol)) continue;
            if (!prof.repeats.has(joinCol)) continue;

            // Check if GROUP BY holds a unique key or full composite PK of the joined table.
            // On an aliased self-join, only check the joined alias; otherwise merge table + alias columns.
            const groupedCols = new Set();
            if (isDistinctSelfJoin && joinAlias) {
                for (const c of groupByByTable.get(joinAlias) || []) groupedCols.add(c);
            } else {
                for (const c of groupByByTable.get(joinTable) || []) groupedCols.add(c);
                if (joinAlias) {
                    for (const c of groupByByTable.get(joinAlias) || []) groupedCols.add(c);
                }
            }
            if (groupedCols.size > 0) {
                let groupedByUnique = false;
                for (const u of prof.unique) {
                    if (groupedCols.has(u)) {
                        groupedByUnique = true;
                        break;
                    }
                }
                if (!groupedByUnique && prof.pk.length > 1 && prof.pk.every((k) => groupedCols.has(k))) {
                    groupedByUnique = true;
                }
                if (groupedByUnique) continue;
            }

            const ratio = prof.repeats.get(joinCol);
            const dedupeKey = `${fn}:${aggTable}.${col.toLowerCase()}:${joinTable}${joinAlias ? `@${joinAlias}` : ''}.${joinCol}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);

            warnings.push({
                aggregate: `${fn}(${aggTable}.${col})`,
                fanoutTable: joinTable,
                joinColumn: joinCol,
                distinctRatio: ratio,
                message: `${fn}(${aggTable}.${col}) may be inflated by 1-to-many join to "${joinTable}" on repeating column "${joinCol}" (distinctRatio=${ratio}). Pre-aggregate "${joinTable}" in a CTE or subquery first.`
            });
        }
    }

    return {
        hasFanoutRisk: warnings.length > 0,
        warnings
    };
}

function sliceUtf16Safe(str, maxChars) {
    if (str.length <= maxChars) return str;
    if (maxChars <= 0) return '';
    const lastCode = str.charCodeAt(maxChars - 1);
    const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
    return str.slice(0, cut);
}

/**
 * Create a ReAct tool-loop discipline controller (`NVIDIA/auto-ontology` `react/loop.py` pattern):
 *
 * 1. Short-circuits identical repeat non-terminal tool calls (returning the cached observation
 *    without re-executing) while **still charging the tool budget**. Terminal tools (e.g. `submit`)
 *    are exempt from duplicate short-circuiting so one-shot soft-refusal resubmissions never deadlock.
 * 2. Funnels exposed tools on the final remaining budget turn (`budgetRemaining === 1`) down to
 *    **terminal tools only**, and exposes `[]` once budget is exhausted (`budgetRemaining === 0`).
 * 3. Rejects prose-only final answers until at least one lookup/retrieval tool succeeds (`ok !== false`).
 * 4. Caps observations safely (without splitting UTF-16 surrogate pairs) and caps consecutive no-tool turns.
 *
 * @param {object} [options={}]
 * @returns {object}
 */
export function createReactLoopDiscipline({
    maxToolCalls = 24,
    terminalToolNames = ['submit'],
    lookupToolNames = [],
    maxConsecutiveNudges = 2,
    requireLookupForProseAnswer = true,
    maxObservationChars = 8000
} = {}) {
    const budgetCap = parseStrictNonNegativeInt(maxToolCalls, 24, 1);
    const nudgeCap = parseStrictNonNegativeInt(maxConsecutiveNudges, 2, 0);
    const obsCap = parseStrictNonNegativeInt(maxObservationChars, 8000, 1);

    const terminalSet = new Set(
        (Array.isArray(terminalToolNames) ? terminalToolNames : [])
            .map((t) => String(t ?? '').trim().toLowerCase())
            .filter(Boolean)
    );
    const lookupList = (Array.isArray(lookupToolNames) ? lookupToolNames : [])
        .map((t) => String(t ?? '').trim())
        .filter(Boolean);
    const lookupSet = new Set(lookupList.map((t) => t.toLowerCase()));

    let toolCallsUsed = 0;
    let duplicateCallsBlocked = 0;
    let consecutiveNudges = 0;
    let lookupPerformed = false;
    const executedLookups = new Set();
    const priorObservations = new Map();

    function getBudgetRemaining() {
        return Math.max(0, budgetCap - toolCallsUsed);
    }

    function beforeToolCall(toolName, args = {}) {
        const cleanName = String(toolName ?? '').trim();
        const lowerName = cleanName.toLowerCase();
        const callSignature = buildCanonicalCallSignature(cleanName, args);

        consecutiveNudges = 0;

        if (toolCallsUsed >= budgetCap) {
            return {
                allow: false,
                action: 'BUDGET_EXHAUSTED',
                duplicate: false,
                callSignature,
                priorTurn: null,
                priorObservation: null,
                toolCallsUsed,
                budgetRemaining: 0,
                isLastTurn: true,
                message: `Tool call budget exhausted (${budgetCap} max calls reached).`
            };
        }

        toolCallsUsed += 1;
        const budgetRemaining = getBudgetRemaining();
        const isLastTurn = budgetRemaining === 0;

        if (!terminalSet.has(lowerName) && priorObservations.has(callSignature)) {
            duplicateCallsBlocked += 1;
            const prev = priorObservations.get(callSignature);
            return {
                allow: false,
                action: 'SHORT_CIRCUIT_DUPLICATE',
                duplicate: true,
                callSignature,
                priorTurn: prev.turn,
                priorObservation: prev.observation,
                toolCallsUsed,
                budgetRemaining,
                isLastTurn,
                message: `Identical call to "${cleanName}" already ran at call #${prev.turn} (counted against budget; reusing prior result without re-executing).`
            };
        }

        return {
            allow: true,
            action: 'EXECUTE',
            duplicate: false,
            callSignature,
            priorTurn: null,
            priorObservation: null,
            toolCallsUsed,
            budgetRemaining,
            isLastTurn,
            message: null
        };
    }

    function recordToolObservation(toolName, args = {}, observationText = '', { ok = true, cacheable = true } = {}) {
        const cleanName = String(toolName ?? '').trim();
        const lowerName = cleanName.toLowerCase();
        const callSignature = buildCanonicalCallSignature(cleanName, args);
        const raw =
            observationText === null || observationText === undefined
                ? ''
                : typeof observationText === 'string'
                  ? observationText
                  : safeJsonStringify(observationText);
        const truncated = raw.length > obsCap;
        const head = truncated ? sliceUtf16Safe(raw, obsCap) : raw;
        const omittedChars = truncated ? raw.length - head.length : 0;
        const observation = truncated ? `${head}\n...[truncated ${omittedChars} chars]` : raw;

        if (ok !== false && lookupSet.has(lowerName)) {
            lookupPerformed = true;
            executedLookups.add(cleanName);
        }

        if (ok !== false && cacheable !== false && !terminalSet.has(lowerName)) {
            priorObservations.set(callSignature, {
                turn: toolCallsUsed,
                observation,
                truncated,
                omittedChars
            });
        }

        return {
            callSignature,
            observation,
            truncated,
            omittedChars
        };
    }

    function selectExposedTools(allTools = []) {
        const safeTools = Array.isArray(allTools) ? allTools : [];
        const remaining = getBudgetRemaining();
        if (remaining <= 0) {
            return [];
        }
        if (remaining > 1 || terminalSet.size === 0) {
            return safeTools;
        }
        const terminalOnly = safeTools.filter((tool) => {
            const name = String(tool?.name ?? tool?.function?.name ?? '').trim().toLowerCase();
            return terminalSet.has(name);
        });
        return terminalOnly.length > 0 ? terminalOnly : safeTools;
    }

    function validateTerminalAnswer({ text = '', hasExecutablePayload = false } = {}) {
        if (hasExecutablePayload) {
            return { allow: true, action: 'ACCEPT_ANSWER', reason: null };
        }
        const cleanText = String(text ?? '').trim();
        if (!cleanText) {
            return {
                allow: false,
                action: 'REJECT_EMPTY_ANSWER',
                reason: 'Terminal answer cannot be empty when no executable payload is provided.'
            };
        }
        if (requireLookupForProseAnswer && lookupSet.size > 0 && !lookupPerformed) {
            return {
                allow: false,
                action: 'REJECT_UNGROUNDED_PROSE',
                reason: `Prose answer rejected: invoke a lookup tool (${lookupList.join(' or ')}) before answering without an executable payload.`
            };
        }
        return { allow: true, action: 'ACCEPT_ANSWER', reason: null };
    }

    function recordNoToolTurn() {
        consecutiveNudges += 1;
        if (consecutiveNudges > nudgeCap) {
            return {
                allowNudge: false,
                action: 'REFUSE_NO_TOOL_CALL',
                consecutiveNudges,
                maxConsecutiveNudges: nudgeCap
            };
        }
        return {
            allowNudge: true,
            action: 'NUDGE_TOOL_CALL',
            consecutiveNudges,
            maxConsecutiveNudges: nudgeCap
        };
    }

    function reset() {
        toolCallsUsed = 0;
        duplicateCallsBlocked = 0;
        consecutiveNudges = 0;
        lookupPerformed = false;
        executedLookups.clear();
        priorObservations.clear();
    }

    function getState() {
        const remaining = getBudgetRemaining();
        return {
            maxToolCalls: budgetCap,
            toolCallsUsed,
            budgetRemaining: remaining,
            isLastTurn: remaining <= 1,
            duplicateCallsBlocked,
            consecutiveNudges,
            maxConsecutiveNudges: nudgeCap,
            lookupPerformed,
            executedLookups: [...executedLookups],
            cachedObservations: priorObservations.size
        };
    }

    return {
        beforeToolCall,
        recordToolObservation,
        selectExposedTools,
        validateTerminalAnswer,
        recordNoToolTurn,
        reset,
        getState
    };
}

// ============================================================================
// Harvested QM Patterns: Ring-0 Mid-Turn Steering Router, Peer-Wake Circuit
// Breaker & Honest Masked Approval-Summary Truncation
// ============================================================================

const AUTOMATION_ORIGINS = new Set(['cron', 'webhook', 'loop', 'swarm', 'monitor', 'watch']);

function isExplicitHaltText(text, selfHandle = '') {
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const tag = typeof selfHandle === 'string' && selfHandle.trim() ? `@${selfHandle.trim().replace(/^@/, '')}` : '';
    let rest = trimmed;
    if (tag && trimmed.toLowerCase().startsWith(tag.toLowerCase())) {
        const after = trimmed.slice(tag.length);
        if (/^[:,]?\s+/.test(after)) {
            rest = after.replace(/^[:,]?\s+/, '').trim();
        }
    }
    return /^stop[.!]?$/i.test(rest);
}

/**
 * Deterministic Ring-0 delegation and mid-turn message router:
 * - Enforces that a bot message can NEVER abort or steer a live human-initiated turn
 * - Distinguishes single-turn parent interrupts (`abort_turn`, keeping child subagents alive
 *   so their completions wake the parent) from explicit whole-tree halts (`abort_tree`)
 * - Deduplicates repeated in-flight `dedupKey` payloads
 * - Prevents accidental steering into background automation turns unless explicitly requested
 *
 * @param {object} incoming
 * @param {string} [incoming.origin='human']
 * @param {string} [incoming.text='']
 * @param {string} [incoming.actorId='']
 * @param {string} [incoming.selfHandle='']
 * @param {string} [incoming.modelAccount]
 * @param {string} [incoming.dedupKey]
 * @param {boolean} [incoming.bot=false]
 * @param {boolean} [incoming.explicitSteer=false]
 * @param {boolean} [incoming.interruptOnly=false]
 * @param {boolean} [incoming.abortTree=false]
 * @param {object|null|undefined} liveTurn
 * @param {{ midTurn?: 'steer'|'queue' }} [prefs={}]
 * @returns {{ action: 'abort_tree'|'abort_turn'|'steer'|'queue_turn'|'drop_duplicate', keepChildrenRunning: boolean, reason: string }}
 */
export function routeMidTurnMessage(incoming = {}, liveTurn = null, prefs = {}) {
    const msg = incoming && typeof incoming === 'object' ? incoming : {};
    const origin = String(msg.origin ?? 'human');

    if (!liveTurn || typeof liveTurn !== 'object') {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'nothing-live' };
    }

    const liveKind = liveTurn.kind === 'descendants' ? 'descendants' : 'run';
    if (
        liveKind === 'run' &&
        typeof msg.dedupKey === 'string' &&
        msg.dedupKey.length > 0 &&
        msg.dedupKey === liveTurn.dedupKey
    ) {
        return { action: 'drop_duplicate', keepChildrenRunning: true, reason: 'duplicate' };
    }

    const incomingIsBot = msg.bot === true;
    const liveIsBot = liveKind === 'run' && liveTurn.bot === true;
    const botIntoHumansWork = incomingIsBot && !liveIsBot;
    if (botIntoHumansWork) {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'bot-cannot-interrupt-human' };
    }

    const isHuman = origin === 'human';
    const isSystem = origin === 'system';
    const isHalt =
        ((isHuman || isSystem) && msg.abortTree === true) ||
        (isHuman && isExplicitHaltText(msg.text ?? '', msg.selfHandle ?? ''));

    if (isHalt) {
        return { action: 'abort_tree', keepChildrenRunning: false, reason: 'explicit-halt' };
    }

    if (msg.interruptOnly === true) {
        if (liveKind === 'descendants') {
            return { action: 'queue_turn', keepChildrenRunning: true, reason: 'only-subagents-live' };
        }
        return { action: 'abort_turn', keepChildrenRunning: true, reason: 'parent-interrupt' };
    }

    if (liveKind === 'descendants') {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'only-subagents-live' };
    }

    if (
        typeof msg.modelAccount === 'string' &&
        typeof liveTurn.modelAccount === 'string' &&
        msg.modelAccount !== liveTurn.modelAccount
    ) {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'account-mismatch' };
    }

    const liveOrigin = String(liveTurn.origin ?? 'human');
    if (AUTOMATION_ORIGINS.has(liveOrigin) && msg.explicitSteer !== true) {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'automation-live' };
    }

    if (prefs?.midTurn === 'queue' && msg.explicitSteer !== true) {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'queue-preference' };
    }

    if (origin !== 'human' && origin !== 'ambient' && msg.explicitSteer !== true) {
        return { action: 'queue_turn', keepChildrenRunning: true, reason: 'non-interactive-origin' };
    }

    return { action: 'steer', keepChildrenRunning: true, reason: 'mid-turn-steer' };
}

/**
 * Circuit breaker capping consecutive peer-to-peer agent wakes (default `8`) per conversation
 * or agent thread, resetting automatically whenever a human turn intervenes.
 *
 * @param {{ maxConsecutiveWakes?: number }} [options={}]
 */
export function createPeerWakeGuard(options = {}) {
    const rawCap = options?.maxConsecutiveWakes;
    if (rawCap !== undefined && (typeof rawCap !== 'number' || !Number.isInteger(rawCap) || rawCap < 1)) {
        throw new RangeError('maxConsecutiveWakes must be a positive integer.');
    }
    const maxConsecutiveWakes = rawCap ?? 8;
    /** @type {Map<string, number>} */
    const counts = new Map();

    function keyOf(targetId) {
        if (typeof targetId !== 'string' || !targetId.trim()) {
            throw new TypeError('targetId must be a non-empty string.');
        }
        return targetId.trim();
    }

    return {
        maxConsecutiveWakes,

        recordPeerWake(targetId) {
            const key = keyOf(targetId);
            const current = counts.get(key) ?? 0;
            if (current >= maxConsecutiveWakes) {
                return {
                    allowed: false,
                    count: current,
                    maxConsecutiveWakes,
                    remaining: 0,
                    code: 'PEER_WAKE_LIMIT_EXCEEDED'
                };
            }
            const next = current + 1;
            counts.set(key, next);
            return {
                allowed: true,
                count: next,
                maxConsecutiveWakes,
                remaining: maxConsecutiveWakes - next,
                code: 'OK'
            };
        },

        recordHumanTurn(targetId) {
            const key = keyOf(targetId);
            counts.delete(key);
        },

        getCount(targetId) {
            return counts.get(keyOf(targetId)) ?? 0;
        },

        reset(targetId) {
            if (targetId === undefined) {
                counts.clear();
            } else {
                counts.delete(keyOf(targetId));
            }
        }
    };
}

/**
 * Redact secrets FIRST and bound a command/approval summary to `maxChars` on a UTF-16
 * surrogate-safe boundary, ALWAYS appending an explicit `[TRUNCATED: N chars omitted]`
 * marker when shortened so human approvers are never misled by silently cut arguments.
 *
 * @param {unknown} text
 * @param {((s: string) => string)|null|undefined} [masker]
 * @param {number} [maxChars=500]
 * @returns {{ text: string, truncated: boolean, originalLength: number, omittedChars: number, masked: boolean }}
 */
export function redactAndBoundSummary(text, masker = null, maxChars = 500) {
    if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1)) {
        throw new RangeError('maxChars must be a positive integer.');
    }
    const raw = text === null || text === undefined ? '' : String(text);
    const maskedText = typeof masker === 'function' ? String(masker(raw)) : raw;
    const masked = maskedText !== raw;
    const limit = maxChars ?? 500;

    if (maskedText.length <= limit) {
        return {
            text: maskedText,
            truncated: false,
            originalLength: maskedText.length,
            omittedChars: 0,
            masked
        };
    }

    const safeCut = (str, n) => {
        if (n <= 0) return '';
        const slice = str.slice(0, n);
        const last = slice.charCodeAt(slice.length - 1);
        return last >= 0xd800 && last <= 0xdbff ? slice.slice(0, -1) : slice;
    };

    // Solve marker length iteratively so final text fits cleanly when limit allows
    let omitted = maskedText.length;
    let prefixLen = 0;
    let suffix = '';
    for (let i = 0; i < 4; i += 1) {
        suffix = ` [TRUNCATED: ${omitted} chars omitted]`;
        const avail = Math.max(0, limit - suffix.length);
        const head = safeCut(maskedText, avail);
        prefixLen = head.length;
        const nextOmitted = maskedText.length - prefixLen;
        if (nextOmitted === omitted) break;
        omitted = nextOmitted;
    }

    const head = safeCut(maskedText, prefixLen);
    const finalOmitted = maskedText.length - head.length;
    const finalSuffix = `[TRUNCATED: ${finalOmitted} chars omitted]`;
    const combined = head.length > 0 ? `${head} ${finalSuffix}` : finalSuffix;

    return {
        text: combined,
        truncated: true,
        originalLength: maskedText.length,
        omittedChars: finalOmitted,
        masked
    };
}

// ============================================================================
// Harvested QM Pattern: Zero-Roundtrip Linux/Cgroup Sandbox Load & Timing Probe
// ============================================================================

/**
 * Default strain thresholds and telemetry marker for zero-roundtrip Linux/cgroup sandbox probing.
 */
export const SANDBOX_LOAD_DEFAULTS = Object.freeze({
    marker: '__KRUSCH_LOAD__',
    ioSatFull60: 50,
    memWarnPct: 85,
    diskWarnPct: 90,
    loadWarnPerCore: 1.5
});

/**
 * Safely POSIX single-quote a shell argument (`'...'` with internal `'` escaped as `'\''`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function shellQuoteSingle(value) {
    const str = value === null || value === undefined ? '' : String(value);
    return `'${str.replaceAll("'", "'\\''")}'`;
}

/**
 * Wrap a POSIX shell command to piggyback Linux PSI IO pressure (`full avg60`), `loadavg`,
 * cgroup v2/v1-aware memory (`current - inactive_file` vs `max`, `/proc/meminfo` fallback),
 * workdir disk usage (`df -Pk .`), and monotonic `/proc/uptime` timing while preserving the
 * wrapped command's exact exit code.
 *
 * @param {string} command - Shell command to wrap
 * @param {{ marker?: string }} [options={}]
 * @returns {string}
 */
export function wrapCommandWithLoadProbe(command, options = {}) {
    if (typeof command !== 'string' || command.length === 0) {
        throw new TypeError('wrapCommandWithLoadProbe requires a non-empty command string.');
    }
    const marker =
        typeof options?.marker === 'string' && /^[A-Za-z0-9_:-]{4,64}$/.test(options.marker)
            ? options.marker
            : SANDBOX_LOAD_DEFAULTS.marker;

    const uptime = (varName) => `{ read ${varName} __k_idle < /proc/uptime; } 2>/dev/null || ${varName}=-`;
    const probe = [
        `io=$(awk '/^full/{split($3,a,"=");print a[2];exit}' /proc/pressure/io 2>/dev/null)`,
        `ld=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)`,
        `lim=$(cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null | head -n1)`,
        `cur=$(cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null | head -n1)`,
        `ina=$(awk '/^(total_)?inactive_file /{print $2;exit}' /sys/fs/cgroup/memory.stat /sys/fs/cgroup/memory/memory.stat 2>/dev/null)`,
        `mem=$(awk -v l="$lim" -v c="$cur" -v i="\${ina:-0}" '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{if(!t)exit;u=(t-a)*1024;t*=1024;if(l~/^[0-9]+$/&&l<t&&c~/^[0-9]+$/){t=l;u=c-i;if(u<0)u=0}print int(u/1048576), int(t/1048576)}' /proc/meminfo 2>/dev/null)`,
        `dsk=$(df -Pk . 2>/dev/null | awk 'NR==2{print $3, $2}')`,
        `printf '\\n${marker} %s %s %s %s %s %s\\n' "\${io:--}" "\${ld:--}" "\${mem:-- -}" "\${dsk:-- -}" "\${__k_t0:--}" "\${__k_t1:--}"`
    ].join('\n');

    return `${uptime('__k_t0')}\n(eval ${shellQuoteSingle(command)})\n__k_rc=$?\n${uptime('__k_t1')}\n(set +eu\n${probe}\n) 2>/dev/null\n(exit $__k_rc)`;
}

const STRICT_PROBE_NUM_RE = /^\d+(?:\.\d+)?$/;

function parseProbeFloat(raw) {
    if (raw === undefined || raw === null || raw === '-') return null;
    const str = String(raw);
    if (!STRICT_PROBE_NUM_RE.test(str)) return null;
    const value = Number(str);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Strip the piggybacked load-probe trailer from `stdout` and return the clean stdout,
 * parsed provider-independent `sample`, and monotonic `commandMs`.
 * Only strips a marker line at the tail of stdout with 8 valid tokens so spoofed mid-stdout
 * lines are never silently removed.
 *
 * @param {string} stdout
 * @param {{ nowMs?: number, marker?: string }} [options={}]
 * @returns {{ stdout: string, sample?: object, commandMs?: number }}
 */
export function extractLoadSample(stdout, options = {}) {
    const raw = stdout === null || stdout === undefined ? '' : String(stdout);
    const marker =
        typeof options?.marker === 'string' && /^[A-Za-z0-9_:-]{4,64}$/.test(options.marker)
            ? options.marker
            : SANDBOX_LOAD_DEFAULTS.marker;
    const nowMs = Number.isFinite(options?.nowMs) ? Number(options.nowMs) : Date.now();

    let at = raw.lastIndexOf(`\n${marker} `);
    let prefixLen = marker.length + 2;
    if (at < 0) {
        if (raw.startsWith(`${marker} `)) {
            at = 0;
            prefixLen = marker.length + 1;
        } else {
            return { stdout: raw };
        }
    }

    const end = raw.indexOf('\n', at + 1);
    const trailing = end < 0 ? '' : raw.slice(end + 1);
    if (trailing.trim().length > 0) {
        return { stdout: raw };
    }

    const line = raw.slice(at + prefixLen, end < 0 ? undefined : end).trim();
    const fields = line.split(/\s+/);
    if (fields.length !== 8 || !fields.every((f) => f === '-' || STRICT_PROBE_NUM_RE.test(f))) {
        return { stdout: raw };
    }

    const rest = raw.slice(0, at) + trailing;
    const [io, load1, memUsed, memTotal, diskUsedKb, diskTotalKb, startedAt, endedAt] = fields.map(parseProbeFloat);
    const timed =
        startedAt !== null && endedAt !== null && endedAt >= startedAt
            ? { commandMs: Math.round((endedAt - startedAt) * 1000) }
            : {};

    if (load1 === null || memUsed === null || !memTotal || diskUsedKb === null || !diskTotalKb) {
        return { stdout: rest, ...timed };
    }

    const round1 = (val) => Math.round(val * 10) / 10;
    const diskUsedGb = round1(diskUsedKb / 1_048_576);
    const diskTotalGb = round1(diskTotalKb / 1_048_576);
    const memUsedPct = round1((memUsed / memTotal) * 100);
    const diskUsedPct = round1((diskUsedKb / diskTotalKb) * 100);

    return {
        stdout: rest,
        ...timed,
        sample: {
            sampledAt: nowMs,
            ioFull60: io,
            load1,
            memUsedMb: memUsed,
            memTotalMb: memTotal,
            memUsedPct,
            diskUsedGb,
            diskTotalGb,
            diskUsedPct
        }
    };
}

/**
 * Format a concise one-line sandbox strain alert ONLY when a load sample crosses
 * strain thresholds (or `shared: true`). Returns `null` when healthy so prompt context
 * stays completely silent and KV-cache-clean.
 *
 * @param {object|null|undefined} sample - Sample returned by `extractLoadSample`
 * @param {object} [options={}]
 * @returns {string|null}
 */
export function formatSandboxLoadAlert(sample, options = {}) {
    if (!sample || typeof sample !== 'object') return null;

    const ioThresh = Number.isFinite(options?.ioSatFull60) ? options.ioSatFull60 : SANDBOX_LOAD_DEFAULTS.ioSatFull60;
    const memThresh = Number.isFinite(options?.memWarnPct) ? options.memWarnPct : SANDBOX_LOAD_DEFAULTS.memWarnPct;
    const diskThresh = Number.isFinite(options?.diskWarnPct) ? options.diskWarnPct : SANDBOX_LOAD_DEFAULTS.diskWarnPct;
    const loadPerCore = Number.isFinite(options?.loadWarnPerCore)
        ? options.loadWarnPerCore
        : SANDBOX_LOAD_DEFAULTS.loadWarnPerCore;
    const cpuCores = Number.isFinite(options?.cpuCores) && options.cpuCores >= 1 ? options.cpuCores : 1;
    const label = typeof options?.label === 'string' && options.label.trim() ? options.label.trim() : 'sandbox';

    const memPct =
        Number.isFinite(sample.memUsedPct)
            ? sample.memUsedPct
            : sample.memTotalMb > 0
                ? Math.round((sample.memUsedMb / sample.memTotalMb) * 1000) / 10
                : 0;
    const diskPct =
        Number.isFinite(sample.diskUsedPct)
            ? sample.diskUsedPct
            : sample.diskTotalGb > 0
                ? Math.round((sample.diskUsedGb / sample.diskTotalGb) * 1000) / 10
                : 0;

    const reasons = [];
    if (sample.ioFull60 !== null && sample.ioFull60 !== undefined && sample.ioFull60 >= ioThresh) {
        reasons.push(`io_psi60=${sample.ioFull60}%`);
    }
    if (memPct >= memThresh) {
        reasons.push(`mem=${sample.memUsedMb}/${sample.memTotalMb}MB (${memPct}%)`);
    }
    if (diskPct >= diskThresh) {
        reasons.push(`disk=${sample.diskUsedGb}/${sample.diskTotalGb}GB (${diskPct}%)`);
    }
    if (Number.isFinite(sample.load1) && sample.load1 >= cpuCores * loadPerCore) {
        reasons.push(`load1=${sample.load1}`);
    }

    if (reasons.length === 0 && options?.shared !== true) {
        return null;
    }

    const status = reasons.length > 0 ? `STRAINED (${reasons.join(', ')})` : 'SHARED';
    const ioPart =
        sample.ioFull60 !== null && sample.ioFull60 !== undefined ? ` io60=${sample.ioFull60}%` : '';
    return `[${label} ${status}] load1=${sample.load1} mem=${sample.memUsedMb}/${sample.memTotalMb}MB (${memPct}%) disk=${sample.diskUsedGb}/${sample.diskTotalGb}GB (${diskPct}%)${ioPart}`;
}

// ---------------------------------------------------------------------------
// Pattern 3: Static Agent Script Pre-Flight Linter with Closest-Name Hints
// Harvested from permitzip/mutinybim (Apache-2.0) `packages/bim-script/src/lint.ts`
// ---------------------------------------------------------------------------

const SCRIPT_REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
    'await', 'yield', 'else', 'do', 'new', 'instanceof',
]);

function compareCodeUnits(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function toStatelessRegExp(re) {
    return new RegExp(re.source, re.flags.replace(/[gy]/g, ''));
}

function toGlobalRegExp(re) {
    const flags = re.flags.replace(/y/g, '');
    return new RegExp(re.source, flags.includes('g') ? flags : `${flags}g`);
}

function computeBoundedEditDistance(a, b, maxDist = 3) {
    const m = a.length;
    const n = b.length;
    if (Math.abs(m - n) > maxDist) return maxDist + 1;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = new Array(n + 1);
    let curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        let rowMin = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= n; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            if (curr[j] < rowMin) rowMin = curr[j];
        }
        if (rowMin > maxDist) return maxDist + 1;
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }
    return prev[n];
}

/**
 * Suggest up to `limit` real candidate names closest to a mistyped identifier
 * (substring containment first, then shared prefix, then bounded Levenshtein distance).
 * Uses deterministic code-unit sorting for 1:1 JS <-> Python parity.
 *
 * @param {string} want
 * @param {Iterable<string>} candidates
 * @param {{ limit?: number }} [options={}]
 * @returns {string[]}
 */
export function suggestClosestNames(want, candidates, options = {}) {
    const limit = Number.isInteger(options?.limit) && options.limit > 0 ? options.limit : 4;
    const cleanWant = typeof want === 'string' ? want.trim().slice(0, 64) : '';
    const unique = [];
    const seen = new Set();
    if (candidates && typeof candidates[Symbol.iterator] === 'function') {
        for (const item of candidates) {
            if (typeof item === 'string' && item.trim() && !seen.has(item)) {
                seen.add(item);
                unique.push(item);
            }
        }
    }
    if (!cleanWant) return unique.slice(0, limit);

    const w = cleanWant.toLowerCase();
    const within = unique
        .filter((h) => {
            const hl = h.toLowerCase();
            return hl.includes(w) || w.includes(hl);
        })
        .sort((a, b) => Math.abs(a.length - cleanWant.length) - Math.abs(b.length - cleanWant.length) || compareCodeUnits(a, b));
    const withinSet = new Set(within);

    const prefixLen = Math.min(4, w.length);
    const sameStart = unique
        .filter((h) => !withinSet.has(h) && w.length >= 2 && h.toLowerCase().slice(0, prefixLen) === w.slice(0, prefixLen))
        .sort(compareCodeUnits);
    const taken = new Set([...within, ...sameStart]);

    const fuzzy = unique
        .filter((h) => !taken.has(h))
        .map((h) => {
            const hl = h.toLowerCase();
            const cap = Math.min(16, Math.max(2, Math.floor(Math.max(w.length, hl.length) * 0.4)));
            return { name: h, dist: computeBoundedEditDistance(w, hl, cap), cap };
        })
        .filter((entry) => entry.dist <= entry.cap)
        .sort((a, b) => a.dist - b.dist || compareCodeUnits(a.name, b.name))
        .map((entry) => entry.name);

    return [...within, ...sameStart, ...fuzzy].slice(0, limit);
}

/**
 * 1:1 offset-preserving JS/TS lexer that blanks comments, string interiors,
 * static template literal chunks, and regex literal interiors to spaces while
 * keeping template `${...}` expressions unmasked so embedded code cannot bypass
 * static security or kit checks.
 */
function maskCommentsAndStringsPreserveLines(source) {
    const n = source.length;
    const out = new Array(n);
    let i = 0;
    let prevToken = 'expr';
    const templateBraceDepths = [];

    while (i < n) {
        const ch = source[i];
        const next = source[i + 1];

        if (ch === '/' && next === '/') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < n && source[i] !== '\n') {
                out[i] = ' ';
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < n) {
                if (source[i] === '*' && source[i + 1] === '/') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    i += 2;
                    break;
                }
                out[i] = source[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }

        if (ch === '"' || ch === "'") {
            out[i] = ch;
            i += 1;
            while (i < n) {
                if (source[i] === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (source[i] === ch) {
                    out[i] = ch;
                    i += 1;
                    break;
                }
                if (source[i] === '\n') {
                    out[i] = '\n';
                    i += 1;
                    break;
                }
                out[i] = ' ';
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        if (ch === '`') {
            out[i] = '`';
            i += 1;
            while (i < n) {
                if (source[i] === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (source[i] === '`') {
                    out[i] = '`';
                    i += 1;
                    prevToken = 'value';
                    break;
                }
                if (source[i] === '$' && source[i + 1] === '{') {
                    out[i] = '$';
                    out[i + 1] = '{';
                    i += 2;
                    templateBraceDepths.push(0);
                    prevToken = 'expr';
                    break;
                }
                out[i] = source[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }

        if (ch === '}' && templateBraceDepths.length > 0) {
            const top = templateBraceDepths[templateBraceDepths.length - 1];
            if (top === 0) {
                templateBraceDepths.pop();
                out[i] = '}';
                i += 1;
                while (i < n) {
                    if (source[i] === '\\' && i + 1 < n) {
                        out[i] = ' ';
                        out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                        i += 2;
                        continue;
                    }
                    if (source[i] === '`') {
                        out[i] = '`';
                        i += 1;
                        prevToken = 'value';
                        break;
                    }
                    if (source[i] === '$' && source[i + 1] === '{') {
                        out[i] = '$';
                        out[i + 1] = '{';
                        i += 2;
                        templateBraceDepths.push(0);
                        prevToken = 'expr';
                        break;
                    }
                    out[i] = source[i] === '\n' ? '\n' : ' ';
                    i += 1;
                }
                continue;
            }
            templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
            out[i] = '}';
            i += 1;
            prevToken = 'expr';
            continue;
        }

        if (ch === '{' && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1] += 1;
            out[i] = '{';
            i += 1;
            prevToken = 'expr';
            continue;
        }

        if (ch === '/' && prevToken === 'expr') {
            out[i] = '/';
            i += 1;
            let inCharClass = false;
            while (i < n) {
                const rc = source[i];
                if (rc === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (rc === '\n') {
                    out[i] = '\n';
                    i += 1;
                    break;
                }
                if (rc === '[') {
                    inCharClass = true;
                    out[i] = ' ';
                    i += 1;
                    continue;
                }
                if (rc === ']' && inCharClass) {
                    inCharClass = false;
                    out[i] = ' ';
                    i += 1;
                    continue;
                }
                if (rc === '/' && !inCharClass) {
                    out[i] = '/';
                    i += 1;
                    while (i < n && /[a-z]/i.test(source[i])) {
                        out[i] = source[i];
                        i += 1;
                    }
                    break;
                }
                out[i] = ' ';
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            while (i < n && /[\w$]/.test(source[i])) {
                out[i] = source[i];
                i += 1;
            }
            const word = source.slice(start, i);
            prevToken = SCRIPT_REGEX_PREFIX_KEYWORDS.has(word) ? 'expr' : 'value';
            continue;
        }

        if (/[0-9]/.test(ch)) {
            while (i < n && /[0-9a-fA-FxXoObBn._]/.test(source[i])) {
                out[i] = source[i];
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            out[i] = ch;
            i += 1;
            continue;
        }

        out[i] = ch;
        i += 1;
        prevToken = ch === ')' || ch === ']' ? 'value' : 'expr';
    }
    return out.join('');
}

function buildScriptNewlineOffsets(source) {
    const offsets = [0];
    for (let i = 0; i < source.length; i++) {
        if (source.charCodeAt(i) === 10) offsets.push(i + 1);
    }
    return offsets;
}

function offsetToLine(newlineOffsets, offset) {
    if (offset <= 0 || newlineOffsets.length <= 1) return 1;
    let lo = 0;
    let hi = newlineOffsets.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (newlineOffsets[mid] <= offset) lo = mid + 1;
        else hi = mid - 1;
    }
    return Math.max(1, lo);
}

function escapeScriptRegExpLiteral(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const JS_ARRAY_PROTO_METHODS = new Set([
    'at', 'concat', 'copyWithin', 'entries', 'every', 'fill', 'filter', 'find',
    'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'forEach',
    'includes', 'indexOf', 'join', 'keys', 'lastIndexOf', 'length', 'map',
    'pop', 'push', 'reduce', 'reduceRight', 'reverse', 'shift', 'slice',
    'some', 'sort', 'splice', 'toLocaleString', 'toReversed', 'toSorted',
    'toSpliced', 'toString', 'unshift', 'values', 'with',
]);

function scriptDeclaresOwnBinding(maskedCode, name) {
    const escaped = escapeScriptRegExpLiteral(name);
    const patterns = [
        new RegExp(`\\b(?:const|let|var|function|class)\\s+${escaped}\\b`),
        new RegExp(`\\b(?:const|let|var)\\s+[^;\\n]*,\\s*${escaped}\\b`),
        new RegExp(`\\b(?:const|let|var)\\s*[\\[{][^;\\n]*\\b${escaped}\\b`),
        new RegExp(`\\bcatch\\s*\\(\\s*${escaped}\\b`),
        new RegExp(`\\b${escaped}\\s*=>`),
        new RegExp(`(?:\\bfunction\\s*[A-Za-z_$]*\\s*|\\basync\\s+)?\\([^)\\n]*\\b${escaped}\\b[^)\\n]*\\)\\s*(?:=>|\\{)`),
    ];
    return patterns.some((re) => re.test(maskedCode));
}

const DEFAULT_SCRIPT_FORBIDDEN_PATTERNS = Object.freeze([
    Object.freeze({ id: 'eval', pattern: /(?<![.\w$])eval\b/g, message: 'Dynamic eval() is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'function-ctor', pattern: /(?<![.\w$])Function\b/g, message: 'Function() constructor is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'constructor-escape', pattern: /(?:\.constructor\b|\bconstructor\s*[:=}\]])/g, message: '.constructor reflection is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'reflect-construct', pattern: /\bReflect\.construct\b/g, message: 'Reflect.construct() is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'global-escape', pattern: /(?<![.\w$])(?:globalThis|window|global|self)\b/g, message: 'Global object access (globalThis/window/global/self) is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'process-global', pattern: /(?<![.\w$])process\b/g, message: 'Direct process access is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'network-fetch', pattern: /(?<![.\w$])(?:fetch|XMLHttpRequest|WebSocket)\b/g, message: 'Network I/O is forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'timers', pattern: /(?<![.\w$])(?:setTimeout|setInterval|setImmediate)\b/g, message: 'Timers are forbidden in deterministic scripts.' }),
    Object.freeze({ id: 'nondeterministic-random', pattern: /\bMath\.random\b/g, message: 'Math.random() is non-deterministic; use a seeded RNG from the script context.' }),
    Object.freeze({ id: 'nondeterministic-clock', pattern: /\bDate\.now\b|\bnew\s+Date\b|\bperformance\.now\b/g, message: 'Wall-clock Date/performance.now access is non-deterministic in scripts.' }),
]);

const FORBIDDEN_BRACKET_KEYS = new Set([
    'constructor',
    '__proto__',
    'prototype',
    'eval',
    'Function',
    'process',
    'globalThis',
]);

/**
 * Static pre-flight linter for agent-authored scripts. Executes ZERO code.
 * Catches disallowed primitives/imports (including multiline, compact, dynamic
 * `import()`, `require()`, and template `${...}` expressions), structural shape
 * defects, mistyped kit namespace calls (respecting local declarations & aliases),
 * unknown command types with closest-name suggestions, and undeclared read
 * dependencies before spending an execution/preview round-trip.
 *
 * @param {string} source
 * @param {object} [options={}]
 * @returns {{ ok: boolean, errors: Array, warnings: Array, findings: Array, summary: string }}
 */
export function lintAgentScriptPreflight(source, options = {}) {
    const raw = typeof source === 'string' ? source : '';
    const findings = [];

    if (!raw.trim()) {
        findings.push({
            line: 1,
            rule: 'shape',
            severity: 'error',
            message: 'Script source is empty.',
        });
        return {
            ok: false,
            errors: findings,
            warnings: [],
            findings,
            summary: 'Preflight failed: 1 error(s), 0 warning(s).',
        };
    }

    const codeOnly = maskCommentsAndStringsPreserveLines(raw);
    const newlineOffsets = buildScriptNewlineOffsets(raw);
    const maskedLines = codeOnly.split('\n');

    const readRawString = (quotedStart, quotedLen) =>
        quotedLen >= 2 ? raw.slice(quotedStart + 1, quotedStart + quotedLen - 1) : '';

    // Bounded ESM import/export regex (supports multiline `import {\n x\n} from "..."` and compact `import{x}from"..."`)
    const esmClause =
        '(?:type\\s+)?(?:\\*(?:\\s+as\\s+[A-Za-z_$][\\w$]*)?|[A-Za-z_$][\\w$]*(?:\\s*,\\s*(?:\\{[^};]{0,4000}\\}|\\*\\s+as\\s+[A-Za-z_$][\\w$]*))?|\\{[^};]{0,4000}\\})';
    const esmImportExportRe = new RegExp(
        `(?:^|[;\\n}])\\s*(?:import|export)\\s*(?:${esmClause}\\s*from\\s*)?(["'][^"'\\n]*["'])`,
        'g'
    );

    // 1. Source safety & allowed imports
    if (Array.isArray(options?.allowedImports)) {
        const allowMatchers = options.allowedImports.map((entry) => {
            if (entry instanceof RegExp) {
                const stateless = toStatelessRegExp(entry);
                return (spec) => stateless.test(spec);
            }
            const exact = String(entry);
            return (spec) => spec === exact;
        });
        const allowedDesc =
            options.allowedImports
                .map((e) => (e instanceof RegExp ? e.source : String(e)))
                .join(', ') || '(none)';

        const checkSpec = (spec, offset) => {
            if (!allowMatchers.some((fn) => fn(spec))) {
                const line = offsetToLine(newlineOffsets, offset);
                findings.push({
                    line,
                    rule: 'source',
                    severity: 'error',
                    message: `Line ${line} imports disallowed module "${spec}". Allowed: ${allowedDesc}.`,
                });
            }
        };

        for (const m of codeOnly.matchAll(esmImportExportRe)) {
            const quoted = m[1];
            const lead = m[0].length - m[0].replace(/^[\s;}]+/, '').length;
            const qOff = (m.index ?? 0) + m[0].lastIndexOf(quoted);
            checkSpec(readRawString(qOff, quoted.length), (m.index ?? 0) + lead);
        }
        // Check ALL dynamic import(...) and require(...) calls — including 2nd options arg and non-literal/computed specifiers
        for (const m of codeOnly.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
            const inner = (m[1] ?? '').trim();
            const litMatch = /^(["'][^"'\n]*["'])\s*(?:,[\s\S]*)?$/.exec(inner);
            if (litMatch) {
                const qOff = (m.index ?? 0) + m[0].indexOf(litMatch[1]);
                checkSpec(readRawString(qOff, litMatch[1].length), m.index ?? 0);
            } else {
                const line = offsetToLine(newlineOffsets, m.index ?? 0);
                findings.push({
                    line,
                    rule: 'source',
                    severity: 'error',
                    message: `Line ${line} uses dynamic import() with a non-literal specifier, which is forbidden when allowedImports is enforced.`,
                });
            }
        }
        for (const m of codeOnly.matchAll(/(?<![.\w$])require\s*\(\s*([^)]*)\)/g)) {
            const inner = (m[1] ?? '').trim();
            const litMatch = /^(["'][^"'\n]*["'])$/.exec(inner);
            if (litMatch) {
                const qOff = (m.index ?? 0) + m[0].indexOf(litMatch[1]);
                checkSpec(readRawString(qOff, litMatch[1].length), m.index ?? 0);
            } else {
                const line = offsetToLine(newlineOffsets, m.index ?? 0);
                findings.push({
                    line,
                    rule: 'source',
                    severity: 'error',
                    message: `Line ${line} uses require() with a non-literal specifier, which is forbidden when allowedImports is enforced.`,
                });
            }
        }
    }

    const checkDefaults = options?.checkDefaultForbidden !== false;
    const forbiddenList = [
        ...(checkDefaults ? DEFAULT_SCRIPT_FORBIDDEN_PATTERNS : []),
        ...(Array.isArray(options?.forbiddenPatterns) ? options.forbiddenPatterns : []),
    ];
    for (const rule of forbiddenList) {
        if (!rule || !(rule.pattern instanceof RegExp)) continue;
        const re = toGlobalRegExp(rule.pattern);
        for (const m of codeOnly.matchAll(re)) {
            const line = offsetToLine(newlineOffsets, m.index ?? 0);
            findings.push({
                line,
                rule: 'source',
                severity: rule.severity === 'warning' ? 'warning' : 'error',
                message: `Line ${line}: ${rule.message || `Forbidden pattern "${rule.id || rule.pattern.source}" detected.`}`,
            });
        }
    }
    if (checkDefaults) {
        // Close bracket-notation reflection bypasses like `(() => {})['constructor'](...)`
        for (const m of codeOnly.matchAll(/\[\s*(["'][^"'\n]*["'])\s*\]/g)) {
            const quoted = m[1];
            const qOff = (m.index ?? 0) + m[0].indexOf(quoted);
            const propKey = readRawString(qOff, quoted.length);
            if (FORBIDDEN_BRACKET_KEYS.has(propKey)) {
                const line = offsetToLine(newlineOffsets, m.index ?? 0);
                findings.push({
                    line,
                    rule: 'source',
                    severity: 'error',
                    message: `Line ${line}: Bracket property access ['${propKey}'] is forbidden in deterministic scripts.`,
                });
            }
        }
    }

    // 2. Shape checks (run against masked codeOnly so comments/strings never satisfy or spoof shape)
    if (options?.requiredExportPattern instanceof RegExp) {
        const statelessExportRe = toStatelessRegExp(options.requiredExportPattern);
        const exportIdx = maskedLines.findIndex((l) => /^\s*export\s+default\b/.test(l));
        if (exportIdx < 0) {
            findings.push({
                line: 1,
                rule: 'shape',
                severity: 'error',
                message: options.requiredExportMessage || 'Script is missing a default export.',
            });
        } else if (!statelessExportRe.test(maskedLines[exportIdx] ?? '') && !statelessExportRe.test(codeOnly)) {
            findings.push({
                line: exportIdx + 1,
                rule: 'shape',
                severity: 'error',
                message: options.requiredExportMessage || `Line ${exportIdx + 1}: default export does not match expected shape.`,
            });
        }
    }

    if (typeof options?.requiredImportFrom === 'string' && typeof options?.requiredImportSymbol === 'string') {
        const sym = escapeScriptRegExpLiteral(options.requiredImportSymbol);
        const symRe = new RegExp(`\\b${sym}\\b`);
        let foundReqImport = false;
        const namedImportRe = /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^};]{0,4000})\}\s*from\s*(["'][^"'\n]*["'])/g;
        for (const m of codeOnly.matchAll(namedImportRe)) {
            const quoted = m[2];
            const qOff = (m.index ?? 0) + m[0].lastIndexOf(quoted);
            if (readRawString(qOff, quoted.length) === options.requiredImportFrom && symRe.test(m[1])) {
                foundReqImport = true;
                break;
            }
        }
        if (!foundReqImport) {
            findings.push({
                line: 1,
                rule: 'shape',
                severity: 'error',
                message: `Script does not import ${options.requiredImportSymbol} from "${options.requiredImportFrom}".`,
            });
        }
    }

    if (Array.isArray(options?.allowedKinds) && options.allowedKinds.length > 0) {
        const exportDefaultMatch = /\bexport\s+default\b/.exec(codeOnly);
        const searchStart = exportDefaultMatch ? exportDefaultMatch.index : 0;
        const kindMatch = /\bkind\s*:\s*(["'][^"'\n]*["'])/.exec(codeOnly.slice(searchStart));
        if (!kindMatch) {
            findings.push({
                line: 1,
                rule: 'shape',
                severity: 'error',
                message: `Script does not declare kind: "${options.allowedKinds.join('" | "')}".`,
            });
        } else {
            const absIdx = searchStart + kindMatch.index;
            const qOff = absIdx + kindMatch[0].lastIndexOf(kindMatch[1]);
            const declaredKind = readRawString(qOff, kindMatch[1].length);
            if (!options.allowedKinds.includes(declaredKind)) {
                const line = offsetToLine(newlineOffsets, absIdx);
                const near = suggestClosestNames(declaredKind, options.allowedKinds);
                findings.push({
                    line,
                    rule: 'shape',
                    severity: 'error',
                    message: `Line ${line} declares unknown kind "${declaredKind}".${near.length ? ` Near: ${near.join(', ')}.` : ''} Allowed: ${options.allowedKinds.join(', ')}.`,
                });
            }
        }
    }

    // 3. Kit namespace member checks with closest-name hints, alias support & local-shadow awareness
    const kitNamespaces = options?.kitNamespaces && typeof options.kitNamespaces === 'object' ? options.kitNamespaces : null;
    if (kitNamespaces) {
        // Maps local identifier -> canonical kit namespace name
        const localToCanonicalNs = new Map();
        const canonicalNsNames = Object.keys(kitNamespaces).filter(Boolean);

        // Strip all ESM import statements (including multiline) from bodyForShadow so imports never count as local shadows
        const bodyForShadow = codeOnly.replace(
            new RegExp(`(?:^|[;\\n}])\\s*import\\s*(?:${esmClause}\\s*from\\s*)?["'][^"'\\n]*["']\\s*;?`, 'g'),
            (seg) => seg.replace(/[^\n]/g, ' ')
        );

        if (typeof options?.kitModule === 'string' && options.kitModule.trim() && options?.requireKitImport !== false) {
            const targetMod = options.kitModule.trim();
            const namedImportRe = /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^};]{0,4000})\}\s*from\s*(["'][^"'\n]*["'])/g;
            for (const m of codeOnly.matchAll(namedImportRe)) {
                const quoted = m[2];
                const qOff = (m.index ?? 0) + m[0].lastIndexOf(quoted);
                if (readRawString(qOff, quoted.length) !== targetMod) continue;
                for (const part of m[1].split(',')) {
                    const clean = part.trim().replace(/^type\s+/, '');
                    if (!clean) continue;
                    const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clean);
                    if (asMatch) {
                        if (Object.hasOwn(kitNamespaces, asMatch[1])) {
                            localToCanonicalNs.set(asMatch[2], asMatch[1]);
                        }
                    } else if (Object.hasOwn(kitNamespaces, clean)) {
                        localToCanonicalNs.set(clean, clean);
                    }
                }
            }
        } else {
            for (const ns of canonicalNsNames) {
                localToCanonicalNs.set(ns, ns);
            }
        }

        const localNames = [...localToCanonicalNs.keys()];
        if (localNames.length > 0) {
            const nsAlternation = localNames.map(escapeScriptRegExpLiteral).join('|');
            const callRe = new RegExp(`(?<![.\\w$"'` + '`' + `])(${nsAlternation})\\.([A-Za-z_$][\\w$]*)`, 'g');
            const seenKit = new Set();
            const skipArrayProto = options?.skipArrayPrototype !== false;

            for (const m of codeOnly.matchAll(callRe)) {
                const localNs = m[1];
                const canonicalNs = localToCanonicalNs.get(localNs);
                const member = m[2];
                const rawSpec = kitNamespaces[canonicalNs];
                const members = Array.isArray(rawSpec)
                    ? rawSpec
                    : rawSpec && typeof rawSpec === 'object'
                        ? Object.keys(rawSpec)
                        : [];
                if (members.includes(member)) continue;
                if (skipArrayProto && JS_ARRAY_PROTO_METHODS.has(member)) continue;
                if (scriptDeclaresOwnBinding(bodyForShadow, localNs)) continue;
                const dedupKey = `${localNs}.${member}`;
                if (seenKit.has(dedupKey)) continue;
                seenKit.add(dedupKey);

                const line = offsetToLine(newlineOffsets, m.index ?? 0);
                const near = suggestClosestNames(member, members);
                const refHint = options?.referenceHint ? ` ${options.referenceHint}` : '';
                findings.push({
                    line,
                    rule: 'kit',
                    severity: 'warning',
                    namespace: canonicalNs,
                    member,
                    suggestions: near.map((n) => `${canonicalNs}.${n}`),
                    message: `Line ${line} calls ${localNs}.${member}, which does not exist on ${canonicalNs}.${near.length > 0 ? ` Near: ${near.map((n) => `${canonicalNs}.${n}`).join(', ')}.` : ''}${refHint}`,
                });
            }
        }
    }

    // 4. Command name checks (match structure in codeOnly, slice command literal from raw)
    if (Array.isArray(options?.validCommands) && options.validCommands.length > 0) {
        const validSet = new Set(options.validCommands);
        const cmdRe =
            options?.commandCallPattern instanceof RegExp
                ? toGlobalRegExp(options.commandCallPattern)
                : /\b(?:ctx\.edit|emit)\(\s*\{\s*type\s*:\s*(["'][^"'\n]*["'])/g;
        const usesDefaultPattern = !(options?.commandCallPattern instanceof RegExp);
        const seenCmd = new Set();

        for (const m of codeOnly.matchAll(cmdRe)) {
            let cmdType = m[1] ?? '';
            if (usesDefaultPattern || (cmdType.length >= 2 && (cmdType[0] === '"' || cmdType[0] === "'"))) {
                const qOff = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
                cmdType = readRawString(qOff, m[1].length);
            }
            if (!cmdType || validSet.has(cmdType) || seenCmd.has(cmdType)) continue;
            seenCmd.add(cmdType);
            const line = offsetToLine(newlineOffsets, m.index ?? 0);
            const near = suggestClosestNames(cmdType, options.validCommands);
            findings.push({
                line,
                rule: 'command',
                severity: 'warning',
                command: cmdType,
                suggestions: near,
                message: `Line ${line} emits unknown command "${cmdType}".${near.length > 0 ? ` Near: ${near.join(', ')}.` : ''}`,
            });
        }
    }

    // 5. Declared read-slice requirements (stateless regexes against masked codeOnly)
    if (Array.isArray(options?.readRequirements) && options.readRequirements.length > 0) {
        const reads = options?.reads && typeof options.reads === 'object' ? options.reads : {};
        for (const req of options.readRequirements) {
            if (!req || !(req.callPattern instanceof RegExp)) continue;
            const callMatch = toStatelessRegExp(req.callPattern).exec(codeOnly);
            if (!callMatch) continue;
            const satisfied =
                typeof req.requiresRead === 'function' ? Boolean(req.requiresRead(reads)) : false;
            const drawnLocally =
                req.unlessPattern instanceof RegExp ? toStatelessRegExp(req.unlessPattern).test(codeOnly) : false;
            if (!satisfied && !drawnLocally) {
                const line = offsetToLine(newlineOffsets, callMatch.index);
                findings.push({
                    line,
                    rule: 'reads',
                    severity: 'warning',
                    requirementId: req.id || null,
                    message:
                        typeof req.message === 'function'
                            ? req.message(line)
                            : req.message || `Line ${line} requires undeclared read slice data.`,
                });
            }
        }
    }

    findings.sort((a, b) => a.line - b.line || compareCodeUnits(a.rule, b.rule) || compareCodeUnits(a.message, b.message));
    const errors = findings.filter((f) => f.severity === 'error');
    const warnings = findings.filter((f) => f.severity !== 'error');
    return {
        ok: errors.length === 0,
        errors,
        warnings,
        findings,
        summary: `Preflight ${errors.length === 0 ? 'passed' : 'failed'}: ${errors.length} error(s), ${warnings.length} warning(s).`,
    };
}

// ---------------------------------------------------------------------------
// Pattern 4: Noisy-Run-Aware Median-of-N Perf Budget Gate
// Harvested from permitzip/mutinybim (Apache-2.0) `scripts/perf/mutinybim/lib.ts`
// ---------------------------------------------------------------------------

export const PERF_TIMING_UNITS = Object.freeze(['ms', 'us', 'ns', 'frameMs']);
export const PERF_STRUCTURAL_UNITS = Object.freeze(['MB', 'KB', 'count', 'ratio']);

export const PERF_BUDGET_DEFAULTS = Object.freeze({
    noisyLoadRatio: 0.75,
    noisyMinFreeMemGB: 4.0,
    tolerances: Object.freeze({
        ms: Object.freeze({ rel: Object.freeze({ p50: 0.25, p95: 0.5 }), absFloor: 5 }),
        frameMs: Object.freeze({ rel: Object.freeze({ p50: 0.15, p95: 0.3 }), absFloor: 1.5 }),
        us: Object.freeze({ rel: Object.freeze({ p50: 0.25, p95: 0.5 }), absFloor: 1 }),
        ns: Object.freeze({ rel: Object.freeze({ p50: 0.25, p95: 0.5 }), absFloor: 200 }),
        MB: Object.freeze({ rel: Object.freeze({ p50: 0.1, p95: 0.15 }), absFloor: 32 }),
        KB: Object.freeze({ rel: Object.freeze({ p50: 0.1, p95: 0.15 }), absFloor: 4 }),
        count: Object.freeze({ rel: Object.freeze({ p50: 0, p95: 0 }), absFloor: 0 }),
        ratio: Object.freeze({ rel: Object.freeze({ p50: 0.05, p95: 0.1 }), absFloor: 0.02 }),
    }),
});

/**
 * Deterministic decimal half-up rounding safe for scientific-notation floats
 * (`< 1e-6` or `>= 1e21`) and avoiding `-0`. Matches Python `Decimal(..., ROUND_HALF_UP)`.
 */
function roundDigits(n, digits = 2) {
    if (!Number.isFinite(n)) return n;
    if (n === 0) return 0;
    const sign = n < 0 ? -1 : 1;
    const [mantissa, expStr] = Math.abs(n).toExponential().split('e');
    const shifted = Number(`${mantissa}e${Number(expStr) + digits}`);
    if (!Number.isFinite(shifted)) return n;
    const rounded = Math.floor(shifted + 0.5);
    if (rounded === 0) return 0;
    const [rMant, rExp] = rounded.toExponential().split('e');
    const result = sign * Number(`${rMant}e${Number(rExp) - digits}`);
    return result === 0 ? 0 : result;
}

function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Deterministic nearest-rank percentile over finite numeric samples.
 *
 * @param {readonly number[]} values
 * @param {number} p - Percentile in `[0, 1]`
 * @returns {number | null}
 */
export function computeNearestRankPercentile(values, p) {
    if (!Array.isArray(values) || values.length === 0) return null;
    if (!isFiniteNumber(p) || p < 0 || p > 1) {
        throw new Error('[computeNearestRankPercentile] Percentile p must be a finite number in [0, 1].');
    }
    const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
    return sorted[rank];
}

/**
 * Summarize numeric samples into `{ p50, p95, n }` in a single sort pass.
 *
 * @param {readonly number[]} values
 * @param {number} [digits=2]
 * @returns {{ p50: number, p95: number, n: number } | null}
 */
export function summarizePerfSamples(values, digits = 2) {
    if (!Array.isArray(values) || values.length === 0) return null;
    const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const idx50 = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.5 * sorted.length) - 1));
    const idx95 = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
    return {
        p50: roundDigits(sorted[idx50], digits),
        p95: roundDigits(sorted[idx95], digits),
        n: sorted.length,
    };
}

function isValidPerfSummary(s) {
    return (
        Boolean(s) &&
        typeof s === 'object' &&
        !Array.isArray(s) &&
        isFiniteNumber(s.p50) &&
        isFiniteNumber(s.p95) &&
        s.p95 >= s.p50 &&
        Number.isInteger(s.n) &&
        s.n >= 1
    );
}

/**
 * Combine multiple independent benchmark runs via Median-of-N aggregation.
 * - Requires integer `n >= 1` and `p95 >= p50` on each run summary.
 * - Multi-sample runs: `p50 = median(run.p50)`, `p95 = median(run.p95)`, rejecting single-run outliers.
 * - Single-sample cold runs (`every(r => r.n === 1)`): `p50` is median of runs and `p95` is nearest-rank p95 across runs.
 *
 * @param {ReadonlyArray<{ p50: number, p95: number, n: number }>} perRun
 * @param {number} [digits=2]
 * @returns {{ p50: number, p95: number, n: number } | null}
 */
export function combinePerfRuns(perRun, digits = 2) {
    if (!Array.isArray(perRun)) return null;
    const valid = perRun.filter(isValidPerfSummary);
    if (valid.length === 0) return null;
    if (valid.every((s) => s.n === 1)) {
        return summarizePerfSamples(
            valid.map((s) => s.p50),
            digits
        );
    }
    const p50 = computeNearestRankPercentile(
        valid.map((s) => s.p50),
        0.5
    );
    const p95 = computeNearestRankPercentile(
        valid.map((s) => s.p95),
        0.5
    );
    if (p50 === null || p95 === null) return null;
    return {
        p50: roundDigits(p50, digits),
        p95: roundDigits(p95, digits),
        n: valid.reduce((acc, s) => acc + s.n, 0),
    };
}

function readAvailableMemoryBytes() {
    if (os.platform() === 'linux') {
        try {
            const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
            const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
            if (m) return Number(m[1]) * 1024;
        } catch {
            // Fallback to os.freemem()
        }
    }
    return os.freemem();
}

/**
 * Inspect host hardware class and detect noisy benchmark conditions
 * (`loadAvg1m > cores * noisyLoadRatio` or `freeMemoryGB < noisyMinFreeMemGB`).
 * Accepts optional `snapshot` (supporting both camelCase and snake_case keys).
 *
 * @param {object|null} [snapshot=null]
 * @param {{ noisyLoadRatio?: number, noisyMinFreeMemGB?: number, runnerPrefix?: string }} [options={}]
 * @returns {object}
 */
export function detectNoisyPerfHost(snapshot = null, options = {}) {
    const snap = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
    const loadRatio = isFiniteNumber(options?.noisyLoadRatio) && options.noisyLoadRatio > 0
        ? options.noisyLoadRatio
        : PERF_BUDGET_DEFAULTS.noisyLoadRatio;
    const minFreeGB = isFiniteNumber(options?.noisyMinFreeMemGB) && options.noisyMinFreeMemGB >= 0
        ? options.noisyMinFreeMemGB
        : PERF_BUDGET_DEFAULTS.noisyMinFreeMemGB;

    const cpus = os.cpus();
    const cpu = typeof snap.cpu === 'string' && snap.cpu.trim() ? snap.cpu.trim() : cpus[0]?.model || 'unknown';
    const cores =
        isFiniteNumber(snap.cores) && snap.cores >= 1
            ? Math.floor(snap.cores)
            : Math.max(1, cpus.length);
    const rawMemGB = Object.hasOwn(snap, 'memoryGB') ? snap.memoryGB : snap.memory_gb;
    const memoryGB = isFiniteNumber(rawMemGB) && rawMemGB >= 0
        ? roundDigits(rawMemGB, 0)
        : roundDigits(os.totalmem() / 2 ** 30, 0);
    const rawFreeGB = Object.hasOwn(snap, 'freeMemoryGB') ? snap.freeMemoryGB : snap.free_memory_gb;
    const freeMemoryGB = isFiniteNumber(rawFreeGB) && rawFreeGB >= 0
        ? roundDigits(rawFreeGB, 1)
        : roundDigits(readAvailableMemoryBytes() / 2 ** 30, 1);
    const rawLoad = Object.hasOwn(snap, 'loadAvg1m') ? snap.loadAvg1m : snap.load_avg_1m;
    const loadAvg1m = isFiniteNumber(rawLoad) && rawLoad >= 0
        ? roundDigits(rawLoad, 2)
        : roundDigits(os.loadavg()[0] ?? 0, 2);

    const runnerPrefix =
        typeof options?.runnerPrefix === 'string'
            ? options.runnerPrefix
            : process.env.GITHUB_ACTIONS === 'true'
                ? `gha-${process.env.RUNNER_OS || 'unknown'}-`
                : '';

    const rawHw = Object.hasOwn(snap, 'hardwareClass') ? snap.hardwareClass : snap.hardware_class;
    const hardwareClass =
        typeof rawHw === 'string' && rawHw.trim()
            ? rawHw.trim()
            : `${runnerPrefix}${cpu}-${cores}c-${memoryGB}g`
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '-')
                  .replace(/^-|-$/g, '');

    const noisyReasons = [];
    if (loadAvg1m > cores * loadRatio) {
        noisyReasons.push(
            `loadAvg1m=${loadAvg1m} > ${roundDigits(cores * loadRatio, 2)} (${roundDigits(loadRatio * 100, 0)}% of ${cores} cores)`
        );
    }
    if (freeMemoryGB < minFreeGB) {
        noisyReasons.push(`freeMemoryGB=${freeMemoryGB} < ${minFreeGB}`);
    }

    return {
        cpu,
        cores,
        memoryGB,
        freeMemoryGB,
        loadAvg1m,
        platform: snap.platform || `${os.platform()} ${os.release()} ${os.arch()}`,
        runtime: snap.runtime || process.version,
        hardwareClass,
        noisy: noisyReasons.length > 0,
        noisyReasons,
    };
}

function extractToleranceFields(tolerance) {
    if (!tolerance || typeof tolerance !== 'object' || !tolerance.rel || typeof tolerance.rel !== 'object') {
        throw new Error('[evaluatePerfRegression] Valid tolerance with { rel: { p50, p95 }, absFloor } is required.');
    }
    const absFloor = Object.hasOwn(tolerance, 'absFloor') ? tolerance.absFloor : tolerance.abs_floor;
    const relP50 = tolerance.rel.p50;
    const relP95 = tolerance.rel.p95;
    if (!isFiniteNumber(absFloor) || absFloor < 0 || !isFiniteNumber(relP50) || relP50 < 0 || !isFiniteNumber(relP95) || relP95 < 0) {
        throw new Error('[evaluatePerfRegression] Tolerance absFloor and rel.p50/p95 must be finite numbers >= 0.');
    }
    return { absFloor, relP50, relP95 };
}

/**
 * Dual-threshold regression check (`absFloor` AND relative `rel` band).
 * Reports `'NO-BASELINE'` explicitly when baseline is absent instead of silently passing.
 * Validates finite numeric inputs to prevent `NaN`/`Infinity` poisoning.
 *
 * @param {{ p50: number, p95: number, n?: number }} current
 * @param {{ p50: number, p95: number, n?: number } | null | undefined} baseline
 * @param {{ rel: { p50: number, p95: number }, absFloor?: number, abs_floor?: number }} tolerance
 * @returns {'OK' | 'REGRESSED' | 'IMPROVED' | 'NO-BASELINE'}
 */
export function evaluatePerfRegression(current, baseline, tolerance) {
    if (!current || typeof current !== 'object' || !isFiniteNumber(current.p50) || !isFiniteNumber(current.p95)) {
        throw new Error('[evaluatePerfRegression] "current" requires finite numeric p50 and p95.');
    }
    const { absFloor, relP50, relP95 } = extractToleranceFields(tolerance);
    if (baseline === null || baseline === undefined) return 'NO-BASELINE';
    if (typeof baseline !== 'object' || !isFiniteNumber(baseline.p50) || !isFiniteNumber(baseline.p95)) {
        throw new Error('[evaluatePerfRegression] "baseline" requires finite numeric p50 and p95.');
    }

    const worse = (cur, base, rel) => cur - base > absFloor && cur > base * (1 + rel);
    const better = (cur, base, rel) => base - cur > absFloor && cur < base * (1 - rel);

    if (worse(current.p50, baseline.p50, relP50) || worse(current.p95, baseline.p95, relP95)) {
        return 'REGRESSED';
    }
    if (better(current.p50, baseline.p50, relP50) && !worse(current.p95, baseline.p95, relP95)) {
        return 'IMPROVED';
    }
    return 'OK';
}

function setSafeProp(obj, key, value) {
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Evaluate a standing performance budget gate across Median-of-N runs,
 * hardware-class-matched baselines, absolute vs. relative CI modes,
 * structural invariants, and shrink-only known budget failures.
 *
 * @param {object} [input={}]
 * @returns {object}
 */
export function evaluatePerfBudgetGate({
    budgets,
    runs = {},
    baseline = null,
    mode = 'absolute',
    host = null,
    budgetFactor = 1,
    knownBudgetFailures = [],
    ignoreKnownFailures = false,
    invariants = {},
    useDefaultTolerances = false,
} = {}) {
    if (!budgets || typeof budgets !== 'object' || !budgets.metrics || typeof budgets.metrics !== 'object') {
        throw new Error('[evaluatePerfBudgetGate] "budgets.metrics" is required.');
    }
    if (!isFiniteNumber(budgetFactor) || budgetFactor <= 0) {
        throw new Error('[evaluatePerfBudgetGate] "budgetFactor" must be a finite number > 0.');
    }
    const effectiveMode = mode === 'relative' ? 'relative' : 'absolute';
    const isPrecomputedHost =
        Boolean(host) &&
        typeof host === 'object' &&
        !Array.isArray(host) &&
        (Object.hasOwn(host, 'hardwareClass') || Object.hasOwn(host, 'hardware_class')) &&
        Object.hasOwn(host, 'noisy');
    const hostInfo = isPrecomputedHost
        ? {
              ...host,
              hardwareClass: Object.hasOwn(host, 'hardwareClass') ? host.hardwareClass : host.hardware_class,
              noisy: Boolean(host.noisy),
          }
        : detectNoisyPerfHost(host);

    const regressionDefaults = Object.create(null);
    if (useDefaultTolerances) {
        for (const [u, tol] of Object.entries(PERF_BUDGET_DEFAULTS.tolerances)) {
            regressionDefaults[u] = tol;
        }
    }
    if (budgets.regression?.defaults && typeof budgets.regression.defaults === 'object') {
        for (const [u, tol] of Object.entries(budgets.regression.defaults)) {
            regressionDefaults[u] = tol;
        }
    }

    const missingTol = [];
    for (const [metricId, spec] of Object.entries(budgets.metrics)) {
        if (
            !spec ||
            typeof spec !== 'object' ||
            !isFiniteNumber(spec.p50) ||
            spec.p50 < 0 ||
            !isFiniteNumber(spec.p95) ||
            spec.p95 < 0 ||
            typeof spec.unit !== 'string' ||
            !spec.unit.trim()
        ) {
            throw new Error(`[evaluatePerfBudgetGate] Metric "${metricId}" requires finite non-negative p50, p95, and a non-empty unit.`);
        }
        const tol = spec.tolerance || (Object.hasOwn(regressionDefaults, spec.unit) ? regressionDefaults[spec.unit] : null);
        if (!tol) {
            missingTol.push(`${metricId} (unit ${spec.unit})`);
        } else {
            extractToleranceFields(tol);
        }
    }
    if (missingTol.length > 0) {
        throw new Error(
            `[evaluatePerfBudgetGate] Missing regression tolerance for: ${missingTol.join(', ')}.`
        );
    }

    const baseHw =
        baseline && typeof baseline === 'object'
            ? Object.hasOwn(baseline, 'hardwareClass')
                ? baseline.hardwareClass
                : baseline.hardware_class
            : null;
    const baselineMatchesHost =
        Boolean(baseline) &&
        typeof baseline === 'object' &&
        (!baseHw || baseHw === hostInfo.hardwareClass);
    const baselineMetrics =
        baselineMatchesHost && baseline.metrics && typeof baseline.metrics === 'object'
            ? baseline.metrics
            : null;
    const baselineSkippedReason =
        baseline && !baselineMatchesHost
            ? `hardware-class-mismatch (baseline=${baseHw}, host=${hostInfo.hardwareClass})`
            : null;

    const knownList = Array.isArray(knownBudgetFailures) ? knownBudgetFailures : [];
    const knownSet = new Set(knownList);
    const timingUnits = new Set(PERF_TIMING_UNITS);
    const metricResults = {};
    const failures = [];
    const staleKnownFailures = [];

    // Flag unknown/deleted metric IDs lingering in knownBudgetFailures
    for (const knownId of knownSet) {
        if (!Object.hasOwn(budgets.metrics, knownId)) {
            staleKnownFailures.push(
                `Known budget failure "${knownId}" is not present in budgets.metrics: remove it from knownBudgetFailures`
            );
        }
    }

    const safeRuns = runs && typeof runs === 'object' ? runs : {};

    for (const [metricId, spec] of Object.entries(budgets.metrics)) {
        const tol = spec.tolerance || regressionDefaults[spec.unit];
        const rawRuns = Object.hasOwn(safeRuns, metricId) ? safeRuns[metricId] : undefined;
        let combined = null;
        if (Array.isArray(rawRuns) && rawRuns.length > 0) {
            const hasSummaryObjects = rawRuns.some(
                (item) => item && typeof item === 'object' && !Array.isArray(item)
            );
            combined = hasSummaryObjects ? combinePerfRuns(rawRuns) : summarizePerfSamples(rawRuns);
        } else if (isValidPerfSummary(rawRuns)) {
            combined = { p50: rawRuns.p50, p95: rawRuns.p95, n: rawRuns.n };
        }

        const isTiming = timingUnits.has(spec.unit);
        const ciFactorOverride = Object.hasOwn(spec, 'ciBudgetFactor') ? spec.ciBudgetFactor : spec.ci_budget_factor;
        const factor = isTiming ? (ciFactorOverride === 1 ? 1 : budgetFactor) : 1;
        const effectiveBudget = {
            p50: roundDigits(spec.p50 * factor, 4),
            p95: roundDigits(spec.p95 * factor, 4),
        };

        if (!combined) {
            setSafeProp(metricResults, metricId, {
                metric: metricId,
                unit: spec.unit,
                current: null,
                budget: effectiveBudget,
                verdict: spec.status === 'pending' ? 'PENDING' : 'NOT-RUN',
                regression: 'NO-BASELINE',
                baseline: null,
                blocking: false,
            });
            continue;
        }

        const isPending = spec.status === 'pending';
        const passedBudget = combined.p50 <= effectiveBudget.p50 && combined.p95 <= effectiveBudget.p95;
        const verdict = isPending ? 'PENDING' : passedBudget ? 'PASS' : 'FAIL';
        const baseSummary =
            baselineMetrics && Object.hasOwn(baselineMetrics, metricId) ? baselineMetrics[metricId] : null;
        const regression = evaluatePerfRegression(combined, baseSummary, tol);
        const isKnown = !ignoreKnownFailures && knownSet.has(metricId);

        if (isKnown && verdict === 'PASS' && regression !== 'REGRESSED') {
            staleKnownFailures.push(
                `Known budget failure "${metricId}" now passes (${combined.p50}/${combined.p95} <= ${effectiveBudget.p50}/${effectiveBudget.p95} ${spec.unit}): remove it from knownBudgetFailures`
            );
        }

        const blocksOnBudget =
            verdict === 'FAIL' && !isKnown && (effectiveMode === 'absolute' || !isTiming);
        const blocksOnRegression =
            !isPending && regression === 'REGRESSED' && !isKnown;

        if (blocksOnBudget) {
            failures.push(
                `${metricId} exceeded ${effectiveMode} budget: p50=${combined.p50}/${effectiveBudget.p50}, p95=${combined.p95}/${effectiveBudget.p95} ${spec.unit}`
            );
        }
        if (blocksOnRegression && baseSummary) {
            failures.push(
                `${metricId} regressed vs baseline (${baseSummary.p50}/${baseSummary.p95} -> ${combined.p50}/${combined.p95} ${spec.unit})`
            );
        }

        setSafeProp(metricResults, metricId, {
            metric: metricId,
            unit: spec.unit,
            current: combined,
            budget: effectiveBudget,
            verdict,
            regression,
            baseline: baseSummary,
            knownFailure: isKnown,
            blocking: blocksOnBudget || blocksOnRegression,
        });
    }

    const invariantResults = {};
    const invariantSpecs = budgets.invariants && typeof budgets.invariants === 'object' ? budgets.invariants : {};
    const safeInvariants = invariants && typeof invariants === 'object' ? invariants : {};
    for (const [invId, spec] of Object.entries(invariantSpecs)) {
        if (!spec || typeof spec !== 'object' || !isFiniteNumber(spec.max)) {
            throw new Error(`[evaluatePerfBudgetGate] Invariant "${invId}" requires a finite numeric max.`);
        }
        const value = Object.hasOwn(safeInvariants, invId) ? safeInvariants[invId] : undefined;
        if (!isFiniteNumber(value)) {
            setSafeProp(invariantResults, invId, { id: invId, value: null, max: spec.max, verdict: 'NOT-RUN', blocking: false });
            continue;
        }
        const passed = value <= spec.max;
        if (!passed) {
            failures.push(`Invariant "${invId}" violated: ${value} > max ${spec.max}`);
        }
        setSafeProp(invariantResults, invId, {
            id: invId,
            label: spec.label || invId,
            value,
            max: spec.max,
            verdict: passed ? 'PASS' : 'FAIL',
            blocking: !passed,
        });
    }

    return {
        ok: failures.length === 0,
        blocking: failures.length > 0,
        mode: effectiveMode,
        noisy: hostInfo.noisy,
        hardware: hostInfo,
        baselineSkippedReason,
        metrics: metricResults,
        invariants: invariantResults,
        staleKnownFailures,
        failures,
    };
}

// ============================================================================
// EchoMERIT Deterministic Post-Tool Output Contract Validator (arXiv:2611.37877)
// ============================================================================

export const TOOL_OUTPUT_DEFECT_CODES = Object.freeze({
    OUT_OF_SCOPE_QUERY: 'OUT_OF_SCOPE_QUERY',
    MALFORMED_JSON_OUTPUT: 'MALFORMED_JSON_OUTPUT',
    MISSING_REQUIRED_OBJECT: 'MISSING_REQUIRED_OBJECT',
    MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
    MISSING_NUMERIC_FIELD: 'MISSING_NUMERIC_FIELD',
    NON_FINITE_NUMBER: 'NON_FINITE_NUMBER',
    NON_INTEGER_NUMBER: 'NON_INTEGER_NUMBER',
    NUMERIC_OUT_OF_RANGE: 'NUMERIC_OUT_OF_RANGE',
    UNIT_MISMATCH: 'UNIT_MISMATCH',
    INVALID_CONTRACT_REGEX: 'INVALID_CONTRACT_REGEX',
    MISSING_EVIDENCE_CITATION: 'MISSING_EVIDENCE_CITATION',
    FORMULA_CONSISTENCY_MISMATCH: 'FORMULA_CONSISTENCY_MISMATCH',
});

const CONTRACT_FORBIDDEN_DOT_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTRACT_TRIVIAL_REGEX_PATTERNS = new Set(['.*', '.+', '^.*$', '^.+$', '[\\s\\S]*', '[\\s\\S]+']);
const CONTRACT_NESTED_QUANTIFIER_RE = /\([^()\\]*(?:\+|\*|\{\d+,?\d*\})[^()\\]*\)\s*(?:\+|\*|\{\d+,?\d*\})/;
const CONTRACT_BACKREFERENCE_RE = /(?:^|[^\\])(?:\\\\)*\\[1-9]/;

function hasForbiddenContractSegment(rawPath) {
    const clean = String(rawPath ?? '').trim();
    if (!clean) return true;
    return clean.split('.').some((seg) => !seg || CONTRACT_FORBIDDEN_DOT_SEGMENTS.has(seg));
}

function resolveContractDotPath(rootObj, rawPath) {
    if (!rootObj || typeof rootObj !== 'object') {
        return { found: false, value: undefined };
    }
    const cleanPath = String(rawPath ?? '').trim();
    if (!cleanPath || hasForbiddenContractSegment(cleanPath)) {
        return { found: false, value: undefined };
    }
    const segments = cleanPath.split('.');
    let curr = rootObj;
    for (const seg of segments) {
        if (curr === null || curr === undefined || typeof curr !== 'object') {
            return { found: false, value: undefined };
        }
        if (Array.isArray(curr)) {
            if (!/^\d+$/.test(seg)) {
                return { found: false, value: undefined };
            }
            const idx = Number.parseInt(seg, 10);
            if (idx < 0 || idx >= curr.length) {
                return { found: false, value: undefined };
            }
            curr = curr[idx];
        } else if (Object.prototype.hasOwnProperty.call(curr, seg)) {
            curr = curr[seg];
        } else {
            return { found: false, value: undefined };
        }
    }
    return { found: true, value: curr };
}

function extractStrictContractNumber(val, coerceNumericStrings = false) {
    const candidate =
        val !== null
        && typeof val === 'object'
        && !Array.isArray(val)
        && Object.prototype.hasOwnProperty.call(val, 'value')
            ? val.value
            : val;
    if (typeof candidate === 'number') {
        return Number.isFinite(candidate) ? { ok: true, num: candidate } : { ok: false, num: NaN };
    }
    if (coerceNumericStrings && typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed.length > 0 && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed)) {
                return { ok: true, num: parsed };
            }
        }
    }
    return { ok: false, num: NaN };
}

function valueMatchesContractUnits(rawVal, allowedUnits, caseInsensitive = false) {
    const normUnit = (u) => (caseInsensitive ? u.toLowerCase() : u);
    let candidateStr = '';
    if (typeof rawVal === 'string') {
        candidateStr = rawVal.trim();
    } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && typeof rawVal.unit === 'string') {
        candidateStr = rawVal.unit.trim();
    } else {
        return false;
    }
    if (!candidateStr) return false;
    const cmpStr = normUnit(candidateStr);

    for (const rawAllowed of allowedUnits) {
        const cleanAllowed = String(rawAllowed ?? '').trim();
        if (!cleanAllowed) continue;
        const cmpAllowed = normUnit(cleanAllowed);
        if (cmpStr === cmpAllowed) {
            return true;
        }
        if (cmpStr.endsWith(cmpAllowed)) {
            const prefix = cmpStr.slice(0, cmpStr.length - cmpAllowed.length).trim();
            if (prefix.length > 0 && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(prefix)) {
                return true;
            }
        }
    }
    return false;
}

function compileSafeContractRegex(pattern) {
    const raw = String(pattern ?? '').trim();
    if (raw.length < 4) {
        return { ok: false, regex: null, error: 'Regex pattern too short (< 4 chars).' };
    }
    if (raw.length > 256) {
        return { ok: false, regex: null, error: 'Regex pattern exceeds 256-char safety bound.' };
    }
    if (CONTRACT_TRIVIAL_REGEX_PATTERNS.has(raw)) {
        return { ok: false, regex: null, error: `Trivial catch-all pattern "${raw}" is forbidden.` };
    }
    if (CONTRACT_NESTED_QUANTIFIER_RE.test(raw) || CONTRACT_BACKREFERENCE_RE.test(raw)) {
        return { ok: false, regex: null, error: 'Nested quantifier or backreference rejected (ReDoS guard).' };
    }
    try {
        return { ok: true, regex: new RegExp(raw, 'gi'), error: null };
    } catch (err) {
        return { ok: false, regex: null, error: `Invalid RegExp syntax: ${err.message}` };
    }
}

/**
 * Asymmetric deterministic post-tool output validator (`arXiv:2611.37877` EchoMERIT pattern).
 * Audits structured or JSON-serialized tool outputs against required fields, finite numeric ranges,
 * unit consistency, citation/provenance presence, conservation/sum formulas, and out-of-scope flags
 * in `< 0.1ms` with `0` LLM calls.
 *
 * @param {unknown} payload
 * @param {object} [contract={}]
 */
export function validateToolOutputContract(payload, contract = {}) {
    const safeContract =
        contract && typeof contract === 'object' && !Array.isArray(contract) ? contract : {};
    const parseJson = safeContract.parseJson !== false;
    const allowEmptyStrings = safeContract.allowEmptyStrings === true;
    const coerceNumericStrings = safeContract.coerceNumericStrings === true;
    const caseInsensitiveUnits = safeContract.caseInsensitiveUnits === true;

    const defects = [];

    let parsed = payload;
    let jsonParseFailed = false;
    if (typeof payload === 'string' && parseJson) {
        const trimmed = payload.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                jsonParseFailed = true;
            }
        } else if (safeContract.requireJsonObject === true) {
            jsonParseFailed = true;
        }
    }

    const targetObj =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;

    // 0. Explicit or field-signaled Out-of-Scope refusal gate
    const outOfScopeField =
        typeof safeContract.outOfScopeField === 'string' ? safeContract.outOfScopeField.trim() : '';
    const fieldFlaggedOutOfScope = Boolean(
        outOfScopeField
        && !hasForbiddenContractSegment(outOfScopeField)
        && targetObj
        && resolveContractDotPath(targetObj, outOfScopeField).value === true
    );
    if (safeContract.outOfScope === true || fieldFlaggedOutOfScope) {
        const refusalMessage =
            typeof safeContract.refusalMessage === 'string' && safeContract.refusalMessage.trim()
                ? safeContract.refusalMessage.trim()
                : 'Refused: requested calculation or query is outside deterministic tool scope or lacks supported evidence.';
        return {
            valid: false,
            status: 'OUT_OF_SCOPE_REFUSED',
            defects: [
                {
                    code: TOOL_OUTPUT_DEFECT_CODES.OUT_OF_SCOPE_QUERY,
                    field: outOfScopeField || null,
                    message: refusalMessage,
                },
            ],
            correctivePrompt: null,
            refusalMessage,
        };
    }

    if (jsonParseFailed) {
        defects.push({
            code: TOOL_OUTPUT_DEFECT_CODES.MALFORMED_JSON_OUTPUT,
            field: null,
            message: 'Tool output failed JSON parsing while a structured contract was expected.',
        });
    } else if (safeContract.requireJsonObject === true && !targetObj) {
        defects.push({
            code: TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_OBJECT,
            field: null,
            message: 'Tool output must be a plain JSON object.',
        });
    }

    // 1. Required fields (`0` and `false` are valid; `null`, `undefined`, `NaN`, and `""` fail)
    const requiredFields = Array.isArray(safeContract.requiredFields)
        ? safeContract.requiredFields
        : [];
    if (requiredFields.length > 0 && !targetObj) {
        if (!jsonParseFailed && safeContract.requireJsonObject !== true) {
            defects.push({
                code: TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_OBJECT,
                field: null,
                message: `Tool output must be a structured object containing required fields: ${requiredFields.join(', ')}.`,
            });
        }
    } else if (targetObj) {
        for (const rawField of requiredFields) {
            const field = String(rawField ?? '').trim();
            if (!field || hasForbiddenContractSegment(field)) continue;
            const { found, value } = resolveContractDotPath(targetObj, field);
            if (
                !found
                || value === undefined
                || value === null
                || (typeof value === 'string' && !allowEmptyStrings && value.trim() === '')
            ) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_FIELD,
                    field,
                    message: `Required output field "${field}" is missing, null, or empty.`,
                });
            } else if (typeof value === 'number' && !Number.isFinite(value)) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.NON_FINITE_NUMBER,
                    field,
                    message: `Output field "${field}" contains non-finite numeric value (${String(value)}).`,
                });
            }
        }
    }

    // 2. Finite numeric & domain range checks
    const numericRanges =
        safeContract.numericRanges
        && typeof safeContract.numericRanges === 'object'
        && !Array.isArray(safeContract.numericRanges)
            ? safeContract.numericRanges
            : null;
    if (numericRanges) {
        for (const [rawField, spec] of Object.entries(numericRanges)) {
            if (hasForbiddenContractSegment(rawField) || !spec || typeof spec !== 'object') continue;
            const resolved = targetObj ? resolveContractDotPath(targetObj, rawField) : { found: false, value: undefined };
            if (!resolved.found || resolved.value === undefined || resolved.value === null) {
                if (spec.optional === true) continue;
                if (!defects.some((d) => d.field === rawField && d.code === TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_FIELD)) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.MISSING_NUMERIC_FIELD,
                        field: rawField,
                        message: `Numeric output field "${rawField}" is missing or null.`,
                    });
                }
                continue;
            }
            const numCheck = extractStrictContractNumber(resolved.value, coerceNumericStrings);
            if (!numCheck.ok) {
                if (!defects.some((d) => d.field === rawField && d.code === TOOL_OUTPUT_DEFECT_CODES.NON_FINITE_NUMBER)) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.NON_FINITE_NUMBER,
                        field: rawField,
                        message: `Output field "${rawField}" must be a finite number (received ${JSON.stringify(resolved.value)}).`,
                    });
                }
                continue;
            }
            const { num } = numCheck;
            if (spec.integer === true && !Number.isInteger(num)) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.NON_INTEGER_NUMBER,
                    field: rawField,
                    message: `Output field "${rawField}" must be an integer (received ${num}).`,
                });
            }
            if (typeof spec.min === 'number' && Number.isFinite(spec.min) && num < spec.min) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.NUMERIC_OUT_OF_RANGE,
                    field: rawField,
                    message: `Output field "${rawField}" (${num}) is below minimum bound ${spec.min}.`,
                });
            }
            if (typeof spec.max === 'number' && Number.isFinite(spec.max) && num > spec.max) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.NUMERIC_OUT_OF_RANGE,
                    field: rawField,
                    message: `Output field "${rawField}" (${num}) exceeds maximum bound ${spec.max}.`,
                });
            }
        }
    }

    // 3. Unit consistency checks
    const expectedUnits =
        safeContract.expectedUnits
        && typeof safeContract.expectedUnits === 'object'
        && !Array.isArray(safeContract.expectedUnits)
            ? safeContract.expectedUnits
            : null;
    if (expectedUnits) {
        for (const [rawField, rawAllowed] of Object.entries(expectedUnits)) {
            if (hasForbiddenContractSegment(rawField)) continue;
            const allowedList = Array.isArray(rawAllowed) ? rawAllowed : [rawAllowed];
            const cleanAllowed = allowedList
                .map((u) => String(u ?? '').trim())
                .filter(Boolean);
            if (cleanAllowed.length === 0) continue;

            const resolved = targetObj ? resolveContractDotPath(targetObj, rawField) : { found: false, value: undefined };
            if (!resolved.found || !valueMatchesContractUnits(resolved.value, cleanAllowed, caseInsensitiveUnits)) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.UNIT_MISMATCH,
                    field: rawField,
                    message: `Output field "${rawField}" failed unit verification (expected ${cleanAllowed.join(' | ')}; received ${JSON.stringify(resolved.value ?? null)}).`,
                });
            }
        }
    }

    // 4. Evidence citation / provenance presence checks
    const citeSpec = safeContract.requireCitations;
    if (citeSpec) {
        const specObj = typeof citeSpec === 'object' && !Array.isArray(citeSpec) ? citeSpec : {};
        const minCount = Math.max(1, Math.trunc(Number(specObj.minCount ?? 1) || 1));
        if (typeof specObj.pattern === 'string' && specObj.pattern.trim()) {
            const compiled = compileSafeContractRegex(specObj.pattern);
            if (!compiled.ok || !compiled.regex) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.INVALID_CONTRACT_REGEX,
                    field: 'requireCitations.pattern',
                    message: `Invalid citation regex pattern: ${compiled.error || 'rejected'}.`,
                });
            } else {
                const textSurface =
                    typeof payload === 'string' ? payload : JSON.stringify(payload ?? '') || '';
                let matchCount = 0;
                for (const m of textSurface.matchAll(compiled.regex)) {
                    if (m[0] && m[0].length > 0) {
                        matchCount += 1;
                        if (matchCount >= minCount) break;
                    }
                }
                if (matchCount < minCount) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.MISSING_EVIDENCE_CITATION,
                        field: null,
                        message: `Tool output lacks required evidence citation matching /${specObj.pattern}/ (found ${matchCount}, minCount=${minCount}).`,
                    });
                }
            }
        } else {
            const candidateFields =
                typeof specObj.field === 'string' && specObj.field.trim()
                    ? [specObj.field.trim()]
                    : ['citations', 'provenance', 'sources', 'evidence_ids'];
            let citationSatisfied = false;
            if (targetObj) {
                for (const cf of candidateFields) {
                    const { found, value } = resolveContractDotPath(targetObj, cf);
                    if (!found || value === null || value === undefined) continue;
                    if (Array.isArray(value)) {
                        const validItems = value.filter(
                            (entry) =>
                                (typeof entry === 'string' && entry.trim().length > 0)
                                || (entry !== null
                                    && typeof entry === 'object'
                                    && !Array.isArray(entry)
                                    && Object.keys(entry).length > 0)
                        );
                        if (validItems.length >= minCount) {
                            citationSatisfied = true;
                            break;
                        }
                    } else if (minCount === 1) {
                        if (typeof value === 'string' && value.trim().length > 0) {
                            citationSatisfied = true;
                            break;
                        }
                        if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
                            citationSatisfied = true;
                            break;
                        }
                    }
                }
            }
            if (!citationSatisfied) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.MISSING_EVIDENCE_CITATION,
                    field: candidateFields[0],
                    message: `Tool output is missing required non-empty evidence citations (${candidateFields.join(' | ')}, minCount=${minCount}).`,
                });
            }
        }
    }

    // 5. Formula / sum conservation consistency checks
    const sumRules = Array.isArray(safeContract.sumConsistency) ? safeContract.sumConsistency : [];
    if (sumRules.length > 0) {
        const alreadyFlaggedField = (f) =>
            defects.some(
                (d) =>
                    d.field === f
                    && (d.code === TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_FIELD
                        || d.code === TOOL_OUTPUT_DEFECT_CODES.MISSING_NUMERIC_FIELD
                        || d.code === TOOL_OUTPUT_DEFECT_CODES.NON_FINITE_NUMBER)
            );
        for (const rule of sumRules) {
            if (
                !rule
                || typeof rule !== 'object'
                || !Array.isArray(rule.parts)
                || rule.parts.length === 0
                || typeof rule.total !== 'string'
                || hasForbiddenContractSegment(rule.total)
                || rule.parts.some((p) => hasForbiddenContractSegment(p))
            ) {
                continue;
            }
            if (!targetObj) {
                if (
                    rule.optional !== true
                    && !jsonParseFailed
                    && !defects.some((d) => d.code === TOOL_OUTPUT_DEFECT_CODES.MISSING_REQUIRED_OBJECT)
                ) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.FORMULA_CONSISTENCY_MISMATCH,
                        field: rule.total,
                        message: `Sum consistency check for "${rule.total}" requires a structured JSON object.`,
                    });
                }
                continue;
            }
            const tol =
                typeof rule.tolerance === 'number' && Number.isFinite(rule.tolerance) && rule.tolerance >= 0
                    ? rule.tolerance
                    : 1e-4;
            const totalRes = resolveContractDotPath(targetObj, rule.total);
            const partResolvedList = rule.parts.map((p) => {
                const name = String(p ?? '').trim();
                return { name, res: resolveContractDotPath(targetObj, name) };
            });
            const totalAbsent = !totalRes.found || totalRes.value === undefined || totalRes.value === null;
            const allPartsAbsent = partResolvedList.every(
                ({ res }) => !res.found || res.value === undefined || res.value === null
            );
            if (rule.optional === true && totalAbsent && allPartsAbsent) {
                continue;
            }
            const totalNum = extractStrictContractNumber(totalRes.value, coerceNumericStrings);
            if (!totalRes.found || !totalNum.ok) {
                if (!alreadyFlaggedField(rule.total)) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.FORMULA_CONSISTENCY_MISMATCH,
                        field: rule.total,
                        message: `Sum consistency failed for "${rule.total}": total field is missing or non-finite (${JSON.stringify(totalRes.value ?? null)}).`,
                    });
                }
                continue;
            }

            let sumParts = 0;
            let missingOrInvalidPart = null;
            for (const { name, res } of partResolvedList) {
                const partNum = extractStrictContractNumber(res.value, coerceNumericStrings);
                if (!res.found || !partNum.ok) {
                    missingOrInvalidPart = { name, value: res.value };
                    break;
                }
                sumParts += partNum.num;
            }
            if (missingOrInvalidPart) {
                if (!alreadyFlaggedField(missingOrInvalidPart.name)) {
                    defects.push({
                        code: TOOL_OUTPUT_DEFECT_CODES.FORMULA_CONSISTENCY_MISMATCH,
                        field: missingOrInvalidPart.name,
                        message: `Sum consistency failed for "${rule.total}": part field "${missingOrInvalidPart.name}" is missing or non-finite (${JSON.stringify(missingOrInvalidPart.value ?? null)}).`,
                    });
                }
                continue;
            }
            if (Math.abs(sumParts - totalNum.num) > tol) {
                defects.push({
                    code: TOOL_OUTPUT_DEFECT_CODES.FORMULA_CONSISTENCY_MISMATCH,
                    field: rule.total,
                    message: `Sum consistency failed for "${rule.total}": sum(${rule.parts.join(' + ')}) = ${Number(sumParts.toFixed(6))} != ${totalNum.num} (tol ±${tol}).`,
                });
            }
        }
    }

    if (defects.length === 0) {
        return {
            valid: true,
            status: 'VALID',
            defects: [],
            correctivePrompt: null,
            refusalMessage: null,
        };
    }

    const summaryMsg = defects
        .slice(0, 3)
        .map((d) => `[${d.code}] ${d.message}`)
        .join(' ');
    return {
        valid: false,
        status: 'OUTPUT_CONTRACT_DEFECT',
        defects,
        correctivePrompt: `Deterministic post-tool output audit rejected the returned payload (${defects.length} defect(s): ${summaryMsg}). Do not rely on or repeat the unverified payload; repair your tool parameters/calculation or explicitly abstain if grounded inputs are unavailable.`,
        refusalMessage:
            typeof safeContract.refusalMessage === 'string' && safeContract.refusalMessage.trim()
                ? safeContract.refusalMessage.trim()
                : 'Cannot provide a verified answer because tool outputs failed deterministic schema/unit/citation checks.',
    };
}

// ============================================================================
// Roomsmith Harvested Architectural Grounding, Diversity & Batch Gate Bricks
// ============================================================================

/**
 * Default geometric tolerances and thresholds for spatial room grounding and layout containment.
 */
export const SPATIAL_GROUNDING_DEFAULTS = Object.freeze({
    minWallRun: 0.05,
    wallProximityTol: 0.12,
    tightRoomThreshold: 4.0,
    boundaryTol: 0.01,
    collisionTol: 0.02,
});

/**
 * Default 7-axis structural design differentiation matrix dimensions.
 */
export const DEFAULT_STRUCTURAL_DESIGN_AXES = Object.freeze([
    'plan',
    'ceiling',
    'floor',
    'seating',
    'storage',
    'lighting',
    'programme',
]);

/**
 * Canonical defect, warning, and approval-gate reason codes for batch render workflows.
 */
export const BATCH_RENDER_GATE_CODES = Object.freeze({
    ROOM_MODEL_UNAPPROVED: 'ROOM_MODEL_UNAPPROVED',
    PILOT_UNAPPROVED: 'PILOT_UNAPPROVED',
    SPEND_GATE_UNAPPROVED: 'SPEND_GATE_UNAPPROVED',
    SPEND_CEILING_EXCEEDED: 'SPEND_CEILING_EXCEEDED',
    CONSECUTIVE_FAILURES_ABORT: 'CONSECUTIVE_FAILURES_ABORT',
    MISSING_VIEW_CAMERA: 'MISSING_VIEW_CAMERA',
    MISSING_ORIENTATION_VECTORS: 'MISSING_ORIENTATION_VECTORS',
    MISSING_REFERENCE_DRAWING: 'MISSING_REFERENCE_DRAWING',
    SHELL_DRAWING_FALLBACK: 'SHELL_DRAWING_FALLBACK',
    MISSING_REFERENCE_PHOTO: 'MISSING_REFERENCE_PHOTO',
    UNCONFIRMED_DIMENSIONS: 'UNCONFIRMED_DIMENSIONS',
});

/**
 * Canonical client approval gates for pilot-first, spend-capped render batches.
 */
export const VALID_BATCH_RENDER_GATES = Object.freeze([
    'brief',
    'room-model',
    'direction-set',
    'pilot',
    'spend',
    'report',
]);

function isPlainRecord(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isStrictFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function assertStrictFiniteNumber(value, label) {
    if (!isStrictFiniteNumber(value)) {
        throw new Error(`${label} must be a finite number.`);
    }
    return value;
}

function cleanNegativeZero(value) {
    return value === 0 ? 0 : value;
}

function roundSpatial(value, decimals = 6) {
    const rounded = Number(value.toFixed(decimals));
    return rounded === 0 ? 0 : rounded;
}

function parseStrictPoint2D(point, label) {
    if (!Array.isArray(point) || point.length !== 2) {
        throw new Error(`${label} must be a [x, y] coordinate pair.`);
    }
    const x = assertStrictFiniteNumber(point[0], `${label}[0]`);
    const y = assertStrictFiniteNumber(point[1], `${label}[1]`);
    return [cleanNegativeZero(x), cleanNegativeZero(y)];
}

function distPointToSegment2D(px, py, x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-18) {
        return Math.hypot(px - x0, py - y0);
    }
    const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq));
    const projX = x0 + t * dx;
    const projY = y0 + t * dy;
    return Math.hypot(px - projX, py - projY);
}

function segmentsIntersectNonAdjacent(a0, a1, b0, b1) {
    const eps = 1e-7;
    if (
        distPointToSegment2D(a0[0], a0[1], b0[0], b0[1], b1[0], b1[1]) <= eps ||
        distPointToSegment2D(a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) <= eps ||
        distPointToSegment2D(b0[0], b0[1], a0[0], a0[1], a1[0], a1[1]) <= eps ||
        distPointToSegment2D(b1[0], b1[1], a0[0], a0[1], a1[0], a1[1]) <= eps
    ) {
        return true;
    }
    const cross = (o, u, v) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
    const d1 = cross(a0, a1, b0);
    const d2 = cross(a0, a1, b1);
    const d3 = cross(b0, b1, a0);
    const d4 = cross(b0, b1, a1);
    return (
        ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
        ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
    );
}

function buildWallsFromShapeSpec(shape) {
    if (!isPlainRecord(shape) || typeof shape.type !== 'string') {
        throw new Error('config.shape must be an object with a string "type".');
    }
    const shapeType = shape.type.trim().toLowerCase();
    if (shapeType === 'polygon') {
        const rawPts = shape.points !== undefined ? shape.points : shape.vertices;
        return buildWallsFromVertexList(rawPts, shape.wallIds ?? shape.wall_ids);
    }

    const rawOrigin = shape.origin !== undefined ? parseStrictPoint2D(shape.origin, 'shape.origin') : [0, 0];
    const ox = rawOrigin[0];
    const oy = rawOrigin[1];
    const rawW = shape.width !== undefined ? shape.width : shape.w;
    const rawD = shape.depth !== undefined ? shape.depth : (shape.length !== undefined ? shape.length : shape.d);
    const width = assertStrictFiniteNumber(rawW, 'shape.width');
    const depth = assertStrictFiniteNumber(rawD, 'shape.depth');
    if (width <= 0 || depth <= 0) {
        throw new Error('shape.width and shape.depth must be positive finite numbers.');
    }

    if (shapeType === 'rectangle') {
        const customIds = shape.wallIds ?? shape.wall_ids;
        const ids = Array.isArray(customIds) && customIds.length === 4
            ? customIds.map((v, idx) => {
                if (typeof v !== 'string' || !v.trim()) {
                    throw new Error(`shape.wallIds[${idx}] must be a non-empty string.`);
                }
                return v.trim();
            })
            : ['w1', 'w2', 'w3', 'w4'];
        const defaults = ['Wall 1', 'Wall 2', 'Wall 3', 'Wall 4'];
        const pts = [
            [ox, oy],
            [ox + width, oy],
            [ox + width, oy + depth],
            [ox, oy + depth],
        ];
        return pts.map((p0, idx) => ({
            id: ids[idx],
            name: defaults[idx],
            role: '',
            from: p0,
            to: pts[(idx + 1) % 4],
        }));
    }

    if (shapeType === 'rectangle_with_alcove') {
        const nestedAlcove = isPlainRecord(shape.alcove) ? shape.alcove : null;
        const alcoveWallRaw =
            shape.alcoveWall ?? shape.alcove_wall ?? shape.wall ?? (nestedAlcove ? nestedAlcove.wall : undefined) ?? 'north';
        if (typeof alcoveWallRaw !== 'string') {
            throw new Error('shape.alcoveWall must be a string.');
        }
        const alcoveWallAliases = {
            right: 'east',
            left: 'west',
            front: 'south',
            entrance: 'south',
            back: 'north',
            far: 'north',
        };
        const rawNorm = alcoveWallRaw.trim().toLowerCase();
        const alcoveWall = Object.hasOwn(alcoveWallAliases, rawNorm) ? alcoveWallAliases[rawNorm] : rawNorm;
        if (alcoveWall !== 'north' && alcoveWall !== 'south' && alcoveWall !== 'east' && alcoveWall !== 'west') {
            throw new Error('shape.alcoveWall must be one of "north", "south", "east", "west", "right", or "left".');
        }
        const hostSpan = alcoveWall === 'north' || alcoveWall === 'south' ? width : depth;
        let alcoveWidth;
        let offset;
        if (nestedAlcove && nestedAlcove.start !== undefined && nestedAlcove.end !== undefined) {
            const startVal = assertStrictFiniteNumber(nestedAlcove.start, 'shape.alcove.start');
            const endVal = assertStrictFiniteNumber(nestedAlcove.end, 'shape.alcove.end');
            if (endVal <= startVal) {
                throw new Error('shape.alcove.end must be greater than shape.alcove.start.');
            }
            offset = startVal;
            alcoveWidth = endVal - startVal;
        } else {
            alcoveWidth = assertStrictFiniteNumber(
                shape.alcoveWidth !== undefined
                    ? shape.alcoveWidth
                    : (shape.alcove_width !== undefined ? shape.alcove_width : nestedAlcove?.width),
                'shape.alcoveWidth'
            );
            const rawOffset = shape.alcoveOffset !== undefined
                ? shape.alcoveOffset
                : (shape.alcove_offset !== undefined ? shape.alcove_offset : (shape.offset !== undefined ? shape.offset : nestedAlcove?.offset));
            offset = rawOffset !== undefined
                ? assertStrictFiniteNumber(rawOffset, 'shape.alcoveOffset')
                : (hostSpan - alcoveWidth) / 2;
        }
        const alcoveDepth = assertStrictFiniteNumber(
            shape.alcoveDepth !== undefined
                ? shape.alcoveDepth
                : (shape.alcove_depth !== undefined ? shape.alcove_depth : nestedAlcove?.depth),
            'shape.alcoveDepth'
        );
        if (alcoveWidth <= 0 || alcoveWidth > hostSpan + 1e-6) {
            throw new Error('shape.alcoveWidth must be > 0 and fit within the host wall span.');
        }
        if (alcoveDepth <= 0) {
            throw new Error('shape.alcoveDepth must be > 0.');
        }
        if (offset < -1e-6 || offset + alcoveWidth > hostSpan + 1e-6) {
            throw new Error('shape.alcoveOffset places alcove outside the host wall span.');
        }
        const clampedOffset = Math.max(0, Math.min(hostSpan - alcoveWidth, offset));
        const clampedEnd = Math.min(hostSpan, clampedOffset + alcoveWidth);

        const segs = [];
        const addSeg = (_id, _name, from, to) => {
            if (Math.hypot(to[0] - from[0], to[1] - from[1]) > 1e-6) {
                const n = segs.length + 1;
                segs.push({ id: `w${n}`, name: `Wall ${n}`, role: '', from, to });
            }
        };

        // South edge: (ox, oy) -> (ox + width, oy)
        if (alcoveWall === 'south') {
            addSeg('south_1', 'South wall (left)', [ox, oy], [ox + clampedOffset, oy]);
            addSeg('alcove_side_1', 'Alcove side wall 1', [ox + clampedOffset, oy], [ox + clampedOffset, oy - alcoveDepth]);
            addSeg('alcove_back', 'Alcove back wall', [ox + clampedOffset, oy - alcoveDepth], [ox + clampedEnd, oy - alcoveDepth]);
            addSeg('alcove_side_2', 'Alcove side wall 2', [ox + clampedEnd, oy - alcoveDepth], [ox + clampedEnd, oy]);
            addSeg('south_2', 'South wall (right)', [ox + clampedEnd, oy], [ox + width, oy]);
        } else {
            addSeg('south', 'South wall', [ox, oy], [ox + width, oy]);
        }

        // East edge: (ox + width, oy) -> (ox + width, oy + depth)
        if (alcoveWall === 'east') {
            addSeg('east_1', 'East wall (south)', [ox + width, oy], [ox + width, oy + clampedOffset]);
            addSeg('alcove_side_1', 'Alcove side wall 1', [ox + width, oy + clampedOffset], [ox + width + alcoveDepth, oy + clampedOffset]);
            addSeg('alcove_back', 'Alcove back wall', [ox + width + alcoveDepth, oy + clampedOffset], [ox + width + alcoveDepth, oy + clampedEnd]);
            addSeg('alcove_side_2', 'Alcove side wall 2', [ox + width + alcoveDepth, oy + clampedEnd], [ox + width, oy + clampedEnd]);
            addSeg('east_2', 'East wall (north)', [ox + width, oy + clampedEnd], [ox + width, oy + depth]);
        } else {
            addSeg('east', 'East wall', [ox + width, oy], [ox + width, oy + depth]);
        }

        // North edge: (ox + width, oy + depth) -> (ox, oy + depth)
        if (alcoveWall === 'north') {
            addSeg('north_1', 'North wall (east)', [ox + width, oy + depth], [ox + clampedEnd, oy + depth]);
            addSeg('alcove_side_1', 'Alcove side wall 1', [ox + clampedEnd, oy + depth], [ox + clampedEnd, oy + depth + alcoveDepth]);
            addSeg('alcove_back', 'Alcove back wall', [ox + clampedEnd, oy + depth + alcoveDepth], [ox + clampedOffset, oy + depth + alcoveDepth]);
            addSeg('alcove_side_2', 'Alcove side wall 2', [ox + clampedOffset, oy + depth + alcoveDepth], [ox + clampedOffset, oy + depth]);
            addSeg('north_2', 'North wall (west)', [ox + clampedOffset, oy + depth], [ox, oy + depth]);
        } else {
            addSeg('north', 'North wall', [ox + width, oy + depth], [ox, oy + depth]);
        }

        // West edge: (ox, oy + depth) -> (ox, oy)
        if (alcoveWall === 'west') {
            addSeg('west_1', 'West wall (north)', [ox, oy + depth], [ox, oy + clampedEnd]);
            addSeg('alcove_side_1', 'Alcove side wall 1', [ox, oy + clampedEnd], [ox - alcoveDepth, oy + clampedEnd]);
            addSeg('alcove_back', 'Alcove back wall', [ox - alcoveDepth, oy + clampedEnd], [ox - alcoveDepth, oy + clampedOffset]);
            addSeg('alcove_side_2', 'Alcove side wall 2', [ox - alcoveDepth, oy + clampedOffset], [ox, oy + clampedOffset]);
            addSeg('west_2', 'West wall (south)', [ox, oy + clampedOffset], [ox, oy]);
        } else {
            addSeg('west', 'West wall', [ox, oy + depth], [ox, oy]);
        }

        return segs;
    }

    throw new Error(`Unsupported shape.type "${shape.type}". Expected "rectangle", "rectangle_with_alcove", or "polygon".`);
}

function buildWallsFromVertexList(rawPoints, customIds) {
    if (!Array.isArray(rawPoints) || rawPoints.length < 3) {
        throw new Error('Room polygon requires at least 3 [x, y] vertices.');
    }
    const pts = rawPoints.map((pt, idx) => parseStrictPoint2D(pt, `points[${idx}]`));
    if (
        pts.length >= 4 &&
        Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]) <= 1e-9
    ) {
        pts.pop();
    }
    if (pts.length < 3) {
        throw new Error('Room polygon requires at least 3 distinct vertices.');
    }
    if (customIds !== undefined) {
        if (!Array.isArray(customIds) || customIds.length !== pts.length) {
            throw new Error('wallIds must match the number of polygon walls.');
        }
    }
    return pts.map((p0, idx) => {
        const id = customIds
            ? (() => {
                if (typeof customIds[idx] !== 'string' || !customIds[idx].trim()) {
                    throw new Error(`wallIds[${idx}] must be a non-empty string.`);
                }
                return customIds[idx].trim();
            })()
            : `w${idx + 1}`;
        return {
            id,
            name: `Wall ${idx + 1}`,
            role: '',
            from: p0,
            to: pts[(idx + 1) % pts.length],
        };
    });
}

/**
 * Compile and strictly validate a 2.5D spatial room shell model from polygon vertices, parametric shape,
 * or explicit wall segments, computing signed winding, true interior unit normals, openings, and solid walls.
 *
 * @param {object} config - Room configuration.
 * @returns {object} Normalized spatial room model.
 */
export function compileSpatialRoomModel(config) {
    if (!isPlainRecord(config)) {
        throw new Error('compileSpatialRoomModel requires a plain configuration object.');
    }

    if (config.name !== undefined && typeof config.name !== 'string') {
        throw new Error('config.name must be a string.');
    }
    if (config.units !== undefined && typeof config.units !== 'string') {
        throw new Error('config.units must be a string.');
    }
    const name = typeof config.name === 'string' && config.name.trim() ? config.name.trim() : 'Room';
    const units = typeof config.units === 'string' && config.units.trim() ? config.units.trim() : 'm';

    const rawCeiling = config.ceilingHeight !== undefined ? config.ceilingHeight : config.ceiling_height;
    const ceilingHeight = rawCeiling !== undefined
        ? assertStrictFiniteNumber(rawCeiling, 'ceilingHeight')
        : 2.7;
    if (ceilingHeight <= 0) {
        throw new Error('ceilingHeight must be > 0.');
    }

    if (config.confirmed !== undefined && typeof config.confirmed !== 'boolean') {
        throw new Error('config.confirmed must be a boolean.');
    }
    const confirmed = config.confirmed === true;

    let rawWalls;
    if (config.walls !== undefined) {
        if (!Array.isArray(config.walls) || config.walls.length < 3) {
            throw new Error('config.walls must be an array of at least 3 wall segments.');
        }
        rawWalls = config.walls.map((w, idx) => {
            if (!isPlainRecord(w)) {
                throw new Error(`walls[${idx}] must be an object.`);
            }
            if (typeof w.id !== 'string' || !w.id.trim()) {
                throw new Error(`walls[${idx}].id must be a non-empty string.`);
            }
            const fromPt = parseStrictPoint2D(w.from !== undefined ? w.from : w.p0, `walls[${idx}].from`);
            const toPt = parseStrictPoint2D(w.to !== undefined ? w.to : w.p1, `walls[${idx}].to`);
            return {
                id: w.id.trim(),
                name: typeof w.name === 'string' && w.name.trim() ? w.name.trim() : `Wall ${w.id.trim()}`,
                role: typeof w.role === 'string' ? w.role.trim() : '',
                from: fromPt,
                to: toPt,
            };
        });
    } else if (config.shape !== undefined) {
        rawWalls = buildWallsFromShapeSpec(config.shape);
    } else if (config.points !== undefined || config.vertices !== undefined) {
        rawWalls = buildWallsFromVertexList(
            config.points !== undefined ? config.points : config.vertices,
            config.wallIds ?? config.wall_ids
        );
    } else {
        throw new Error('compileSpatialRoomModel requires points/vertices, shape, or walls.');
    }

    if (rawWalls.length < 3) {
        throw new Error('Room model requires at least 3 non-degenerate walls.');
    }

    const rawWallNames = config.wallNames !== undefined ? config.wallNames : config.wall_names;
    if (rawWallNames !== undefined && !isPlainRecord(rawWallNames)) {
        throw new Error('wallNames must be a plain object.');
    }

    const seenWallIds = Object.create(null);
    for (let i = 0; i < rawWalls.length; i += 1) {
        const w = rawWalls[i];
        if (Object.hasOwn(seenWallIds, w.id)) {
            throw new Error(`Duplicate wall ID "${w.id}".`);
        }
        seenWallIds[w.id] = true;

        const segLen = Math.hypot(w.to[0] - w.from[0], w.to[1] - w.from[1]);
        if (segLen <= 1e-6) {
            throw new Error(`Wall "${w.id}" is degenerate (length <= 1e-6).`);
        }
        const nextW = rawWalls[(i + 1) % rawWalls.length];
        const gap = Math.hypot(w.to[0] - nextW.from[0], w.to[1] - nextW.from[1]);
        if (gap > 1e-4) {
            throw new Error(`Walls do not form a closed polygon between "${w.id}" and "${nextW.id}" (gap=${gap}).`);
        }
    }

    // Snap explicit wall endpoints to next wall start so ray-casting has zero micro-gap leaks
    for (let i = 0; i < rawWalls.length; i += 1) {
        const nextFrom = rawWalls[(i + 1) % rawWalls.length].from;
        rawWalls[i].to = [nextFrom[0], nextFrom[1]];
        const snappedLen = Math.hypot(rawWalls[i].to[0] - rawWalls[i].from[0], rawWalls[i].to[1] - rawWalls[i].from[1]);
        if (snappedLen <= 1e-6) {
            throw new Error(`Wall "${rawWalls[i].id}" is degenerate after endpoint snapping (length <= 1e-6).`);
        }
    }

    // Check self-intersection between non-adjacent edges
    for (let i = 0; i < rawWalls.length; i += 1) {
        for (let j = i + 1; j < rawWalls.length; j += 1) {
            if (j === i + 1 || (i === 0 && j === rawWalls.length - 1)) {
                continue;
            }
            if (segmentsIntersectNonAdjacent(rawWalls[i].from, rawWalls[i].to, rawWalls[j].from, rawWalls[j].to)) {
                throw new Error(`Self-intersecting polygon edges detected between "${rawWalls[i].id}" and "${rawWalls[j].id}".`);
            }
        }
    }

    // Signed shoelace area & bounding box
    let shoelace2 = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < rawWalls.length; i += 1) {
        const p0 = rawWalls[i].from;
        const p1 = rawWalls[i].to;
        shoelace2 += p0[0] * p1[1] - p1[0] * p0[1];
        if (p0[0] < minX) minX = p0[0];
        if (p0[0] > maxX) maxX = p0[0];
        if (p0[1] < minY) minY = p0[1];
        if (p0[1] > maxY) maxY = p0[1];
    }

    const signedArea = shoelace2 / 2;
    const area = roundSpatial(Math.abs(signedArea), 6);
    if (area <= 1e-6) {
        throw new Error('Polygon area must be > 1e-6.');
    }
    const winding = signedArea >= 0 ? 'ccw' : 'cw';
    const orientSign = signedArea >= 0 ? 1 : -1;

    const wallById = Object.create(null);
    const walls = rawWalls.map((w) => {
        const dx = w.to[0] - w.from[0];
        const dy = w.to[1] - w.from[1];
        const len = Math.hypot(dx, dy);
        let wallName = w.name;
        let wallRole = w.role;
        if (rawWallNames && Object.hasOwn(rawWallNames, w.id)) {
            const override = rawWallNames[w.id];
            if (typeof override === 'string' && override.trim()) {
                wallName = override.trim();
            } else if (isPlainRecord(override)) {
                if (typeof override.name === 'string' && override.name.trim()) {
                    wallName = override.name.trim();
                }
                if (typeof override.role === 'string') {
                    wallRole = override.role.trim();
                }
            }
        }
        const compiledWall = {
            id: w.id,
            name: wallName,
            role: wallRole,
            p0: [cleanNegativeZero(w.from[0]), cleanNegativeZero(w.from[1])],
            p1: [cleanNegativeZero(w.to[0]), cleanNegativeZero(w.to[1])],
            length: roundSpatial(len, 6),
            tangent: [cleanNegativeZero(dx / len), cleanNegativeZero(dy / len)],
            inward: [cleanNegativeZero((-orientSign * dy) / len), cleanNegativeZero((orientSign * dx) / len)],
        };
        wallById[w.id] = compiledWall;
        return compiledWall;
    });

    // Validate openings
    if (config.openings !== undefined && !Array.isArray(config.openings)) {
        throw new Error('config.openings must be an array.');
    }
    const rawOpenings = config.openings ?? [];
    const openingsByWall = Object.create(null);
    const openings = rawOpenings.map((op, idx) => {
        if (!isPlainRecord(op)) {
            throw new Error(`openings[${idx}] must be an object.`);
        }
        if (typeof op.tag !== 'string' || !op.tag.trim()) {
            throw new Error(`openings[${idx}].tag must be a non-empty string.`);
        }
        const tag = op.tag.trim();
        if (typeof op.type !== 'string' || !op.type.trim()) {
            throw new Error(`openings[${idx}].type must be a non-empty string.`);
        }
        const type = op.type.trim().toLowerCase();
        if (typeof op.wall !== 'string' || !Object.hasOwn(wallById, op.wall)) {
            throw new Error(`Opening "${tag}" references unknown wall "${String(op.wall)}".`);
        }
        const hostWall = wallById[op.wall];
        const pos = assertStrictFiniteNumber(op.pos, `openings[${idx}].pos`);
        const width = assertStrictFiniteNumber(op.width, `openings[${idx}].width`);
        if (width <= 0) {
            throw new Error(`Opening "${tag}" must have width > 0.`);
        }
        const defaultSill = type === 'window' ? Math.min(0.9, ceilingHeight * 0.4) : 0;
        const defaultHead = Math.min(2.1, ceilingHeight);
        const sill = op.sill !== undefined ? assertStrictFiniteNumber(op.sill, `openings[${idx}].sill`) : defaultSill;
        const head = op.head !== undefined ? assertStrictFiniteNumber(op.head, `openings[${idx}].head`) : defaultHead;
        if (sill < 0) {
            throw new Error(`Opening "${tag}" sill must be >= 0.`);
        }
        if (head <= sill) {
            throw new Error(`Opening "${tag}" head must be > sill.`);
        }
        if (head > ceilingHeight + 0.01) {
            throw new Error(`Opening "${tag}" head (${head}) exceeds ceilingHeight (${ceilingHeight}).`);
        }
        const uStart = pos - width / 2;
        const uEnd = pos + width / 2;
        if (uStart < -0.01 || uEnd > hostWall.length + 0.01) {
            throw new Error(`Opening "${tag}" span [${uStart.toFixed(3)}, ${uEnd.toFixed(3)}] runs past wall "${hostWall.id}" length ${hostWall.length}.`);
        }

        if (!Object.hasOwn(openingsByWall, hostWall.id)) {
            openingsByWall[hostWall.id] = [];
        }
        for (const prev of openingsByWall[hostWall.id]) {
            if (Math.abs(pos - prev.pos) < (width + prev.width) / 2 - 0.01) {
                throw new Error(`Opening "${tag}" overlaps opening "${prev.tag}" on wall "${hostWall.id}".`);
            }
        }
        const normalizedOp = {
            tag,
            type,
            wall: hostWall.id,
            pos: cleanNegativeZero(pos),
            width: cleanNegativeZero(width),
            sill: cleanNegativeZero(sill),
            head: cleanNegativeZero(head),
            desc: typeof op.desc === 'string' ? op.desc : '',
        };
        openingsByWall[hostWall.id].push(normalizedOp);
        return normalizedOp;
    });

    // Validate architectural features
    if (config.features !== undefined && !Array.isArray(config.features)) {
        throw new Error('config.features must be an array.');
    }
    const rawFeatures = config.features ?? [];
    const features = rawFeatures.map((feat, idx) => {
        if (!isPlainRecord(feat)) {
            throw new Error(`features[${idx}] must be an object.`);
        }
        if (typeof feat.tag !== 'string' || !feat.tag.trim()) {
            throw new Error(`features[${idx}].tag must be a non-empty string.`);
        }
        const tag = feat.tag.trim();
        const rawKind = feat.kind !== undefined ? feat.kind : feat.type;
        if (typeof rawKind !== 'string' || !rawKind.trim()) {
            throw new Error(`features[${idx}].kind must be a non-empty string.`);
        }
        const kind = rawKind.trim();
        if (typeof feat.wall !== 'string' || !Object.hasOwn(wallById, feat.wall)) {
            throw new Error(`Feature "${tag}" references unknown wall "${String(feat.wall)}".`);
        }
        const hostWall = wallById[feat.wall];
        const pos = assertStrictFiniteNumber(feat.pos, `features[${idx}].pos`);
        const width = feat.width !== undefined
            ? assertStrictFiniteNumber(feat.width, `features[${idx}].width`)
            : Math.min(0.2, hostWall.length);
        if (width <= 0) {
            throw new Error(`Feature "${tag}" must have width > 0.`);
        }
        const z = feat.z !== undefined
            ? assertStrictFiniteNumber(feat.z, `features[${idx}].z`)
            : (feat.sill !== undefined ? assertStrictFiniteNumber(feat.sill, `features[${idx}].sill`) : 0);
        if (z < 0) {
            throw new Error(`Feature "${tag}" z/sill must be >= 0.`);
        }
        const height = feat.height !== undefined
            ? assertStrictFiniteNumber(feat.height, `features[${idx}].height`)
            : Math.min(0.6, Math.max(0.05, ceilingHeight - z));
        if (height <= 0) {
            throw new Error(`Feature "${tag}" must have height > 0.`);
        }
        if (z + height > ceilingHeight + 0.01) {
            throw new Error(`Feature "${tag}" top (${z + height}) exceeds ceilingHeight (${ceilingHeight}).`);
        }
        if (pos - width / 2 < -0.01 || pos + width / 2 > hostWall.length + 0.01) {
            throw new Error(`Feature "${tag}" runs past wall "${hostWall.id}" bounds.`);
        }
        return {
            tag,
            kind,
            wall: hostWall.id,
            pos: cleanNegativeZero(pos),
            width: cleanNegativeZero(width),
            height: cleanNegativeZero(height),
            z: cleanNegativeZero(z),
            desc: typeof feat.desc === 'string' ? feat.desc : '',
        };
    });

    const rawKeyDims = config.keyDimensions !== undefined ? config.keyDimensions : config.key_dimensions;
    if (rawKeyDims !== undefined && !isPlainRecord(rawKeyDims)) {
        throw new Error('keyDimensions must be a plain object.');
    }
    let dimAcross = maxX - minX;
    let dimAlong = maxY - minY;
    if (rawKeyDims) {
        if (rawKeyDims.across !== undefined) {
            const across = assertStrictFiniteNumber(rawKeyDims.across, 'keyDimensions.across');
            if (across <= 0) {
                throw new Error('keyDimensions.across must be > 0.');
            }
            dimAcross = across;
        }
        if (rawKeyDims.along !== undefined) {
            const along = assertStrictFiniteNumber(rawKeyDims.along, 'keyDimensions.along');
            if (along <= 0) {
                throw new Error('keyDimensions.along must be > 0.');
            }
            dimAlong = along;
        }
    }
    const narrowDim = roundSpatial(Math.min(dimAcross, dimAlong), 6);
    const longDim = roundSpatial(Math.max(dimAcross, dimAlong), 6);

    const rawMustAppear = config.mustAppear !== undefined ? config.mustAppear : config.must_appear;
    if (rawMustAppear !== undefined && !Array.isArray(rawMustAppear)) {
        throw new Error('mustAppear must be an array of strings.');
    }
    const mustAppear = (rawMustAppear ?? []).map((entry, idx) => {
        if (typeof entry !== 'string') {
            throw new Error(`mustAppear[${idx}] must be a string.`);
        }
        return entry.trim();
    }).filter(Boolean);

    const rawShellNotes = config.shellNotes !== undefined ? config.shellNotes : config.shell_notes;
    if (rawShellNotes !== undefined && !Array.isArray(rawShellNotes)) {
        throw new Error('shellNotes must be an array of strings.');
    }
    const shellNotes = (rawShellNotes ?? []).map((entry, idx) => {
        if (typeof entry !== 'string') {
            throw new Error(`shellNotes[${idx}] must be a string.`);
        }
        return entry.trim();
    }).filter(Boolean);

    const solidWallIds = walls
        .filter((w) => !Object.hasOwn(openingsByWall, w.id) || openingsByWall[w.id].length === 0)
        .map((w) => w.id);

    return {
        name,
        units,
        ceilingHeight: cleanNegativeZero(ceilingHeight),
        winding,
        area,
        bbox: {
            minX: cleanNegativeZero(minX),
            minY: cleanNegativeZero(minY),
            maxX: cleanNegativeZero(maxX),
            maxY: cleanNegativeZero(maxY),
        },
        narrowDim,
        longDim,
        confirmed,
        mustAppear,
        shellNotes,
        walls,
        openings,
        features,
        solidWallIds,
    };
}

/**
 * Project a right-handed Cartesian floor-plan coordinate `[x, y]` into SVG screen coordinates,
 * inverting Y so North (`+Y`) points up on screen and East (`+X`) points right without mirroring.
 *
 * @param {object} roomModel - Compiled spatial room model containing `bbox`.
 * @param {[number, number]} point - World plan point `[x, y]`.
 * @param {object} [options={}] - Projection options (`scale`, `marginLeft`, `marginTop`).
 * @returns {{ x: number, y: number }}
 */
export function projectPlanPointToSvg(roomModel, point, options = {}) {
    if (!isPlainRecord(roomModel) || !isPlainRecord(roomModel.bbox)) {
        throw new Error('projectPlanPointToSvg requires a roomModel with a valid bbox.');
    }
    const minX = assertStrictFiniteNumber(roomModel.bbox.minX, 'roomModel.bbox.minX');
    const maxY = assertStrictFiniteNumber(roomModel.bbox.maxY, 'roomModel.bbox.maxY');
    assertStrictFiniteNumber(roomModel.bbox.maxX, 'roomModel.bbox.maxX');
    assertStrictFiniteNumber(roomModel.bbox.minY, 'roomModel.bbox.minY');

    const [px, py] = parseStrictPoint2D(point, 'point');
    if (options !== undefined && !isPlainRecord(options)) {
        throw new Error('projectPlanPointToSvg options must be a plain object.');
    }
    const safeOpts = options ?? {};
    const scale = safeOpts.scale !== undefined
        ? assertStrictFiniteNumber(safeOpts.scale, 'options.scale')
        : 100;
    if (scale <= 0) {
        throw new Error('options.scale must be > 0.');
    }
    const marginLeft = safeOpts.marginLeft !== undefined
        ? assertStrictFiniteNumber(safeOpts.marginLeft, 'options.marginLeft')
        : 80;
    const marginTop = safeOpts.marginTop !== undefined
        ? assertStrictFiniteNumber(safeOpts.marginTop, 'options.marginTop')
        : 80;

    return {
        x: roundSpatial(marginLeft + (px - minX) * scale, 6),
        y: roundSpatial(marginTop + (maxY - py) * scale, 6),
    };
}

function isPointInPolygonRayCast(px, py, walls) {
    let inside = false;
    for (let i = 0; i < walls.length; i += 1) {
        const x0 = walls[i].p0[0];
        const y0 = walls[i].p0[1];
        const x1 = walls[i].p1[0];
        const y1 = walls[i].p1[1];
        const intersects = ((y0 > py) !== (y1 > py)) &&
            (px < ((x1 - x0) * (py - y0)) / (y1 - y0) + x0);
        if (intersects) {
            inside = !inside;
        }
    }
    return inside;
}

function isPointInsideOrOnRoomBoundary(px, py, walls, boundaryTol) {
    for (let i = 0; i < walls.length; i += 1) {
        const w = walls[i];
        if (distPointToSegment2D(px, py, w.p0[0], w.p0[1], w.p1[0], w.p1[1]) <= boundaryTol + 1e-9) {
            return true;
        }
    }
    return isPointInPolygonRayCast(px, py, walls);
}

function findSegmentIntersectionParamsOnEdge(p0, p1, q0, q1) {
    const rX = p1[0] - p0[0];
    const rY = p1[1] - p0[1];
    const rLenSq = rX * rX + rY * rY;
    if (rLenSq <= 1e-18) return [];
    const sX = q1[0] - q0[0];
    const sY = q1[1] - q0[1];
    const denom = rX * sY - rY * sX;
    const qpX = q0[0] - p0[0];
    const qpY = q0[1] - p0[1];
    const params = [];

    if (Math.abs(denom) > 1e-12) {
        const t = (qpX * sY - qpY * sX) / denom;
        const u = (qpX * rY - qpY * rX) / denom;
        if (t >= -1e-7 && t <= 1 + 1e-7 && u >= -1e-7 && u <= 1 + 1e-7) {
            params.push(Math.max(0, Math.min(1, t)));
        }
    } else {
        const crossCol = qpX * rY - qpY * rX;
        if (Math.abs(crossCol) <= 1e-7 * Math.sqrt(rLenSq)) {
            const t0 = (qpX * rX + qpY * rY) / rLenSq;
            const t1 = ((q1[0] - p0[0]) * rX + (q1[1] - p0[1]) * rY) / rLenSq;
            if (t0 >= -1e-7 && t0 <= 1 + 1e-7) params.push(Math.max(0, Math.min(1, t0)));
            if (t1 >= -1e-7 && t1 <= 1 + 1e-7) params.push(Math.max(0, Math.min(1, t1)));
        }
    }
    return params;
}

function clipPolygonHalfPlane(poly, normalX, normalY, offset, maxVal) {
    // Keeps points where (p · normal - offset) <= maxVal
    if (poly.length === 0) return [];
    const out = [];
    const evalDist = (pt) => pt[0] * normalX + pt[1] * normalY - offset - maxVal;
    for (let i = 0; i < poly.length; i += 1) {
        const curr = poly[i];
        const next = poly[(i + 1) % poly.length];
        const dCurr = evalDist(curr);
        const dNext = evalDist(next);
        const currIn = dCurr <= 1e-9;
        const nextIn = dNext <= 1e-9;
        if (currIn && nextIn) {
            out.push(next);
        } else if (currIn && !nextIn) {
            const denom = dCurr - dNext;
            const t = Math.abs(denom) > 1e-15 ? dCurr / denom : 0;
            out.push([curr[0] + t * (next[0] - curr[0]), curr[1] + t * (next[1] - curr[1])]);
        } else if (!currIn && nextIn) {
            const denom = dCurr - dNext;
            const t = Math.abs(denom) > 1e-15 ? dCurr / denom : 0;
            out.push([curr[0] + t * (next[0] - curr[0]), curr[1] + t * (next[1] - curr[1])]);
            out.push(next);
        }
    }
    return out;
}

function obbPenetration2D(itemA, itemB) {
    const axes = [itemA.axisU, itemA.axisV, itemB.axisU, itemB.axisV];
    let minOverlap = Infinity;
    for (let a = 0; a < axes.length; a += 1) {
        const ux = axes[a][0];
        const uy = axes[a][1];
        let minA = Infinity;
        let maxA = -Infinity;
        let minB = Infinity;
        let maxB = -Infinity;
        for (let i = 0; i < 4; i += 1) {
            const projA = itemA.corners[i][0] * ux + itemA.corners[i][1] * uy;
            if (projA < minA) minA = projA;
            if (projA > maxA) maxA = projA;
            const projB = itemB.corners[i][0] * ux + itemB.corners[i][1] * uy;
            if (projB < minB) minB = projB;
            if (projB > maxB) maxB = projB;
        }
        const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
        if (overlap <= 0) {
            return 0;
        }
        if (overlap < minOverlap) {
            minOverlap = overlap;
        }
    }
    return minOverlap;
}

function doesSegmentIntersectObbLocal(p0, p1, cx, cy, axisU, axisV, hU, hV) {
    if (hU <= 0 || hV <= 0) {
        return false;
    }
    const d0x = p0[0] - cx;
    const d0y = p0[1] - cy;
    const d1x = p1[0] - cx;
    const d1y = p1[1] - cy;
    const u0 = d0x * axisU[0] + d0y * axisU[1];
    const v0 = d0x * axisV[0] + d0y * axisV[1];
    const u1 = d1x * axisU[0] + d1y * axisU[1];
    const v1 = d1x * axisV[0] + d1y * axisV[1];

    const du = u1 - u0;
    const dv = v1 - v0;
    let tMin = 0;
    let tMax = 1;

    const clipSlab = (p, q) => {
        if (Math.abs(p) <= 1e-15) {
            return q >= 0;
        }
        const r = q / p;
        if (p < 0) {
            if (r > tMax) return false;
            if (r > tMin) tMin = r;
        } else {
            if (r < tMin) return false;
            if (r < tMax) tMax = r;
        }
        return true;
    };

    if (!clipSlab(-du, u0 + hU)) return false;
    if (!clipSlab(du, hU - u0)) return false;
    if (!clipSlab(-dv, v0 + hV)) return false;
    if (!clipSlab(dv, hV - v0)) return false;
    return tMin <= tMax;
}

/**
 * Deterministically audit 2.5D furniture/fixture layout items against a compiled room polygon,
 * catching non-convex chimney-breast/alcove boundary excursions, 3D-aware OBB collisions,
 * doorway blockages, and right-handed interior wall elevation offsets.
 *
 * @param {object} roomModel - Compiled spatial room model.
 * @param {Array<object>} items - Placed layout items.
 * @param {object} [options={}] - Tolerance overrides.
 * @returns {{
 *   valid: boolean,
 *   defects: Array<{ code: string, item: string, detail: string }>,
 *   wallAttributions: Array<{
 *     label: string,
 *     wallId: string,
 *     wallUStart: number,
 *     run: number,
 *     interiorLeftOffset: number,
 *     interiorRightOffset: number,
 *     z: number,
 *     h: number
 *   }>
 * }}
 */
export function auditSpatialLayoutContainment(roomModel, items, options = {}) {
    if (!isPlainRecord(roomModel) || !Array.isArray(roomModel.walls) || roomModel.walls.length < 3) {
        throw new Error('auditSpatialLayoutContainment requires a compiled roomModel with >= 3 walls.');
    }
    if (!Array.isArray(items)) {
        throw new Error('auditSpatialLayoutContainment requires an items array.');
    }
    if (options !== undefined && !isPlainRecord(options)) {
        throw new Error('auditSpatialLayoutContainment options must be a plain object.');
    }
    const safeOpts = options ?? {};
    const rawMinWallRun = safeOpts.minWallRun !== undefined ? safeOpts.minWallRun : safeOpts.min_wall_run;
    const rawProxTol = safeOpts.wallProximityTol !== undefined ? safeOpts.wallProximityTol : safeOpts.wall_proximity_tol;
    const rawBoundTol = safeOpts.boundaryTol !== undefined ? safeOpts.boundaryTol : safeOpts.boundary_tol;
    const rawCollTol = safeOpts.collisionTol !== undefined ? safeOpts.collisionTol : safeOpts.collision_tol;

    const minWallRun = rawMinWallRun !== undefined
        ? assertStrictFiniteNumber(rawMinWallRun, 'options.minWallRun')
        : SPATIAL_GROUNDING_DEFAULTS.minWallRun;
    const wallProximityTol = rawProxTol !== undefined
        ? assertStrictFiniteNumber(rawProxTol, 'options.wallProximityTol')
        : SPATIAL_GROUNDING_DEFAULTS.wallProximityTol;
    const boundaryTol = rawBoundTol !== undefined
        ? assertStrictFiniteNumber(rawBoundTol, 'options.boundaryTol')
        : SPATIAL_GROUNDING_DEFAULTS.boundaryTol;
    const collisionTol = rawCollTol !== undefined
        ? assertStrictFiniteNumber(rawCollTol, 'options.collisionTol')
        : SPATIAL_GROUNDING_DEFAULTS.collisionTol;

    if (minWallRun < 0 || wallProximityTol < 0 || boundaryTol < 0 || collisionTol < 0) {
        throw new Error('Spatial containment tolerances must be >= 0.');
    }

    const walls = roomModel.walls;
    const openings = Array.isArray(roomModel.openings) ? roomModel.openings : [];
    const openingsByWall = Object.create(null);
    for (const op of openings) {
        if (!Object.hasOwn(openingsByWall, op.wall)) {
            openingsByWall[op.wall] = [];
        }
        openingsByWall[op.wall].push(op);
    }

    const prepared = items.map((it, idx) => {
        if (!isPlainRecord(it)) {
            throw new Error(`items[${idx}] must be an object.`);
        }
        if (typeof it.label !== 'string' || !it.label.trim()) {
            throw new Error(`items[${idx}].label must be a non-empty string.`);
        }
        const label = it.label.trim();
        const x = assertStrictFiniteNumber(it.x, `items[${idx}].x`);
        const y = assertStrictFiniteNumber(it.y, `items[${idx}].y`);
        const w = assertStrictFiniteNumber(it.w, `items[${idx}].w`);
        const d = assertStrictFiniteNumber(it.d, `items[${idx}].d`);
        if (w <= 0 || d <= 0) {
            throw new Error(`Item "${label}" must have positive w and d.`);
        }
        const z = it.z !== undefined ? assertStrictFiniteNumber(it.z, `items[${idx}].z`) : 0;
        if (z < 0) {
            throw new Error(`Item "${label}" must have z >= 0.`);
        }
        const h = it.h !== undefined ? assertStrictFiniteNumber(it.h, `items[${idx}].h`) : 0.75;
        if (h <= 0) {
            throw new Error(`Item "${label}" must have h > 0.`);
        }
        const rawRot = it.rotationDeg !== undefined ? it.rotationDeg : it.rotation_deg;
        const rotationDeg = rawRot !== undefined ? assertStrictFiniteNumber(rawRot, `items[${idx}].rotationDeg`) : 0;
        const cx = x + w / 2;
        const cy = y + d / 2;
        const rad = (rotationDeg * Math.PI) / 180;
        const cosT = Math.cos(rad);
        const sinT = Math.sin(rad);
        const axisU = [cosT, sinT];
        const axisV = [-sinT, cosT];
        const hw = w / 2;
        const hd = d / 2;
        const corners = [
            [cx - hw * axisU[0] - hd * axisV[0], cy - hw * axisU[1] - hd * axisV[1]],
            [cx + hw * axisU[0] - hd * axisV[0], cy + hw * axisU[1] - hd * axisV[1]],
            [cx + hw * axisU[0] + hd * axisV[0], cy + hw * axisU[1] + hd * axisV[1]],
            [cx - hw * axisU[0] + hd * axisV[0], cy - hw * axisU[1] + hd * axisV[1]],
        ];
        return {
            label,
            x,
            y,
            w,
            d,
            z,
            h,
            hw,
            hd,
            cx,
            cy,
            axisU,
            axisV,
            corners,
            inside: it.inside === true,
            allowFloorOverlay: (it.allowFloorOverlay ?? it.allow_floor_overlay) === true,
        };
    });

    const defects = [];
    const wallAttributions = [];

    // 1. Polygon containment + wall attributions + opening blockages per item
    for (const item of prepared) {
        let outsideReason = null;

        // Check 4 corners, 4 edge midpoints, and center
        const samplePoints = [
            ...item.corners,
            [item.cx, item.cy],
        ];
        for (let e = 0; e < 4; e += 1) {
            const cA = item.corners[e];
            const cB = item.corners[(e + 1) % 4];
            samplePoints.push([(cA[0] + cB[0]) / 2, (cA[1] + cB[1]) / 2]);
        }
        for (const pt of samplePoints) {
            if (!isPointInsideOrOnRoomBoundary(pt[0], pt[1], walls, boundaryTol)) {
                outsideReason = `Point (${pt[0].toFixed(3)}, ${pt[1].toFixed(3)}) of "${item.label}" falls outside the room polygon.`;
                break;
            }
        }

        // Check all 4 item edges for sub-segments crossing past room walls or collinear cutout gaps
        if (!outsideReason) {
            for (let e = 0; e < 4 && !outsideReason; e += 1) {
                const cA = item.corners[e];
                const cB = item.corners[(e + 1) % 4];
                const edgeDx = cB[0] - cA[0];
                const edgeDy = cB[1] - cA[1];
                const edgeLenSq = edgeDx * edgeDx + edgeDy * edgeDy;
                const edgeLen = Math.sqrt(edgeLenSq);
                const tolParam = edgeLen > 1e-9 ? (2 * boundaryTol) / edgeLen : 0;
                const rawSplits = [0, 1];
                for (let wIdx = 0; wIdx < walls.length; wIdx += 1) {
                    const hits = findSegmentIntersectionParamsOnEdge(cA, cB, walls[wIdx].p0, walls[wIdx].p1);
                    for (const tHit of hits) {
                        rawSplits.push(tHit);
                    }
                    if (edgeLenSq > 1e-18) {
                        for (const vPt of [walls[wIdx].p0, walls[wIdx].p1]) {
                            const tProj = ((vPt[0] - cA[0]) * edgeDx + (vPt[1] - cA[1]) * edgeDy) / edgeLenSq;
                            if (tProj > 1e-7 && tProj < 1 - 1e-7) {
                                rawSplits.push(tProj);
                            }
                            if (tolParam > 0) {
                                const tLo = tProj - tolParam;
                                const tHi = tProj + tolParam;
                                if (tLo > 1e-7 && tLo < 1 - 1e-7) {
                                    rawSplits.push(tLo);
                                }
                                if (tHi > 1e-7 && tHi < 1 - 1e-7) {
                                    rawSplits.push(tHi);
                                }
                            }
                        }
                    }
                }
                rawSplits.sort((a, b) => a - b);
                for (let s = 0; s < rawSplits.length - 1; s += 1) {
                    const t0 = rawSplits[s];
                    const t1 = rawSplits[s + 1];
                    if ((t1 - t0) * edgeLen <= 1e-6) continue;
                    for (const frac of [0.25, 0.5, 0.75]) {
                        const tm = t0 + (t1 - t0) * frac;
                        const mx = cA[0] + tm * edgeDx;
                        const my = cA[1] + tm * edgeDy;
                        if (!isPointInsideOrOnRoomBoundary(mx, my, walls, boundaryTol)) {
                            outsideReason = `Edge of "${item.label}" crosses room wall into exterior/concave cutout space near (${mx.toFixed(3)}, ${my.toFixed(3)}).`;
                            break;
                        }
                    }
                    if (outsideReason) break;
                }
            }
        }

        // Check if any room wall segment or reflex vertex slices strictly inside the boundaryTol-shrunk item OBB
        if (!outsideReason && item.w > 2 * boundaryTol && item.d > 2 * boundaryTol) {
            const shrunkHw = item.hw - boundaryTol - 1e-9;
            const shrunkHd = item.hd - boundaryTol - 1e-9;
            if (shrunkHw > 0 && shrunkHd > 0) {
                for (let wIdx = 0; wIdx < walls.length; wIdx += 1) {
                    if (
                        doesSegmentIntersectObbLocal(
                            walls[wIdx].p0,
                            walls[wIdx].p1,
                            item.cx,
                            item.cy,
                            item.axisU,
                            item.axisV,
                            shrunkHw,
                            shrunkHd
                        )
                    ) {
                        outsideReason = `Room wall "${walls[wIdx].id}" slices or intrudes inside "${item.label}".`;
                        break;
                    }
                }
            }
        }

        if (outsideReason) {
            defects.push({
                code: 'OUTSIDE_ROOM_POLYGON',
                item: item.label,
                detail: outsideReason,
            });
        }

        // Wall proximity, doorway blockage, and elevation attribution candidates
        const candidateWalls = [];
        for (let wIdx = 0; wIdx < walls.length; wIdx += 1) {
            const wall = walls[wIdx];
            const nx = wall.inward[0];
            const ny = wall.inward[1];
            const tx = wall.tangent[0];
            const ty = wall.tangent[1];
            const wallOffsetN = wall.p0[0] * nx + wall.p0[1] * ny;

            // Clip item OBB to proximity slab [-max(boundaryTol, 0.02), wallProximityTol] along inward normal
            let bandPoly = clipPolygonHalfPlane(item.corners, nx, ny, wallOffsetN, wallProximityTol);
            bandPoly = clipPolygonHalfPlane(
                bandPoly,
                -nx,
                -ny,
                -wallOffsetN,
                Math.max(boundaryTol, 0.02)
            );
            if (bandPoly.length === 0) {
                continue;
            }

            let minBandU = Infinity;
            let maxBandU = -Infinity;
            for (let p = 0; p < bandPoly.length; p += 1) {
                const u = (bandPoly[p][0] - wall.p0[0]) * tx + (bandPoly[p][1] - wall.p0[1]) * ty;
                if (u < minBandU) minBandU = u;
                if (u > maxBandU) maxBandU = u;
            }
            const u0 = Math.max(0, minBandU);
            const u1 = Math.min(wall.length, maxBandU);
            const run = u1 - u0;
            if (run <= 0) {
                continue;
            }

            // Check blocked walk-through openings on this proximate wall
            const wallOps = Object.hasOwn(openingsByWall, wall.id) ? openingsByWall[wall.id] : [];
            for (const op of wallOps) {
                if (op.type !== 'door' && op.type !== 'doorway' && op.type !== 'arch') {
                    continue;
                }
                const opStart = op.pos - op.width / 2;
                const opEnd = op.pos + op.width / 2;
                const spanOverlap = Math.min(u1, opEnd) - Math.max(u0, opStart);
                if (
                    spanOverlap > collisionTol + 1e-9 &&
                    item.z < op.head - 0.01 &&
                    item.z + item.h > op.sill + 0.05
                ) {
                    defects.push({
                        code: 'OPENING_BLOCKED',
                        item: item.label,
                        detail: `"${item.label}" blocks ${op.type} "${op.tag}" on wall "${wall.id}" (overlap=${spanOverlap.toFixed(3)}).`,
                    });
                }
            }

            if (run >= minWallRun - 1e-9) {
                const cperp = Math.abs((item.cx - wall.p0[0]) * nx + (item.cy - wall.p0[1]) * ny);
                candidateWalls.push({
                    wall,
                    u0,
                    run,
                    cperpRounded: roundSpatial(cperp, 4),
                    wIdx,
                });
            }
        }

        if (candidateWalls.length > 0) {
            candidateWalls.sort((a, b) => {
                if (a.cperpRounded !== b.cperpRounded) {
                    return a.cperpRounded - b.cperpRounded;
                }
                if (Math.abs(b.run - a.run) > 1e-6) {
                    return b.run - a.run;
                }
                return a.wIdx - b.wIdx;
            });
            const win = candidateWalls[0];
            const wall = win.wall;
            const viewDir = [-wall.inward[0], -wall.inward[1]];
            const screenRight = [viewDir[1], -viewDir[0]];
            const dotRight = wall.tangent[0] * screenRight[0] + wall.tangent[1] * screenRight[1];
            const rawLeft = dotRight < 0
                ? wall.length - (win.u0 + win.run)
                : win.u0;
            const clampedLeft = Math.max(0, rawLeft);
            wallAttributions.push({
                label: item.label,
                wallId: wall.id,
                wallUStart: roundSpatial(win.u0, 6),
                run: roundSpatial(win.run, 6),
                interiorLeftOffset: roundSpatial(clampedLeft, 6),
                interiorRightOffset: roundSpatial(clampedLeft + win.run, 6),
                z: roundSpatial(item.z, 6),
                h: roundSpatial(item.h, 6),
            });
        }
    }

    // 2. Pairwise 3D-aware OBB collision detection
    for (let i = 0; i < prepared.length; i += 1) {
        const itemA = prepared[i];
        if (itemA.inside || (itemA.allowFloorOverlay && itemA.h <= 0.05)) {
            continue;
        }
        for (let j = i + 1; j < prepared.length; j += 1) {
            const itemB = prepared[j];
            if (itemB.inside || (itemB.allowFloorOverlay && itemB.h <= 0.05)) {
                continue;
            }
            const zOverlap = Math.min(itemA.z + itemA.h, itemB.z + itemB.h) - Math.max(itemA.z, itemB.z);
            if (zOverlap <= collisionTol + 1e-9) {
                continue;
            }
            const xyPenetration = obbPenetration2D(itemA, itemB);
            if (xyPenetration > collisionTol + 1e-9) {
                defects.push({
                    code: 'ITEM_COLLISION',
                    item: `${itemA.label}, ${itemB.label}`,
                    detail: `"${itemA.label}" and "${itemB.label}" collide (2D overlap=${xyPenetration.toFixed(3)}, Z overlap=${zOverlap.toFixed(3)}).`,
                });
            }
        }
    }

    return {
        valid: defects.length === 0,
        defects,
        wallAttributions,
    };
}

/**
 * Compile a camera-relative spatial architectural prompt block for a specific view,
 * classifying walls into `LEFT`, `AHEAD`, `RIGHT`, and `BEHIND`, computing visible windows,
 * enforcing solid-wall and tight-room scale invariants, and auditing scene descriptions for conflicts.
 *
 * @param {object} roomModel - Compiled spatial room model.
 * @param {object} viewConfig - Camera view configuration (`id`, `from`, `lookAt`, `camera`, `scene`).
 * @param {object} [options={}] - Prompt compilation options (`tightRoomThreshold`).
 * @returns {object}
 */
export function compileSpatialCameraPrompt(roomModel, viewConfig, options = {}) {
    if (!isPlainRecord(roomModel) || !Array.isArray(roomModel.walls) || roomModel.walls.length < 3) {
        throw new Error('compileSpatialCameraPrompt requires a compiled roomModel.');
    }
    if (!isPlainRecord(viewConfig)) {
        throw new Error('compileSpatialCameraPrompt requires a viewConfig object.');
    }
    if (options !== undefined && !isPlainRecord(options)) {
        throw new Error('compileSpatialCameraPrompt options must be a plain object.');
    }
    if (typeof viewConfig.id !== 'string' || !viewConfig.id.trim()) {
        throw new Error('viewConfig.id must be a non-empty string.');
    }
    const viewId = viewConfig.id.trim();
    const from = parseStrictPoint2D(viewConfig.from, 'viewConfig.from');
    const rawLookAt = viewConfig.lookAt !== undefined ? viewConfig.lookAt : viewConfig.look_at;
    const lookAt = parseStrictPoint2D(rawLookAt, 'viewConfig.lookAt');

    const dx = lookAt[0] - from[0];
    const dy = lookAt[1] - from[1];
    const lookDist = Math.hypot(dx, dy);
    if (lookDist <= 1e-6) {
        throw new Error('viewConfig.from and viewConfig.lookAt must be distinct coordinates.');
    }

    const safeOpts = options ?? {};
    const rawThresh = safeOpts.tightRoomThreshold !== undefined
        ? safeOpts.tightRoomThreshold
        : safeOpts.tight_room_threshold;
    const tightRoomThreshold = rawThresh !== undefined
        ? assertStrictFiniteNumber(rawThresh, 'options.tightRoomThreshold')
        : SPATIAL_GROUNDING_DEFAULTS.tightRoomThreshold;
    if (tightRoomThreshold <= 0) {
        throw new Error('options.tightRoomThreshold must be > 0.');
    }

    const forward = [dx / lookDist, dy / lookDist];
    const screenRight = [forward[1], -forward[0]];

    const sides = {
        LEFT: [],
        AHEAD: [],
        RIGHT: [],
        BEHIND: [],
    };
    const visibleWallMap = Object.create(null);

    const projectRel = (pt) => ({
        f: (pt[0] - from[0]) * forward[0] + (pt[1] - from[1]) * forward[1],
        r: (pt[0] - from[0]) * screenRight[0] + (pt[1] - from[1]) * screenRight[1],
    });

    for (const wall of roomModel.walls) {
        const mid = [(wall.p0[0] + wall.p1[0]) / 2, (wall.p0[1] + wall.p1[1]) / 2];
        const pr0 = projectRel(wall.p0);
        const pr1 = projectRel(wall.p1);
        const prM = projectRel(mid);
        const maxF = Math.max(pr0.f, pr1.f, prM.f);

        if (maxF <= 0.05) {
            sides.BEHIND.push(wall.id);
            continue;
        }

        // Clip wall segment [p0, p1] to camera front plane f >= 0
        let v0 = wall.p0;
        let v1 = wall.p1;
        if (pr0.f < 0 && pr1.f >= 0) {
            const t = pr0.f / (pr0.f - pr1.f);
            v0 = [wall.p0[0] + t * (wall.p1[0] - wall.p0[0]), wall.p0[1] + t * (wall.p1[1] - wall.p0[1])];
        } else if (pr1.f < 0 && pr0.f >= 0) {
            const t = pr0.f / (pr0.f - pr1.f);
            v1 = [wall.p0[0] + t * (wall.p1[0] - wall.p0[0]), wall.p0[1] + t * (wall.p1[1] - wall.p0[1])];
        }

        if (Math.hypot(v1[0] - v0[0], v1[1] - v0[1]) <= 0.05) {
            sides.BEHIND.push(wall.id);
            continue;
        }

        const visMid = [(v0[0] + v1[0]) / 2, (v0[1] + v1[1]) / 2];
        const vr0 = projectRel(v0);
        const vr1 = projectRel(v1);
        const vrM = projectRel(visMid);
        const straddlesAxis = (vr0.r <= 0.05 && vr1.r >= -0.05) || (vr1.r <= 0.05 && vr0.r >= -0.05);

        let bucket;
        if (straddlesAxis || Math.abs(vrM.r) <= vrM.f * 0.55) {
            bucket = 'AHEAD';
        } else if (vrM.r < 0) {
            bucket = 'LEFT';
        } else {
            bucket = 'RIGHT';
        }
        sides[bucket].push(wall.id);
        visibleWallMap[wall.id] = bucket;
    }

    const openings = Array.isArray(roomModel.openings) ? roomModel.openings : [];
    const features = Array.isArray(roomModel.features) ? roomModel.features : [];
    const visibleWindowTags = openings
        .filter((op) => op.type === 'window' && Object.hasOwn(visibleWallMap, op.wall))
        .map((op) => op.tag);

    const units = typeof roomModel.units === 'string' && roomModel.units ? roomModel.units : 'm';
    const ceilingHeight = isStrictFiniteNumber(roomModel.ceilingHeight) ? roomModel.ceilingHeight : 2.7;
    const narrowDim = isStrictFiniteNumber(roomModel.narrowDim) ? roomModel.narrowDim : 0;
    const longDim = isStrictFiniteNumber(roomModel.longDim) ? roomModel.longDim : 0;
    const isTightRoom = narrowDim > 0 && narrowDim <= tightRoomThreshold;

    const wallNameMap = Object.create(null);
    for (const w of roomModel.walls) {
        wallNameMap[w.id] = w.name || w.id;
    }

    const wallSummaries = roomModel.walls.map((w) => {
        const wOps = openings.filter((op) => op.wall === w.id).map((op) => `${op.tag} (${op.type}, ${op.width}${units})`);
        const wFeats = features.filter((ft) => ft.wall === w.id).map((ft) => `${ft.tag} (${ft.kind})`);
        const details = [...wOps, ...wFeats];
        return `- ${w.name} [${w.id}] (${w.length.toFixed(2)}${units}): ${details.length > 0 ? details.join(', ') : 'solid unbroken wall'}`;
    });
    const shellNotes = Array.isArray(roomModel.shellNotes) ? roomModel.shellNotes : [];
    const shellBlock = [
        `ROOM SHELL (${roomModel.name || 'Room'}): ${narrowDim.toFixed(2)}${units} x ${longDim.toFixed(2)}${units}, ceiling ${ceilingHeight.toFixed(2)}${units}.`,
        ...wallSummaries,
        ...(shellNotes.length > 0 ? [`Notes: ${shellNotes.join('; ')}`] : []),
    ].join('\n');

    const solidWallIds = Array.isArray(roomModel.solidWallIds) ? roomModel.solidWallIds : [];
    const solidLabels = solidWallIds.map((id) => `${id} (${Object.hasOwn(wallNameMap, id) ? wallNameMap[id] : id})`);
    const solidClause = solidWallIds.length > 0
        ? `SOLID WALL INVARIANT: Walls [${solidLabels.join(', ')}] have zero openings; do not depict any windows, doors, or alcoves on them.`
        : 'SOLID WALL INVARIANT: Every wall opening must match its exact compiled tag and span.';

    const scaleBlock = isTightRoom
        ? `SCALE LOCK (TIGHT ROOM ${narrowDim.toFixed(2)}${units} <= ${tightRoomThreshold.toFixed(2)}${units}): Preserve true compact architectural proportions; do not stretch wall spacing or exaggerate room depth with ultra-wide distortion.`
        : `SCALE LOCK: Maintain true ${narrowDim.toFixed(2)}${units} x ${longDim.toFixed(2)}${units} floor-plan proportions and ${ceilingHeight.toFixed(2)}${units} ceiling height.`;

    const cameraLine = typeof viewConfig.camera === 'string' && viewConfig.camera.trim()
        ? ` (${viewConfig.camera.trim()})`
        : '';
    const windowClause = visibleWindowTags.length > 0
        ? `Visible windows in frame: [${visibleWindowTags.join(', ')}].`
        : 'No windows are visible in this camera orientation (any windows lie behind the camera or room is windowless).';
    const orientationBlock = [
        `CAMERA ORIENTATION [${viewId}]${cameraLine}: from (${from[0].toFixed(2)}, ${from[1].toFixed(2)}) looking at (${lookAt[0].toFixed(2)}, ${lookAt[1].toFixed(2)}).`,
        `AHEAD: [${sides.AHEAD.join(', ') || 'none'}] | LEFT: [${sides.LEFT.join(', ') || 'none'}] | RIGHT: [${sides.RIGHT.join(', ') || 'none'}] | BEHIND (out of frame): [${sides.BEHIND.join(', ') || 'none'}].`,
        windowClause,
    ].join('\n');

    const mustAppear = Array.isArray(roomModel.mustAppear) ? roomModel.mustAppear : [];
    const mustAppearBlock = mustAppear.length > 0
        ? `MUST APPEAR: ${mustAppear.join('; ')}.`
        : '';

    const sceneText = typeof viewConfig.scene === 'string' ? viewConfig.scene.trim() : '';
    const sceneConflicts = [];
    if (sceneText.length > 0) {
        const deniesWindowRe = /\b(?:no\s+windows?(?:\s+(?:is|are))?(?:\s+visible|\s+in\s+(?:view|frame|sight|shot|this\s+room))?|windowless|without\s+(?:any\s+)?windows?|zero\s+windows?)\b/i;
        let mentionsUnnegatedWindow = false;
        const winIter = sceneText.matchAll(/\bwindows?\b/gi);
        for (const m of winIter) {
            const idx = m.index ?? 0;
            const prefix = sceneText.slice(Math.max(0, idx - 32), idx).toLowerCase();
            const after = sceneText.slice(idx, Math.min(sceneText.length, idx + 36)).toLowerCase();
            const negatedBefore = /\b(?:no|not|without|zero|lack|lacks|lacking|absent|behind|off-camera)\s+(?:[a-z0-9_-]+\s+){0,3}$/.test(prefix);
            const negatedAfter = /^windows?\s+(?:is\s+|are\s+)?(?:out\s+of\s+(?:shot|frame|view)|behind\s+the\s+camera|not\s+(?:in\s+(?:shot|frame|view)|visible))/.test(after);
            if (!negatedBefore && !negatedAfter) {
                mentionsUnnegatedWindow = true;
                break;
            }
        }
        const daylightStream = /\b(?:sunlight|daylight|morning\s+light|afternoon\s+sun)\s+(?:streams?|streaming|pouring|filtering|flooding|coming|through)\b/i.test(sceneText);

        if (visibleWindowTags.length === 0 && !deniesWindowRe.test(sceneText) && (mentionsUnnegatedWindow || daylightStream)) {
            sceneConflicts.push(
                `View "${viewId}" scene description claims a visible window or direct window light, but visibleWindowTags is empty for this camera orientation.`
            );
        }
        if (visibleWindowTags.length > 0 && deniesWindowRe.test(sceneText)) {
            sceneConflicts.push(
                `View "${viewId}" scene description claims no window is visible, contradicting visibleWindowTags [${visibleWindowTags.join(', ')}].`
            );
        }
        for (const solidId of solidWallIds) {
            const cardinalLower = solidId.toLowerCase();
            if (cardinalLower === 'north' || cardinalLower === 'south' || cardinalLower === 'east' || cardinalLower === 'west') {
                const solidClaimRe = new RegExp(`\\b(?:window|door|doorway|archway)s?\\s+on\\s+the\\s+${cardinalLower}\\s+wall\\b`, 'i');
                if (solidClaimRe.test(sceneText)) {
                    sceneConflicts.push(
                        `View "${viewId}" scene description places an opening on solid wall "${solidId}".`
                    );
                }
            }
        }
    }

    const promptParts = [
        shellBlock,
        solidClause,
        scaleBlock,
        orientationBlock,
        ...(mustAppearBlock ? [mustAppearBlock] : []),
        ...(sceneText ? [`SCENE: ${sceneText}`] : []),
    ];

    return {
        viewId,
        prompt: promptParts.join('\n\n'),
        shellBlock,
        solidClause,
        scaleBlock,
        orientationBlock,
        mustAppearBlock,
        sides,
        visibleWindowTags,
        isTightRoom,
        sceneConflicts,
    };
}

function tokenizeAxisDescription(text) {
    const matches = text.toLowerCase().match(/[a-z0-9]{2,}/g);
    if (!matches) return new Set();
    return new Set(matches);
}

/**
 * Evaluate pairwise structural $k$-of-$N$ axis differentiation across design direction candidates,
 * preventing cosmetic palette swaps by enforcing normalized string + lexical Jaccard diversity,
 * non-empty axis coverage, and required budget-tier coverage.
 *
 * @param {Array<object>} candidates - Direction candidates with `id`, optional `budgetTier`, and `axes`.
 * @param {object} [options={}] - Diversity gate options.
 * @returns {object}
 */
export function evaluateStructuralAxesDiversity(candidates, options = {}) {
    if (!Array.isArray(candidates)) {
        throw new Error('evaluateStructuralAxesDiversity requires a candidates array.');
    }
    if (options !== undefined && !isPlainRecord(options)) {
        throw new Error('evaluateStructuralAxesDiversity options must be a plain object.');
    }
    const safeOpts = options ?? {};

    let axes;
    if (safeOpts.axes !== undefined) {
        if (!Array.isArray(safeOpts.axes) || safeOpts.axes.length === 0) {
            throw new Error('options.axes must be a non-empty array of axis names.');
        }
        const seenAxes = Object.create(null);
        axes = [];
        for (let i = 0; i < safeOpts.axes.length; i += 1) {
            const rawAx = safeOpts.axes[i];
            if (typeof rawAx !== 'string' || !rawAx.trim()) {
                throw new Error(`options.axes[${i}] must be a non-empty string.`);
            }
            const cleanAx = rawAx.trim();
            if (!Object.hasOwn(seenAxes, cleanAx)) {
                seenAxes[cleanAx] = true;
                axes.push(cleanAx);
            }
        }
    } else {
        axes = [...DEFAULT_STRUCTURAL_DESIGN_AXES];
    }

    const rawMinDiff = safeOpts.minDifferingAxes !== undefined
        ? safeOpts.minDifferingAxes
        : safeOpts.min_differing_axes;
    const minDifferingAxes = rawMinDiff !== undefined
        ? assertStrictFiniteNumber(rawMinDiff, 'options.minDifferingAxes')
        : Math.ceil(axes.length / 2);
    if (!Number.isInteger(minDifferingAxes) || minDifferingAxes < 1 || minDifferingAxes > axes.length) {
        throw new Error(`options.minDifferingAxes must be an integer between 1 and ${axes.length}.`);
    }

    const rawSim = safeOpts.similarityThreshold !== undefined
        ? safeOpts.similarityThreshold
        : safeOpts.similarity_threshold;
    const similarityThreshold = rawSim !== undefined
        ? assertStrictFiniteNumber(rawSim, 'options.similarityThreshold')
        : 0.72;
    if (similarityThreshold <= 0 || similarityThreshold > 1) {
        throw new Error('options.similarityThreshold must be in (0, 1].');
    }

    const rawReqTiers = safeOpts.requiredBudgetTiers !== undefined
        ? safeOpts.requiredBudgetTiers
        : safeOpts.required_budget_tiers;
    if (rawReqTiers !== undefined && !Array.isArray(rawReqTiers)) {
        throw new Error('options.requiredBudgetTiers must be an array of strings.');
    }
    const requiredBudgetTiers = (rawReqTiers ?? []).map((t, idx) => {
        if (typeof t !== 'string' || !t.trim()) {
            throw new Error(`options.requiredBudgetTiers[${idx}] must be a non-empty string.`);
        }
        return t.trim();
    });

    const missingAxes = [];
    const presentTiersMap = Object.create(null);
    const seenCandidateIds = Object.create(null);

    const parsedCandidates = candidates.map((cand, idx) => {
        if (!isPlainRecord(cand) || typeof cand.id !== 'string' || !cand.id.trim()) {
            throw new Error(`candidates[${idx}] must be an object with a non-empty string "id".`);
        }
        const id = cand.id.trim();
        if (Object.hasOwn(seenCandidateIds, id)) {
            throw new Error(`Duplicate candidate id "${id}".`);
        }
        seenCandidateIds[id] = true;

        const rawTier = cand.budgetTier !== undefined ? cand.budgetTier : cand.budget_tier;
        if (rawTier !== undefined && rawTier !== null) {
            if (typeof rawTier !== 'string') {
                throw new Error(`candidates[${idx}].budgetTier must be a string.`);
            }
            if (rawTier.trim()) {
                presentTiersMap[rawTier.trim().toLowerCase()] = true;
            }
        }

        if (cand.axes !== undefined && !isPlainRecord(cand.axes)) {
            throw new Error(`candidates[${idx}].axes must be a plain object.`);
        }
        const candAxes = cand.axes ?? {};
        const axisData = Object.create(null);
        for (const axis of axes) {
            const rawVal = Object.hasOwn(candAxes, axis) ? candAxes[axis] : undefined;
            if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
                missingAxes.push({ id, axis });
                axisData[axis] = null;
            } else {
                const normalized = rawVal.trim().toLowerCase().replace(/\s+/g, ' ');
                axisData[axis] = {
                    normalized,
                    tokens: tokenizeAxisDescription(normalized),
                };
            }
        }
        return { id, axisData };
    });

    const pairResults = [];
    const nearDuplicates = [];
    for (let i = 0; i < parsedCandidates.length; i += 1) {
        for (let j = i + 1; j < parsedCandidates.length; j += 1) {
            const cA = parsedCandidates[i];
            const cB = parsedCandidates[j];
            const differingAxes = [];
            const sharedAxes = [];

            for (const axis of axes) {
                const entryA = cA.axisData[axis];
                const entryB = cB.axisData[axis];
                if (!entryA || !entryB) {
                    // Missing/blank axis values never count as valid structural differentiation
                    continue;
                }
                let isSame = entryA.normalized === entryB.normalized;
                if (!isSame && entryA.tokens.size > 0 && entryB.tokens.size > 0) {
                    let inter = 0;
                    for (const tok of entryA.tokens) {
                        if (entryB.tokens.has(tok)) {
                            inter += 1;
                        }
                    }
                    const union = entryA.tokens.size + entryB.tokens.size - inter;
                    const jaccard = union > 0 ? inter / union : 0;
                    if (jaccard >= similarityThreshold) {
                        isSame = true;
                    }
                }
                if (isSame) {
                    sharedAxes.push(axis);
                } else {
                    differingAxes.push(axis);
                }
            }

            const diffCount = differingAxes.length;
            const distinct = diffCount >= minDifferingAxes;
            pairResults.push({
                a: cA.id,
                b: cB.id,
                differingAxes,
                sharedAxes,
                diffCount,
                distinct,
            });
            if (!distinct) {
                nearDuplicates.push({
                    a: cA.id,
                    b: cB.id,
                    diffCount,
                    sharedAxes: [...sharedAxes],
                });
            }
        }
    }

    const missingBudgetTiers = requiredBudgetTiers.filter(
        (tier) => !Object.hasOwn(presentTiersMap, tier.toLowerCase())
    );

    const valid =
        parsedCandidates.length > 0 &&
        nearDuplicates.length === 0 &&
        missingAxes.length === 0 &&
        missingBudgetTiers.length === 0;

    const summary = valid
        ? `Diversity gate PASSED across ${parsedCandidates.length} candidate(s) (${pairResults.length} pair(s) >= ${minDifferingAxes}/${axes.length} differing axes).`
        : `Diversity gate FAILED: ${nearDuplicates.length} near-duplicate pair(s), ${missingAxes.length} missing axis value(s), ${missingBudgetTiers.length} missing budget tier(s).`;

    return {
        valid,
        axes,
        minDifferingAxes,
        candidateCount: parsedCandidates.length,
        pairResults,
        nearDuplicates,
        missingAxes,
        missingBudgetTiers,
        summary,
    };
}

/**
 * Zero-I/O preflight validator across `directions × views`, distinguishing blocking errors from warnings,
 * resolving `<dirId>-<dwg>.png` with `_shell-<dwg>.png` fallback warnings, and forecasting quota windows/spend.
 *
 * @param {object} spec - Batch render dry-run specification.
 * @returns {object}
 */
export function validateRenderBatchDryRun(spec) {
    if (!isPlainRecord(spec)) {
        throw new Error('validateRenderBatchDryRun requires a plain specification object.');
    }
    if (!Array.isArray(spec.directions)) {
        throw new Error('spec.directions must be an array.');
    }
    if (!Array.isArray(spec.views)) {
        throw new Error('spec.views must be an array.');
    }

    const rawAvailDrawings = spec.availableDrawings !== undefined ? spec.availableDrawings : spec.available_drawings;
    if (rawAvailDrawings !== undefined && !Array.isArray(rawAvailDrawings)) {
        throw new Error('spec.availableDrawings must be an array of strings.');
    }
    const drawingMap = Object.create(null);
    for (const item of rawAvailDrawings ?? []) {
        if (typeof item !== 'string') {
            throw new Error('availableDrawings entries must be strings.');
        }
        const trimmed = item.trim();
        if (trimmed) {
            drawingMap[trimmed] = true;
        }
    }

    const rawAvailPhotos = spec.availablePhotos !== undefined ? spec.availablePhotos : spec.available_photos;
    if (rawAvailPhotos !== undefined && !Array.isArray(rawAvailPhotos)) {
        throw new Error('spec.availablePhotos must be an array of strings.');
    }
    const photoMap = Object.create(null);
    for (const item of rawAvailPhotos ?? []) {
        if (typeof item !== 'string') {
            throw new Error('availablePhotos entries must be strings.');
        }
        const trimmed = item.trim();
        if (trimmed) {
            photoMap[trimmed] = true;
        }
    }

    const rawConfirmed = spec.roomConfirmed !== undefined ? spec.roomConfirmed : spec.room_confirmed;
    if (rawConfirmed !== undefined && typeof rawConfirmed !== 'boolean') {
        throw new Error('spec.roomConfirmed must be a boolean.');
    }
    const roomConfirmed = rawConfirmed === true;

    if (spec.backend !== undefined && (typeof spec.backend !== 'string' || !spec.backend.trim())) {
        throw new Error('spec.backend must be a non-empty string.');
    }
    const backend = typeof spec.backend === 'string' ? spec.backend.trim() : 'local';

    const rawFreeIds = spec.freeBackendIds !== undefined ? spec.freeBackendIds : spec.free_backend_ids;
    if (rawFreeIds !== undefined && !Array.isArray(rawFreeIds)) {
        throw new Error('spec.freeBackendIds must be an array of strings.');
    }
    const freeBackendMap = Object.create(null);
    for (const fb of rawFreeIds ?? ['local', 'codex']) {
        if (typeof fb !== 'string' || !fb.trim()) {
            throw new Error('freeBackendIds entries must be non-empty strings.');
        }
        freeBackendMap[fb.trim()] = true;
    }

    const rawQuota = spec.freeQuotaPerWindow !== undefined ? spec.freeQuotaPerWindow : spec.free_quota_per_window;
    const freeQuotaPerWindow = rawQuota !== undefined
        ? assertStrictFiniteNumber(rawQuota, 'spec.freeQuotaPerWindow')
        : 45;
    if (!Number.isInteger(freeQuotaPerWindow) || freeQuotaPerWindow < 1) {
        throw new Error('spec.freeQuotaPerWindow must be an integer >= 1.');
    }

    const rawPaidRate = spec.paidUsdPerImage !== undefined ? spec.paidUsdPerImage : spec.paid_usd_per_image;
    const paidUsdPerImage = rawPaidRate !== undefined
        ? assertStrictFiniteNumber(rawPaidRate, 'spec.paidUsdPerImage')
        : 0.183;
    if (paidUsdPerImage < 0) {
        throw new Error('spec.paidUsdPerImage must be >= 0.');
    }

    const rawSpent = spec.spentUsd !== undefined ? spec.spentUsd : spec.spent_usd;
    const spentUsd = rawSpent !== undefined
        ? assertStrictFiniteNumber(rawSpent, 'spec.spentUsd')
        : 0;
    if (spentUsd < 0) {
        throw new Error('spec.spentUsd must be >= 0.');
    }

    const rawMaxSpend = spec.maxSpendUsd !== undefined ? spec.maxSpendUsd : spec.max_spend_usd;
    let maxSpendUsd = null;
    if (rawMaxSpend !== undefined && rawMaxSpend !== null) {
        maxSpendUsd = assertStrictFiniteNumber(rawMaxSpend, 'spec.maxSpendUsd');
        if (maxSpendUsd < 0) {
            throw new Error('spec.maxSpendUsd must be >= 0.');
        }
    }

    const directions = spec.directions.map((dir, idx) => {
        if (!isPlainRecord(dir) || typeof dir.id !== 'string' || !dir.id.trim()) {
            throw new Error(`directions[${idx}] must have a non-empty string "id".`);
        }
        return { ...dir, id: dir.id.trim() };
    });

    const views = spec.views.map((vw, idx) => {
        if (!isPlainRecord(vw) || typeof vw.id !== 'string' || !vw.id.trim()) {
            throw new Error(`views[${idx}] must have a non-empty string "id".`);
        }
        return { ...vw, id: vw.id.trim() };
    });

    const viewReports = [];
    let errorCount = 0;
    let warningCount = 0;
    let readyViews = 0;

    for (const dir of directions) {
        for (const vw of views) {
            const errors = [];
            const warnings = [];
            const resolvedRefs = [];

            if (typeof vw.camera !== 'string' || vw.camera.trim().length === 0) {
                errors.push({
                    code: BATCH_RENDER_GATE_CODES.MISSING_VIEW_CAMERA,
                    message: `View "${vw.id}" is missing a non-empty camera specification.`,
                });
            }

            const rawFrom = vw.from;
            const rawLook = vw.lookAt !== undefined ? vw.lookAt : vw.look_at;
            if (
                rawFrom === undefined ||
                rawFrom === null ||
                rawLook === undefined ||
                rawLook === null ||
                (Array.isArray(rawFrom) && rawFrom.length === 0) ||
                (Array.isArray(rawLook) && rawLook.length === 0)
            ) {
                errors.push({
                    code: BATCH_RENDER_GATE_CODES.MISSING_ORIENTATION_VECTORS,
                    message: `View "${vw.id}" is missing spatial orientation vectors (from / lookAt).`,
                });
            } else {
                const fromPt = parseStrictPoint2D(rawFrom, `view(${vw.id}).from`);
                const lookPt = parseStrictPoint2D(rawLook, `view(${vw.id}).lookAt`);
                if (Math.hypot(lookPt[0] - fromPt[0], lookPt[1] - fromPt[1]) <= 1e-6) {
                    errors.push({
                        code: BATCH_RENDER_GATE_CODES.MISSING_ORIENTATION_VECTORS,
                        message: `View "${vw.id}" has degenerate identical from and lookAt coordinates.`,
                    });
                }
            }

            const withPng = (s) => {
                const lastSlash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
                const base = lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
                return /\.[a-z0-9]{1,8}$/i.test(base) ? s : `${s}.png`;
            };
            if (vw.drawings !== undefined && !Array.isArray(vw.drawings)) {
                throw new Error(`view(${vw.id}).drawings must be an array of strings.`);
            }
            for (const dwgRaw of vw.drawings ?? []) {
                if (typeof dwgRaw !== 'string' || !dwgRaw.trim()) {
                    throw new Error(`view(${vw.id}).drawings entries must be non-empty strings.`);
                }
                const trimmedDwg = dwgRaw.trim();
                const hadPlaceholder = /\{(?:dir|direction|direction_id|id)\}/i.test(trimmedDwg);
                const templated = trimmedDwg.replace(/\{(?:dir|direction|direction_id|id)\}/gi, dir.id);
                const stem = trimmedDwg.replace(/\.png$/i, '');
                const primaryCandidates = hadPlaceholder
                    ? Array.from(new Set([templated, withPng(templated)]))
                    : Array.from(new Set([`${dir.id}-${stem}.png`, withPng(trimmedDwg), trimmedDwg]));
                const matchedPrimary = primaryCandidates.find((cand) => Object.hasOwn(drawingMap, cand));
                if (matchedPrimary !== undefined) {
                    resolvedRefs.push(matchedPrimary);
                } else {
                    const prefixFallbacks = [];
                    for (const sep of ['-', '_', '/']) {
                        const pref = `${dir.id}${sep}`;
                        if (trimmedDwg.startsWith(pref)) {
                            const tail = trimmedDwg.slice(pref.length);
                            prefixFallbacks.push(
                                withPng(`_shell${sep}${tail}`),
                                `_shell${sep}${tail}`,
                                withPng(`shell${sep}${tail}`),
                                `shell${sep}${tail}`
                            );
                        }
                    }
                    const shellCandidates = Array.from(
                        new Set([
                            ...(hadPlaceholder
                                ? [
                                    trimmedDwg.replace(/\{(?:dir|direction|direction_id|id)\}/gi, '_shell'),
                                    withPng(trimmedDwg.replace(/\{(?:dir|direction|direction_id|id)\}/gi, '_shell')),
                                    trimmedDwg.replace(/\{(?:dir|direction|direction_id|id)\}/gi, 'shell'),
                                    withPng(trimmedDwg.replace(/\{(?:dir|direction|direction_id|id)\}/gi, 'shell')),
                                ]
                                : []),
                            ...prefixFallbacks,
                            `_shell-${stem}.png`,
                            `shell-${stem}.png`,
                            withPng(`_shell-${trimmedDwg}`),
                            withPng(`shell-${trimmedDwg}`),
                        ])
                    ).filter((cand) => !primaryCandidates.includes(cand));
                    const matchedShell = shellCandidates.find((cand) => Object.hasOwn(drawingMap, cand));
                    if (matchedShell !== undefined) {
                        resolvedRefs.push(matchedShell);
                        warnings.push({
                            code: BATCH_RENDER_GATE_CODES.SHELL_DRAWING_FALLBACK,
                            message: `Direction "${dir.id}" view "${vw.id}" missing "${primaryCandidates[0]}"; falling back to "${matchedShell}".`,
                        });
                    } else {
                        errors.push({
                            code: BATCH_RENDER_GATE_CODES.MISSING_REFERENCE_DRAWING,
                            message: `Direction "${dir.id}" view "${vw.id}" missing reference drawing "${primaryCandidates[0]}".`,
                        });
                    }
                }
            }

            if (vw.photos !== undefined && !Array.isArray(vw.photos)) {
                throw new Error(`view(${vw.id}).photos must be an array of strings.`);
            }
            for (const photoRaw of vw.photos ?? []) {
                if (typeof photoRaw !== 'string' || !photoRaw.trim()) {
                    throw new Error(`view(${vw.id}).photos entries must be non-empty strings.`);
                }
                const cleanPhoto = photoRaw.trim();
                const templatedPhoto = cleanPhoto.replace(/\{(?:dir|direction|direction_id|id)\}/gi, dir.id);
                if (Object.hasOwn(photoMap, templatedPhoto)) {
                    resolvedRefs.push(templatedPhoto);
                } else if (Object.hasOwn(photoMap, cleanPhoto)) {
                    resolvedRefs.push(cleanPhoto);
                } else {
                    errors.push({
                        code: BATCH_RENDER_GATE_CODES.MISSING_REFERENCE_PHOTO,
                        message: `View "${vw.id}" references missing site photo "${templatedPhoto}".`,
                    });
                }
            }

            if (!roomConfirmed) {
                warnings.push({
                    code: BATCH_RENDER_GATE_CODES.UNCONFIRMED_DIMENSIONS,
                    message: `Room dimensions are unconfirmed for direction "${dir.id}" view "${vw.id}".`,
                });
            }

            const ready = errors.length === 0;
            if (ready) {
                readyViews += 1;
            }
            errorCount += errors.length;
            warningCount += warnings.length;
            viewReports.push({
                directionId: dir.id,
                viewId: vw.id,
                ready,
                errors,
                warnings,
                resolvedRefs,
            });
        }
    }

    const totalViews = viewReports.length;
    const isFree = Object.hasOwn(freeBackendMap, backend);
    const totalImages = totalViews;
    const windowsNeeded = totalImages === 0
        ? 0
        : (isFree ? Math.ceil(totalImages / freeQuotaPerWindow) : 1);
    const quotaPauses = isFree ? Math.max(0, windowsNeeded - 1) : 0;
    const estimatedCostUsd = isFree ? 0 : roundSpatial(totalImages * paidUsdPerImage, 6);
    const exceedsCeiling = maxSpendUsd !== null
        ? (isFree ? spentUsd > maxSpendUsd + 1e-9 : spentUsd + estimatedCostUsd > maxSpendUsd + 1e-9)
        : false;

    const forecast = {
        backend,
        isFree,
        totalImages,
        windowsNeeded,
        quotaPauses,
        estimatedCostUsd,
        exceedsCeiling,
    };

    return {
        valid: totalViews > 0 && errorCount === 0 && !exceedsCeiling,
        totalViews,
        readyViews,
        errorCount,
        warningCount,
        viewReports,
        forecast,
    };
}

/**
 * Create a stateful pilot-first & spend-ceiling batch render gate enforcing client approvals
 * (`brief`, `room-model`, `direction-set`, `pilot`, `spend`, `report`), `$0` free-backend defaults,
 * non-silent paid fallback blocks, pilot-direction isolation, and consecutive-failure circuit breaking.
 *
 * @param {object} [options={}] - Batch gate configuration.
 * @returns {object}
 */
export function createPilotSpendBatchGate(options = {}) {
    if (options !== undefined && !isPlainRecord(options)) {
        throw new Error('createPilotSpendBatchGate options must be a plain object.');
    }
    const safeOpts = options ?? {};

    const rawDefaultBackend = safeOpts.defaultBackend !== undefined
        ? safeOpts.defaultBackend
        : safeOpts.default_backend;
    if (rawDefaultBackend !== undefined && (typeof rawDefaultBackend !== 'string' || !rawDefaultBackend.trim())) {
        throw new Error('options.defaultBackend must be a non-empty string.');
    }
    const defaultBackend = typeof rawDefaultBackend === 'string' ? rawDefaultBackend.trim() : 'local';

    const rawFallback = safeOpts.fallbackBackend !== undefined
        ? safeOpts.fallbackBackend
        : safeOpts.fallback_backend;
    if (rawFallback !== undefined && rawFallback !== null && typeof rawFallback !== 'string') {
        throw new Error('options.fallbackBackend must be a string or null.');
    }
    const fallbackBackend = typeof rawFallback === 'string' && rawFallback.trim()
        ? rawFallback.trim()
        : null;

    const rawFreeBackends = safeOpts.freeBackends !== undefined
        ? safeOpts.freeBackends
        : safeOpts.free_backends;
    if (rawFreeBackends !== undefined && !Array.isArray(rawFreeBackends)) {
        throw new Error('options.freeBackends must be an array of strings.');
    }
    const freeBackendsList = [];
    const freeBackendMap = Object.create(null);
    for (const entry of rawFreeBackends ?? ['local', 'codex']) {
        if (typeof entry !== 'string' || !entry.trim()) {
            throw new Error('options.freeBackends entries must be non-empty strings.');
        }
        const clean = entry.trim();
        if (!Object.hasOwn(freeBackendMap, clean)) {
            freeBackendMap[clean] = true;
            freeBackendsList.push(clean);
        }
    }

    const rawMaxSpend = safeOpts.maxSpendUsd !== undefined
        ? safeOpts.maxSpendUsd
        : safeOpts.max_spend_usd;
    let maxSpendUsd = null;
    if (rawMaxSpend !== undefined && rawMaxSpend !== null) {
        maxSpendUsd = assertStrictFiniteNumber(rawMaxSpend, 'options.maxSpendUsd');
        if (maxSpendUsd < 0) {
            throw new Error('options.maxSpendUsd must be >= 0.');
        }
    }

    const rawInitSpent = safeOpts.initialSpentUsd !== undefined
        ? safeOpts.initialSpentUsd
        : safeOpts.initial_spent_usd;
    const initSpentVal = rawInitSpent !== undefined
        ? assertStrictFiniteNumber(rawInitSpent, 'options.initialSpentUsd')
        : 0;
    if (initSpentVal < 0) {
        throw new Error('options.initialSpentUsd must be >= 0.');
    }
    let spentUsd = roundSpatial(initSpentVal, 6);

    const rawMaxFailures = safeOpts.maxConsecutiveFailures !== undefined
        ? safeOpts.maxConsecutiveFailures
        : safeOpts.max_consecutive_failures;
    const maxConsecutiveFailures = rawMaxFailures !== undefined
        ? assertStrictFiniteNumber(rawMaxFailures, 'options.maxConsecutiveFailures')
        : 3;
    if (!Number.isInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
        throw new Error('options.maxConsecutiveFailures must be an integer >= 1.');
    }

    const rawPilotId = safeOpts.pilotDirectionId !== undefined
        ? safeOpts.pilotDirectionId
        : safeOpts.pilot_direction_id;
    if (rawPilotId !== undefined && rawPilotId !== null && (typeof rawPilotId !== 'string' || !rawPilotId.trim())) {
        throw new Error('options.pilotDirectionId must be a non-empty string or null.');
    }
    let latchedPilotDirectionId = typeof rawPilotId === 'string' ? rawPilotId.trim() : null;

    const validGateMap = Object.create(null);
    for (const g of VALID_BATCH_RENDER_GATES) {
        validGateMap[g] = true;
    }

    const approvals = Object.create(null);
    const ledger = [];
    const auditLog = [];
    let consecutiveFailures = 0;

    const rawInitialApprovals = safeOpts.initialApprovals !== undefined
        ? safeOpts.initialApprovals
        : safeOpts.initial_approvals;
    if (rawInitialApprovals !== undefined) {
        if (!isPlainRecord(rawInitialApprovals)) {
            throw new Error('options.initialApprovals must be a plain object.');
        }
        for (const gateKey of Object.keys(rawInitialApprovals)) {
            if (!Object.hasOwn(validGateMap, gateKey)) {
                throw new Error(`Unknown initial approval gate "${gateKey}".`);
            }
            const meta = rawInitialApprovals[gateKey];
            if (typeof meta !== 'boolean' && !isPlainRecord(meta)) {
                throw new Error(`initialApprovals["${gateKey}"] must be boolean or an approval metadata object.`);
            }
            if (meta === false) {
                continue;
            }
            let by = 'client';
            let note = '';
            if (isPlainRecord(meta)) {
                if (meta.approved !== undefined && typeof meta.approved !== 'boolean') {
                    throw new Error(`initialApprovals["${gateKey}"].approved must be a boolean.`);
                }
                if (meta.by !== undefined) {
                    if (typeof meta.by !== 'string' || !meta.by.trim()) {
                        throw new Error(`initialApprovals["${gateKey}"].by must be a non-empty string.`);
                    }
                    by = meta.by.trim();
                }
                if (meta.note !== undefined) {
                    if (typeof meta.note !== 'string') {
                        throw new Error(`initialApprovals["${gateKey}"].note must be a string.`);
                    }
                    note = meta.note;
                }
                if (meta.approved === false) {
                    continue;
                }
            }
            approvals[gateKey] = { approved: true, by, note };
            auditLog.push({ action: 'approve', gate: gateKey, by, note });
        }
    }

    function assertValidGateName(gate) {
        if (typeof gate !== 'string' || !Object.hasOwn(validGateMap, gate)) {
            throw new Error(
                `Invalid gate "${String(gate)}". Valid gates: ${VALID_BATCH_RENDER_GATES.join(', ')}.`
            );
        }
    }

    function isApproved(gate) {
        return Boolean(
            typeof gate === 'string' &&
            Object.hasOwn(validGateMap, gate) &&
            Object.hasOwn(approvals, gate) &&
            approvals[gate].approved === true
        );
    }

    function approveGate(gate, meta = {}) {
        assertValidGateName(gate);
        let by = 'client';
        let note = '';
        if (typeof meta === 'string') {
            if (!meta.trim()) {
                throw new Error('approveGate meta string must be non-empty.');
            }
            by = meta.trim();
        } else if (isPlainRecord(meta)) {
            if (meta.approved !== undefined) {
                if (typeof meta.approved !== 'boolean' || meta.approved !== true) {
                    throw new Error('approveGate meta.approved must be true when provided (use revokeGate to revoke).');
                }
            }
            if (meta.by !== undefined) {
                if (typeof meta.by !== 'string' || !meta.by.trim()) {
                    throw new Error('approveGate meta.by must be a non-empty string.');
                }
                by = meta.by.trim();
            }
            if (meta.note !== undefined) {
                if (typeof meta.note !== 'string') {
                    throw new Error('approveGate meta.note must be a string.');
                }
                note = meta.note;
            }
        } else if (meta !== undefined) {
            throw new Error('approveGate meta must be an object or string.');
        }
        approvals[gate] = { approved: true, by, note };
        auditLog.push({ action: 'approve', gate, by, note });
        return { ok: true, gate, approved: true, by, note };
    }

    function revokeGate(gate, reason = '') {
        assertValidGateName(gate);
        let cleanReason = '';
        if (typeof reason === 'string') {
            cleanReason = reason;
        } else if (isPlainRecord(reason) && typeof reason.reason === 'string') {
            cleanReason = reason.reason;
        } else if (reason !== undefined) {
            throw new Error('revokeGate reason must be a string.');
        }
        delete approvals[gate];
        auditLog.push({ action: 'revoke', gate, reason: cleanReason });
        return { ok: true, gate, approved: false, reason: cleanReason };
    }

    function evaluateBackendEligibility(backendId, source) {
        const isFree = Object.hasOwn(freeBackendMap, backendId);
        if (!isFree) {
            if (!isApproved('spend')) {
                return {
                    ok: false,
                    backend: null,
                    source,
                    code: BATCH_RENDER_GATE_CODES.SPEND_GATE_UNAPPROVED,
                    reason: `Paid backend "${backendId}" is blocked until the "spend" gate is approved.`,
                };
            }
            if (maxSpendUsd !== null && spentUsd >= maxSpendUsd - 1e-9) {
                return {
                    ok: false,
                    backend: null,
                    source,
                    code: BATCH_RENDER_GATE_CODES.SPEND_CEILING_EXCEEDED,
                    reason: `Spend ceiling reached ($${spentUsd.toFixed(4)} / $${maxSpendUsd.toFixed(4)}); paid backend "${backendId}" blocked.`,
                };
            }
        }
        return {
            ok: true,
            backend: backendId,
            source,
            code: null,
            reason: null,
        };
    }

    function resolveBackend(requested) {
        if (requested !== undefined && requested !== null) {
            if (typeof requested !== 'string' || !requested.trim()) {
                throw new Error('resolveBackend requested backend must be a non-empty string.');
            }
            return evaluateBackendEligibility(requested.trim(), 'requested');
        }
        return evaluateBackendEligibility(defaultBackend, 'default');
    }

    function resolveFallback(currentBackend) {
        if (currentBackend !== undefined && currentBackend !== null && typeof currentBackend !== 'string') {
            throw new Error('resolveFallback currentBackend must be a string.');
        }
        const curr = typeof currentBackend === 'string' && currentBackend.trim()
            ? currentBackend.trim()
            : defaultBackend;
        if (!fallbackBackend || fallbackBackend === curr) {
            return {
                ok: false,
                backend: null,
                code: null,
                reason: 'No distinct fallback backend is configured.',
            };
        }
        const check = evaluateBackendEligibility(fallbackBackend, 'fallback');
        return {
            ok: check.ok,
            backend: check.backend,
            code: check.code,
            reason: check.reason,
        };
    }

    function isFreeBackend(backendId) {
        return Object.hasOwn(freeBackendMap, backendId);
    }

    function isSpendCeilingTripped(backendToCheck = defaultBackend) {
        if (maxSpendUsd === null) return false;
        if (spentUsd > maxSpendUsd + 1e-9) return true;
        if (maxSpendUsd > 0 && spentUsd >= maxSpendUsd - 1e-9) return true;
        if (maxSpendUsd === 0 && !isFreeBackend(backendToCheck)) return true;
        return false;
    }

    function planBatchTodo(tasks) {
        if (!Array.isArray(tasks)) {
            throw new Error('planBatchTodo requires a tasks array.');
        }
        const normalizedTasks = tasks.map((t, idx) => {
            if (!isPlainRecord(t)) {
                throw new Error(`tasks[${idx}] must be an object.`);
            }
            const rawDir = t.directionId !== undefined ? t.directionId : t.direction_id;
            const rawView = t.viewId !== undefined ? t.viewId : t.view_id;
            if (typeof rawDir !== 'string' || !rawDir.trim()) {
                throw new Error(`tasks[${idx}].directionId must be a non-empty string.`);
            }
            if (typeof rawView !== 'string' || !rawView.trim()) {
                throw new Error(`tasks[${idx}].viewId must be a non-empty string.`);
            }
            if (t.completed !== undefined && typeof t.completed !== 'boolean') {
                throw new Error(`tasks[${idx}].completed must be a boolean.`);
            }
            return {
                directionId: rawDir.trim(),
                viewId: rawView.trim(),
                completed: t.completed === true,
            };
        });

        if (normalizedTasks.length > 0 && latchedPilotDirectionId === null) {
            latchedPilotDirectionId = normalizedTasks[0].directionId;
        }

        if (!isApproved('room-model')) {
            return {
                ok: false,
                code: BATCH_RENDER_GATE_CODES.ROOM_MODEL_UNAPPROVED,
                allowedTasks: [],
                blockedReason: 'Gate "room-model" must be approved before executing batch render tasks.',
                pilotRestricted: false,
            };
        }

        if (consecutiveFailures >= maxConsecutiveFailures) {
            return {
                ok: false,
                code: BATCH_RENDER_GATE_CODES.CONSECUTIVE_FAILURES_ABORT,
                allowedTasks: [],
                blockedReason: `Batch halted after ${consecutiveFailures} consecutive render failures (max ${maxConsecutiveFailures}).`,
                pilotRestricted: false,
            };
        }

        if (isSpendCeilingTripped()) {
            return {
                ok: false,
                code: BATCH_RENDER_GATE_CODES.SPEND_CEILING_EXCEEDED,
                allowedTasks: [],
                blockedReason: `Spend ceiling reached ($${spentUsd.toFixed(4)} / $${(maxSpendUsd ?? 0).toFixed(4)}).`,
                pilotRestricted: false,
            };
        }

        const pending = normalizedTasks.filter((t) => !t.completed);
        if (pending.length === 0) {
            return {
                ok: true,
                code: null,
                allowedTasks: [],
                blockedReason: null,
                pilotRestricted: false,
            };
        }

        if (!isApproved('pilot')) {
            const targetPilotDir = latchedPilotDirectionId ?? normalizedTasks[0].directionId;
            const pilotPending = pending.filter((t) => t.directionId === targetPilotDir);
            if (pilotPending.length > 0) {
                return {
                    ok: true,
                    code: null,
                    allowedTasks: pilotPending,
                    blockedReason: null,
                    pilotRestricted: true,
                };
            }
            return {
                ok: false,
                code: BATCH_RENDER_GATE_CODES.PILOT_UNAPPROVED,
                allowedTasks: [],
                blockedReason: `Pilot direction "${targetPilotDir}" is complete; approve "pilot" gate before rendering remaining directions.`,
                pilotRestricted: true,
            };
        }

        return {
            ok: true,
            code: null,
            allowedTasks: pending,
            blockedReason: null,
            pilotRestricted: false,
        };
    }

    function recordOutcome(outcome) {
        if (!isPlainRecord(outcome)) {
            throw new Error('recordOutcome requires an outcome object.');
        }
        const rawDir = outcome.directionId !== undefined ? outcome.directionId : outcome.direction_id;
        const rawView = outcome.viewId !== undefined ? outcome.viewId : outcome.view_id;
        if (typeof rawDir !== 'string' || !rawDir.trim()) {
            throw new Error('outcome.directionId must be a non-empty string.');
        }
        if (typeof rawView !== 'string' || !rawView.trim()) {
            throw new Error('outcome.viewId must be a non-empty string.');
        }
        if (typeof outcome.ok !== 'boolean') {
            throw new Error('outcome.ok must be a boolean.');
        }
        const rawCost = outcome.costUsd !== undefined ? outcome.costUsd : outcome.cost_usd;
        const costUsd = rawCost !== undefined
            ? assertStrictFiniteNumber(rawCost, 'outcome.costUsd')
            : 0;
        if (costUsd < 0) {
            throw new Error('outcome.costUsd must be >= 0.');
        }
        if (outcome.backend !== undefined && (typeof outcome.backend !== 'string' || !outcome.backend.trim())) {
            throw new Error('outcome.backend must be a non-empty string.');
        }
        const usedBackend = typeof outcome.backend === 'string' ? outcome.backend.trim() : defaultBackend;
        const dirId = rawDir.trim();
        if (latchedPilotDirectionId === null) {
            latchedPilotDirectionId = dirId;
        }

        spentUsd = roundSpatial(spentUsd + costUsd, 6);
        if (outcome.ok) {
            consecutiveFailures = 0;
        } else {
            consecutiveFailures += 1;
        }

        const entry = {
            directionId: dirId,
            viewId: rawView.trim(),
            ok: outcome.ok,
            costUsd: cleanNegativeZero(costUsd),
            backend: usedBackend,
        };
        ledger.push(entry);

        const remainingBudgetUsd = maxSpendUsd === null
            ? null
            : roundSpatial(Math.max(0, maxSpendUsd - spentUsd), 6);

        let haltedCode = null;
        if (consecutiveFailures >= maxConsecutiveFailures) {
            haltedCode = BATCH_RENDER_GATE_CODES.CONSECUTIVE_FAILURES_ABORT;
        } else if (isSpendCeilingTripped(usedBackend) || isSpendCeilingTripped()) {
            haltedCode = BATCH_RENDER_GATE_CODES.SPEND_CEILING_EXCEEDED;
        }

        return {
            ok: haltedCode === null,
            spentUsd,
            remainingBudgetUsd,
            consecutiveFailures,
            haltedCode,
        };
    }

    function getState() {
        const approvalsSnapshot = Object.create(null);
        for (const key of Object.keys(approvals)) {
            approvalsSnapshot[key] = { ...approvals[key] };
        }
        return {
            approvals: approvalsSnapshot,
            spentUsd,
            maxSpendUsd,
            remainingBudgetUsd: maxSpendUsd === null
                ? null
                : roundSpatial(Math.max(0, maxSpendUsd - spentUsd), 6),
            consecutiveFailures,
            maxConsecutiveFailures,
            defaultBackend,
            fallbackBackend,
            freeBackends: [...freeBackendsList],
            pilotDirectionId: latchedPilotDirectionId,
            ledger: ledger.map((item) => ({ ...item })),
            auditLog: auditLog.map((item) => ({ ...item })),
        };
    }

    return {
        approveGate,
        revokeGate,
        isApproved,
        resolveBackend,
        resolveFallback,
        planBatchTodo,
        recordOutcome,
        getState,
    };
}

// ============================================================================
// ChanMeng666/archlang Harvested Primitives:
// 1. Filtered Snapshot Update Guard (`evaluateSnapshotUpdateCommand`)
// 2. Symlink / Junction-Safe Recursive Delete Guard (`inspectRecursiveDeleteSymlinks`)
// 3. Count-Based Pre-Allocation Step & Output Budget Meter (`createDeterministicStepMeter`)
// ============================================================================

const VITEST_JEST_VALUE_FLAGS = new Set([
    '-c',
    '--config',
    '-r',
    '--root',
    '--dir',
    '--project',
    '--shard',
    '--reporter',
    '--outputFile',
    '--output-file',
    '--environment',
    '--pool',
    '--mode',
    '--exclude',
    '--maxWorkers',
    '--max-workers',
    '--testTimeout',
    '--test-timeout',
    '--timeout',
    '--hookTimeout',
    '--hook-timeout',
    '--seed',
    '--preload',
    '--rerun-each',
]);

const PYTEST_VALUE_FLAGS = new Set([
    '-m',
    '-c',
    '--config-file',
    '-o',
    '--override-ini',
    '--rootdir',
    '--confcutdir',
    '--basetemp',
    '--durations',
    '--durations-min',
    '--maxfail',
    '--tb',
    '--capture',
    '--log-level',
    '--log-cli-level',
    '--junitxml',
    '--cov',
    '--cov-report',
    '--cov-config',
    '--ignore',
    '--ignore-glob',
    '--deselect',
    '-p',
    '-W',
    '--numprocesses',
    '-n',
]);

const VITEST_SUBCOMMANDS = new Set([
    'run',
    'watch',
    'dev',
    'related',
    'bench',
    'typecheck',
    'coverage',
    'list',
    'init',
]);

const SHELL_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_REDIR_TOKEN_RE = /^(?:[0-9]*>>?|[0-9]*<>?|&>>?|[0-9]*>&[0-9-]*|[0-9]*<&[0-9-]*)$/;
const SHELL_REDIR_NEEDS_TARGET_RE = /^(?:[0-9]*>>?|[0-9]*<>?|&>>?)$/;

const PWSH_NON_RECURSIVE_LONG_FLAGS = new Set([
    '-force',
    '-confirm',
    '-whatif',
    '-verbose',
    '-debug',
    '-erroraction',
    '-warningaction',
    '-informationaction',
    '-outvariable',
    '-outbuffer',
    '-pipelinevariable',
]);

function normalizeArchlangOptions(options, fnName) {
    if (options === undefined || options === null) {
        return {};
    }
    if (typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError(`[${fnName}] "options" must be a plain object.`);
    }
    return options;
}

function isPowerShellDialect(shell) {
    const clean = String(shell ?? 'bash').trim().toLowerCase();
    return clean === 'powershell' || clean === 'pwsh' || clean === 'ps1';
}

function scanDollarParenSubst(str, startIdx, pwsh) {
    const len = str.length;
    const escChar = pwsh ? '`' : '\\';
    let depth = 1;
    let j = startIdx + 2;
    let subSingle = false;
    let subDouble = false;

    while (j < len && depth > 0) {
        const sc = str[j];
        if (subSingle) {
            if (pwsh && sc === '\'' && j + 1 < len && str[j + 1] === '\'') {
                j += 2;
                continue;
            }
            if (sc === '\'') subSingle = false;
            j += 1;
            continue;
        }
        if (subDouble) {
            if (sc === escChar && j + 1 < len) {
                j += 2;
                continue;
            }
            if (sc === '$' && j + 1 < len && str[j + 1] === '(') {
                const nested = scanDollarParenSubst(str, j, pwsh);
                j = nested.endIdx;
                continue;
            }
            if (!pwsh && sc === '`') {
                const bt = scanBacktickSubst(str, j, true);
                j = bt.endIdx;
                continue;
            }
            if (sc === '"') subDouble = false;
            j += 1;
            continue;
        }
        if (sc === escChar && j + 1 < len) {
            j += 2;
            continue;
        }
        if (sc === '\'') {
            subSingle = true;
            j += 1;
            continue;
        }
        if (sc === '"') {
            subDouble = true;
            j += 1;
            continue;
        }
        if (sc === '$' && j + 1 < len && str[j + 1] === '(') {
            const nested = scanDollarParenSubst(str, j, pwsh);
            j = nested.endIdx;
            continue;
        }
        if (!pwsh && sc === '`') {
            const bt = scanBacktickSubst(str, j, false);
            j = bt.endIdx;
            continue;
        }
        if (pwsh && sc === '<' && j + 1 < len && str[j + 1] === '#') {
            const closeIdx = str.indexOf('#>', j + 2);
            if (closeIdx !== -1) {
                j = closeIdx + 2;
                continue;
            }
        }
        if (sc === '#') {
            const prev = j > startIdx + 2 ? str[j - 1] : '';
            if (!prev || /[\s;&|()<>]/.test(prev)) {
                while (j < len && str[j] !== '\n') {
                    j += 1;
                }
                continue;
            }
        }
        if (sc === '(') depth += 1;
        else if (sc === ')') depth -= 1;
        j += 1;
    }

    const fullSubst = str.slice(startIdx, j);
    const innerSubst = depth === 0
        ? str.slice(startIdx + 2, j - 1)
        : str.slice(startIdx + 2);
    return { endIdx: j, fullSubst, innerSubst };
}

function scanBacktickSubst(str, startIdx, inOuterDouble) {
    const len = str.length;
    let j = startIdx + 1;
    let inner = '';

    while (j < len) {
        const bc = str[j];
        if (bc === '\\' && j + 1 < len) {
            const nxt = str[j + 1];
            if (nxt === '`' || nxt === '\\' || nxt === '$' || (inOuterDouble && nxt === '"')) {
                inner += nxt;
            } else if (nxt === '\n') {
                inner += ' ';
            } else {
                inner += `\\${nxt}`;
            }
            j += 2;
            continue;
        }
        if (bc === '`') {
            return {
                endIdx: j + 1,
                fullSubst: str.slice(startIdx, j + 1),
                innerSubst: inner,
            };
        }
        inner += bc;
        j += 1;
    }

    return {
        endIdx: j,
        fullSubst: str.slice(startIdx, j),
        innerSubst: inner,
    };
}

function parseHeredocDelimiterToken(line, startIdx) {
    let idx = startIdx;
    const len = line.length;
    let stripTabs = false;
    if (idx < len && line[idx] === '-') {
        stripTabs = true;
        idx += 1;
    }
    while (idx < len && (line[idx] === ' ' || line[idx] === '\t')) {
        idx += 1;
    }
    if (idx >= len) {
        return null;
    }

    let delimiter = '';
    let inSingle = false;
    let inDouble = false;
    while (idx < len) {
        const ch = line[idx];
        if (inSingle) {
            if (ch === '\'') {
                inSingle = false;
            } else {
                delimiter += ch;
            }
            idx += 1;
            continue;
        }
        if (inDouble) {
            if (ch === '"') {
                inDouble = false;
            } else if (ch === '\\' && idx + 1 < len && (line[idx + 1] === '"' || line[idx + 1] === '\\')) {
                delimiter += line[idx + 1];
                idx += 2;
                continue;
            } else {
                delimiter += ch;
            }
            idx += 1;
            continue;
        }
        if (ch === '\'') {
            inSingle = true;
            idx += 1;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            idx += 1;
            continue;
        }
        if (ch === '\\' && idx + 1 < len) {
            delimiter += line[idx + 1];
            idx += 2;
            continue;
        }
        if (
            ch === ' '
            || ch === '\t'
            || ch === ';'
            || ch === '&'
            || ch === '|'
            || ch === ')'
            || ch === '('
            || ch === '<'
            || ch === '>'
        ) {
            break;
        }
        delimiter += ch;
        idx += 1;
    }

    if (!delimiter || inSingle || inDouble) {
        return null;
    }
    return { delimiter, stripTabs, endIdx: idx };
}

function stripShellHeredocsAndComments(rawCommand, shell = 'bash') {
    const normalized = String(rawCommand ?? '').replace(/\r\n/g, '\n');
    if (!normalized) return '';
    const pwsh = isPowerShellDialect(shell);
    const escChar = pwsh ? '`' : '\\';

    // Whole-script multi-line lexer: strips heredoc bodies across lines at each unescaped
    // newline and strips `#` comments with full nested `$(...)` and quote-frame tracking.
    const len = normalized.length;
    const pendingHeredocs = [];
    const frames = [{ subst: false, inSingle: false, inDouble: false, parenDepth: 0 }];
    let out = '';
    let i = 0;

    const consumePendingHeredocsAfterNewline = () => {
        while (pendingHeredocs.length > 0 && i < len) {
            const nlPos = normalized.indexOf('\n', i);
            const rawLine = nlPos === -1 ? normalized.slice(i) : normalized.slice(i, nlPos);
            i = nlPos === -1 ? len : nlPos + 1;
            const current = pendingHeredocs[0];
            const candidate = current.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
            if (candidate === current.delimiter) {
                pendingHeredocs.shift();
            }
        }
    };

    while (i < len) {
        const ch = normalized[i];
        const frame = frames[frames.length - 1];

        if (ch === '\n' && pendingHeredocs.length > 0) {
            out += '\n';
            i += 1;
            consumePendingHeredocsAfterNewline();
            continue;
        }

        if (frame.inSingle) {
            out += ch;
            if (pwsh && ch === '\'' && i + 1 < len && normalized[i + 1] === '\'') {
                out += normalized[i + 1];
                i += 2;
                continue;
            }
            if (ch === '\'') {
                frame.inSingle = false;
            }
            i += 1;
            continue;
        }

        if (frame.inDouble) {
            if (ch === escChar && i + 1 < len) {
                out += ch + normalized[i + 1];
                i += 2;
                continue;
            }
            if (ch === '$' && i + 1 < len && normalized[i + 1] === '(') {
                frames.push({ subst: true, inSingle: false, inDouble: false, parenDepth: 1 });
                out += '$(';
                i += 2;
                continue;
            }
            if (!pwsh && ch === '`') {
                const bt = scanBacktickSubst(normalized, i, true);
                out += bt.fullSubst;
                i = bt.endIdx;
                continue;
            }
            out += ch;
            if (ch === '"') {
                frame.inDouble = false;
            }
            i += 1;
            continue;
        }

        if (ch === escChar && i + 1 < len) {
            out += ch + normalized[i + 1];
            i += 2;
            continue;
        }

        if (ch === '\'') {
            frame.inSingle = true;
            out += ch;
            i += 1;
            continue;
        }

        if (ch === '"') {
            frame.inDouble = true;
            out += ch;
            i += 1;
            continue;
        }

        if (ch === '$' && i + 1 < len && normalized[i + 1] === '(') {
            frames.push({ subst: true, inSingle: false, inDouble: false, parenDepth: 1 });
            out += '$(';
            i += 2;
            continue;
        }

        if (!pwsh && ch === '`') {
            const bt = scanBacktickSubst(normalized, i, false);
            out += bt.fullSubst;
            i = bt.endIdx;
            continue;
        }

        if (pwsh && ch === '<' && i + 1 < len && normalized[i + 1] === '#') {
            const closeIdx = normalized.indexOf('#>', i + 2);
            if (closeIdx !== -1) {
                const skipped = normalized.slice(i + 2, closeIdx);
                out += skipped.includes('\n') ? '\n' : ' ';
                i = closeIdx + 2;
                continue;
            }
        }

        if (ch === '#') {
            const prev = out.length > 0 ? out[out.length - 1] : '';
            if (!prev || /[\s;&|()<>]/.test(prev)) {
                while (i < len && normalized[i] !== '\n') {
                    i += 1;
                }
                continue;
            }
        }

        if (
            !pwsh
            && ch === '<'
            && i + 1 < len
            && normalized[i + 1] === '<'
            && (i + 2 >= len || normalized[i + 2] !== '<')
            && (i === 0 || normalized[i - 1] !== '<')
        ) {
            const lineEnd = normalized.indexOf('\n', i);
            const lineSlice = lineEnd === -1 ? normalized : normalized.slice(0, lineEnd);
            const parsed = parseHeredocDelimiterToken(lineSlice, i + 2);
            if (parsed) {
                pendingHeredocs.push({
                    delimiter: parsed.delimiter,
                    stripTabs: parsed.stripTabs,
                });
                out += ' ';
                i = parsed.endIdx;
                continue;
            }
        }

        if (frame.subst) {
            if (ch === '(') {
                frame.parenDepth += 1;
            } else if (ch === ')') {
                frame.parenDepth -= 1;
                if (frame.parenDepth === 0) {
                    frames.pop();
                }
            }
        }

        out += ch;
        i += 1;
    }

    return out;
}

function parseShellCommandItems(cleanedCommand, shell = 'bash') {
    const pwsh = isPowerShellDialect(shell);
    const items = [];
    let extraInnerSegments = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    const len = cleanedCommand.length;
    let i = 0;

    const flushCurrent = () => {
        const trimmed = current.trim();
        current = '';
        if (extraInnerSegments.length > 0) {
            const pendingInner = extraInnerSegments;
            extraInnerSegments = [];
            for (const inner of pendingInner) {
                items.push({ type: 'subst', script: inner });
            }
        }
        if (trimmed) {
            items.push({ type: 'cmd', segment: trimmed });
        }
    };

    while (i < len) {
        const ch = cleanedCommand[i];
        if (inSingle) {
            current += ch;
            if (pwsh && ch === '\'' && i + 1 < len && cleanedCommand[i + 1] === '\'') {
                current += cleanedCommand[i + 1];
                i += 2;
                continue;
            }
            if (ch === '\'') inSingle = false;
            i += 1;
            continue;
        }
        if (inDouble) {
            const escChar = pwsh ? '`' : '\\';
            if (ch === escChar && i + 1 < len) {
                current += ch + cleanedCommand[i + 1];
                i += 2;
                continue;
            }
            if (ch === '$' && i + 1 < len && cleanedCommand[i + 1] === '(') {
                const subst = scanDollarParenSubst(cleanedCommand, i, pwsh);
                if (subst.innerSubst.trim()) {
                    extraInnerSegments.push(subst.innerSubst);
                }
                current += subst.fullSubst;
                i = subst.endIdx;
                continue;
            }
            if (!pwsh && ch === '`') {
                const subst = scanBacktickSubst(cleanedCommand, i, true);
                if (subst.innerSubst.trim()) {
                    extraInnerSegments.push(subst.innerSubst);
                }
                current += subst.fullSubst;
                i = subst.endIdx;
                continue;
            }
            current += ch;
            if (ch === '"') inDouble = false;
            i += 1;
            continue;
        }

        const escChar = pwsh ? '`' : '\\';
        if (ch === escChar && i + 1 < len) {
            if (!pwsh && cleanedCommand[i + 1] === '\n') {
                current += ' ';
                i += 2;
                continue;
            }
            current += ch + cleanedCommand[i + 1];
            i += 2;
            continue;
        }

        if (ch === '\'') {
            inSingle = true;
            current += ch;
            i += 1;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            current += ch;
            i += 1;
            continue;
        }
        if (!pwsh && ch === '`') {
            const subst = scanBacktickSubst(cleanedCommand, i, false);
            if (subst.innerSubst.trim()) {
                extraInnerSegments.push(subst.innerSubst);
            }
            current += subst.fullSubst;
            i = subst.endIdx;
            continue;
        }

        if (ch === '$' && i + 1 < len && cleanedCommand[i + 1] === '(') {
            const subst = scanDollarParenSubst(cleanedCommand, i, pwsh);
            if (subst.innerSubst.trim()) {
                extraInnerSegments.push(subst.innerSubst);
            }
            current += subst.fullSubst;
            i = subst.endIdx;
            continue;
        }

        if (ch === '(') {
            flushCurrent();
            items.push({ type: 'enter_subshell' });
            i += 1;
            continue;
        }
        if (ch === ')') {
            flushCurrent();
            items.push({ type: 'exit_subshell' });
            i += 1;
            continue;
        }
        if (ch === '\n' || ch === ';') {
            flushCurrent();
            i += 1;
            continue;
        }
        if (ch === '&') {
            const prev = i > 0 ? cleanedCommand[i - 1] : '';
            const next = i + 1 < len ? cleanedCommand[i + 1] : '';
            if (next === '&') {
                flushCurrent();
                i += 2;
                continue;
            }
            if (prev === '>' || prev === '<' || next === '>') {
                current += ch;
                i += 1;
                continue;
            }
            flushCurrent();
            i += 1;
            continue;
        }
        if (ch === '|') {
            flushCurrent();
            if (i + 1 < len && (cleanedCommand[i + 1] === '|' || cleanedCommand[i + 1] === '&')) {
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        current += ch;
        i += 1;
    }

    flushCurrent();
    return items;
}

function splitShellCommandSegments(cleanedCommand, shell = 'bash') {
    const items = parseShellCommandItems(cleanedCommand, shell);
    const segments = [];
    for (const item of items) {
        if (item.type === 'cmd') {
            segments.push(item.segment);
        } else if (item.type === 'subst') {
            const innerCleaned = stripShellHeredocsAndComments(item.script, shell);
            segments.push(...splitShellCommandSegments(innerCleaned, shell));
        }
    }
    return segments;
}

function tokenizeShellSegment(segment, shell = 'bash') {
    const pwsh = isPowerShellDialect(shell);
    const tokens = [];
    let value = '';
    let raw = '';
    let quoted = false;
    let singleQuotedOnly = true;
    let hasAnyPart = false;
    let inSingle = false;
    let inDouble = false;
    const len = segment.length;
    let i = 0;

    const pushToken = () => {
        if (!hasAnyPart) return;
        tokens.push({
            value,
            raw,
            quoted,
            singleQuoted: quoted && singleQuotedOnly,
        });
        value = '';
        raw = '';
        quoted = false;
        singleQuotedOnly = true;
        hasAnyPart = false;
    };

    while (i < len) {
        const ch = segment[i];
        if (inSingle) {
            if (pwsh && ch === '\'' && i + 1 < len && segment[i + 1] === '\'') {
                value += '\'';
                raw += '\'\'';
                i += 2;
                continue;
            }
            raw += ch;
            if (ch === '\'') {
                inSingle = false;
            } else {
                value += ch;
            }
            i += 1;
            continue;
        }

        if (inDouble) {
            const escChar = pwsh ? '`' : '\\';
            if (ch === escChar && i + 1 < len) {
                const nxt = segment[i + 1];
                raw += ch + nxt;
                if (pwsh || nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
                    value += nxt;
                } else {
                    value += ch + nxt;
                }
                i += 2;
                continue;
            }
            if (ch === '$' && i + 1 < len && segment[i + 1] === '(') {
                const subst = scanDollarParenSubst(segment, i, pwsh);
                raw += subst.fullSubst;
                value += subst.fullSubst;
                i = subst.endIdx;
                continue;
            }
            if (!pwsh && ch === '`') {
                const subst = scanBacktickSubst(segment, i, true);
                raw += subst.fullSubst;
                value += subst.fullSubst;
                i = subst.endIdx;
                continue;
            }
            raw += ch;
            if (ch === '"') {
                inDouble = false;
            } else {
                value += ch;
            }
            i += 1;
            continue;
        }

        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            pushToken();
            i += 1;
            continue;
        }

        const escChar = pwsh ? '`' : '\\';
        if (ch === escChar && i + 1 < len) {
            hasAnyPart = true;
            singleQuotedOnly = false;
            raw += ch + segment[i + 1];
            value += segment[i + 1];
            i += 2;
            continue;
        }

        if (ch === '\'') {
            hasAnyPart = true;
            quoted = true;
            raw += ch;
            inSingle = true;
            i += 1;
            continue;
        }

        if (ch === '"') {
            hasAnyPart = true;
            quoted = true;
            singleQuotedOnly = false;
            raw += ch;
            inDouble = true;
            i += 1;
            continue;
        }

        if (ch === '$' && i + 1 < len && segment[i + 1] === '(') {
            const subst = scanDollarParenSubst(segment, i, pwsh);
            hasAnyPart = true;
            singleQuotedOnly = false;
            raw += subst.fullSubst;
            value += subst.fullSubst;
            i = subst.endIdx;
            continue;
        }

        if (!pwsh && ch === '`') {
            const subst = scanBacktickSubst(segment, i, false);
            hasAnyPart = true;
            singleQuotedOnly = false;
            raw += subst.fullSubst;
            value += subst.fullSubst;
            i = subst.endIdx;
            continue;
        }

        hasAnyPart = true;
        singleQuotedOnly = false;
        raw += ch;
        value += ch;
        i += 1;
    }

    pushToken();

    const filtered = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx];
        if (!tok.quoted && SHELL_REDIR_TOKEN_RE.test(tok.value)) {
            if (SHELL_REDIR_NEEDS_TARGET_RE.test(tok.value)) {
                idx += 1;
            }
            continue;
        }
        if (!tok.quoted && /^(?:[0-9]*>>?|[0-9]*<>?|&>>?).+/.test(tok.value)) {
            continue;
        }
        filtered.push(tok);
    }
    return filtered;
}

function hasUnescapedShellExpansion(rawToken, pwsh = false) {
    if (typeof rawToken !== 'string' || !rawToken) return false;
    const escChar = pwsh ? '`' : '\\';
    let inSingle = false;
    let inDouble = false;
    const len = rawToken.length;
    let i = 0;

    while (i < len) {
        const ch = rawToken[i];
        if (inSingle) {
            if (pwsh && ch === '\'' && i + 1 < len && rawToken[i + 1] === '\'') {
                i += 2;
                continue;
            }
            if (ch === '\'') inSingle = false;
            i += 1;
            continue;
        }
        if (inDouble) {
            if (ch === escChar && i + 1 < len) {
                i += 2;
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                i += 1;
                continue;
            }
            if (!pwsh && ch === '`') return true;
            if (ch === '$' && i + 1 < len && /[A-Za-z_({0-9#@*?!$-]/.test(rawToken[i + 1])) {
                return true;
            }
            i += 1;
            continue;
        }
        if (ch === escChar && i + 1 < len) {
            i += 2;
            continue;
        }
        if (ch === '\'') {
            inSingle = true;
            i += 1;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            i += 1;
            continue;
        }
        if (!pwsh && ch === '`') return true;
        if (ch === '$' && i + 1 < len && /[A-Za-z_({0-9#@*?!$-]/.test(rawToken[i + 1])) {
            return true;
        }
        if (ch === '%' && i === 0 && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(rawToken)) {
            return true;
        }
        i += 1;
    }
    return false;
}

function hasUnquotedShellGlob(rawToken, pwsh = false) {
    if (typeof rawToken !== 'string' || !rawToken) return false;
    const escChar = pwsh ? '`' : '\\';
    let inSingle = false;
    let inDouble = false;
    const len = rawToken.length;
    let i = 0;

    while (i < len) {
        const ch = rawToken[i];
        if (inSingle) {
            if (pwsh && ch === '\'' && i + 1 < len && rawToken[i + 1] === '\'') {
                i += 2;
                continue;
            }
            if (ch === '\'') inSingle = false;
            i += 1;
            continue;
        }
        if (inDouble) {
            if (ch === escChar && i + 1 < len) {
                i += 2;
                continue;
            }
            if (ch === '"') inDouble = false;
            i += 1;
            continue;
        }
        if (ch === escChar && i + 1 < len) {
            i += 2;
            continue;
        }
        if (ch === '\'') {
            inSingle = true;
            i += 1;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            i += 1;
            continue;
        }
        if (ch === '*' || ch === '?') return true;
        i += 1;
    }
    return false;
}

function sliceRawTokenAfterPrefix(tok, prefix) {
    const raw = typeof tok?.raw === 'string' ? tok.raw : '';
    if (raw.startsWith(prefix)) {
        return raw.slice(prefix.length);
    }
    if (raw.startsWith(`"${prefix}`)) {
        return `"${raw.slice(1 + prefix.length)}`;
    }
    return raw;
}

function resolveShellDirChange(rawDirVal, rawDirToken, currentCwd, pwsh = false, isLiteral = false) {
    if (typeof rawDirVal !== 'string' || !rawDirVal.trim()) return currentCwd;
    if (!isLiteral && hasUnescapedShellExpansion(rawDirToken ?? rawDirVal, pwsh)) {
        return currentCwd;
    }
    let dirStr = rawDirVal.trim();
    if (pwsh && path.sep === '/') {
        dirStr = dirStr.replace(/\\/g, '/');
    }
    if (!isLiteral) {
        if (dirStr === '~') {
            dirStr = os.homedir();
        } else if (dirStr.startsWith('~/') || dirStr.startsWith('~\\')) {
            dirStr = path.join(os.homedir(), dirStr.slice(2));
        }
    }
    return path.resolve(currentCwd, dirStr);
}

function normalizeBinaryName(tokenValue, stripVersion = false) {
    const clean = String(tokenValue ?? '').trim().replace(/\\/g, '/');
    let base = clean.split('/').pop() || '';
    if (stripVersion) {
        const atIdx = base.indexOf('@', 1);
        if (atIdx > 0) {
            base = base.slice(0, atIdx);
        }
    }
    return base.replace(/\.(?:cmd|exe|bat|ps1|js|mjs|cjs)$/i, '').toLowerCase();
}

const SUDO_LONG_VALUE_FLAGS = new Set([
    '--user',
    '--group',
    '--chdir',
    '--chroot',
    '--host',
    '--prompt',
    '--role',
    '--type',
    '--other-user',
    '--close-from',
    '--command-timeout',
]);

function unwrapLeadingCommandWrappers(tokens, baseCwd = null, pwsh = false) {
    let idx = 0;
    let effectiveCwd = baseCwd;

    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (!tok.quoted && SHELL_ENV_ASSIGN_RE.test(tok.value)) {
            idx += 1;
            continue;
        }
        const bin = normalizeBinaryName(tok.value);
        if (bin === 'env') {
            idx += 1;
            while (idx < tokens.length) {
                const sub = tokens[idx];
                const sv = sub.value;
                if (!sub.quoted && SHELL_ENV_ASSIGN_RE.test(sv)) {
                    idx += 1;
                    continue;
                }
                if (sv === '-C' || sv === '--chdir') {
                    if (idx + 1 < tokens.length) {
                        if (effectiveCwd !== null) {
                            effectiveCwd = resolveShellDirChange(
                                tokens[idx + 1].value,
                                tokens[idx + 1].raw,
                                effectiveCwd,
                                pwsh,
                                tokens[idx + 1].singleQuoted
                            );
                        }
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                    continue;
                }
                if (sv.startsWith('--chdir=')) {
                    if (effectiveCwd !== null) {
                        effectiveCwd = resolveShellDirChange(
                            sv.slice('--chdir='.length),
                            sliceRawTokenAfterPrefix(sub, '--chdir='),
                            effectiveCwd,
                            pwsh,
                            sub.singleQuoted
                        );
                    }
                    idx += 1;
                    continue;
                }
                if (sv.startsWith('-C') && !sv.startsWith('--') && sv.length > 2) {
                    if (effectiveCwd !== null) {
                        effectiveCwd = resolveShellDirChange(
                            sv.slice(2),
                            sliceRawTokenAfterPrefix(sub, '-C'),
                            effectiveCwd,
                            pwsh,
                            sub.singleQuoted
                        );
                    }
                    idx += 1;
                    continue;
                }
                if (sv === '-u' || sv === '--unset') {
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                if (sv.startsWith('-') && sv !== '--') {
                    idx += 1;
                    continue;
                }
                if (sv === '--') {
                    idx += 1;
                }
                break;
            }
            continue;
        }
        if (bin === 'timeout') {
            idx += 1;
            while (idx < tokens.length) {
                const sv = tokens[idx].value;
                if (sv === '--') {
                    idx += 1;
                    break;
                }
                if (sv === '-k' || sv === '--kill-after' || sv === '-s' || sv === '--signal') {
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                if (sv.startsWith('-')) {
                    idx += 1;
                    continue;
                }
                break;
            }
            if (idx < tokens.length) {
                idx += 1;
            }
            continue;
        }
        if (bin === 'nice') {
            idx += 1;
            while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
                const sv = tokens[idx].value;
                if (sv === '--') {
                    idx += 1;
                    break;
                }
                if (sv === '-n' || sv === '--adjustment') {
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                idx += 1;
            }
            continue;
        }
        if (bin === 'command') {
            idx += 1;
            let queryOnly = false;
            while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
                const sv = tokens[idx].value;
                if (sv === '--') {
                    idx += 1;
                    break;
                }
                if (/^-[pVv]+$/.test(sv) && (sv.includes('v') || sv.includes('V'))) {
                    queryOnly = true;
                }
                idx += 1;
            }
            if (queryOnly) {
                return { tokens: [], cwd: effectiveCwd };
            }
            continue;
        }
        if (bin === 'exec' || bin === 'nohup' || bin === 'time') {
            idx += 1;
            while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
                const sv = tokens[idx].value;
                if (sv === '--') {
                    idx += 1;
                    break;
                }
                if (bin === 'exec' && sv === '-a') {
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                if (bin === 'time' && (sv === '-f' || sv === '-o' || sv === '--format' || sv === '--output')) {
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                idx += 1;
            }
            continue;
        }
        if (bin === 'sudo') {
            idx += 1;
            while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
                const subTok = tokens[idx];
                const flag = subTok.value;
                if (flag === '--') {
                    idx += 1;
                    break;
                }
                if (SUDO_LONG_VALUE_FLAGS.has(flag)) {
                    if (flag === '--chdir' && idx + 1 < tokens.length && effectiveCwd !== null) {
                        effectiveCwd = resolveShellDirChange(
                            tokens[idx + 1].value,
                            tokens[idx + 1].raw,
                            effectiveCwd,
                            pwsh,
                            tokens[idx + 1].singleQuoted
                        );
                    }
                    idx += idx + 1 < tokens.length ? 2 : 1;
                    continue;
                }
                if (flag.startsWith('--') && flag.includes('=')) {
                    if (flag.startsWith('--chdir=') && effectiveCwd !== null) {
                        effectiveCwd = resolveShellDirChange(
                            flag.slice('--chdir='.length),
                            sliceRawTokenAfterPrefix(subTok, '--chdir='),
                            effectiveCwd,
                            pwsh,
                            subTok.singleQuoted
                        );
                    }
                    idx += 1;
                    continue;
                }
                const shortMatch = !flag.startsWith('--')
                    ? flag.match(/^-[AbEeHiKklnPSsVv]*([ugCDhprtTUR])(.*)$/)
                    : null;
                if (shortMatch) {
                    const optChar = shortMatch[1];
                    const tail = shortMatch[2];
                    if (tail.length === 0) {
                        if (optChar === 'D' && idx + 1 < tokens.length && effectiveCwd !== null) {
                            effectiveCwd = resolveShellDirChange(
                                tokens[idx + 1].value,
                                tokens[idx + 1].raw,
                                effectiveCwd,
                                pwsh,
                                tokens[idx + 1].singleQuoted
                            );
                        }
                        idx += idx + 1 < tokens.length ? 2 : 1;
                    } else {
                        if (optChar === 'D' && effectiveCwd !== null) {
                            const pref = flag.slice(0, flag.length - tail.length);
                            effectiveCwd = resolveShellDirChange(
                                tail,
                                sliceRawTokenAfterPrefix(subTok, pref),
                                effectiveCwd,
                                pwsh,
                                subTok.singleQuoted
                            );
                        }
                        idx += 1;
                    }
                    continue;
                }
                idx += 1;
            }
            continue;
        }
        break;
    }

    return { tokens: tokens.slice(idx), cwd: effectiveCwd };
}

function stripLeadingCommandWrappers(tokens) {
    return unwrapLeadingCommandWrappers(tokens, null, false).tokens;
}

function extractNestedShellEvalCommand(tokens, defaultShell = 'bash') {
    if (tokens.length < 2) return null;
    const bin = normalizeBinaryName(tokens[0].value);

    if (bin === 'eval') {
        let start = 1;
        if (start < tokens.length && !tokens[start].quoted && tokens[start].value === '--') {
            start += 1;
        }
        if (start >= tokens.length) return null;
        const joined = tokens.slice(start).map((t) => t.value).join(' ');
        if (!joined.trim()) return null;
        return { command: joined, shell: defaultShell || 'bash' };
    }

    if (tokens.length < 3) return null;

    if (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash' || bin === 'ksh') {
        let i = 1;
        while (i < tokens.length - 1) {
            const val = tokens[i].value;
            if (val === '--') break;
            if (
                val === '-o'
                || val === '+o'
                || val === '-O'
                || val === '+O'
                || val === '--rcfile'
                || val === '--init-file'
            ) {
                i += 2;
                continue;
            }
            if (val === '--command' || /^-[A-Za-z]*c[A-Za-z]*$/.test(val)) {
                if (i + 1 < tokens.length) {
                    return { command: tokens[i + 1].value, shell: 'bash' };
                }
                break;
            }
            if (val.startsWith('-') || val.startsWith('+')) {
                i += 1;
                continue;
            }
            break;
        }
    }

    if (bin === 'pwsh' || bin === 'powershell') {
        const pwshShellValueFlags = new Set([
            '-executionpolicy',
            '-ep',
            '-windowstyle',
            '-w',
            '-inputformat',
            '-outputformat',
            '-configurationname',
        ]);
        let i = 1;
        while (i < tokens.length - 1) {
            const lower = tokens[i].value.toLowerCase();
            if (lower === '-c' || lower === '-command') {
                if (i + 1 < tokens.length) {
                    return { command: tokens[i + 1].value, shell: 'powershell' };
                }
                break;
            }
            if (pwshShellValueFlags.has(lower)) {
                i += 2;
                continue;
            }
            if (lower.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
    }

    return null;
}

const PKG_MGR_VALUE_FLAGS = new Set([
    '--prefix',
    '-C',
    '--dir',
    '--workspace',
    '-F',
    '--filter',
    '--cwd',
    '--script-shell',
    '--env-file',
]);

const PKG_MGR_UNAMBIGUOUS_VALUE_FLAGS = new Set([
    '--prefix',
    '-C',
    '--dir',
    '--workspace',
    '-F',
    '--filter',
    '--cwd',
    '--script-shell',
    '--env-file',
]);

const PKG_MGR_BOOL_FLAGS = new Set([
    '--silent',
    '-s',
    '--quiet',
    '-q',
    '--if-present',
    '--workspaces',
    '-ws',
    '--workspace-root',
    '--include-workspace-root',
    '--stream',
    '--parallel',
    '--recursive',
    '--bun',
    '-b',
]);

const PKG_MGR_EQ_PREFIXES = [
    '--prefix=',
    '--dir=',
    '--workspace=',
    '--filter=',
    '--cwd=',
    '--script-shell=',
    '--env-file=',
    '--if-present=',
    '--workspaces=',
];

function advancePastRunPostFlagsAndDoubleDash(tokens, startIdx, firstBin = '') {
    let scan = startIdx;
    while (scan < tokens.length) {
        const tok = tokens[scan];
        const v = tok.value;
        if (!tok.quoted && v === '--') {
            return scan + 1;
        }
        if (PKG_MGR_VALUE_FLAGS.has(v) || (firstBin === 'npm' && v === '-w')) {
            scan += (scan + 1 < tokens.length && !tokens[scan + 1].value.startsWith('-')) ? 2 : 1;
            continue;
        }
        if (
            PKG_MGR_BOOL_FLAGS.has(v)
            || PKG_MGR_EQ_PREFIXES.some((pref) => v.startsWith(pref))
            || (firstBin === 'pnpm' && /^-[rwsqb]+$/.test(v))
        ) {
            scan += 1;
            continue;
        }
        break;
    }

    let pos = startIdx;
    while (pos < tokens.length) {
        const tok = tokens[pos];
        const v = tok.value;
        if (PKG_MGR_UNAMBIGUOUS_VALUE_FLAGS.has(v)) {
            pos += (pos + 1 < tokens.length && !tokens[pos + 1].value.startsWith('-')) ? 2 : 1;
            continue;
        }
        if (PKG_MGR_BOOL_FLAGS.has(v) || PKG_MGR_EQ_PREFIXES.some((pref) => v.startsWith(pref))) {
            pos += 1;
            continue;
        }
        break;
    }
    return pos;
}

function detectTestRunnerInvocation(rawTokens) {
    const tokens = stripLeadingCommandWrappers(rawTokens);
    if (tokens.length === 0) return null;

    const firstBin = normalizeBinaryName(tokens[0].value);

    const resolveDirectRunner = (name) => {
        if (name === 'vitest') return 'vitest';
        if (name === 'jest') return 'jest';
        if (name === 'pytest' || name === 'py.test') return 'pytest';
        return null;
    };

    const direct = resolveDirectRunner(normalizeBinaryName(tokens[0].value, true));
    if (direct) {
        return { runner: direct, argTokens: tokens.slice(1), inferredFromNpmTest: false };
    }

    if (firstBin === 'node') {
        const nodeValueFlags = new Set([
            '-r',
            '--require',
            '--import',
            '--loader',
            '--experimental-loader',
            '--env-file',
            '-C',
            '--conditions',
        ]);
        let i = 1;
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (v === '--') {
                i += 1;
                break;
            }
            if (v === '-e' || v === '--eval' || v === '-p' || v === '--print') {
                return null;
            }
            if (nodeValueFlags.has(v)) {
                i += (i + 1 < tokens.length && !tokens[i + 1].value.startsWith('-')) ? 2 : 1;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        if (i < tokens.length) {
            const subRunner = resolveDirectRunner(normalizeBinaryName(tokens[i].value, true));
            if (subRunner) {
                return { runner: subRunner, argTokens: tokens.slice(i + 1), inferredFromNpmTest: false };
            }
        }
        return null;
    }

    if (firstBin === 'npx' || firstBin === 'bunx' || firstBin === 'pnpx' || firstBin === 'uvx') {
        let i = 1;
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (v === '--') {
                i += 1;
                break;
            }
            if (v === '-p' || v === '--package' || v === '--from') {
                i += (i + 1 < tokens.length && !tokens[i + 1].value.startsWith('-')) ? 2 : 1;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        if (i < tokens.length) {
            const subRunner = resolveDirectRunner(normalizeBinaryName(tokens[i].value, true));
            if (subRunner) {
                return { runner: subRunner, argTokens: tokens.slice(i + 1), inferredFromNpmTest: false };
            }
        }
        return null;
    }

    if (firstBin === 'npm' || firstBin === 'pnpm' || firstBin === 'yarn' || firstBin === 'bun') {
        let i = 1;
        const topMgrValueFlags = new Set([
            ...PKG_MGR_VALUE_FLAGS,
            '--config',
            '-c',
            ...(firstBin === 'npm' ? ['-w'] : []),
            ...(firstBin === 'bun' ? ['--preload', '-r'] : []),
        ]);
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (topMgrValueFlags.has(v)) {
                i += (i + 1 < tokens.length && !tokens[i + 1].value.startsWith('-')) ? 2 : 1;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        if (i >= tokens.length) return null;
        const sub = tokens[i].value;
        const subBin = normalizeBinaryName(sub, true);
        const directSub = resolveDirectRunner(subBin);
        if (directSub) {
            return { runner: directSub, argTokens: tokens.slice(i + 1), inferredFromNpmTest: false };
        }

        if (firstBin === 'bun' && sub === 'test') {
            let argsStart = i + 1;
            if (argsStart < tokens.length && !tokens[argsStart].quoted && tokens[argsStart].value === '--') {
                argsStart += 1;
            }
            return { runner: 'bun', argTokens: tokens.slice(argsStart), inferredFromNpmTest: false };
        }

        if (sub === 'exec' || sub === 'dlx' || (firstBin === 'bun' && sub === 'x')) {
            let j = i + 1;
            while (j < tokens.length && tokens[j].value.startsWith('-') && tokens[j].value !== '--') {
                const jv = tokens[j].value;
                if (jv === '-p' || jv === '--package') {
                    j += (j + 1 < tokens.length && !tokens[j + 1].value.startsWith('-')) ? 2 : 1;
                    continue;
                }
                j += 1;
            }
            if (j < tokens.length && tokens[j].value === '--') j += 1;
            if (j < tokens.length) {
                const execRunner = resolveDirectRunner(normalizeBinaryName(tokens[j].value, true));
                if (execRunner) {
                    return { runner: execRunner, argTokens: tokens.slice(j + 1), inferredFromNpmTest: false };
                }
            }
            return null;
        }

        let scriptName = null;
        let argsStart = -1;
        if (sub === 'test' || sub === 't' || sub === 'tst') {
            scriptName = 'test';
            argsStart = advancePastRunPostFlagsAndDoubleDash(tokens, i + 1, firstBin);
        } else if (sub === 'run' || sub === 'run-script') {
            let k = i + 1;
            while (k < tokens.length) {
                const kv = tokens[k].value;
                if (!tokens[k].quoted && kv === '--') break;
                if (PKG_MGR_VALUE_FLAGS.has(kv) || (firstBin === 'npm' && kv === '-w')) {
                    k += (k + 1 < tokens.length && !tokens[k + 1].value.startsWith('-')) ? 2 : 1;
                    continue;
                }
                if (kv.startsWith('-')) {
                    k += 1;
                    continue;
                }
                break;
            }
            if (k < tokens.length && (tokens[k].quoted || tokens[k].value !== '--')) {
                const candidateScript = tokens[k].value;
                const directScriptRunner = resolveDirectRunner(normalizeBinaryName(candidateScript, true));
                if (directScriptRunner) {
                    argsStart = advancePastRunPostFlagsAndDoubleDash(tokens, k + 1, firstBin);
                    return { runner: directScriptRunner, argTokens: tokens.slice(argsStart), inferredFromNpmTest: false };
                }
                if (/^(?:test|test[:_-].*|.*[:_-]test)$/i.test(candidateScript)) {
                    scriptName = candidateScript;
                    argsStart = advancePastRunPostFlagsAndDoubleDash(tokens, k + 1, firstBin);
                }
            }
        }

        if (scriptName !== null && argsStart !== -1) {
            const rest = tokens.slice(argsStart);
            const rawVals = rest.map((t) => t.value);
            let guessedRunner = firstBin === 'bun' ? 'bun' : 'vitest';
            if (/vitest/i.test(scriptName)) {
                guessedRunner = 'vitest';
            } else if (/jest/i.test(scriptName)) {
                guessedRunner = 'jest';
            } else if (
                /pytest/i.test(scriptName)
                || rawVals.some((rv) => /^--snapshot-update(?:=|$)/.test(rv))
            ) {
                guessedRunner = 'pytest';
            } else if (
                rawVals.some((rv) => /^--updateSnapshots?(?:=|$)/.test(rv))
                && !/vitest/i.test(scriptName)
            ) {
                guessedRunner = 'jest';
            }
            return { runner: guessedRunner, argTokens: rest, inferredFromNpmTest: true };
        }
        return null;
    }

    if (/^python(?:\d+(?:\.\d+)*)?$|^py$/.test(firstBin)) {
        let i = 1;
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (v === '-m' && i + 1 < tokens.length) {
                const mod = tokens[i + 1].value.toLowerCase();
                if (mod === 'pytest') {
                    return { runner: 'pytest', argTokens: tokens.slice(i + 2), inferredFromNpmTest: false };
                }
                return null;
            }
            if (v === '-W' || v === '-X' || v === '-c') {
                if (v === '-c') return null;
                i += 2;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        return null;
    }

    if (firstBin === 'uv' || firstBin === 'poetry' || firstBin === 'pipenv' || firstBin === 'pdm' || firstBin === 'hatch') {
        let i = 1;
        const uvTopValueFlags = new Set(['--directory', '--project', '--config-file', '--python', '-p']);
        while (i < tokens.length && tokens[i].value !== 'run') {
            const v = tokens[i].value;
            if (uvTopValueFlags.has(v)) {
                i += (i + 1 < tokens.length && !tokens[i + 1].value.startsWith('-')) ? 2 : 1;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            return null;
        }
        if (i >= tokens.length || tokens[i].value !== 'run') return null;
        i += 1;
        const uvRunValueFlags = new Set(['--with', '--with-editable', '--extra', '--group', '--python', '-p', '--env-file']);
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (v === '--') {
                i += 1;
                break;
            }
            if (uvRunValueFlags.has(v)) {
                i += (i + 1 < tokens.length && !tokens[i + 1].value.startsWith('-')) ? 2 : 1;
                continue;
            }
            if (v.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        if (i < tokens.length) {
            const subResult = detectTestRunnerInvocation(tokens.slice(i));
            if (subResult) return subResult;
        }
    }

    return null;
}

const JS_UPDATE_TRUE_FLAGS = new Set([
    '-u',
    '--update',
    '--update=true',
    '--update=1',
    '--updateSnapshot',
    '--updateSnapshot=true',
    '--updateSnapshot=1',
    '--update-snapshot',
    '--update-snapshot=true',
    '--update-snapshot=1',
    '--update-snapshots',
    '--update-snapshots=true',
    '--update-snapshots=1',
    '--updateSnapshots',
    '--updateSnapshots=true',
    '--updateSnapshots=1',
]);

const JS_UPDATE_FALSE_FLAGS = new Set([
    '--update=false',
    '--update=0',
    '--no-update',
    '--updateSnapshot=false',
    '--updateSnapshot=0',
    '--update-snapshot=false',
    '--update-snapshot=0',
    '--update-snapshots=false',
    '--update-snapshots=0',
    '--updateSnapshots=false',
    '--updateSnapshots=0',
]);

function parseRunnerSnapshotAndFilterArgs(runner, argTokens) {
    let hasUpdate = false;
    let filter = null;
    const files = [];
    let endOfFlags = false;
    let subcommandConsumed = false;
    let idx = 0;

    while (idx < argTokens.length) {
        const tok = argTokens[idx];
        const val = tok.value;

        if (endOfFlags) {
            if (val) files.push(val);
            idx += 1;
            continue;
        }

        if (!tok.quoted && val === '--') {
            endOfFlags = true;
            idx += 1;
            continue;
        }

        if (runner === 'vitest' || runner === 'jest' || runner === 'bun') {
            if (
                runner === 'vitest'
                && !subcommandConsumed
                && files.length === 0
                && !val.startsWith('-')
                && VITEST_SUBCOMMANDS.has(val)
            ) {
                subcommandConsumed = true;
                idx += 1;
                continue;
            }
            if (JS_UPDATE_TRUE_FLAGS.has(val)) {
                hasUpdate = true;
                idx += 1;
                continue;
            }
            if (JS_UPDATE_FALSE_FLAGS.has(val)) {
                hasUpdate = false;
                idx += 1;
                continue;
            }
            if (val === '-t' || val === '--testNamePattern' || val === '--test-name-pattern') {
                if (idx + 1 < argTokens.length && (!argTokens[idx + 1].value.startsWith('-') || argTokens[idx + 1].quoted)) {
                    filter = argTokens[idx + 1].value;
                    idx += 2;
                } else {
                    idx += 1;
                }
                continue;
            }
            if (val.startsWith('-t=')) {
                filter = val.slice(3);
                idx += 1;
                continue;
            }
            if (val.startsWith('--testNamePattern=')) {
                filter = val.slice('--testNamePattern='.length);
                idx += 1;
                continue;
            }
            if (val.startsWith('--test-name-pattern=')) {
                filter = val.slice('--test-name-pattern='.length);
                idx += 1;
                continue;
            }
            if (VITEST_JEST_VALUE_FLAGS.has(val) || (runner === 'jest' && val === '-w')) {
                if (idx + 1 < argTokens.length && !argTokens[idx + 1].value.startsWith('-')) {
                    idx += 2;
                } else {
                    idx += 1;
                }
                continue;
            }
            const eqPos = val.indexOf('=');
            if (
                eqPos > 0
                && (VITEST_JEST_VALUE_FLAGS.has(val.slice(0, eqPos)) || (runner === 'jest' && val.slice(0, eqPos) === '-w'))
            ) {
                idx += 1;
                continue;
            }
            if (val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
                const shortBody = val.slice(1);
                if (
                    shortBody[0] === 'c'
                    || shortBody[0] === 'r'
                    || (runner === 'jest' && shortBody[0] === 'w')
                ) {
                    idx += 1;
                    continue;
                }
                if (
                    /^[uwtibefov]+$/.test(shortBody)
                    && shortBody.includes('u')
                    && shortBody.includes('t')
                    && shortBody.indexOf('t') < shortBody.indexOf('u')
                ) {
                    hasUpdate = true;
                    if (
                        idx + 1 < argTokens.length
                        && (!argTokens[idx + 1].value.startsWith('-') || argTokens[idx + 1].quoted)
                    ) {
                        filter = argTokens[idx + 1].value;
                        idx += 2;
                    } else {
                        filter = shortBody.slice(shortBody.indexOf('t') + 1) || 'true';
                        idx += 1;
                    }
                    continue;
                }
                if (/^[A-Za-z]/.test(shortBody)) {
                    const tIdx = shortBody.indexOf('t');
                    if (tIdx !== -1 && /^[A-Za-z]*$/.test(shortBody.slice(0, tIdx))) {
                        const beforeT = shortBody.slice(0, tIdx);
                        const afterT = shortBody.slice(tIdx + 1);
                        if (beforeT.includes('u')) {
                            hasUpdate = true;
                        }
                        if (afterT.length === 0) {
                            if (
                                idx + 1 < argTokens.length
                                && (!argTokens[idx + 1].value.startsWith('-') || argTokens[idx + 1].quoted)
                            ) {
                                filter = argTokens[idx + 1].value;
                                idx += 2;
                            } else {
                                filter = 'true';
                                idx += 1;
                            }
                        } else {
                            filter = afterT.startsWith('=') ? afterT.slice(1) : afterT;
                            idx += 1;
                        }
                        continue;
                    }
                    if (/^[A-Za-z]+$/.test(shortBody) && shortBody.includes('u')) {
                        hasUpdate = true;
                    }
                }
                idx += 1;
                continue;
            }
            if (val.startsWith('-')) {
                idx += 1;
                continue;
            }
            files.push(val);
            idx += 1;
            continue;
        }

        if (runner === 'pytest') {
            if (
                val === '--snapshot-update'
                || val === '--snapshot-update=true'
                || val === '--snapshot-update=1'
            ) {
                hasUpdate = true;
                idx += 1;
                continue;
            }
            if (val === '--snapshot-update=false' || val === '--snapshot-update=0') {
                hasUpdate = false;
                idx += 1;
                continue;
            }
            if (PYTEST_VALUE_FLAGS.has(val)) {
                if (idx + 1 < argTokens.length && !argTokens[idx + 1].value.startsWith('-')) {
                    idx += 2;
                } else {
                    idx += 1;
                }
                continue;
            }
            const eqPos = val.indexOf('=');
            if (eqPos > 0 && PYTEST_VALUE_FLAGS.has(val.slice(0, eqPos))) {
                idx += 1;
                continue;
            }
            if (!val.startsWith('--')) {
                const kMatch = val.match(/^-[vqxslf]*k(.*)$/);
                if (kMatch) {
                    const tail = kMatch[1];
                    if (tail.length > 0) {
                        filter = tail.startsWith('=') ? tail.slice(1) : tail;
                        idx += 1;
                    } else if (
                        idx + 1 < argTokens.length
                        && (!argTokens[idx + 1].value.startsWith('-') || argTokens[idx + 1].quoted)
                    ) {
                        filter = argTokens[idx + 1].value;
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                    continue;
                }
            }
            if (val.startsWith('-')) {
                idx += 1;
                continue;
            }
            files.push(val);
            idx += 1;
            continue;
        }

        idx += 1;
    }

    return { hasUpdate, filter, files };
}

function matchesAllowedScopedUpdates(files, filter, allowedScopedUpdates) {
    if (!Array.isArray(files) || files.length === 0 || typeof filter !== 'string') {
        return false;
    }
    if (!Array.isArray(allowedScopedUpdates) || allowedScopedUpdates.length === 0) {
        return false;
    }
    return files.every((targetFile) => {
        const normTarget = path.posix.normalize(String(targetFile).replace(/\\/g, '/'));
        return allowedScopedUpdates.some((entry) => {
            if (!entry || typeof entry !== 'object') return false;
            const fileSub = entry.fileSubstring ?? entry.file_substring;
            const entryFilter = entry.filter;
            if (typeof fileSub !== 'string' || fileSub.length === 0 || typeof entryFilter !== 'string') {
                return false;
            }
            const normSub = fileSub.replace(/\\/g, '/');
            return entryFilter === filter && normTarget.includes(normSub);
        });
    });
}

function evaluateSnapshotUpdateInternal(command, shell, allowedScopedUpdates, depth) {
    if (typeof command !== 'string' || command.trim().length === 0 || depth > 3) {
        return {
            allowed: true,
            code: null,
            runner: null,
            filter: null,
            files: [],
            reason: null,
            correctivePrompt: null,
        };
    }

    const stripped = stripShellHeredocsAndComments(command, shell);
    const segments = splitShellCommandSegments(stripped, shell);
    let lastAllowedRunnerResult = null;

    for (const seg of segments) {
        const tokens = tokenizeShellSegment(seg, shell);
        if (tokens.length === 0) continue;

        const nested = extractNestedShellEvalCommand(stripLeadingCommandWrappers(tokens), shell);
        if (nested) {
            const nestedVerdict = evaluateSnapshotUpdateInternal(
                nested.command,
                nested.shell,
                allowedScopedUpdates,
                depth + 1
            );
            if (!nestedVerdict.allowed) return nestedVerdict;
            if (nestedVerdict.runner) lastAllowedRunnerResult = nestedVerdict;
            continue;
        }

        const detected = detectTestRunnerInvocation(tokens);
        if (!detected) continue;

        const { runner, argTokens } = detected;
        const { hasUpdate, filter, files } = parseRunnerSnapshotAndFilterArgs(runner, argTokens);

        if (hasUpdate && filter !== null) {
            if (!matchesAllowedScopedUpdates(files, filter, allowedScopedUpdates)) {
                const filterFlag = runner === 'pytest' ? '-k' : '-t';
                const updateFlag = runner === 'pytest' ? '--snapshot-update' : '-u';
                const reason = `Refused filtered snapshot update on ${runner} (combining ${updateFlag} with ${filterFlag} ${JSON.stringify(filter)} marks unmatched snapshots in the same snapshot file obsolete or corrupts sibling snapshots).`;
                const correctivePrompt = `Do not combine snapshot update (${updateFlag}) with test-name filtering (${filterFlag} ${JSON.stringify(filter)}) on ${runner}. Run snapshot updates against the full target test file(s) without ${filterFlag}, or remove ${updateFlag} while filtering.`;
                return {
                    allowed: false,
                    code: 'SNAPSHOT_FILTERED_UPDATE',
                    runner,
                    filter,
                    files,
                    reason,
                    correctivePrompt,
                };
            }
        }

        lastAllowedRunnerResult = {
            allowed: true,
            code: null,
            runner,
            filter,
            files,
            reason: null,
            correctivePrompt: null,
        };
    }

    if (lastAllowedRunnerResult) {
        return lastAllowedRunnerResult;
    }

    return {
        allowed: true,
        code: null,
        runner: null,
        filter: null,
        files: [],
        reason: null,
        correctivePrompt: null,
    };
}

/**
 * Deterministically guard against filtered snapshot updates (`vitest -u -t`, `jest --updateSnapshot --testNamePattern`,
 * `bun test -u -t`, `pytest --snapshot-update -k`) that silently delete or corrupt sibling snapshots in shared `.snap` files.
 *
 * @param {string} command - Shell command string to audit.
 * @param {object|null} [options={}] - Options (`shell`, `allowedScopedUpdates`).
 * @returns {{
 *   allowed: boolean,
 *   code: 'SNAPSHOT_FILTERED_UPDATE' | null,
 *   runner: 'vitest' | 'jest' | 'pytest' | 'bun' | null,
 *   filter: string | null,
 *   files: string[],
 *   reason: string | null,
 *   correctivePrompt: string | null
 * }}
 */
export function evaluateSnapshotUpdateCommand(command, options = {}) {
    const safeOpts = normalizeArchlangOptions(options, 'evaluateSnapshotUpdateCommand');
    if (safeOpts.shell !== undefined && safeOpts.shell !== null && typeof safeOpts.shell !== 'string') {
        throw new TypeError('[evaluateSnapshotUpdateCommand] "options.shell" must be a string.');
    }
    const shell = typeof safeOpts.shell === 'string' && safeOpts.shell.trim()
        ? safeOpts.shell.trim()
        : 'bash';
    const allowedScopedUpdates = safeOpts.allowedScopedUpdates ?? safeOpts.allowed_scoped_updates ?? null;
    if (allowedScopedUpdates !== null && !Array.isArray(allowedScopedUpdates)) {
        throw new TypeError('[evaluateSnapshotUpdateCommand] "allowedScopedUpdates" must be an array or null.');
    }
    return evaluateSnapshotUpdateInternal(command, shell, allowedScopedUpdates, 0);
}

function compileSingleSegmentGlob(pattern) {
    let regexSrc = '^';
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === '*') {
            regexSrc += '[^/\\\\]*';
        } else if (ch === '?') {
            regexSrc += '[^/\\\\]';
        } else if (/[.+^${}()|[\]\\]/.test(ch)) {
            regexSrc += `\\${ch}`;
        } else {
            regexSrc += ch;
        }
    }
    regexSrc += '$';
    return new RegExp(regexSrc);
}

function expandTargetSpecAgainstCwd(
    rawTarget,
    baseCwd,
    {
        isLiteralPath = false,
        rawToken = null,
        shell = 'bash',
        normalizeBackslashes = false,
        scanState = null,
    } = {}
) {
    if (typeof rawTarget !== 'string') return [];
    const trimmed = rawTarget.trim();
    if (!trimmed) return [];

    const pwsh = isPowerShellDialect(shell);
    if (!isLiteralPath) {
        const tokenForExpansionCheck = typeof rawToken === 'string' ? rawToken : trimmed;
        if (hasUnescapedShellExpansion(tokenForExpansionCheck, pwsh)) {
            return [];
        }
    }

    let expanded = trimmed;
    if ((pwsh || normalizeBackslashes) && path.sep === '/') {
        expanded = expanded.replace(/\\/g, '/');
    }

    if (!isLiteralPath) {
        if (expanded === '~') {
            expanded = os.homedir();
        } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
            expanded = path.join(os.homedir(), expanded.slice(2));
        }
    }

    const strippedTrailing = expanded.length > 1
        ? expanded.replace(/[\\/]+$/, '')
        : expanded;
    const baseName = path.basename(strippedTrailing);
    const dirPart = path.dirname(strippedTrailing);

    const allowGlob = !isLiteralPath
        && (typeof rawToken === 'string' ? hasUnquotedShellGlob(rawToken, pwsh) : (baseName.includes('*') || baseName.includes('?')));

    if (allowGlob && (baseName.includes('*') || baseName.includes('?') || dirPart.includes('*') || dirPart.includes('?'))) {
        if (dirPart.includes('*') || dirPart.includes('?')) {
            const parts = dirPart.split(/[\\/]+/);
            const staticParts = [];
            for (const p of parts) {
                if (p.includes('*') || p.includes('?')) break;
                staticParts.push(p);
            }
            if (staticParts.length > 0) {
                const prefixStr = (dirPart.startsWith('/') ? '/' : '') + staticParts.join(path.sep);
                const resolvedPrefix = path.resolve(baseCwd, prefixStr);
                if (findIntermediateSymlinkUnderBase(resolvedPrefix, baseCwd, scanState)) {
                    return [resolvedPrefix];
                }
                try {
                    if (fs.lstatSync(resolvedPrefix).isSymbolicLink()) {
                        return [resolvedPrefix];
                    }
                } catch (err) {
                    if (err && (err.code === 'EACCES' || err.code === 'EPERM') && scanState) {
                        scanState.truncatedScan = true;
                    }
                }
            }
            return [];
        }
        const resolvedParent = path.resolve(baseCwd, dirPart);
        if (findIntermediateSymlinkUnderBase(resolvedParent, baseCwd, scanState)) {
            return [resolvedParent];
        }
        try {
            const parentSt = fs.lstatSync(resolvedParent);
            if (parentSt.isSymbolicLink()) {
                return [resolvedParent];
            }
        } catch (err) {
            if (err && (err.code === 'EACCES' || err.code === 'EPERM') && scanState) {
                scanState.truncatedScan = true;
            }
            return [];
        }
        let entries;
        try {
            entries = fs.readdirSync(resolvedParent).sort();
        } catch (err) {
            if (err && (err.code === 'EACCES' || err.code === 'EPERM') && scanState) {
                scanState.truncatedScan = true;
            }
            return [];
        }
        const matcher = compileSingleSegmentGlob(baseName);
        const matchesHidden = baseName.startsWith('.');
        const out = [];
        for (const entry of entries) {
            if (entry === '.' || entry === '..') continue;
            if (!matchesHidden && entry.startsWith('.')) continue;
            if (matcher.test(entry)) {
                out.push(path.join(resolvedParent, entry));
            }
        }
        return out;
    }

    return [path.resolve(baseCwd, strippedTrailing)];
}

function isRmOrUnlinkTokenList(cmdTokens) {
    if (!Array.isArray(cmdTokens) || cmdTokens.length === 0) return false;
    const unwrapped = stripLeadingCommandWrappers(cmdTokens);
    if (unwrapped.length === 0) return false;
    const bin = normalizeBinaryName(unwrapped[0].value);
    return (
        bin === 'rm'
        || bin === 'unlink'
        || bin === 'remove-item'
        || bin === 'ri'
        || bin === 'del'
        || bin === 'erase'
    );
}

function isRmTokenListRecursive(rmTokens, pwsh = false) {
    if (!Array.isArray(rmTokens) || rmTokens.length === 0) return false;
    const unwrapped = stripLeadingCommandWrappers(rmTokens);
    if (unwrapped.length === 0) return false;
    const bin = normalizeBinaryName(unwrapped[0].value);
    if (bin !== 'rm') return false;
    const pwshValueFlags = new Set(['-filter', '-include', '-exclude', '-credential', '-stream', '-erroraction', '-ea']);
    const pwshPathFlags = new Set(['-path', '-literalpath', '-lp']);

    for (let i = 1; i < unwrapped.length; i += 1) {
        const tok = unwrapped[i];
        const val = tok.value;
        const lower = val.toLowerCase();
        const flagBase = lower.includes(':') ? lower.slice(0, lower.indexOf(':')) : lower;
        if (!tok.quoted && val === '--') break;
        if (lower === '--recursive' || flagBase === '-recurse') {
            if (!lower.endsWith(':$false')) return true;
            continue;
        }
        if (pwshPathFlags.has(flagBase) || pwshValueFlags.has(flagBase)) {
            if (!lower.includes(':')) i += 1;
            continue;
        }
        if (PWSH_NON_RECURSIVE_LONG_FLAGS.has(flagBase)) {
            continue;
        }
        if (pwsh && (lower === '-r' || lower === '-rec')) {
            return true;
        }
        if (!pwsh && val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
            const shortChars = val.slice(1);
            if (/^[A-Za-z]+$/.test(shortChars) && (shortChars.includes('r') || shortChars.includes('R'))) {
                return true;
            }
        }
    }
    return false;
}

function extractRecursiveDeleteTargetsFromTokens(rawTokens, baseCwd, shell = 'bash') {
    const pwsh = isPowerShellDialect(shell);
    const { tokens, cwd: effectiveBaseCwd } = unwrapLeadingCommandWrappers(rawTokens, baseCwd, pwsh);
    if (tokens.length === 0) return [];

    const firstBin = normalizeBinaryName(tokens[0].value);
    const results = [];
    const pwshValueFlags = new Set(['-filter', '-include', '-exclude', '-credential', '-stream', '-erroraction', '-ea']);
    const pwshPathFlags = new Set(['-path', '-literalpath', '-lp']);

    if (firstBin === 'rm') {
        let isRecursive = false;
        let endOfFlags = false;
        const candidateTokens = [];

        for (let i = 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            const val = tok.value;
            const lower = val.toLowerCase();
            const flagBase = lower.includes(':') ? lower.slice(0, lower.indexOf(':')) : lower;

            if (endOfFlags) {
                candidateTokens.push(tok);
                continue;
            }
            if (!tok.quoted && val === '--') {
                endOfFlags = true;
                continue;
            }
            if (lower === '--recursive' || flagBase === '-recurse') {
                isRecursive = !lower.endsWith(':$false');
                continue;
            }
            if (pwshPathFlags.has(flagBase)) {
                if (!lower.includes(':') && i + 1 < tokens.length) {
                    candidateTokens.push(tokens[i + 1]);
                    i += 1;
                }
                continue;
            }
            if (pwshValueFlags.has(flagBase)) {
                if (!lower.includes(':')) i += 1;
                continue;
            }
            if (PWSH_NON_RECURSIVE_LONG_FLAGS.has(flagBase)) {
                continue;
            }
            if (pwsh) {
                if (lower === '-r' || lower === '-rec') {
                    isRecursive = true;
                    continue;
                }
                if (val.startsWith('-')) {
                    continue;
                }
            } else if (val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
                const shortChars = val.slice(1);
                if (/^[A-Za-z]+$/.test(shortChars) && (shortChars.includes('r') || shortChars.includes('R'))) {
                    isRecursive = true;
                }
                continue;
            } else if (val.startsWith('-')) {
                continue;
            }
            candidateTokens.push(tok);
        }

        if (isRecursive) {
            for (const ct of candidateTokens) {
                results.push({
                    rawTarget: ct.value,
                    rawToken: ct.raw,
                    cwd: effectiveBaseCwd,
                    isLiteralPath: ct.singleQuoted,
                    normalizeBackslashes: pwsh,
                });
            }
        }
        return results;
    }

    if (firstBin === 'find') {
        let i = 1;
        let symlinkMode = 'P';
        const startTokens = [];
        while (i < tokens.length) {
            const v = tokens[i].value;
            if (/^-[HLPEXsx]+$/.test(v)) {
                for (let ci = 1; ci < v.length; ci += 1) {
                    const flagCh = v[ci];
                    if (flagCh === 'L' || flagCh === 'H' || flagCh === 'P') {
                        symlinkMode = flagCh;
                    }
                }
                i += 1;
                continue;
            }
            if (/^-O[0-3]$/.test(v)) {
                i += 1;
                continue;
            }
            if (v === '-D' && i + 1 < tokens.length) {
                i += 2;
                continue;
            }
            if (v === '-f' && i + 1 < tokens.length) {
                startTokens.push(tokens[i + 1]);
                i += 2;
                continue;
            }
            if (!tokens[i].quoted && v === '--') {
                i += 1;
                break;
            }
            break;
        }

        while (i < tokens.length) {
            const tok = tokens[i];
            const v = tok.value;
            if (v.startsWith('-') || v === '(' || v === '!') {
                break;
            }
            startTokens.push(tok);
            i += 1;
        }

        let hasExplicitDelete = false;
        let hasAnyRmOrUnlink = false;
        let hasFollowPredicate = false;

        for (let k = i; k < tokens.length; k += 1) {
            const kv = tokens[k].value;
            if (kv === '-follow') {
                hasFollowPredicate = true;
                continue;
            }
            if (kv === '-delete') {
                hasExplicitDelete = true;
                continue;
            }
            if (kv === '-exec' || kv === '-execdir' || kv === '-ok' || kv === '-okdir') {
                const clauseTokens = [];
                let m = k + 1;
                while (m < tokens.length) {
                    const mv = tokens[m].value;
                    if (mv === ';' || (mv === '+' && m > k + 1 && tokens[m - 1].value === '{}')) {
                        break;
                    }
                    clauseTokens.push(tokens[m]);
                    m += 1;
                }
                if (isRmTokenListRecursive(clauseTokens, false)) {
                    hasExplicitDelete = true;
                } else if (isRmOrUnlinkTokenList(clauseTokens)) {
                    hasAnyRmOrUnlink = true;
                }
                const nestedExec = extractNestedShellEvalCommand(stripLeadingCommandWrappers(clauseTokens), 'bash');
                if (nestedExec) {
                    const subStripped = stripShellHeredocsAndComments(nestedExec.command, nestedExec.shell);
                    const subSegs = splitShellCommandSegments(subStripped, nestedExec.shell);
                    for (const s of subSegs) {
                        const subToks = tokenizeShellSegment(s, nestedExec.shell);
                        if (isRmTokenListRecursive(subToks, false)) {
                            hasExplicitDelete = true;
                        } else if (isRmOrUnlinkTokenList(subToks)) {
                            hasAnyRmOrUnlink = true;
                        }
                    }
                }
                k = m;
            }
        }

        const candidateSpecs = startTokens.length === 0
            ? [{
                rawTarget: '.',
                rawToken: '.',
                cwd: effectiveBaseCwd,
                isLiteralPath: true,
                normalizeBackslashes: false,
            }]
            : startTokens.map((stTok) => ({
                rawTarget: stTok.value,
                rawToken: stTok.raw,
                cwd: effectiveBaseCwd,
                isLiteralPath: stTok.singleQuoted,
                normalizeBackslashes: pwsh,
            }));

        const derefEnabled = symlinkMode !== 'P' || hasFollowPredicate;
        if (hasExplicitDelete || (hasAnyRmOrUnlink && derefEnabled)) {
            results.push(...candidateSpecs);
        } else if (hasAnyRmOrUnlink) {
            for (const spec of candidateSpecs) {
                const trimmedRaw = spec.rawTarget.trim();
                const hasTrailingSep = trimmedRaw.length > 1 && /[\\/]$/.test(trimmedRaw);
                if (hasTrailingSep) {
                    results.push(spec);
                    continue;
                }
                const expandedPaths = expandTargetSpecAgainstCwd(spec.rawTarget, spec.cwd, {
                    isLiteralPath: spec.isLiteralPath,
                    rawToken: spec.rawToken,
                    shell,
                    normalizeBackslashes: spec.normalizeBackslashes,
                });
                let traversesSymlink = false;
                for (const ep of expandedPaths) {
                    if (findIntermediateSymlinkUnderBase(ep, spec.cwd)) {
                        traversesSymlink = true;
                        break;
                    }
                    try {
                        if (fs.lstatSync(ep).isSymbolicLink()) {
                            traversesSymlink = true;
                            break;
                        }
                    } catch {
                        // Handled if included
                    }
                }
                if (traversesSymlink) {
                    results.push(spec);
                }
            }
        }
        return results;
    }

    if (firstBin === 'git') {
        let i = 1;
        let effectiveCwd = effectiveBaseCwd;
        while (i < tokens.length) {
            const tok = tokens[i];
            const val = tok.value;
            if (val === '-C' && i + 1 < tokens.length) {
                effectiveCwd = resolveShellDirChange(
                    tokens[i + 1].value,
                    tokens[i + 1].raw,
                    effectiveCwd,
                    pwsh,
                    tokens[i + 1].singleQuoted
                );
                i += 2;
                continue;
            }
            if (val.startsWith('-C') && !val.startsWith('--') && val.length > 2) {
                effectiveCwd = resolveShellDirChange(
                    val.slice(2),
                    sliceRawTokenAfterPrefix(tok, '-C'),
                    effectiveCwd,
                    pwsh,
                    tok.singleQuoted
                );
                i += 1;
                continue;
            }
            if (val === '-c' || val === '--git-dir' || val === '--work-tree' || val === '--namespace') {
                i += 2;
                continue;
            }
            if (val.startsWith('-')) {
                i += 1;
                continue;
            }
            break;
        }
        if (i + 1 < tokens.length && tokens[i].value === 'worktree' && tokens[i + 1].value === 'remove') {
            let endOfFlags = false;
            for (let j = i + 2; j < tokens.length; j += 1) {
                const tok = tokens[j];
                if (!endOfFlags && !tok.quoted && tok.value === '--') {
                    endOfFlags = true;
                    continue;
                }
                if (!endOfFlags && tok.value.startsWith('-')) {
                    continue;
                }
                results.push({
                    rawTarget: tok.value,
                    rawToken: tok.raw,
                    cwd: effectiveCwd,
                    isLiteralPath: tok.singleQuoted,
                    normalizeBackslashes: pwsh,
                });
            }
        }
        return results;
    }

    if (
        firstBin === 'remove-item'
        || firstBin === 'ri'
        || firstBin === 'rd'
        || firstBin === 'rmdir'
        || firstBin === 'del'
        || firstBin === 'erase'
    ) {
        let isRecursive = false;
        let slashFlagUsed = false;
        const candidateTokens = [];

        for (let i = 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            const val = tok.value;
            const lower = val.toLowerCase();
            const flagBase = lower.includes(':') ? lower.slice(0, lower.indexOf(':')) : lower;

            if (/^\/(?:s\/q|q\/s|s)$/i.test(val)) {
                isRecursive = true;
                slashFlagUsed = true;
                continue;
            }
            if (
                flagBase === '-recurse'
                || lower === '-r'
                || lower === '-rec'
            ) {
                isRecursive = !lower.endsWith(':$false');
                continue;
            }
            if (lower === '/q') {
                slashFlagUsed = true;
                continue;
            }
            if (PWSH_NON_RECURSIVE_LONG_FLAGS.has(flagBase) || lower === '-f') {
                continue;
            }
            if (pwshPathFlags.has(flagBase)) {
                if (!lower.includes(':') && i + 1 < tokens.length) {
                    candidateTokens.push(tokens[i + 1]);
                    i += 1;
                }
                continue;
            }
            if (pwshValueFlags.has(flagBase)) {
                if (!lower.includes(':')) i += 1;
                continue;
            }
            if (val.startsWith('-') || (val.startsWith('/') && /^\/[a-z](?:\/[a-z])*$/i.test(val))) {
                continue;
            }
            candidateTokens.push(tok);
        }

        if (isRecursive) {
            for (const ct of candidateTokens) {
                const winRawTarget = (!pwsh && slashFlagUsed && !ct.singleQuoted)
                    ? (ct.quoted && ct.raw.length >= 2 ? ct.raw.slice(1, -1) : ct.raw)
                    : ct.value;
                results.push({
                    rawTarget: winRawTarget,
                    rawToken: (!pwsh && slashFlagUsed) ? null : ct.raw,
                    cwd: effectiveBaseCwd,
                    isLiteralPath: ct.singleQuoted,
                    normalizeBackslashes: pwsh || slashFlagUsed,
                });
            }
        }
        return results;
    }

    return results;
}

function tryExtractDirectoryChangeFromSegment(tokens, currentCwd, dirStack, prevCwd, pwsh) {
    if (tokens.length === 0) return null;
    if (!tokens[0].quoted && SHELL_ENV_ASSIGN_RE.test(tokens[0].value)) {
        return null;
    }
    const firstBin = normalizeBinaryName(tokens[0].value);
    if (firstBin === 'popd' || firstBin === 'pop-location') {
        const popped = dirStack.length > 0 ? dirStack.pop() : currentCwd;
        return { nextCwd: popped, prevCwd: currentCwd };
    }
    const isPushd = firstBin === 'pushd' || firstBin === 'push-location';
    if (
        !isPushd
        && firstBin !== 'cd'
        && firstBin !== 'chdir'
        && firstBin !== 'set-location'
        && firstBin !== 'sl'
    ) {
        return null;
    }

    let dirTok = null;
    let endFlags = false;
    for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const v = tok.value;
        const lower = v.toLowerCase();
        if (!endFlags) {
            if (!tok.quoted && v === '--') {
                endFlags = true;
                continue;
            }
            if (lower === '-path' || lower === '-literalpath' || lower === '-lp') {
                if (i + 1 < tokens.length) {
                    dirTok = tokens[i + 1];
                }
                break;
            }
            if (lower.startsWith('-path:') || lower.startsWith('-literalpath:') || lower.startsWith('-lp:')) {
                const colonIdx = v.indexOf(':');
                const pref = v.slice(0, colonIdx + 1);
                dirTok = {
                    value: v.slice(colonIdx + 1),
                    raw: sliceRawTokenAfterPrefix(tok, pref),
                    quoted: tok.quoted,
                    singleQuoted: tok.singleQuoted,
                };
                break;
            }
            if (lower === '-stackname') {
                i += 1;
                continue;
            }
            if (lower.startsWith('-stackname:') || lower === '-passthru' || /^-[LPpe@]+$/.test(v)) {
                continue;
            }
            if (v === '-') {
                dirTok = tok;
                break;
            }
            if (v.startsWith('-')) {
                continue;
            }
        }
        dirTok = tok;
        break;
    }

    if (!dirTok) {
        if (firstBin === 'cd') {
            return { nextCwd: os.homedir(), prevCwd: currentCwd };
        }
        if (isPushd) {
            if (pwsh || firstBin === 'push-location') {
                dirStack.push(currentCwd);
                return { nextCwd: currentCwd, prevCwd: currentCwd };
            }
            if (dirStack.length > 0) {
                const swapped = dirStack.pop();
                dirStack.push(currentCwd);
                return { nextCwd: swapped, prevCwd: currentCwd };
            }
        }
        return { nextCwd: currentCwd, prevCwd };
    }
    if (dirTok.value === '-' && !dirTok.quoted) {
        const target = prevCwd || currentCwd;
        if (isPushd) dirStack.push(currentCwd);
        return { nextCwd: target, prevCwd: currentCwd };
    }

    const nextCwd = resolveShellDirChange(
        dirTok.value,
        dirTok.raw,
        currentCwd,
        pwsh,
        dirTok.singleQuoted
    );
    if (isPushd) {
        dirStack.push(currentCwd);
    }
    return { nextCwd, prevCwd: currentCwd };
}

function collectCommandDeleteTargets(command, baseCwd, shell, depth = 0, initialState = null, scanState = null) {
    if (typeof command !== 'string' || !command.trim() || depth > 6) return [];
    const pwsh = isPowerShellDialect(shell);
    const stripped = stripShellHeredocsAndComments(command, shell);
    const items = parseShellCommandItems(stripped, shell);
    const collected = [];
    let currentCwd = initialState ? initialState.cwd : baseCwd;
    let prevCwd = initialState ? initialState.prevCwd : null;
    let dirStack = initialState ? [...initialState.dirStack] : [];
    const scopeStack = [];

    for (const item of items) {
        if (item.type === 'enter_subshell') {
            scopeStack.push({
                cwd: currentCwd,
                prevCwd,
                dirStack: [...dirStack],
            });
            continue;
        }
        if (item.type === 'exit_subshell') {
            if (scopeStack.length > 0) {
                const saved = scopeStack.pop();
                currentCwd = saved.cwd;
                prevCwd = saved.prevCwd;
                dirStack = saved.dirStack;
            }
            continue;
        }
        if (item.type === 'subst') {
            collected.push(
                ...collectCommandDeleteTargets(
                    item.script,
                    currentCwd,
                    shell,
                    depth + 1,
                    { cwd: currentCwd, prevCwd, dirStack: [...dirStack] },
                    scanState
                )
            );
            continue;
        }

        const tokens = tokenizeShellSegment(item.segment, shell);
        if (tokens.length === 0) continue;

        const cdResult = tryExtractDirectoryChangeFromSegment(tokens, currentCwd, dirStack, prevCwd, pwsh);
        if (cdResult !== null) {
            prevCwd = cdResult.prevCwd;
            currentCwd = cdResult.nextCwd;
            continue;
        }

        const { tokens: unwrapped, cwd: cmdCwd } = unwrapLeadingCommandWrappers(tokens, currentCwd, pwsh);
        if (unwrapped.length === 0) continue;

        const nested = extractNestedShellEvalCommand(unwrapped, shell);
        if (nested) {
            collected.push(
                ...collectCommandDeleteTargets(nested.command, cmdCwd, nested.shell, depth + 1, null, scanState)
            );
            continue;
        }

        const specs = extractRecursiveDeleteTargetsFromTokens(tokens, currentCwd, shell);
        for (const spec of specs) {
            const paths = expandTargetSpecAgainstCwd(spec.rawTarget, spec.cwd, {
                isLiteralPath: spec.isLiteralPath,
                rawToken: spec.rawToken,
                shell,
                normalizeBackslashes: spec.normalizeBackslashes,
                scanState,
            });
            collected.push(...paths);
        }
    }
    return collected;
}

function findIntermediateSymlinkUnderBase(targetPath, baseCwd, scanState = null) {
    const absBase = path.resolve(baseCwd);
    const absTarget = path.resolve(targetPath);
    const baseParsed = path.parse(absBase);
    const targetParsed = path.parse(absTarget);

    const targetParts = absTarget
        .slice(targetParsed.root.length)
        .split(path.sep)
        .filter(Boolean);
    if (targetParts.length <= 1) {
        return null;
    }

    let commonLen = 0;
    if (baseParsed.root.toLowerCase() === targetParsed.root.toLowerCase()) {
        const baseParts = absBase
            .slice(baseParsed.root.length)
            .split(path.sep)
            .filter(Boolean);
        while (
            commonLen < baseParts.length
            && commonLen < targetParts.length
            && baseParts[commonLen] === targetParts[commonLen]
        ) {
            commonLen += 1;
        }
    }

    // If anchor is filesystem root (`commonLen === 0`), skip depth-1 top/mount dir (e.g. `/tmp` on macOS)
    const startIdx = commonLen > 0 ? commonLen : 1;
    if (startIdx > targetParts.length - 2) {
        return null;
    }

    let cursor = targetParsed.root;
    for (let i = 0; i < startIdx; i += 1) {
        cursor = path.join(cursor, targetParts[i]);
    }

    for (let i = startIdx; i < targetParts.length - 1; i += 1) {
        cursor = path.join(cursor, targetParts[i]);
        try {
            const st = fs.lstatSync(cursor);
            if (st.isSymbolicLink()) {
                return cursor;
            }
        } catch (err) {
            if (err && (err.code === 'EACCES' || err.code === 'EPERM') && scanState) {
                scanState.truncatedScan = true;
            }
            return null;
        }
    }
    return null;
}

/**
 * Inspect recursive delete commands (`rm -rf`, `find ... -delete`, `git worktree remove`, PowerShell `Remove-Item -Recurse`)
 * or explicit target path lists via a bounded breadth-first `lstat` scan that never follows symlinks/junctions.
 *
 * @param {string | Iterable<string>} commandOrPaths - Shell command string or iterable of target paths.
 * @param {object|null} [options={}] - Scan options (`cwd`, `shell`, `maxDepth`, `maxEntries`).
 * @returns {{
 *   safe: boolean,
 *   code: 'RECURSIVE_DELETE_THROUGH_SYMLINK' | null,
 *   targetsChecked: string[],
 *   linksFound: string[],
 *   truncatedScan: boolean,
 *   reason: string | null,
 *   correctivePrompt: string | null
 * }}
 */
export function inspectRecursiveDeleteSymlinks(commandOrPaths, options = {}) {
    const safeOpts = normalizeArchlangOptions(options, 'inspectRecursiveDeleteSymlinks');
    const maxDepth = safeOpts.maxDepth !== undefined
        ? safeOpts.maxDepth
        : (safeOpts.max_depth !== undefined ? safeOpts.max_depth : 6);
    const maxEntries = safeOpts.maxEntries !== undefined
        ? safeOpts.maxEntries
        : (safeOpts.max_entries !== undefined ? safeOpts.max_entries : 5000);

    if (typeof maxDepth === 'boolean' || typeof maxDepth !== 'number' || !Number.isInteger(maxDepth) || maxDepth < 0) {
        throw new RangeError('[inspectRecursiveDeleteSymlinks] "maxDepth" must be a non-negative integer.');
    }
    if (typeof maxEntries === 'boolean' || typeof maxEntries !== 'number' || !Number.isInteger(maxEntries) || maxEntries < 1) {
        throw new RangeError('[inspectRecursiveDeleteSymlinks] "maxEntries" must be an integer >= 1.');
    }
    if (safeOpts.cwd !== undefined && safeOpts.cwd !== null && typeof safeOpts.cwd !== 'string') {
        throw new TypeError('[inspectRecursiveDeleteSymlinks] "options.cwd" must be a string.');
    }
    if (safeOpts.shell !== undefined && safeOpts.shell !== null && typeof safeOpts.shell !== 'string') {
        throw new TypeError('[inspectRecursiveDeleteSymlinks] "options.shell" must be a string.');
    }

    const baseCwd = typeof safeOpts.cwd === 'string' && safeOpts.cwd.trim()
        ? path.resolve(safeOpts.cwd)
        : process.cwd();
    const shell = typeof safeOpts.shell === 'string' && safeOpts.shell.trim()
        ? safeOpts.shell.trim()
        : 'bash';

    const scanState = { truncatedScan: false };
    let candidatePaths = [];
    if (typeof commandOrPaths === 'string') {
        candidatePaths = collectCommandDeleteTargets(commandOrPaths, baseCwd, shell, 0, null, scanState);
    } else if (
        Array.isArray(commandOrPaths)
        || (
            commandOrPaths !== null
            && typeof commandOrPaths === 'object'
            && typeof commandOrPaths[Symbol.iterator] === 'function'
            && !(commandOrPaths instanceof Map)
            && !(commandOrPaths instanceof String)
            && !ArrayBuffer.isView(commandOrPaths)
        )
    ) {
        const rawItems = Array.from(commandOrPaths);
        for (const item of rawItems) {
            if (typeof item !== 'string') {
                throw new TypeError('[inspectRecursiveDeleteSymlinks] "commandOrPaths" iterable elements must be strings.');
            }
        }
        const items = commandOrPaths instanceof Set ? rawItems.sort() : rawItems;
        for (const item of items) {
            candidatePaths.push(...expandTargetSpecAgainstCwd(item, baseCwd, {
                isLiteralPath: true,
                shell,
                scanState,
            }));
        }
    } else {
        throw new TypeError(
            '[inspectRecursiveDeleteSymlinks] "commandOrPaths" must be a string or an Iterable of strings.'
        );
    }

    const seenTargets = new Set();
    const targetsChecked = [];
    for (const p of candidatePaths) {
        if (!seenTargets.has(p)) {
            seenTargets.add(p);
            targetsChecked.push(p);
        }
    }

    const linksFound = [];
    const seenLinks = new Set();
    const recordLink = (linkPath) => {
        if (!seenLinks.has(linkPath)) {
            seenLinks.add(linkPath);
            linksFound.push(linkPath);
        }
    };

    const queue = [];
    let head = 0;
    let entriesScanned = 0;
    let truncatedScan = scanState.truncatedScan;

    for (const targetPath of targetsChecked) {
        const intermediateLink = findIntermediateSymlinkUnderBase(targetPath, baseCwd, scanState);
        if (scanState.truncatedScan) {
            truncatedScan = true;
        }
        if (intermediateLink) {
            recordLink(intermediateLink);
            continue;
        }
        if (entriesScanned + (queue.length - head) >= maxEntries) {
            truncatedScan = true;
            continue;
        }
        queue.push({ currentPath: targetPath, depth: 0 });
    }

    while (head < queue.length) {
        if (entriesScanned >= maxEntries) {
            truncatedScan = true;
            break;
        }

        const { currentPath, depth } = queue[head];
        head += 1;

        let st;
        try {
            st = fs.lstatSync(currentPath);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                continue;
            }
            if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
                truncatedScan = true;
                continue;
            }
            continue;
        }

        entriesScanned += 1;

        if (st.isSymbolicLink()) {
            recordLink(currentPath);
            continue;
        }

        if (st.isDirectory()) {
            if (depth >= maxDepth) {
                let dirHandle;
                try {
                    dirHandle = fs.opendirSync(currentPath);
                    if (dirHandle.readSync() !== null) {
                        truncatedScan = true;
                    }
                } catch (err) {
                    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
                        truncatedScan = true;
                    }
                } finally {
                    if (dirHandle) {
                        try {
                            dirHandle.closeSync();
                        } catch {
                            // Ignore close errors
                        }
                    }
                }
                continue;
            }

            let children;
            try {
                children = fs.readdirSync(currentPath).sort();
            } catch (err) {
                if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
                    truncatedScan = true;
                }
                continue;
            }

            if (children.length === 0) {
                continue;
            }

            for (const name of children) {
                if (entriesScanned + (queue.length - head) >= maxEntries) {
                    truncatedScan = true;
                    break;
                }
                queue.push({
                    currentPath: path.join(currentPath, name),
                    depth: depth + 1,
                });
            }
        }
    }

    const safe = linksFound.length === 0;
    if (safe) {
        return {
            safe: true,
            code: null,
            targetsChecked,
            linksFound: [],
            truncatedScan,
            reason: null,
            correctivePrompt: null,
        };
    }

    const previewLinks = linksFound.slice(0, 3).join(', ');
    const reason = `Detected ${linksFound.length} symlink(s)/junction(s) within recursive delete target(s): ${previewLinks}.`;
    const correctivePrompt = `Refusing recursive deletion because symlink(s) or junctions were found (${previewLinks}), which can traverse into and destroy external target directories (especially on Windows junctions or trailing-slash paths). Unlink symlinks individually (` + '`unlink`' + ` / ` + '`fs.unlinkSync`' + `) before deleting directories.`;

    return {
        safe: false,
        code: 'RECURSIVE_DELETE_THROUGH_SYMLINK',
        targetsChecked,
        linksFound,
        truncatedScan,
        reason,
        correctivePrompt,
    };
}

/**
 * Create a deterministic, wall-clock-free pre-allocation step, output, and coordinate meter.
 * Charges step and output budgets strictly BEFORE allocating work and latches the first budget breach.
 *
 * @param {object|null} [options={}] - Meter budget options (`stepLimit`, `outputLimit`, `coordinateLimit`).
 * @returns {{
 *   chargeSteps: (count?: number, context?: unknown) => {
 *     ok: boolean,
 *     diagnostic: { code: 'E_STEP_LIMIT', limit: number, attempted: number, context: unknown, message: string } | null,
 *     remainingSteps?: number
 *   },
 *   chargeOutput: (cost?: number, context?: unknown) => {
 *     ok: boolean,
 *     diagnostic: { code: 'E_DRAWING_LIMIT', limit: number, attempted: number, context: unknown, message: string } | null,
 *     remainingOutput?: number
 *   },
 *   checkCoordinate: (value: unknown, context?: unknown) => {
 *     ok: boolean,
 *     diagnostic: { code: 'E_OUT_OF_RANGE', limit: number, value: unknown, context: unknown, message: string } | null
 *   },
 *   snapshot: () => {
 *     ok: boolean,
 *     stepsUsed: number,
 *     stepLimit: number,
 *     outputUsed: number,
 *     outputLimit: number,
 *     coordinateLimit: number,
 *     diagnostics: Array<Record<string, unknown>>
 *   }
 * }}
 */
export function createDeterministicStepMeter(options = {}) {
    const safeOpts = normalizeArchlangOptions(options, 'createDeterministicStepMeter');

    const rawStepLimit = safeOpts.stepLimit !== undefined
        ? safeOpts.stepLimit
        : (safeOpts.step_limit !== undefined ? safeOpts.step_limit : 1_000_000);
    const rawOutputLimit = safeOpts.outputLimit !== undefined
        ? safeOpts.outputLimit
        : (safeOpts.output_limit !== undefined ? safeOpts.output_limit : 100_000);
    const rawCoordinateLimit = safeOpts.coordinateLimit !== undefined
        ? safeOpts.coordinateLimit
        : (safeOpts.coordinate_limit !== undefined ? safeOpts.coordinate_limit : 33_554_432);

    if (
        typeof rawStepLimit !== 'number'
        || !Number.isSafeInteger(rawStepLimit)
        || rawStepLimit < 1
        || rawStepLimit > Number.MAX_SAFE_INTEGER
    ) {
        throw new RangeError('[createDeterministicStepMeter] "stepLimit" must be a positive safe integer.');
    }
    if (
        typeof rawOutputLimit !== 'number'
        || !Number.isSafeInteger(rawOutputLimit)
        || rawOutputLimit < 1
        || rawOutputLimit > Number.MAX_SAFE_INTEGER
    ) {
        throw new RangeError('[createDeterministicStepMeter] "outputLimit" must be a positive safe integer.');
    }
    if (typeof rawCoordinateLimit !== 'number' || !Number.isFinite(rawCoordinateLimit) || rawCoordinateLimit <= 0) {
        throw new RangeError('[createDeterministicStepMeter] "coordinateLimit" must be a positive finite number.');
    }

    const stepLimit = rawStepLimit;
    const outputLimit = rawOutputLimit;
    const coordinateLimit = rawCoordinateLimit;

    let stepsUsed = 0;
    let outputUsed = 0;
    let latchedStepDiagnostic = null;
    let latchedOutputDiagnostic = null;
    const diagnostics = [];
    const maxCoordinateDiagnostics = 64;
    let coordinateDiagnosticsCount = 0;

    const ulpScratchBuf = new ArrayBuffer(8);
    const ulpF64 = new Float64Array(ulpScratchBuf);
    const ulpU64 = new BigUint64Array(ulpScratchBuf);

    function nextUpFloat64(x) {
        if (x === 0) return Number.MIN_VALUE;
        if (!Number.isFinite(x) || x < 0) return x + Number.EPSILON;
        ulpF64[0] = x;
        ulpU64[0] += 1n;
        return ulpF64[0];
    }

    function evaluateTwoSumCharge(used, delta, limit) {
        const usedF = Number(used);
        const deltaF = Number(delta);
        const limitF = Number(limit);
        const s = usedF + deltaF;
        let err = 0;
        if (Number.isFinite(s)) {
            const v = s - usedF;
            err = (usedF - (s - v)) + (deltaF - v);
        }
        const exceeded = s > limitF || (s === limitF && err > 0);
        if (exceeded) {
            const attempted = s > limitF ? s : nextUpFloat64(limitF);
            return { exceeded: true, nextUsed: usedF, remaining: 0, attempted };
        }
        let nextUsed = s;
        if (deltaF > 0 && nextUsed === usedF) {
            nextUsed = nextUpFloat64(usedF);
        }
        const remaining = Math.max(0, limitF - nextUsed);
        return { exceeded: false, nextUsed, remaining, attempted: nextUsed };
    }

    function chargeSteps(count = 1, context = null) {
        if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
            throw new RangeError('[DeterministicStepMeter.chargeSteps] "count" must be a finite number >= 0.');
        }
        if (latchedStepDiagnostic !== null) {
            return { ok: false, diagnostic: { ...latchedStepDiagnostic } };
        }
        const check = evaluateTwoSumCharge(stepsUsed, count, stepLimit);
        if (check.exceeded) {
            const attempted = check.attempted;
            const ctxSuffix = context !== null && context !== undefined ? ` (${String(context)})` : '';
            latchedStepDiagnostic = {
                code: 'E_STEP_LIMIT',
                limit: stepLimit,
                attempted,
                context,
                message: `Deterministic step budget exceeded${ctxSuffix}: attempted ${attempted} > limit ${stepLimit}.`,
            };
            diagnostics.push({ ...latchedStepDiagnostic });
            return { ok: false, diagnostic: { ...latchedStepDiagnostic } };
        }
        stepsUsed = check.nextUsed;
        return {
            ok: true,
            diagnostic: null,
            remainingSteps: check.remaining,
        };
    }

    function chargeOutput(cost = 1, context = null) {
        if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
            throw new RangeError('[DeterministicStepMeter.chargeOutput] "cost" must be a finite number >= 0.');
        }
        if (latchedOutputDiagnostic !== null) {
            return { ok: false, diagnostic: { ...latchedOutputDiagnostic } };
        }
        const check = evaluateTwoSumCharge(outputUsed, cost, outputLimit);
        if (check.exceeded) {
            const attempted = check.attempted;
            const ctxSuffix = context !== null && context !== undefined ? ` (${String(context)})` : '';
            latchedOutputDiagnostic = {
                code: 'E_DRAWING_LIMIT',
                limit: outputLimit,
                attempted,
                context,
                message: `Deterministic output budget exceeded${ctxSuffix}: attempted ${attempted} > limit ${outputLimit}.`,
            };
            diagnostics.push({ ...latchedOutputDiagnostic });
            return { ok: false, diagnostic: { ...latchedOutputDiagnostic } };
        }
        outputUsed = check.nextUsed;
        return {
            ok: true,
            diagnostic: null,
            remainingOutput: check.remaining,
        };
    }

    function checkCoordinate(value, context = null) {
        if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > coordinateLimit) {
            const ctxSuffix = context !== null && context !== undefined ? ` (${String(context)})` : '';
            const diagnostic = {
                code: 'E_OUT_OF_RANGE',
                limit: coordinateLimit,
                value,
                context,
                message: `Coordinate value ${String(value)} is non-finite or exceeds ±${coordinateLimit}${ctxSuffix}.`,
            };
            if (coordinateDiagnosticsCount < maxCoordinateDiagnostics) {
                diagnostics.push({ ...diagnostic });
                coordinateDiagnosticsCount += 1;
            }
            return { ok: false, diagnostic };
        }
        return { ok: true, diagnostic: null };
    }

    function snapshot() {
        return {
            ok: diagnostics.length === 0,
            stepsUsed,
            stepLimit,
            outputUsed,
            outputLimit,
            coordinateLimit,
            diagnostics: diagnostics.map((d) => ({ ...d })),
        };
    }

    return {
        chargeSteps,
        chargeOutput,
        checkCoordinate,
        snapshot,
    };
}

// ---------------------------------------------------------------------------
// Spatial Capture Geometry, Settle Gate, Motion-Blur, Keyframe Sampler &
// Tri-State Input Suitability Gate
// ---------------------------------------------------------------------------

export const SPATIAL_CAPTURE_DEFAULTS = Object.freeze({
    settleSeconds: 0.5,
    maxFrameGapSeconds: 0.5,
    maxLinearSpeedMps: 5.0,
    maxAngularSpeedDps: 720.0,
    minSampleIntervalSeconds: 0.12,
    minTranslationDeltaM: 0.07,
    minRotationDeltaDeg: 10.0,
    heartbeatIntervalSeconds: 0.35,
    heartbeatMinTranslationDeltaM: 0.01,
    heartbeatMinRotationDeltaDeg: 1.5,
    maxFrames: 5000,
    nominalSceneDepthM: 2.0,
    coachBlurPx: 24.0,
    dropBlurPx: 64.0,
    orthonormalTolerance: 1e-4,
    finalRowTolerance: 1e-6,
});

export const INPUT_SUITABILITY_ISSUE_CODES = Object.freeze([
    'extreme_viewpoint',
    'watermark_or_label',
    'tight_space',
    'low_quality',
    'non_scene',
    'people_present',
    'other',
]);

const SUITABILITY_FIX_OPTION_CATALOG = Object.freeze({
    extreme_viewpoint: Object.freeze({
        id: 'enable_panorama_mode',
        issueCode: 'extreme_viewpoint',
        label: 'Level camera or mark as 360 panorama',
        description: 'Re-capture with a level horizon or submit as a 2:1 equirectangular panorama.',
    }),
    watermark_or_label: Object.freeze({
        id: 'remove_text_overlays',
        issueCode: 'watermark_or_label',
        label: 'Remove watermarks and overlays',
        description: 'Crop or inpaint logos, timestamps, captions, or UI chrome before reconstruction.',
    }),
    tight_space: Object.freeze({
        id: 'reframe_wider_angle',
        issueCode: 'tight_space',
        label: 'Step back for wider room context',
        description: 'Include surrounding floor, walls, and ceiling boundaries for reliable spatial scale.',
    }),
    low_quality: Object.freeze({
        id: 'reshoot_steady_lighting',
        issueCode: 'low_quality',
        label: 'Re-capture sharp, well-lit frame',
        description: 'Reduce motion blur, noise, compression artifacts, or extreme exposure clipping.',
    }),
    non_scene: Object.freeze({
        id: 'supply_3d_space_photo',
        issueCode: 'non_scene',
        label: 'Provide an interior or exterior space photo',
        description: 'Replace isolated cutouts, documents, charts, or 2D screenshots with a 3D environment view.',
    }),
    people_present: Object.freeze({
        id: 'remove_people_or_inpaint',
        issueCode: 'people_present',
        label: 'Capture unoccupied space or mask subjects',
        description: 'Static 3D reconstructions avoid ghosting artifacts when people are absent from frames.',
    }),
    other: Object.freeze({
        id: 'review_framing_and_geometry',
        issueCode: 'other',
        label: 'Review framing and geometry cues',
        description: 'Adjust camera framing to expose clear structural depth cues.',
    }),
});

function isValid4x4RowMajor(mat) {
    if (!Array.isArray(mat) || mat.length !== 4) return false;
    for (let r = 0; r < 4; r++) {
        const row = mat[r];
        if (!Array.isArray(row) || row.length !== 4) return false;
        for (let c = 0; c < 4; c++) {
            if (typeof row[c] !== 'number' || !Number.isFinite(row[c])) return false;
        }
    }
    return true;
}

function det3x3(m) {
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
        m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
        m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    );
}

function inspectRigidMatrix4x4(
    mat,
    orthonormalTolerance = SPATIAL_CAPTURE_DEFAULTS.orthonormalTolerance,
    finalRowTolerance = SPATIAL_CAPTURE_DEFAULTS.finalRowTolerance
) {
    if (!Array.isArray(mat) || mat.length !== 4 || mat.some((r) => !Array.isArray(r) || r.length !== 4)) {
        return { ok: false, code: 'MATRIX_DIMENSIONS', message: 'Expected a 4x4 row-major matrix' };
    }
    for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
            if (typeof mat[r][c] !== 'number' || !Number.isFinite(mat[r][c])) {
                return { ok: false, code: 'MATRIX_NON_FINITE', message: `Non-finite value at [${r}][${c}]` };
            }
        }
    }
    if (
        Math.abs(mat[3][0]) > finalRowTolerance ||
        Math.abs(mat[3][1]) > finalRowTolerance ||
        Math.abs(mat[3][2]) > finalRowTolerance ||
        Math.abs(mat[3][3] - 1) > finalRowTolerance
    ) {
        return { ok: false, code: 'MATRIX_FINAL_ROW', message: 'Bottom row must be [0, 0, 0, 1]' };
    }
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            const dot = mat[0][i] * mat[0][j] + mat[1][i] * mat[1][j] + mat[2][i] * mat[2][j];
            const target = i === j ? 1 : 0;
            if (Math.abs(dot - target) > orthonormalTolerance) {
                return {
                    ok: false,
                    code: 'ROTATION_NOT_ORTHONORMAL',
                    message: `Upper 3x3 rotation violates R^T R = I at (${i},${j}) (got ${dot.toFixed(6)})`,
                };
            }
        }
    }
    const det = det3x3(mat);
    if (Math.abs(det - 1) > orthonormalTolerance) {
        return {
            ok: false,
            code: 'ROTATION_IMPROPER_DET',
            message: `Upper 3x3 determinant must be +1 (got ${det.toFixed(6)})`,
        };
    }
    return { ok: true, code: null, message: null };
}

function rotationDeltaDegFromMat3(rPrev, rCurr) {
    // trace(R_prev^T * R_curr) = sum_{i,j} rPrev[i][j] * rCurr[i][j]
    let trace = 0;
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            trace += rPrev[i][j] * rCurr[i][j];
        }
    }
    const cosAngle = Math.max(-1, Math.min(1, (trace - 1) * 0.5));
    return (Math.acos(cosAngle) * 180) / Math.PI;
}

function vectorAngleDeg(a, b) {
    const la = Math.hypot(a[0], a[1], a[2]);
    const lb = Math.hypot(b[0], b[1], b[2]);
    if (la <= 1e-9 || lb <= 1e-9) return 0;
    const dot = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb);
    const clamped = Math.max(-1, Math.min(1, dot));
    return (Math.acos(clamped) * 180) / Math.PI;
}

/**
 * Convert a row-major 4x4 `arkit_world_from_camera` rigid pose (+Y up, -Z forward camera)
 * into OpenCV `camera_from_world` (+X right, +Y down, +Z forward) via:
 *   `diag(1, -1, -1, 1) * inverse(arkit_world_from_camera)`.
 *
 * Left-multiplication flips camera axes (not world axes).
 */
export function arkitWorldFromCameraToOpenCv(arkitWorldFromCamera) {
    const check = inspectRigidMatrix4x4(arkitWorldFromCamera);
    if (!check.ok) {
        throw new Error(`Invalid rigid pose matrix (${check.code}): ${check.message}`);
    }
    // Rigid inverse: R_inv = R^T, t_inv = -R^T * t
    const r00 = arkitWorldFromCamera[0][0];
    const r01 = arkitWorldFromCamera[1][0];
    const r02 = arkitWorldFromCamera[2][0];
    const r10 = arkitWorldFromCamera[0][1];
    const r11 = arkitWorldFromCamera[1][1];
    const r12 = arkitWorldFromCamera[2][1];
    const r20 = arkitWorldFromCamera[0][2];
    const r21 = arkitWorldFromCamera[1][2];
    const r22 = arkitWorldFromCamera[2][2];

    const tx = arkitWorldFromCamera[0][3];
    const ty = arkitWorldFromCamera[1][3];
    const tz = arkitWorldFromCamera[2][3];

    const invTx = -(r00 * tx + r01 * ty + r02 * tz);
    const invTy = -(r10 * tx + r11 * ty + r12 * tz);
    const invTz = -(r20 * tx + r21 * ty + r22 * tz);

    // Left-multiply by diag(1, -1, -1, 1): negate rows 1 and 2
    return [
        [r00, r01, r02, invTx],
        [-r10, -r11, -r12, -invTy],
        [-r20, -r21, -r22, -invTz],
        [0, 0, 0, 1],
    ];
}

/**
 * Convert an OpenCV RDF point `[x, y, z]` (+X right, +Y down, +Z forward) into a
 * `+Y` up right-handed world point `[x, -y, -z]` (180-degree X-axis rotation).
 */
export function openCvPointToYUpWorld(point3) {
    if (!Array.isArray(point3) || point3.length !== 3 || point3.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error('openCvPointToYUpWorld expects a finite 3-element vector [x, y, z]');
    }
    return [point3[0], -point3[1], -point3[2]];
}

/**
 * Convert an OpenCV `camera_from_splat` 4x4 matrix into `camera_from_viewer` for a
 * `+Y` up viewer (`camera_from_viewer = camera_from_splat * diag(1, -1, -1, 1)`).
 */
export function openCvCameraFromWorldToYUpViewer(cameraFromSplat) {
    const check = inspectRigidMatrix4x4(cameraFromSplat);
    if (!check.ok) {
        throw new Error(`Invalid camera matrix (${check.code}): ${check.message}`);
    }
    return [
        [cameraFromSplat[0][0], -cameraFromSplat[0][1], -cameraFromSplat[0][2], cameraFromSplat[0][3]],
        [cameraFromSplat[1][0], -cameraFromSplat[1][1], -cameraFromSplat[1][2], cameraFromSplat[1][3]],
        [cameraFromSplat[2][0], -cameraFromSplat[2][1], -cameraFromSplat[2][2], cameraFromSplat[2][3]],
        [0, 0, 0, 1],
    ];
}

/**
 * Project a 3D world point through a row-major 4x4 OpenCV `camera_from_world` matrix and
 * pinhole camera intrinsics `{ fxPx, fyPx, cxPx, cyPx }` into pixel coordinates `[u, v]`.
 */
export function projectWorldPointToPixel(pointWorld, cameraFromWorld, intrinsics) {
    if (!Array.isArray(pointWorld) || pointWorld.length !== 3 || pointWorld.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error('pointWorld must be a finite [x, y, z] tuple');
    }
    if (!isValid4x4RowMajor(cameraFromWorld)) {
        throw new Error('cameraFromWorld must be a finite 4x4 row-major matrix');
    }
    const intr = intrinsics && typeof intrinsics === 'object' ? intrinsics : {};
    const fx = intr.fxPx !== undefined ? intr.fxPx : intr.fx_px;
    const fy = intr.fyPx !== undefined ? intr.fyPx : intr.fy_px;
    const cx = intr.cxPx !== undefined ? intr.cxPx : intr.cx_px;
    const cy = intr.cyPx !== undefined ? intr.cyPx : intr.cy_px;
    if (![fx, fy, cx, cy].every(isStrictFiniteNumber) || fx <= 0 || fy <= 0) {
        throw new Error('intrinsics must provide finite positive fxPx, fyPx and finite cxPx, cyPx');
    }

    const [wx, wy, wz] = pointWorld;
    const xc = cameraFromWorld[0][0] * wx + cameraFromWorld[0][1] * wy + cameraFromWorld[0][2] * wz + cameraFromWorld[0][3];
    const yc = cameraFromWorld[1][0] * wx + cameraFromWorld[1][1] * wy + cameraFromWorld[1][2] * wz + cameraFromWorld[1][3];
    const zc = cameraFromWorld[2][0] * wx + cameraFromWorld[2][1] * wy + cameraFromWorld[2][2] * wz + cameraFromWorld[2][3];
    const inFront = zc > 1e-9;

    return {
        inFront,
        cameraPoint: [xc, yc, zc],
        pixel: inFront ? [fx * (xc / zc) + cx, fy * (yc / zc) + cy] : null,
    };
}

function isValid3x3RotationMatrix(mat, tol = SPATIAL_CAPTURE_DEFAULTS.orthonormalTolerance) {
    if (!Array.isArray(mat) || mat.length !== 3) return false;
    for (let r = 0; r < 3; r++) {
        const row = mat[r];
        if (!Array.isArray(row) || row.length !== 3) return false;
        for (let c = 0; c < 3; c++) {
            if (!isStrictFiniteNumber(row[c])) return false;
        }
    }
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            const dot = mat[0][i] * mat[0][j] + mat[1][i] * mat[1][j] + mat[2][i] * mat[2][j];
            if (Math.abs(dot - (i === j ? 1 : 0)) > tol) return false;
        }
    }
    return Math.abs(det3x3(mat) - 1) <= tol;
}

function isValidVec3Finite(v) {
    return (
        Array.isArray(v) &&
        v.length === 3 &&
        isStrictFiniteNumber(v[0]) &&
        isStrictFiniteNumber(v[1]) &&
        isStrictFiniteNumber(v[2])
    );
}

function isValidNonZeroVec3(v) {
    return isValidVec3Finite(v) && Math.hypot(v[0], v[1], v[2]) > 1e-9;
}

/**
 * Validate a sequence of row-major 4x4 camera pose matrices for orthonormality, proper
 * determinant (`+1`), `[0, 0, 0, 1]` final row, and optional inter-frame velocity discontinuities.
 */
export function validateCameraTrajectory(matrices, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const orthonormalTolerance = Number.isFinite(opts.orthonormalTolerance) && opts.orthonormalTolerance > 0
        ? opts.orthonormalTolerance
        : SPATIAL_CAPTURE_DEFAULTS.orthonormalTolerance;
    const finalRowTolerance = Number.isFinite(opts.finalRowTolerance) && opts.finalRowTolerance > 0
        ? opts.finalRowTolerance
        : SPATIAL_CAPTURE_DEFAULTS.finalRowTolerance;
    const maxIssuesPerCode = Number.isInteger(opts.maxIssuesPerCode) && opts.maxIssuesPerCode > 0
        ? opts.maxIssuesPerCode
        : 5;
    const timestamps = Array.isArray(opts.timestampsSeconds) ? opts.timestampsSeconds : null;
    const maxLinearSpeedMps = Number.isFinite(opts.maxLinearSpeedMps) && opts.maxLinearSpeedMps > 0
        ? opts.maxLinearSpeedMps
        : SPATIAL_CAPTURE_DEFAULTS.maxLinearSpeedMps;
    const maxAngularSpeedDps = Number.isFinite(opts.maxAngularSpeedDps) && opts.maxAngularSpeedDps > 0
        ? opts.maxAngularSpeedDps
        : SPATIAL_CAPTURE_DEFAULTS.maxAngularSpeedDps;
    const poseConvention = opts.poseConvention === 'world_from_camera' ? 'world_from_camera' : 'camera_from_world';

    const issues = [];
    const codeCounts = new Map();
    const pushIssue = (code, message, frameIndex) => {
        const prev = codeCounts.get(code) || 0;
        if (prev >= maxIssuesPerCode) return;
        codeCounts.set(code, prev + 1);
        issues.push({ code, message, frameIndex });
    };

    if (!Array.isArray(matrices) || matrices.length === 0) {
        pushIssue('TRAJECTORY_EMPTY', 'Trajectory must be a non-empty array of 4x4 pose matrices', -1);
        return { ok: false, frameCount: 0, issues };
    }

    if (
        Number.isInteger(opts.expectedCount) &&
        opts.expectedCount >= 0 &&
        matrices.length !== opts.expectedCount
    ) {
        pushIssue(
            'TRAJECTORY_COUNT_MISMATCH',
            `Expected ${opts.expectedCount} trajectory matrices, received ${matrices.length}`,
            -1
        );
    }

    if (timestamps && timestamps.length !== matrices.length) {
        pushIssue(
            'TIMESTAMP_COUNT_MISMATCH',
            `Expected ${matrices.length} timestamps to match trajectory length, received ${timestamps.length}`,
            -1
        );
    }

    let prevMat = null;
    let prevTs = null;
    let prevCamPos = null;

    for (let i = 0; i < matrices.length; i++) {
        const mat = matrices[i];
        const check = inspectRigidMatrix4x4(mat, orthonormalTolerance, finalRowTolerance);
        if (!check.ok) {
            pushIssue(check.code, `Frame ${i}: ${check.message}`, i);
            prevMat = null;
            prevTs = null;
            prevCamPos = null;
            continue;
        }

        // Camera center in world coords: t for world_from_camera, -R^T * t for camera_from_world
        const camPos =
            poseConvention === 'world_from_camera'
                ? [mat[0][3], mat[1][3], mat[2][3]]
                : [
                      -(mat[0][0] * mat[0][3] + mat[1][0] * mat[1][3] + mat[2][0] * mat[2][3]),
                      -(mat[0][1] * mat[0][3] + mat[1][1] * mat[1][3] + mat[2][1] * mat[2][3]),
                      -(mat[0][2] * mat[0][3] + mat[1][2] * mat[1][3] + mat[2][2] * mat[2][3]),
                  ];

        if (timestamps && i < timestamps.length) {
            const ts = timestamps[i];
            if (!isStrictFiniteNumber(ts)) {
                pushIssue('TIMESTAMP_INVALID', `Frame ${i}: non-finite timestamp`, i);
                prevTs = null;
            } else if (prevTs !== null && prevMat !== null && prevCamPos !== null) {
                const dt = ts - prevTs;
                if (dt <= 0) {
                    pushIssue('TIMESTAMPS_NOT_INCREASING', `Frame ${i}: timestamp ${ts} <= previous ${prevTs}`, i);
                    // Keep prior high-water mark so an out-of-order frame does not poison frame i+1
                    continue;
                } else {
                    const dist = Math.hypot(
                        camPos[0] - prevCamPos[0],
                        camPos[1] - prevCamPos[1],
                        camPos[2] - prevCamPos[2]
                    );
                    const linSpeed = dist / dt;
                    const angDeg = rotationDeltaDegFromMat3(prevMat, mat);
                    const angSpeed = angDeg / dt;
                    if (linSpeed > maxLinearSpeedMps || angSpeed > maxAngularSpeedDps) {
                        pushIssue(
                            'POSE_DISCONTINUITY',
                            `Frame ${i}: pose discontinuity (${linSpeed.toFixed(2)} m/s, ${angSpeed.toFixed(1)} deg/s)`,
                            i
                        );
                    }
                    prevTs = ts;
                }
            } else {
                prevTs = ts;
            }
        }

        prevMat = mat;
        prevCamPos = camPos;
    }

    return {
        ok: issues.length === 0,
        frameCount: matrices.length,
        issues,
    };
}

/**
 * Predict pixel motion blur during handheld camera capture using:
 *   `blur_px = fx * |angular_speed_rad_s| * exposure_s + fx * (|lateral_speed_m_s| / scene_depth_m) * exposure_s`.
 */
export function estimateMotionBlurPixels(params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    const fxPx = p.fxPx !== undefined ? p.fxPx : p.fx_px;
    const angularSpeedRadS = p.angularSpeedRadS !== undefined ? p.angularSpeedRadS : (p.angular_speed_rad_s !== undefined ? p.angular_speed_rad_s : 0);
    const lateralSpeedMS = p.lateralSpeedMS !== undefined ? p.lateralSpeedMS : (p.lateral_speed_m_s !== undefined ? p.lateral_speed_m_s : 0);
    const exposureSeconds = p.exposureSeconds !== undefined ? p.exposureSeconds : (p.exposure_s !== undefined ? p.exposure_s : 0);
    const sceneDepthM = p.sceneDepthM !== undefined ? p.sceneDepthM : (p.scene_depth_m !== undefined ? p.scene_depth_m : SPATIAL_CAPTURE_DEFAULTS.nominalSceneDepthM);
    const coachThresholdPx = p.coachThresholdPx !== undefined ? p.coachThresholdPx : SPATIAL_CAPTURE_DEFAULTS.coachBlurPx;
    const dropThresholdPx = p.dropThresholdPx !== undefined ? p.dropThresholdPx : SPATIAL_CAPTURE_DEFAULTS.dropBlurPx;

    if (!isStrictFiniteNumber(fxPx) || fxPx <= 0) {
        throw new Error('fxPx must be a positive finite number');
    }
    if (!isStrictFiniteNumber(angularSpeedRadS) || !isStrictFiniteNumber(lateralSpeedMS) || !isStrictFiniteNumber(exposureSeconds) || exposureSeconds < 0) {
        throw new Error('angularSpeedRadS, lateralSpeedMS, and non-negative exposureSeconds must be finite');
    }
    if (!isStrictFiniteNumber(sceneDepthM) || sceneDepthM <= 0) {
        throw new Error('sceneDepthM must be a positive finite number');
    }
    if (!isStrictFiniteNumber(coachThresholdPx) || coachThresholdPx < 0 || !isStrictFiniteNumber(dropThresholdPx) || dropThresholdPx < 0) {
        throw new Error('coachThresholdPx and dropThresholdPx must be non-negative finite numbers');
    }

    const rotationalBlurPx = fxPx * Math.abs(angularSpeedRadS) * exposureSeconds;
    const translationalBlurPx = fxPx * (Math.abs(lateralSpeedMS) / sceneDepthM) * exposureSeconds;
    const blurPx = rotationalBlurPx + translationalBlurPx;

    return {
        blurPx,
        rotationalBlurPx,
        translationalBlurPx,
        shouldCoach: blurPx >= coachThresholdPx,
        shouldDrop: blurPx > dropThresholdPx,
    };
}

/**
 * Tracking settle gate preventing mixed-epoch trajectories caused by silent SLAM/ARKit
 * relocalization jumps. Holds sampling until tracking is continuously normal for
 * `settleSeconds` (default `0.5s`) with no frame gap `> maxFrameGapSeconds` and no pose
 * jump exceeding `maxLinearSpeedMps` (`5 m/s`) or `maxAngularSpeedDps` (`720 deg/s`).
 */
export function createTrackingSettleGate(policy = {}) {
    const cfg = policy && typeof policy === 'object' ? policy : {};
    const settleSeconds = Number.isFinite(cfg.settleSeconds) && cfg.settleSeconds >= 0
        ? cfg.settleSeconds
        : SPATIAL_CAPTURE_DEFAULTS.settleSeconds;
    const maxFrameGapSeconds = Number.isFinite(cfg.maxFrameGapSeconds) && cfg.maxFrameGapSeconds > 0
        ? cfg.maxFrameGapSeconds
        : SPATIAL_CAPTURE_DEFAULTS.maxFrameGapSeconds;
    const maxLinearSpeedMps = Number.isFinite(cfg.maxLinearSpeedMps) && cfg.maxLinearSpeedMps > 0
        ? cfg.maxLinearSpeedMps
        : SPATIAL_CAPTURE_DEFAULTS.maxLinearSpeedMps;
    const maxAngularSpeedDps = Number.isFinite(cfg.maxAngularSpeedDps) && cfg.maxAngularSpeedDps > 0
        ? cfg.maxAngularSpeedDps
        : SPATIAL_CAPTURE_DEFAULTS.maxAngularSpeedDps;

    let normalStartTs = null;
    let lastTs = null;
    let lastPos = null;
    let lastRot = null;
    let discontinuityCount = 0;

    const resetWindow = () => {
        normalStartTs = null;
        lastTs = null;
        lastPos = null;
        lastRot = null;
    };

    const reset = () => {
        resetWindow();
        discontinuityCount = 0;
    };

    const observe = (frame = {}) => {
        const ts = frame.timestampS !== undefined ? frame.timestampS : frame.timestamp;
        const trackingNormal = frame.trackingNormal === true;
        const hasPos = frame.position !== undefined && frame.position !== null;
        const hasRot = frame.rotationMatrix !== undefined && frame.rotationMatrix !== null;

        if (!isStrictFiniteNumber(ts) || !trackingNormal) {
            resetWindow();
            return {
                settled: false,
                reason: !isStrictFiniteNumber(ts) ? 'invalid_timestamp' : 'tracking_not_normal',
                continuousNormalSeconds: 0,
                linearSpeedMps: 0,
                angularSpeedDps: 0,
            };
        }

        if ((hasPos && !isValidVec3Finite(frame.position)) || (hasRot && !isValid3x3RotationMatrix(frame.rotationMatrix))) {
            resetWindow();
            return {
                settled: false,
                reason: 'invalid_pose',
                continuousNormalSeconds: 0,
                linearSpeedMps: 0,
                angularSpeedDps: 0,
            };
        }

        const pos = hasPos ? [frame.position[0], frame.position[1], frame.position[2]] : null;
        const rot = hasRot
            ? [
                  [frame.rotationMatrix[0][0], frame.rotationMatrix[0][1], frame.rotationMatrix[0][2]],
                  [frame.rotationMatrix[1][0], frame.rotationMatrix[1][1], frame.rotationMatrix[1][2]],
                  [frame.rotationMatrix[2][0], frame.rotationMatrix[2][1], frame.rotationMatrix[2][2]],
              ]
            : null;

        let linearSpeedMps = 0;
        let angularSpeedDps = 0;

        if (lastTs !== null) {
            const dt = ts - lastTs;
            if (dt <= 0) {
                // Drop late/out-of-order frame without regressing the high-water timestamp
                return {
                    settled: false,
                    reason: 'non_monotonic_timestamp',
                    continuousNormalSeconds: 0,
                    linearSpeedMps: 0,
                    angularSpeedDps: 0,
                };
            }
            if (dt > maxFrameGapSeconds) {
                normalStartTs = ts;
                lastTs = ts;
                lastPos = pos;
                lastRot = rot;
                return {
                    settled: false,
                    reason: 'frame_gap_reset',
                    continuousNormalSeconds: 0,
                    linearSpeedMps: 0,
                    angularSpeedDps: 0,
                };
            }

            if (pos && lastPos) {
                const dist = Math.hypot(pos[0] - lastPos[0], pos[1] - lastPos[1], pos[2] - lastPos[2]);
                linearSpeedMps = dist / dt;
            }
            if (rot && lastRot) {
                angularSpeedDps = rotationDeltaDegFromMat3(lastRot, rot) / dt;
            }

            if (linearSpeedMps > maxLinearSpeedMps || angularSpeedDps > maxAngularSpeedDps) {
                discontinuityCount += 1;
                normalStartTs = ts;
                lastTs = ts;
                lastPos = pos;
                lastRot = rot;
                return {
                    settled: false,
                    reason: 'pose_discontinuity_reset',
                    continuousNormalSeconds: 0,
                    linearSpeedMps,
                    angularSpeedDps,
                };
            }
        } else {
            normalStartTs = ts;
        }

        lastTs = ts;
        lastPos = pos;
        lastRot = rot;
        const continuousNormalSeconds = normalStartTs === null ? 0 : Math.max(0, ts - normalStartTs);
        const settled = continuousNormalSeconds + 1e-9 >= settleSeconds;

        return {
            settled,
            reason: settled ? 'settled' : 'settling',
            continuousNormalSeconds,
            linearSpeedMps,
            angularSpeedDps,
        };
    };

    const snapshot = () => ({
        normalStartTs,
        lastTs,
        discontinuityCount,
        settleSeconds,
        maxFrameGapSeconds,
        maxLinearSpeedMps,
        maxAngularSpeedDps,
    });

    return { observe, reset, snapshot };
}

/**
 * Pure pose-graph keyframe sampler emitting 0 frames while stationary and gating
 * sampling on minimum interval (`0.12s`), translation (`7 cm`), rotation (`10 deg`,
 * including full 3D roll when `rotationMatrix` is supplied), and slow-sweep heartbeat
 * (`0.35s` with `1 cm` / `1.5 deg`) up to `maxFrames`.
 */
export function createContinuousScanSampler(policy = {}) {
    const cfg = policy && typeof policy === 'object' ? policy : {};
    const minSampleIntervalSeconds = Number.isFinite(cfg.minSampleIntervalSeconds) && cfg.minSampleIntervalSeconds >= 0
        ? cfg.minSampleIntervalSeconds
        : SPATIAL_CAPTURE_DEFAULTS.minSampleIntervalSeconds;
    const minTranslationDeltaM = Number.isFinite(cfg.minTranslationDeltaM) && cfg.minTranslationDeltaM >= 0
        ? cfg.minTranslationDeltaM
        : SPATIAL_CAPTURE_DEFAULTS.minTranslationDeltaM;
    const minRotationDeltaDeg = Number.isFinite(cfg.minRotationDeltaDeg) && cfg.minRotationDeltaDeg >= 0
        ? cfg.minRotationDeltaDeg
        : SPATIAL_CAPTURE_DEFAULTS.minRotationDeltaDeg;
    const heartbeatIntervalSeconds = Number.isFinite(cfg.heartbeatIntervalSeconds) && cfg.heartbeatIntervalSeconds >= 0
        ? cfg.heartbeatIntervalSeconds
        : SPATIAL_CAPTURE_DEFAULTS.heartbeatIntervalSeconds;
    const heartbeatMinTranslationDeltaM = Number.isFinite(cfg.heartbeatMinTranslationDeltaM) && cfg.heartbeatMinTranslationDeltaM >= 0
        ? cfg.heartbeatMinTranslationDeltaM
        : SPATIAL_CAPTURE_DEFAULTS.heartbeatMinTranslationDeltaM;
    const heartbeatMinRotationDeltaDeg = Number.isFinite(cfg.heartbeatMinRotationDeltaDeg) && cfg.heartbeatMinRotationDeltaDeg >= 0
        ? cfg.heartbeatMinRotationDeltaDeg
        : SPATIAL_CAPTURE_DEFAULTS.heartbeatMinRotationDeltaDeg;
    const maxFrames = Number.isInteger(cfg.maxFrames) && cfg.maxFrames > 0
        ? cfg.maxFrames
        : SPATIAL_CAPTURE_DEFAULTS.maxFrames;

    let priorFrameCount = 0;
    let frameCount = 0;
    let startTimestamp = null;
    let lastSampleTs = null;
    let lastSamplePos = null;
    let lastSampleFwd = null;
    let lastSampleRot = null;
    let pathLengthM = 0;

    const reset = (priorCount = 0) => {
        priorFrameCount = Number.isInteger(priorCount) && priorCount >= 0 ? priorCount : 0;
        frameCount = 0;
        startTimestamp = null;
        lastSampleTs = null;
        lastSamplePos = null;
        lastSampleFwd = null;
        lastSampleRot = null;
        pathLengthM = 0;
    };

    const evaluate = (candidate = {}) => {
        const ts = candidate.timestampS !== undefined ? candidate.timestampS : candidate.timestamp;
        const trackingNormal =
            candidate.trackingNormal === undefined ? true : candidate.trackingNormal === true;
        const hasFwd = candidate.forwardVector !== undefined && candidate.forwardVector !== null;
        const hasRot = candidate.rotationMatrix !== undefined && candidate.rotationMatrix !== null;

        const totalFrames = priorFrameCount + frameCount;
        const atLimit = totalFrames >= maxFrames;
        const approachingLimit = !atLimit && totalFrames * 5 >= maxFrames * 4;

        if (
            !trackingNormal ||
            !isStrictFiniteNumber(ts) ||
            !isValidVec3Finite(candidate.position) ||
            (hasFwd && !isValidNonZeroVec3(candidate.forwardVector)) ||
            (hasRot && !isValid3x3RotationMatrix(candidate.rotationMatrix))
        ) {
            return {
                accept: false,
                reason: !trackingNormal ? 'tracking_not_normal' : 'invalid_pose',
                poseDeltaM: 0,
                poseDeltaDeg: 0,
                frameCount,
                totalFrames,
                atLimit,
                approachingLimit,
            };
        }

        const pos = [candidate.position[0], candidate.position[1], candidate.position[2]];
        const fwd = hasFwd
            ? [candidate.forwardVector[0], candidate.forwardVector[1], candidate.forwardVector[2]]
            : [0, 0, 1];
        const rot = hasRot
            ? [
                  [candidate.rotationMatrix[0][0], candidate.rotationMatrix[0][1], candidate.rotationMatrix[0][2]],
                  [candidate.rotationMatrix[1][0], candidate.rotationMatrix[1][1], candidate.rotationMatrix[1][2]],
                  [candidate.rotationMatrix[2][0], candidate.rotationMatrix[2][1], candidate.rotationMatrix[2][2]],
              ]
            : null;

        if (atLimit) {
            return {
                accept: false,
                reason: 'frame_limit_reached',
                poseDeltaM: 0,
                poseDeltaDeg: 0,
                frameCount,
                totalFrames,
                atLimit: true,
                approachingLimit: false,
            };
        }

        if (lastSampleTs === null || lastSamplePos === null || lastSampleFwd === null) {
            startTimestamp = ts;
            lastSampleTs = ts;
            lastSamplePos = pos;
            lastSampleFwd = fwd;
            lastSampleRot = rot;
            frameCount += 1;
            const nextTotal = priorFrameCount + frameCount;
            return {
                accept: true,
                reason: 'initial_frame',
                poseDeltaM: 0,
                poseDeltaDeg: 0,
                frameCount,
                totalFrames: nextTotal,
                atLimit: nextTotal >= maxFrames,
                approachingLimit: nextTotal < maxFrames && nextTotal * 5 >= maxFrames * 4,
            };
        }

        const dt = ts - lastSampleTs;
        if (dt <= 0) {
            return {
                accept: false,
                reason: 'non_monotonic_timestamp',
                poseDeltaM: 0,
                poseDeltaDeg: 0,
                frameCount,
                totalFrames,
                atLimit,
                approachingLimit,
            };
        }

        const poseDeltaM = Math.hypot(
            pos[0] - lastSamplePos[0],
            pos[1] - lastSamplePos[1],
            pos[2] - lastSamplePos[2]
        );
        const poseDeltaDeg =
            rot && lastSampleRot
                ? rotationDeltaDegFromMat3(lastSampleRot, rot)
                : vectorAngleDeg(lastSampleFwd, fwd);

        if (dt + 1e-9 < minSampleIntervalSeconds) {
            return {
                accept: false,
                reason: 'min_interval',
                poseDeltaM,
                poseDeltaDeg,
                frameCount,
                totalFrames,
                atLimit,
                approachingLimit,
            };
        }

        let acceptReason = null;
        if (poseDeltaM >= minTranslationDeltaM) {
            acceptReason = 'translation_delta';
        } else if (poseDeltaDeg >= minRotationDeltaDeg) {
            acceptReason = 'rotation_delta';
        } else if (
            dt + 1e-9 >= heartbeatIntervalSeconds &&
            (poseDeltaM >= heartbeatMinTranslationDeltaM || poseDeltaDeg >= heartbeatMinRotationDeltaDeg)
        ) {
            acceptReason = 'heartbeat';
        }

        if (!acceptReason) {
            return {
                accept: false,
                reason: 'stationary',
                poseDeltaM,
                poseDeltaDeg,
                frameCount,
                totalFrames,
                atLimit,
                approachingLimit,
            };
        }

        pathLengthM += poseDeltaM;
        lastSampleTs = ts;
        lastSamplePos = pos;
        lastSampleFwd = fwd;
        lastSampleRot = rot;
        frameCount += 1;
        const nextTotal = priorFrameCount + frameCount;

        return {
            accept: true,
            reason: acceptReason,
            poseDeltaM,
            poseDeltaDeg,
            frameCount,
            totalFrames: nextTotal,
            atLimit: nextTotal >= maxFrames,
            approachingLimit: nextTotal < maxFrames && nextTotal * 5 >= maxFrames * 4,
        };
    };

    const getStats = () => ({
        frameCount,
        priorFrameCount,
        totalFrames: priorFrameCount + frameCount,
        maxFrames,
        pathLengthM: Number(pathLengthM.toFixed(4)),
        durationSeconds:
            startTimestamp !== null && lastSampleTs !== null ? Math.max(0, lastSampleTs - startTimestamp) : 0,
    });

    return { evaluate, reset, getStats };
}

/**
 * Tri-state pre-flight input suitability gate (`skip` | `advisory` | `strict`) with
 * deterministic machine-actionable `fixOptions[]` for multimodal/3D reconstruction pipelines.
 */
export function evaluateInputSuitabilityGate(signals = {}, policy = {}) {
    const sig = signals && typeof signals === 'object' ? signals : {};
    const pol = policy && typeof policy === 'object' ? policy : {};
    const skip = pol.skip !== undefined ? Boolean(pol.skip) : true;
    const errorOnFail = Boolean(pol.errorOnFail ?? pol.error_on_fail ?? false);
    const inputKind = String(sig.inputKind ?? sig.input_kind ?? 'image').toLowerCase();

    if (skip || inputKind === 'panorama' || inputKind === 'text') {
        return {
            ok: true,
            statusCode: 200,
            code: null,
            skipped: true,
            mode: 'skip',
            passed: true,
            issues: [],
            warnings: [],
            fixOptions: [],
        };
    }

    const issues = [];
    const pushIssue = (code, severity, message) => {
        const normCode = INPUT_SUITABILITY_ISSUE_CODES.includes(code) ? code : 'other';
        issues.push({ code: normCode, severity, message });
    };

    if (sig.extremeViewpoint === true || sig.extreme_viewpoint === true) {
        pushIssue(
            'extreme_viewpoint',
            'error',
            'Camera viewpoint is heavily tilted, extreme pitch, fisheye, or an unmarked 360 panorama.'
        );
    }
    if (sig.hasWatermarkOrLabel === true || sig.has_watermark_or_label === true) {
        pushIssue(
            'watermark_or_label',
            'error',
            'Watermark, logo, timestamp, or text overlay detected in input image.'
        );
    }
    if (sig.isTightSpace === true || sig.is_tight_space === true) {
        pushIssue(
            'tight_space',
            'warning',
            'Close-up framing lacks sufficient surrounding floor and wall context.'
        );
    }
    const rawMaxBlur = pol.maxBlurPx !== undefined ? pol.maxBlurPx : pol.max_blur_px;
    const maxBlurPx = isStrictFiniteNumber(rawMaxBlur) && rawMaxBlur >= 0
        ? rawMaxBlur
        : SPATIAL_CAPTURE_DEFAULTS.dropBlurPx;
    const blurPx = sig.blurPx ?? sig.blur_px;
    if (
        sig.lowQuality === true ||
        sig.low_quality === true ||
        (typeof blurPx === 'number' && Number.isFinite(blurPx) && blurPx > maxBlurPx)
    ) {
        pushIssue(
            'low_quality',
            'error',
            'Image exhibits heavy motion blur, noise, compression artifacts, or severe exposure loss.'
        );
    }
    if (sig.isNonScene === true || sig.is_non_scene === true) {
        pushIssue(
            'non_scene',
            'error',
            'Input appears to be an isolated cutout, document, chart, or 2D screenshot rather than a 3D space.'
        );
    }
    if (sig.peoplePresent === true || sig.people_present === true) {
        pushIssue(
            'people_present',
            'warning',
            'Visible people detected in frame; static 3D reconstruction works best on unoccupied spaces.'
        );
    }
    const extraIssues = sig.extraIssues ?? sig.extra_issues;
    if (Array.isArray(extraIssues)) {
        for (const extra of extraIssues) {
            if (!extra || typeof extra !== 'object') continue;
            pushIssue(
                String(extra.code || 'other'),
                extra.severity === 'warning' ? 'warning' : 'error',
                String(extra.message || 'Input suitability issue detected.')
            );
        }
    }

    const seenFixIds = new Set();
    const fixOptions = [];
    for (const issue of issues) {
        const fix = SUITABILITY_FIX_OPTION_CATALOG[issue.code] || SUITABILITY_FIX_OPTION_CATALOG.other;
        if (!seenFixIds.has(fix.id)) {
            seenFixIds.add(fix.id);
            fixOptions.push({ ...fix });
        }
    }

    const hasBlocking = issues.some((i) => i.severity === 'error');
    const passed = issues.length === 0;

    if (errorOnFail && hasBlocking) {
        return {
            ok: false,
            statusCode: 422,
            code: 'VALIDATION_FAILED',
            skipped: false,
            mode: 'strict',
            passed: false,
            issues,
            warnings: [],
            fixOptions,
        };
    }

    return {
        ok: true,
        statusCode: 200,
        code: null,
        skipped: false,
        mode: errorOnFail ? 'strict' : 'advisory',
        passed,
        issues,
        warnings: issues.map((i) => ({ ...i })),
        fixOptions,
    };
}
