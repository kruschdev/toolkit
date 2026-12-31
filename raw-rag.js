/**
 * @module @krusch/toolkit/raw-rag
 * Source-Preserving Episodic Retrieval & Append-Only Memory Primitives (arXiv:2610.30755).
 *
 * Implements the empirical invariants from "Is Complex Agentic Memory Always Needed?
 * Naive RAG Is Stronger Than We Thought" (Bao et al., 2026):
 * - Zero-LLM ingestion (`llmIngestionCalls === 0`): preserves verbatim dialogue, dates,
 *   identifiers, and multi-hop state transitions without lossy summarization or atomic extraction.
 * - Source-preserving 256-token sliding windows with 32-token overlap (`stride = 224`) and
 *   exact back-pointers to source conversation turns.
 * - Two-stage retrieval: wide dense recall (`Top-128`) + cross-encoder / System-1 YES-NO
 *   logprob reranking (`Top-15`).
 * - Graceful 5,000-token context budget degradation: disables turn expansion first before
 *   dropping or prefix-clipping any of the selected top-k evidence windows.
 * - Append-only write normalization (`ADD` / `NONE`): converts destructive `UPDATE` into
 *   non-destructive `ADD` with `supersedesId` lineage and blocks non-compliance `DELETE`.
 * - Coverage / Utilization (`C_hat`, `U_hat`) and Conditional Path Retention (`P(path|result)`)
 *   diagnostic evaluators, plus Appendix E (`Table 34`) RAG baseline auditing.
 */

import crypto from 'node:crypto';
import {
    DEFAULT_EMBED_MODEL,
    DEFAULT_EMBED_DIMS,
    embed,
    embedBatch,
    cosineSimilarity,
    calibrateQuerySimilarity,
    generateDeterministicVector
} from './embeddings.js';
import { calibrateChoiceLogprobs } from './decide.js';

export const RAW_RAG_DEFAULTS = Object.freeze({
    windowTokens: 256,
    overlapTokens: 32,
    strideTokens: 224,
    denseCandidateK: 128,
    finalRerankK: 15,
    maxEvidenceTokens: 5000,
    turnExpansion: true,
    deduplicateTurns: false,
    chronologicalOrder: true,
    llmIngestionCalls: 0
});

export const RAG_BASELINE_CONSTRAINTS = Object.freeze({
    minChunkTokens: 64,
    recommendedChunkRange: Object.freeze([128, 1024]),
    maxRecommendedChunkTokens: 1024,
    minRecommendedTopK: 5,
    optimalTopKRange: Object.freeze([10, 30]),
    maxDistractorSafeTopK: 60,
    recommendedDenseCandidateK: 128,
    requiresCrossEncoderRerank: true,
    allowDestructiveOverwrite: false
});

export const QWEN_RERANKER_TEMPLATE = Object.freeze({
    system: 'Judge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".',
    instruction: 'Given a question and a passage, determine if the passage contains information relevant to answering the question.'
});

const STOPWORDS = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'had',
    'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how',
    'was', 'were', 'are', 'been', 'being', 'into', 'onto', 'upon', 'about',
    'does', 'did', 'doing', 'would', 'could', 'should', 'will', 'shall', 'may',
    'might', 'must', 'can', 'their', 'there', 'they', 'them', 'then', 'than',
    'your', 'yours', 'our', 'ours', 'his', 'her', 'hers', 'its'
]);

export const LEGAL_BOILERPLATE_STOPWORDS = Object.freeze(new Set([
    'agreement', 'agreements', 'party', 'parties', 'company', 'contract', 'contracts',
    'section', 'sections', 'article', 'articles', 'clause', 'clauses', 'pursuant',
    'hereof', 'thereof', 'herein', 'therein', 'hereunder', 'including', 'applicable',
    'provision', 'provisions', 'terms'
]));

/**
 * Tokenize text while preserving exact character `[start, end)` offsets so 256-token
 * windows with 32-token overlap slice cleanly on token boundaries without splitting words.
 *
 * @param {string} text
 * @returns {Array<{ token: string, start: number, end: number }>}
 */
export function tokenizeWithOffsets(text) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const tokens = [];
    const pattern = /[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/gu;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        tokens.push({
            token: match[0],
            start: match.index,
            end: match.index + match[0].length
        });
    }
    return tokens;
}

/**
 * Deterministic token count matching `tokenizeWithOffsets`.
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokenCount(text) {
    return tokenizeWithOffsets(text).length;
}

function toFiniteNumberOrNull(val) {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
}

/**
 * Serialize a single dialogue turn preserving date (`"unknown"` when absent), speaker,
 * verbatim content, and optional inline image captions without LLM transformation.
 *
 * @param {object|string} turn
 * @param {number} [index=0]
 * @returns {{
 *   turnIndex: number,
 *   turnId: string,
 *   date: string,
 *   speaker: string,
 *   content: string,
 *   imageCaptions: string[],
 *   phase: number | null,
 *   timestamp: number | null,
 *   serialized: string
 * }}
 */
export function serializeConversationTurn(turn, index = 0) {
    if (typeof turn === 'string') {
        const content = turn.trim();
        const serialized = `[Date: unknown] Turn ${index + 1}: ${content}`;
        return {
            turnIndex: index,
            turnId: `turn_${index}`,
            date: 'unknown',
            speaker: `Turn ${index + 1}`,
            content,
            imageCaptions: [],
            phase: null,
            timestamp: null,
            serialized
        };
    }

    const safeTurn = turn && typeof turn === 'object' ? turn : {};
    const turnId = String(safeTurn.turnId ?? safeTurn.id ?? `turn_${index}`);
    const rawDate = safeTurn.date ?? safeTurn.sessionDate ?? safeTurn.createdAt ?? null;
    const date = rawDate !== null && rawDate !== undefined && String(rawDate).trim().length > 0
        ? String(rawDate).trim()
        : 'unknown';
    const speaker = String(safeTurn.speaker ?? safeTurn.role ?? `Speaker_${index + 1}`).trim() || `Speaker_${index + 1}`;
    const content = String(safeTurn.content ?? safeTurn.text ?? '').trim();

    const rawCaptions = Array.isArray(safeTurn.imageCaptions)
        ? safeTurn.imageCaptions
        : (typeof safeTurn.imageCaption === 'string' && safeTurn.imageCaption.trim() ? [safeTurn.imageCaption] : []);
    const imageCaptions = rawCaptions.map((c) => String(c).trim()).filter(Boolean);

    const phase = toFiniteNumberOrNull(safeTurn.phase);
    let timestamp = toFiniteNumberOrNull(safeTurn.timestamp);
    if (timestamp === null && date !== 'unknown') {
        const parsed = Date.parse(date);
        if (Number.isFinite(parsed)) timestamp = parsed;
    }

    const captionSuffix = imageCaptions.length > 0
        ? `\n${imageCaptions.map((cap) => `[Image Caption]: ${cap}`).join('\n')}`
        : '';
    const serialized = `[Date: ${date}] ${speaker}: ${content}${captionSuffix}`;

    return {
        turnIndex: index,
        turnId,
        date,
        speaker,
        content,
        imageCaptions,
        phase,
        timestamp,
        serialized
    };
}

/**
 * Partition a conversation history `H = (m_1, ..., m_T)` into overlapping 256-token
 * windows (`overlap = 32`, `stride = 224`) while retaining exact source turn indices
 * for display-time turn expansion and causal phase filtering.
 *
 * @param {Array<object|string>} turns
 * @param {object} [options={}]
 * @param {number} [options.windowTokens=256]
 * @param {number} [options.overlapTokens=32]
 * @param {string} [options.idPrefix='win']
 * @returns {{
 *   serializedTurns: ReturnType<typeof serializeConversationTurn>[],
 *   windows: Array<{
 *     windowId: string,
 *     windowIndex: number,
 *     text: string,
 *     contentHash: string,
 *     startToken: number,
 *     endToken: number,
 *     tokenCount: number,
 *     turnIndices: number[],
 *     turnIds: string[],
 *     minPhase: number | null,
 *     maxPhase: number | null,
 *     minTimestamp: number | null,
 *     maxTimestamp: number | null
 *   }>,
 *   totalTokens: number
 * }}
 */
export function chunkConversationWindows(turns = [], options = {}) {
    if (!Array.isArray(turns) || turns.length === 0) {
        return { serializedTurns: [], windows: [], totalTokens: 0 };
    }

    const windowTokens = Math.max(
        16,
        Number.isInteger(options.windowTokens) && options.windowTokens > 0
            ? options.windowTokens
            : RAW_RAG_DEFAULTS.windowTokens
    );
    const rawOverlap = Number.isInteger(options.overlapTokens) && options.overlapTokens >= 0
        ? options.overlapTokens
        : RAW_RAG_DEFAULTS.overlapTokens;
    const overlapTokens = Math.min(rawOverlap, Math.floor(windowTokens / 2));
    const stride = Math.max(1, windowTokens - overlapTokens);
    const idPrefix = String(options.idPrefix || 'win');
    const isolatePhases = Boolean(options.isolatePhases);

    const serializedTurns = turns.map((turn, idx) => serializeConversationTurn(turn, idx));

    const segments = [];
    if (!isolatePhases) {
        segments.push(serializedTurns);
    } else {
        let currentSegment = [];
        for (const sTurn of serializedTurns) {
            if (
                currentSegment.length > 0 &&
                sTurn.phase !== currentSegment[currentSegment.length - 1].phase &&
                (sTurn.phase !== null || currentSegment[currentSegment.length - 1].phase !== null)
            ) {
                segments.push(currentSegment);
                currentSegment = [sTurn];
            } else {
                currentSegment.push(sTurn);
            }
        }
        if (currentSegment.length > 0) segments.push(currentSegment);
    }

    const windows = [];
    let windowIndex = 0;
    let globalTokenOffset = 0;

    for (const segTurns of segments) {
        const pieces = [];
        const turnCharSpans = [];
        let cursor = 0;

        for (let i = 0; i < segTurns.length; i++) {
            if (i > 0) {
                pieces.push('\n');
                cursor += 1;
            }
            const segmentText = segTurns[i].serialized;
            const startChar = cursor;
            const endChar = cursor + segmentText.length;
            pieces.push(segmentText);
            turnCharSpans.push({ turnIndex: segTurns[i].turnIndex, startChar, endChar });
            cursor = endChar;
        }

        const segStream = pieces.join('');
        const segTokens = tokenizeWithOffsets(segStream);
        if (segTokens.length === 0) continue;

        for (let startTok = 0; startTok < segTokens.length; startTok += stride) {
            const endTok = Math.min(startTok + windowTokens, segTokens.length);
            const startChar = segTokens[startTok].start;
            const endChar = segTokens[endTok - 1].end;
            const text = segStream.slice(startChar, endChar);
            const contentHash = crypto.createHash('sha256').update(text).digest('hex');

            const turnIndices = [];
            for (const span of turnCharSpans) {
                if (span.endChar > startChar && span.startChar < endChar) {
                    turnIndices.push(span.turnIndex);
                }
            }

            const turnIds = turnIndices.map((idx) => serializedTurns[idx].turnId);
            const phases = turnIndices
                .map((idx) => serializedTurns[idx].phase)
                .filter((p) => p !== null);
            const timestamps = turnIndices
                .map((idx) => serializedTurns[idx].timestamp)
                .filter((ts) => ts !== null);

            windows.push({
                windowId: `${idPrefix}_${windowIndex}`,
                windowIndex,
                text,
                contentHash,
                startToken: globalTokenOffset + startTok,
                endToken: globalTokenOffset + endTok,
                tokenCount: endTok - startTok,
                turnIndices,
                turnIds,
                minPhase: phases.length > 0 ? Math.min(...phases) : null,
                maxPhase: phases.length > 0 ? Math.max(...phases) : null,
                minTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : null,
                maxTimestamp: timestamps.length > 0 ? Math.max(...timestamps) : null
            });

            windowIndex += 1;
            if (endTok >= segTokens.length) break;
        }

        globalTokenOffset += segTokens.length;
    }

    return {
        serializedTurns,
        windows,
        totalTokens: globalTokenOffset
    };
}

/**
 * Audit a RAG or agentic memory retrieval configuration against Appendix E (`Table 34`)
 * and Section 5.4 (`Table 5`) baseline failure modes.
 *
 * @param {object} [config={}]
 * @returns {{
 *   valid: boolean,
 *   status: 'STRONG_RAW_RAG' | 'SUBOPTIMAL' | 'WEAKENED_BASELINE',
 *   findings: Array<{ code: string, severity: 'error' | 'warning', message: string }>,
 *   recommendedConfig: typeof RAW_RAG_DEFAULTS
 * }}
 */
export function auditRagBaselineConfig(config = {}) {
    const chunkTokens = Number(config.chunkTokens ?? config.windowTokens ?? RAW_RAG_DEFAULTS.windowTokens);
    const finalTopK = Number(config.finalTopK ?? config.topK ?? config.finalRerankK ?? RAW_RAG_DEFAULTS.finalRerankK);
    const denseCandidateK = Number(config.denseCandidateK ?? RAW_RAG_DEFAULTS.denseCandidateK);
    const rerankerEnabled = config.rerankerEnabled !== undefined
        ? Boolean(config.rerankerEnabled)
        : Boolean(config.reranker ?? true);
    const allowDestructiveOverwrite = Boolean(config.allowDestructiveOverwrite || config.allowDelete);
    const llmIngestionTransform = Boolean(config.llmIngestionTransform);

    const findings = [];

    if (chunkTokens > RAG_BASELINE_CONSTRAINTS.maxRecommendedChunkTokens) {
        findings.push({
            code: 'CHUNK_TOO_LARGE',
            severity: 'error',
            message: `chunkTokens=${chunkTokens} exceeds 1024 tokens (Appendix E Table 34 anti-pattern: dilutes dense embeddings and wastes reader budget).`
        });
    } else if (chunkTokens < RAG_BASELINE_CONSTRAINTS.minChunkTokens) {
        findings.push({
            code: 'CHUNK_TOO_SMALL',
            severity: 'warning',
            message: `chunkTokens=${chunkTokens} is below 64 tokens and risks severing local conversational coreference.`
        });
    }

    if (finalTopK < RAG_BASELINE_CONSTRAINTS.minRecommendedTopK) {
        findings.push({
            code: 'TOP_K_TOO_LOW',
            severity: 'error',
            message: `finalTopK=${finalTopK} is < 5 (starves multi-session coverage; k=1 loses -11.73 pp on MemoryAgentBench).`
        });
    } else if (finalTopK > RAG_BASELINE_CONSTRAINTS.maxDistractorSafeTopK) {
        findings.push({
            code: 'TOP_K_DISTRACTOR_OVERFLOW',
            severity: 'error',
            message: `finalTopK=${finalTopK} exceeds 60 (floods reader context with distractors; k=120 loses -14.57 pp on MemoryAgentBench).`
        });
    } else if (
        finalTopK < RAG_BASELINE_CONSTRAINTS.optimalTopKRange[0] ||
        finalTopK > RAG_BASELINE_CONSTRAINTS.optimalTopKRange[1]
    ) {
        findings.push({
            code: 'TOP_K_SUBOPTIMAL_BAND',
            severity: 'warning',
            message: `finalTopK=${finalTopK} is outside the peak [10, 30] operating band (default Top-15).`
        });
    }

    if (!rerankerEnabled) {
        findings.push({
            code: 'MISSING_RERANKER',
            severity: 'error',
            message: 'Cross-encoder reranking is disabled (-3.92 pp degradation, p_Holm=0.0012 on MemoryAgentBench).'
        });
    } else if (denseCandidateK < Math.max(finalTopK * 2, 30)) {
        findings.push({
            code: 'DENSE_POOL_TOO_NARROW',
            severity: 'warning',
            message: `denseCandidateK=${denseCandidateK} narrows pre-rerank recall; Top-128 dense pool is recommended.`
        });
    }

    if (allowDestructiveOverwrite) {
        findings.push({
            code: 'DESTRUCTIVE_MUTATION_ENABLED',
            severity: 'error',
            message: 'In-place UPDATE/DELETE mutations enabled (<2% effective write rate; switching to append-only ADD/NONE gains +2.06 pp).'
        });
    }

    if (llmIngestionTransform) {
        findings.push({
            code: 'LLM_INGESTION_BOTTLENECK',
            severity: 'warning',
            message: 'LLM ingestion extraction enabled on episodic dialogue (risks -5.78 to -19.62 pp accuracy loss and 21M-109M ingestion tokens).'
        });
    }

    const errorCount = findings.filter((f) => f.severity === 'error').length;
    const warningCount = findings.filter((f) => f.severity === 'warning').length;

    return {
        valid: errorCount === 0,
        status: errorCount > 0 ? 'WEAKENED_BASELINE' : (warningCount > 0 ? 'SUBOPTIMAL' : 'STRONG_RAW_RAG'),
        findings,
        recommendedConfig: RAW_RAG_DEFAULTS
    };
}

function normalizeComparableText(text) {
    return String(text || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

/**
 * Enforce the `ADD` / `NONE` append-only memory write contract (Section 1, Figure 2, Table 1).
 * Converts destructive `UPDATE` proposals into non-destructive `ADD` records carrying
 * `supersedesId` provenance, suppresses duplicate/no-op writes, and blocks non-compliance `DELETE`.
 *
 * @param {object} [proposal={}]
 * @param {Array<{ id?: string, text?: string, content?: string, deleted?: boolean }>} [existingRecords=[]]
 * @param {object} [options={}]
 * @param {boolean} [options.explicitComplianceErase=false]
 * @returns {{
 *   action: 'ADD' | 'NONE' | 'COMPLIANCE_TOMBSTONE',
 *   originalAction: string,
 *   effectiveWrite: boolean,
 *   supersedesId: string | null,
 *   targetId: string | null,
 *   text: string,
 *   reason: string
 * }}
 */
export function normalizeAppendOnlyWriteOp(proposal = {}, existingRecords = [], options = {}) {
    const rawAction = String(proposal.action || 'NONE').trim().toUpperCase();
    const text = String(proposal.text ?? proposal.content ?? '').trim();
    const targetId = proposal.targetId !== undefined && proposal.targetId !== null
        ? String(proposal.targetId)
        : (proposal.id !== undefined && proposal.id !== null && rawAction !== 'ADD' ? String(proposal.id) : null);
    const ALLOWED_ACTIONS = new Set(['ADD', 'UPDATE', 'DELETE', 'NONE']);
    if (!ALLOWED_ACTIONS.has(rawAction)) {
        return {
            action: 'NONE',
            originalAction: rawAction,
            effectiveWrite: false,
            supersedesId: null,
            targetId,
            text,
            reason: 'UNSUPPORTED_ACTION'
        };
    }
    const activeRecords = Array.isArray(existingRecords)
        ? existingRecords.filter((rec) => rec && !rec.deleted)
        : [];

    if (rawAction === 'DELETE') {
        const matchedTarget = targetId
            ? activeRecords.find((rec) => String(rec.id) === targetId)
            : null;
        if (!matchedTarget) {
            return {
                action: 'NONE',
                originalAction: 'DELETE',
                effectiveWrite: false,
                supersedesId: null,
                targetId,
                text: '',
                reason: 'MALFORMED_TARGET_ID'
            };
        }
        if (options.explicitComplianceErase === true) {
            return {
                action: 'COMPLIANCE_TOMBSTONE',
                originalAction: 'DELETE',
                effectiveWrite: true,
                supersedesId: null,
                targetId,
                text: '',
                reason: 'EXPLICIT_COMPLIANCE_ERASE'
            };
        }
        return {
            action: 'NONE',
            originalAction: 'DELETE',
            effectiveWrite: false,
            supersedesId: null,
            targetId,
            text: '',
            reason: 'DESTRUCTIVE_DELETE_BLOCKED'
        };
    }

    if (rawAction === 'NONE') {
        return {
            action: 'NONE',
            originalAction: 'NONE',
            effectiveWrite: false,
            supersedesId: null,
            targetId,
            text,
            reason: 'EXPLICIT_NOOP'
        };
    }

    if (text.length === 0) {
        return {
            action: 'NONE',
            originalAction: rawAction,
            effectiveWrite: false,
            supersedesId: null,
            targetId,
            text: '',
            reason: 'EMPTY_CONTENT'
        };
    }

    const normCandidate = normalizeComparableText(text);
    const exactDuplicate = activeRecords.find(
        (rec) => normalizeComparableText(rec.text ?? rec.content) === normCandidate
    );
    if (exactDuplicate) {
        return {
            action: 'NONE',
            originalAction: rawAction,
            effectiveWrite: false,
            supersedesId: null,
            targetId: String(exactDuplicate.id ?? targetId ?? ''),
            text,
            reason: 'NOOP_IDENTICAL_TEXT'
        };
    }

    if (rawAction === 'UPDATE') {
        const matchedTarget = targetId
            ? activeRecords.find((rec) => String(rec.id) === targetId)
            : null;
        if (!matchedTarget) {
            return {
                action: 'ADD',
                originalAction: 'UPDATE',
                effectiveWrite: true,
                supersedesId: null,
                targetId,
                text,
                reason: 'UPDATE_MISSING_TARGET_CONVERTED_TO_ADD'
            };
        }
        return {
            action: 'ADD',
            originalAction: 'UPDATE',
            effectiveWrite: true,
            supersedesId: String(matchedTarget.id),
            targetId: String(matchedTarget.id),
            text,
            reason: 'APPEND_ONLY_SUPERSEDE'
        };
    }

    return {
        action: 'ADD',
        originalAction: rawAction,
        effectiveWrite: true,
        supersedesId: proposal.supersedesId ? String(proposal.supersedesId) : null,
        targetId: null,
        text,
        reason: 'APPEND_ONLY_ADD'
    };
}

/**
 * Audit a stream of raw memory controller write decisions (`ADD`, `UPDATE`, `DELETE`, `NONE`)
 * to quantify effective vs. redundant/malformed mutation rates (Figure 2 diagnostic).
 *
 * @param {Array<object>} [decisions=[]]
 * @param {object} [options={}]
 * @returns {{
 *   totalDecisions: number,
 *   rawCounts: Record<string, number>,
 *   normalizedCounts: Record<string, number>,
 *   effectiveAddCount: number,
 *   effectiveMutationCount: number,
 *   effectiveMutationRate: number,
 *   noopOrMalformedMutationCount: number,
 *   normalizedDecisions: ReturnType<typeof normalizeAppendOnlyWriteOp>[]
 * }}
 */
export function auditMutationStream(decisions = [], options = {}) {
    const store = [];
    const rawCounts = { ADD: 0, UPDATE: 0, DELETE: 0, NONE: 0 };
    const normalizedCounts = { ADD: 0, NONE: 0, COMPLIANCE_TOMBSTONE: 0 };
    const normalizedDecisions = [];

    let effectiveMutationCount = 0;
    let noopOrMalformedMutationCount = 0;
    let nextId = 1;

    for (const item of decisions) {
        const rawAction = String(item?.action || 'NONE').trim().toUpperCase();
        rawCounts[rawAction] = (rawCounts[rawAction] || 0) + 1;

        const normalized = normalizeAppendOnlyWriteOp(item, store, options);
        normalizedDecisions.push(normalized);
        normalizedCounts[normalized.action] = (normalizedCounts[normalized.action] || 0) + 1;

        if (rawAction === 'UPDATE' || rawAction === 'DELETE') {
            const hadValidTarget = normalized.reason === 'APPEND_ONLY_SUPERSEDE' ||
                normalized.reason === 'DESTRUCTIVE_DELETE_BLOCKED' ||
                normalized.reason === 'EXPLICIT_COMPLIANCE_ERASE';
            if (hadValidTarget && (normalized.reason === 'APPEND_ONLY_SUPERSEDE' || rawAction === 'DELETE')) {
                effectiveMutationCount += 1;
            } else {
                noopOrMalformedMutationCount += 1;
            }
        } else if (normalized.reason === 'UNSUPPORTED_ACTION') {
            noopOrMalformedMutationCount += 1;
        }

        if (normalized.action === 'ADD') {
            store.push({
                id: String(item?.newId ?? (rawAction === 'ADD' && item?.id ? item.id : `mem_${nextId++}`)),
                text: normalized.text,
                supersedesId: normalized.supersedesId
            });
        } else if (normalized.action === 'COMPLIANCE_TOMBSTONE' && normalized.targetId) {
            const target = store.find((rec) => rec.id === normalized.targetId);
            if (target) target.deleted = true;
        }
    }

    const totalDecisions = decisions.length;
    return {
        totalDecisions,
        rawCounts,
        normalizedCounts,
        effectiveAddCount: normalizedCounts.ADD,
        effectiveMutationCount,
        effectiveMutationRate: totalDecisions > 0
            ? Number((effectiveMutationCount / totalDecisions).toFixed(6))
            : 0,
        noopOrMalformedMutationCount,
        normalizedDecisions
    };
}

/**
 * Format the Appendix G.1 Qwen3-Reranker binary relevance prompt (`"yes"` / `"no"`).
 *
 * @param {string} query
 * @param {string} passage
 * @param {object} [options={}]
 * @returns {{ system: string, user: string }}
 */
export function buildQwenRerankerPrompt(query, passage, options = {}) {
    const instruction = options.instruction || QWEN_RERANKER_TEMPLATE.instruction;
    const system = options.system || QWEN_RERANKER_TEMPLATE.system;
    const user = `<Instruct>: ${instruction}\n<Query>: ${String(query || '').trim()}\n<Document>: ${String(passage || '').trim()}`;
    return { system, user };
}

/**
 * Determine whether post-rerank sub-span sentence narrowing is safe for the target domain.
 * Legal and contractual corpora (`domain === 'law'` / `'legal'`) preserve full clause windows
 * by default so exceptions, provisos ("provided, however..."), and definitions are never severed.
 *
 * @param {object} [options={}]
 * @returns {boolean}
 */
export function shouldNarrowCandidateSubSpan(options = {}) {
    if (typeof options?.allowSubSpanNarrowing === 'boolean') {
        return options.allowSubSpanNarrowing;
    }
    const domain = String(options?.domain || '').trim().toLowerCase();
    if (domain === 'law' || domain === 'legal') {
        return false;
    }
    return true;
}

/**
 * Deterministic cross-encoder relevance scorer combining content-word coverage, ordered
 * bigram phrase overlap, exact identifier/numeric grounding, and dense cosine similarity.
 *
 * When `options.domain === 'law'` (or `'legal'`), calibrated dense semantic similarity is
 * weighted as primary (`0.72 * dense + 0.20 * lexical + 0.08 * bigram`) and ubiquitous
 * contract boilerplate words (`agreement`, `party`, `company`, `section`, `hereof`, etc.)
 * are excluded from lexical overlap so generic boilerplate never outranks semantic clause hits.
 *
 * @param {string} query
 * @param {string} passage
 * @param {number} [denseScore=0]
 * @param {object} [options={}]
 * @returns {number}
 */
export function scoreDeterministicCrossEncoder(query, passage, denseScore = 0, options = {}) {
    const domain = String(options?.domain || '').trim().toLowerCase();
    const isLegalDomain = domain === 'law' || domain === 'legal';

    const baseQueryTokens = (String(query || '').toLowerCase().match(/[a-z0-9_]+/g) || [])
        .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
    const qTokens = isLegalDomain
        ? (() => {
            const nonBoilerplate = baseQueryTokens.filter((t) => !LEGAL_BOILERPLATE_STOPWORDS.has(t));
            return nonBoilerplate.length > 0 ? nonBoilerplate : baseQueryTokens;
        })()
        : baseQueryTokens;

    const pLower = String(passage || '').toLowerCase();
    const pTokenList = pLower.match(/[a-z0-9_]+/g) || [];
    const pSet = new Set(pTokenList);

    if (qTokens.length === 0) {
        return Math.max(0, Math.min(1, Number(denseScore) || 0));
    }

    let weightedHits = 0;
    let totalWeight = 0;
    for (const tok of qTokens) {
        const isIdentifierOrNumber = /\d|_/.test(tok) || tok.length >= 7;
        const weight = isIdentifierOrNumber ? 1.8 : 1.0;
        totalWeight += weight;
        if (pSet.has(tok)) {
            weightedHits += weight;
        }
    }
    const lexicalRecall = totalWeight > 0 ? weightedHits / totalWeight : 0;

    let bigramHits = 0;
    const totalBigrams = Math.max(0, qTokens.length - 1);
    if (totalBigrams > 0) {
        const pBigrams = new Set();
        for (let i = 0; i + 1 < pTokenList.length; i++) {
            const a = pTokenList[i];
            const b = pTokenList[i + 1];
            const skipA = STOPWORDS.has(a) || (isLegalDomain && LEGAL_BOILERPLATE_STOPWORDS.has(a));
            const skipB = STOPWORDS.has(b) || (isLegalDomain && LEGAL_BOILERPLATE_STOPWORDS.has(b));
            if (!skipA && !skipB) {
                pBigrams.add(`${a}_${b}`);
            }
        }
        for (let i = 0; i < totalBigrams; i++) {
            if (pBigrams.has(`${qTokens[i]}_${qTokens[i + 1]}`)) {
                bigramHits += 1;
            }
        }
    }
    const bigramScore = totalBigrams > 0 ? bigramHits / totalBigrams : 0;
    const clampedDense = Math.max(0, Math.min(1, Number(denseScore) || 0));

    const combined = isLegalDomain
        ? (0.72 * clampedDense + 0.20 * lexicalRecall + 0.08 * bigramScore)
        : (0.52 * lexicalRecall + 0.23 * bigramScore + 0.25 * clampedDense);
    return Number(Math.max(0, Math.min(1, combined)).toFixed(6));
}

async function scoreViaLogprobEndpoint(query, passage, options = {}) {
    const prompt = buildQwenRerankerPrompt(query, passage, options);
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const baseUrl = String(options.endpoint || process.env.OLLAMA_URL || 'http://127.0.0.1:11434')
        .split(',')[0]
        .trim()
        .replace(/\/+$/, '');
    const url = baseUrl.endsWith('/v1/chat/completions')
        ? baseUrl
        : `${baseUrl}/v1/chat/completions`;
    const model = options.rerankerModel || process.env.OLLAMA_FAST_MODEL || 'qwen2.5-coder:7b';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(250, Number(options.timeoutMs) || 4000));
    try {
        const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: prompt.system },
                    { role: 'user', content: prompt.user }
                ],
                max_tokens: 1,
                temperature: 0,
                logprobs: true,
                top_logprobs: 6,
                keep_alive: -1
            }),
            signal: controller.signal
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const firstChoice = data?.choices?.[0];
        const topLogprobs =
            firstChoice?.logprobs?.content?.[0]?.top_logprobs ||
            firstChoice?.logprobs?.top_logprobs?.[0] ||
            null;
        if (Array.isArray(topLogprobs) && topLogprobs.length > 0) {
            const calibrated = calibrateChoiceLogprobs(topLogprobs, ['YES', 'NO']);
            if (calibrated.matchedLogprobs) {
                return { score: calibrated.probabilities.YES, mode: 'logprobs' };
            }
        }
        const rawToken = String(firstChoice?.message?.content || firstChoice?.text || '').trim().toUpperCase();
        if (rawToken.startsWith('YES')) return { score: 0.9, mode: 'token' };
        if (rawToken.startsWith('NO')) return { score: 0.1, mode: 'token' };
    } finally {
        clearTimeout(timer);
    }
    return null;
}

/**
 * Rerank dense candidate windows (`D_q`, default 128) down to `S_q` (`Top-15`, Eq. 2).
 * Supports custom `rerankerFn` (numeric score or `topLogprobs`), live System-1 `YES`/`NO`
 * logprob scoring, and hermetic deterministic cross-encoder scoring for offline/CI runs.
 *
 * @param {string} query
 * @param {Array<{ windowId: string, text: string, denseScore?: number }>} candidates
 * @param {object} [options={}]
 * @returns {Promise<Array<object>>}
 */
function cloneRerankerValue(value, seen = new WeakMap()) {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const item of value) copy.push(cloneRerankerValue(item, seen));
        return copy;
    }
    if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const item of value) copy.add(cloneRerankerValue(item, seen));
        return copy;
    }
    if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [k, v] of value.entries()) {
            copy.set(cloneRerankerValue(k, seen), cloneRerankerValue(v, seen));
        }
        return copy;
    }
    if (Buffer.isBuffer(value)) {
        const dst = Buffer.alloc(value.length);
        value.copy(dst);
        return dst;
    }
    if (value instanceof ArrayBuffer) {
        return value.slice(0);
    }
    if (ArrayBuffer.isView(value)) {
        const copiedBuf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        if (value instanceof DataView) {
            return new DataView(copiedBuf);
        }
        return new value.constructor(copiedBuf);
    }
    const copy = {};
    seen.set(value, copy);
    for (const [k, v] of Object.entries(value)) {
        copy[k] = cloneRerankerValue(v, seen);
    }
    return copy;
}

export async function rerankCandidateWindows(query, candidates = [], options = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];

    const topK = Math.max(
        1,
        Number.isInteger(options.topK) && options.topK > 0
            ? options.topK
            : RAW_RAG_DEFAULTS.finalRerankK
    );
    const hasCustomReranker = typeof options.rerankerFn === 'function';
    const hasCustomFetch = typeof options.fetchImpl === 'function' && options.fetchImpl !== globalThis.fetch;
    const useLiveEndpoint = Boolean(
        !hasCustomReranker &&
        !options.offline &&
        (hasCustomFetch || (options.endpoint && process.env.CI !== 'true' && process.env.MOCK_LLM !== '1'))
    );

    const scored = await Promise.all(
        candidates.map(async (candidate) => {
            const safeCandidate = cloneRerankerValue(candidate);
            const denseScore = Number(safeCandidate.denseScore ?? safeCandidate.score ?? 0);

            if (hasCustomReranker) {
                const rawOut = await options.rerankerFn(query, cloneRerankerValue(safeCandidate));
                if (typeof rawOut === 'number' && Number.isFinite(rawOut)) {
                    return {
                        ...safeCandidate,
                        denseScore,
                        rerankScore: Number((rawOut + denseScore * 1e-4).toFixed(6)),
                        rerankMode: 'custom_fn'
                    };
                }
                if (rawOut && Array.isArray(rawOut.topLogprobs)) {
                    const calibrated = calibrateChoiceLogprobs(rawOut.topLogprobs, ['YES', 'NO']);
                    const probYes = calibrated.matchedLogprobs ? calibrated.probabilities.YES : 0.5;
                    return {
                        ...safeCandidate,
                        denseScore,
                        rerankScore: Number((probYes + denseScore * 1e-4).toFixed(6)),
                        rerankMode: 'logprobs'
                    };
                }
                if (rawOut && typeof rawOut.score === 'number') {
                    return {
                        ...safeCandidate,
                        denseScore,
                        rerankScore: Number((rawOut.score + denseScore * 1e-4).toFixed(6)),
                        rerankMode: 'custom_fn'
                    };
                }
            }

            if (useLiveEndpoint) {
                try {
                    const live = await scoreViaLogprobEndpoint(query, safeCandidate.text, options);
                    if (live) {
                        return {
                            ...safeCandidate,
                            denseScore,
                            rerankScore: Number((live.score + denseScore * 1e-4).toFixed(6)),
                            rerankMode: live.mode
                        };
                    }
                } catch {
                    // Graceful fallback to deterministic cross-encoder when endpoint is unreachable
                }
            }

            const detScore = scoreDeterministicCrossEncoder(query, safeCandidate.text, denseScore, {
                domain: options.domain
            });
            return {
                ...safeCandidate,
                denseScore,
                rerankScore: detScore,
                rerankMode: 'deterministic_cross_encoder'
            };
        })
    );

    scored.sort((a, b) => {
        if (b.rerankScore !== a.rerankScore) return b.rerankScore - a.rerankScore;
        if (b.denseScore !== a.denseScore) return b.denseScore - a.denseScore;
        return (a.windowIndex ?? 0) - (b.windowIndex ?? 0);
    });

    return scored.slice(0, topK);
}

function buildExpandedEntries(selectedWindows, serializedTurns, deduplicateTurns, chronologicalOrder) {
    const orderedWindows = chronologicalOrder
        ? [...selectedWindows].sort((a, b) => (a.windowIndex ?? 0) - (b.windowIndex ?? 0))
        : [...selectedWindows];

    if (deduplicateTurns) {
        const seenTurns = new Set();
        const entries = [];
        for (let idx = 0; idx < orderedWindows.length; idx++) {
            const win = orderedWindows[idx];
            const winTurnIndices = Array.isArray(win.turnIndices) ? win.turnIndices : [];
            const validTurnIndices = winTurnIndices.filter((tIdx) => Boolean(serializedTurns[tIdx]));
            if (validTurnIndices.length === 0) {
                entries.push({
                    entryId: win.windowId ?? `win_${idx}`,
                    sourceType: 'raw_window',
                    windowId: win.windowId,
                    turnIndices: [],
                    orderKey: win.windowIndex ?? idx,
                    text: win.text,
                    tokenCount: Number.isInteger(win.tokenCount) && win.tokenCount > 0
                        ? win.tokenCount
                        : estimateTokenCount(win.text)
                });
                continue;
            }
            for (const tIdx of validTurnIndices) {
                if (!seenTurns.has(tIdx)) {
                    seenTurns.add(tIdx);
                    const turn = serializedTurns[tIdx];
                    const text = turn.serialized ?? serializeConversationTurn(turn, tIdx).serialized;
                    entries.push({
                        entryId: turn.turnId ?? `turn_${tIdx}`,
                        sourceType: 'expanded_turn',
                        turnIndices: [tIdx],
                        orderKey: tIdx,
                        text,
                        tokenCount: estimateTokenCount(text)
                    });
                }
            }
        }
        if (chronologicalOrder) {
            entries.sort((a, b) => a.orderKey - b.orderKey);
        }
        return entries;
    }

    return orderedWindows.map((win, idx) => {
        const validTurnIndices = (win.turnIndices || []).filter((tIdx) => Boolean(serializedTurns[tIdx]));
        const text = validTurnIndices.length > 0
            ? validTurnIndices
                .map((tIdx) => serializedTurns[tIdx].serialized ?? serializeConversationTurn(serializedTurns[tIdx], tIdx).serialized)
                .join('\n')
            : win.text;
        return {
            entryId: win.windowId ?? `win_${idx}`,
            sourceType: validTurnIndices.length > 0 ? 'expanded_window_turns' : 'raw_window',
            windowId: win.windowId,
            turnIndices: validTurnIndices,
            orderKey: win.windowIndex ?? idx,
            text,
            tokenCount: estimateTokenCount(text)
        };
    });
}

function buildUnexpandedEntries(selectedWindows, chronologicalOrder) {
    const orderedWindows = chronologicalOrder
        ? [...selectedWindows].sort((a, b) => (a.windowIndex ?? 0) - (b.windowIndex ?? 0))
        : [...selectedWindows];

    return orderedWindows.map((win, idx) => ({
        entryId: win.windowId ?? `win_${idx}`,
        sourceType: 'raw_window',
        windowId: win.windowId,
        turnIndices: Array.isArray(win.turnIndices) ? [...win.turnIndices] : [],
        orderKey: win.windowIndex ?? idx,
        text: win.text,
        tokenCount: Number.isInteger(win.tokenCount) && win.tokenCount > 0
            ? win.tokenCount
            : estimateTokenCount(win.text)
    }));
}

/**
 * Assemble reader context from reranked windows with Appendix A.4.4 graceful budget policy:
 * 1. Expand selected windows to linked source turns when `turnExpansion === true`.
 * 2. If expanded turns exceed `maxEvidenceTokens` (`5,000`), disable turn expansion first so
 *    ALL `k` selected windows remain intact without dropping lower-ranked multi-hop chunks.
 * 3. Only if unexpanded raw windows still exceed `maxEvidenceTokens`, pack the longest prefix
 *    of complete window entries (preserving rank priority when prefix packing is required).
 *
 * @param {Array<object>} selectedWindows
 * @param {Array<object|string>} [turns=[]]
 * @param {object} [options={}]
 * @returns {{
 *   contextText: string,
 *   entries: Array<object>,
 *   tokenCount: number,
 *   selectedWindowCount: number,
 *   retainedEntryCount: number,
 *   turnExpansionApplied: boolean,
 *   budgetPolicyTriggered: 'NONE' | 'DISABLED_TURN_EXPANSION' | 'PREFIX_COMPLETE_WINDOWS'
 * }}
 */
export function assembleReaderEvidence(selectedWindows = [], turns = [], options = {}) {
    if (!Array.isArray(selectedWindows) || selectedWindows.length === 0) {
        return {
            contextText: '',
            entries: [],
            tokenCount: 0,
            selectedWindowCount: 0,
            retainedEntryCount: 0,
            turnExpansionApplied: false,
            budgetPolicyTriggered: 'NONE'
        };
    }

    const maxEvidenceTokens = Math.max(
        32,
        Number.isInteger(options.maxEvidenceTokens) && options.maxEvidenceTokens > 0
            ? options.maxEvidenceTokens
            : RAW_RAG_DEFAULTS.maxEvidenceTokens
    );
    const wantTurnExpansion = options.turnExpansion !== undefined
        ? Boolean(options.turnExpansion)
        : RAW_RAG_DEFAULTS.turnExpansion;
    const deduplicateTurns = options.deduplicateTurns !== undefined
        ? Boolean(options.deduplicateTurns)
        : RAW_RAG_DEFAULTS.deduplicateTurns;
    const chronologicalOrder = options.chronologicalOrder !== undefined
        ? Boolean(options.chronologicalOrder)
        : RAW_RAG_DEFAULTS.chronologicalOrder;

    const normalizedTurns = Array.isArray(turns) && turns.length > 0
        ? turns.map((t, idx) => (t && typeof t === 'object' && typeof t.serialized === 'string'
            ? t
            : serializeConversationTurn(t, idx)))
        : [];

    const sumEntryTokens = (list) => list.reduce((acc, item) => acc + item.tokenCount, 0);

    if (wantTurnExpansion && normalizedTurns.length > 0) {
        const expandedEntries = buildExpandedEntries(
            selectedWindows,
            normalizedTurns,
            deduplicateTurns,
            chronologicalOrder
        );
        const expandedTokens = sumEntryTokens(expandedEntries);
        if (expandedTokens <= maxEvidenceTokens) {
            return {
                contextText: expandedEntries.map((e) => e.text).join('\n\n'),
                entries: expandedEntries,
                tokenCount: expandedTokens,
                selectedWindowCount: selectedWindows.length,
                retainedEntryCount: expandedEntries.length,
                turnExpansionApplied: true,
                budgetPolicyTriggered: 'NONE'
            };
        }
    }

    const unexpandedByRank = buildUnexpandedEntries(selectedWindows, false);
    const unexpandedTotalTokens = sumEntryTokens(unexpandedByRank);
    const disabledExpansion = wantTurnExpansion && normalizedTurns.length > 0;

    if (unexpandedTotalTokens <= maxEvidenceTokens) {
        const ordered = chronologicalOrder
            ? buildUnexpandedEntries(selectedWindows, true)
            : unexpandedByRank;
        return {
            contextText: ordered.map((e) => e.text).join('\n\n'),
            entries: ordered,
            tokenCount: unexpandedTotalTokens,
            selectedWindowCount: selectedWindows.length,
            retainedEntryCount: ordered.length,
            turnExpansionApplied: false,
            budgetPolicyTriggered: disabledExpansion ? 'DISABLED_TURN_EXPANSION' : 'NONE'
        };
    }

    const packedByRank = [];
    let runningTokens = 0;
    for (const entry of unexpandedByRank) {
        if (packedByRank.length > 0 && runningTokens + entry.tokenCount > maxEvidenceTokens) {
            break;
        }
        packedByRank.push(entry);
        runningTokens += entry.tokenCount;
        if (runningTokens >= maxEvidenceTokens) break;
    }

    const finalEntries = chronologicalOrder
        ? [...packedByRank].sort((a, b) => a.orderKey - b.orderKey)
        : packedByRank;

    return {
        contextText: finalEntries.map((e) => e.text).join('\n\n'),
        entries: finalEntries,
        tokenCount: runningTokens,
        selectedWindowCount: selectedWindows.length,
        retainedEntryCount: finalEntries.length,
        turnExpansionApplied: false,
        budgetPolicyTriggered: 'PREFIX_COMPLETE_WINDOWS'
    };
}

/**
 * Compute Evidence Coverage (`C_hat`), Conditional Evidence Utilization (`U_hat`),
 * Covered Contribution (`C_hat * U_hat`), and Uncovered Residual Accuracy (Section 5.1 Eq. 3).
 *
 * @param {Array<{ covered: boolean, accurate: number | boolean }>} [records=[]]
 * @returns {{
 *   totalQuestions: number,
 *   coveredCount: number,
 *   coverage: number,
 *   utilization: number,
 *   coveredContribution: number,
 *   uncoveredResidual: number,
 *   overallAccuracy: number,
 *   decompositionError: number
 * }}
 */
export function evaluateCoverageAndUtilization(records = []) {
    if (!Array.isArray(records) || records.length === 0) {
        return {
            totalQuestions: 0,
            coveredCount: 0,
            coverage: 0,
            utilization: 0,
            coveredContribution: 0,
            uncoveredResidual: 0,
            overallAccuracy: 0,
            decompositionError: 0
        };
    }

    const n = records.length;
    let coveredCount = 0;
    let coveredAccuracySum = 0;
    let uncoveredAccuracySum = 0;
    let totalAccuracySum = 0;

    for (const rec of records) {
        const covered = Boolean(rec?.covered);
        const y = typeof rec?.accurate === 'boolean'
            ? (rec.accurate ? 1 : 0)
            : Math.max(0, Math.min(1, Number(rec?.accurate) || 0));

        totalAccuracySum += y;
        if (covered) {
            coveredCount += 1;
            coveredAccuracySum += y;
        } else {
            uncoveredAccuracySum += y;
        }
    }

    const coverage = coveredCount / n;
    const utilization = coveredCount > 0 ? coveredAccuracySum / coveredCount : 0;
    const coveredContribution = coveredAccuracySum / n;
    const uncoveredResidual = uncoveredAccuracySum / n;
    const overallAccuracy = totalAccuracySum / n;
    const decompositionError = Math.abs(overallAccuracy - (coverage * utilization + uncoveredResidual));

    return {
        totalQuestions: n,
        coveredCount,
        coverage: Number(coverage.toFixed(6)),
        utilization: Number(utilization.toFixed(6)),
        coveredContribution: Number(coveredContribution.toFixed(6)),
        uncoveredResidual: Number(uncoveredResidual.toFixed(6)),
        overallAccuracy: Number(overallAccuracy.toFixed(6)),
        decompositionError: Number(decompositionError.toFixed(12))
    };
}

/**
 * Compute Outcome Result Coverage, Trajectory Path Coverage, and Conditional Path Retention
 * `P(path | result)` for multi-step state-evolution / temporal queries (Section 5.3 Table 9).
 *
 * @param {Array<{ hasResult: boolean, hasPath: boolean }>} [records=[]]
 * @returns {{
 *   totalQuestions: number,
 *   resultCount: number,
 *   jointPathAndResultCount: number,
 *   resultCoverage: number,
 *   pathCoverage: number,
 *   conditionalPathGivenResult: number
 * }}
 */
export function evaluateConditionalPathRetention(records = []) {
    if (!Array.isArray(records) || records.length === 0) {
        return {
            totalQuestions: 0,
            resultCount: 0,
            jointPathAndResultCount: 0,
            resultCoverage: 0,
            pathCoverage: 0,
            conditionalPathGivenResult: 0
        };
    }

    const n = records.length;
    let resultCount = 0;
    let pathCount = 0;
    let jointCount = 0;

    for (const rec of records) {
        const hasResult = Boolean(rec?.hasResult);
        const hasPath = Boolean(rec?.hasPath);
        if (hasResult) resultCount += 1;
        if (hasPath) pathCount += 1;
        if (hasResult && hasPath) jointCount += 1;
    }

    return {
        totalQuestions: n,
        resultCount,
        jointPathAndResultCount: jointCount,
        resultCoverage: Number((resultCount / n).toFixed(6)),
        pathCoverage: Number((pathCount / n).toFixed(6)),
        conditionalPathGivenResult: resultCount > 0
            ? Number((jointCount / resultCount).toFixed(6))
            : 0
    };
}

/**
 * Create a stateful, source-preserving `Raw-RAG` index (`0` LLM ingestion calls) with
 * incremental 256/32-token sliding-window caching, causal phase cutoffs, `Top-128` dense
 * retrieval, `Top-15` cross-encoder reranking, and `5,000`-token reader assembly.
 *
 * @param {object} [options={}]
 */
export function createRawRagIndex(options = {}) {
    const config = {
        windowTokens: options.windowTokens ?? RAW_RAG_DEFAULTS.windowTokens,
        overlapTokens: options.overlapTokens ?? RAW_RAG_DEFAULTS.overlapTokens,
        denseCandidateK: options.denseCandidateK ?? RAW_RAG_DEFAULTS.denseCandidateK,
        finalRerankK: options.finalRerankK ?? RAW_RAG_DEFAULTS.finalRerankK,
        maxEvidenceTokens: options.maxEvidenceTokens ?? RAW_RAG_DEFAULTS.maxEvidenceTokens,
        turnExpansion: options.turnExpansion ?? RAW_RAG_DEFAULTS.turnExpansion,
        deduplicateTurns: options.deduplicateTurns ?? RAW_RAG_DEFAULTS.deduplicateTurns,
        chronologicalOrder: options.chronologicalOrder ?? RAW_RAG_DEFAULTS.chronologicalOrder,
        model: options.model || DEFAULT_EMBED_MODEL,
        dimensions: Number(options.dimensions) > 0 ? Number(options.dimensions) : DEFAULT_EMBED_DIMS,
        host: options.host,
        domain: options.domain || 'memory',
        offline: Boolean(options.offline || options.mock || process.env.MOCK_EMBEDDINGS === '1'),
        isolatePhases: options.isolatePhases ?? true,
        idPrefix: options.idPrefix || 'raw_win'
    };

    const rawTurns = [];
    let serializedTurns = [];
    let windows = [];
    const vectorByHash = new Map();
    const sidecarRecords = [];
    const mutationLog = [];
    const erasedTurnIds = new Set();
    const knownTurnIds = new Set();
    let nextAutoTurnSeq = 0;
    let mutationChain = Promise.resolve();

    function runSerializedMutation(fn) {
        const task = mutationChain.then(fn, fn);
        mutationChain = task.catch(() => {});
        return task;
    }

    function allocateAutoTurnId(batchIds, seqRef) {
        while (true) {
            const seq = seqRef.value;
            seqRef.value += 1;
            const candidate = `turn_${seq}`;
            if (!knownTurnIds.has(candidate) && !erasedTurnIds.has(candidate) && !batchIds.has(candidate)) {
                return { turnId: candidate, displayNum: seq + 1 };
            }
        }
    }

    async function addTurnsUnlocked(newTurns = []) {
        if (!Array.isArray(newTurns) || newTurns.length === 0) {
            return { addedTurns: 0, totalTurns: rawTurns.length, totalWindows: windows.length, llmIngestionCalls: 0 };
        }
        const explicitBatchIds = new Set();
        for (let i = 0; i < newTurns.length; i++) {
            const rawTurn = newTurns[i];
            if (rawTurn && typeof rawTurn === 'object') {
                const explicitId = rawTurn.turnId ?? rawTurn.id;
                if (explicitId !== undefined && explicitId !== null && String(explicitId) !== '') {
                    const turnId = String(explicitId);
                    if (knownTurnIds.has(turnId) || erasedTurnIds.has(turnId)) {
                        throw new Error(`Turn ID collision: "${turnId}" already exists or was erased`);
                    }
                    if (explicitBatchIds.has(turnId)) {
                        throw new Error(`Duplicate turnId in batch: "${turnId}"`);
                    }
                    explicitBatchIds.add(turnId);
                }
            }
        }
        const batchIds = new Set(explicitBatchIds);
        const seqRef = { value: nextAutoTurnSeq };
        const normalizedNewTurns = new Array(newTurns.length);
        for (let i = 0; i < newTurns.length; i++) {
            const rawTurn = newTurns[i];
            if (typeof rawTurn === 'string') {
                const { turnId, displayNum } = allocateAutoTurnId(batchIds, seqRef);
                batchIds.add(turnId);
                normalizedNewTurns[i] = {
                    turnId,
                    date: 'unknown',
                    speaker: `Turn ${displayNum}`,
                    content: rawTurn
                };
            } else if (rawTurn && typeof rawTurn === 'object') {
                const explicitId = rawTurn.turnId ?? rawTurn.id;
                if (explicitId !== undefined && explicitId !== null && String(explicitId) !== '') {
                    const turnId = String(explicitId);
                    normalizedNewTurns[i] = { ...rawTurn, turnId };
                } else {
                    const { turnId } = allocateAutoTurnId(batchIds, seqRef);
                    batchIds.add(turnId);
                    normalizedNewTurns[i] = { ...rawTurn, turnId };
                }
            } else {
                const { turnId } = allocateAutoTurnId(batchIds, seqRef);
                batchIds.add(turnId);
                normalizedNewTurns[i] = { turnId, content: '' };
            }
        }

        const stagedRawTurns = rawTurns.slice();
        for (let i = 0; i < normalizedNewTurns.length; i++) {
            stagedRawTurns.push(normalizedNewTurns[i]);
        }
        const chunked = chunkConversationWindows(stagedRawTurns, {
            windowTokens: config.windowTokens,
            overlapTokens: config.overlapTokens,
            isolatePhases: config.isolatePhases,
            idPrefix: config.idPrefix
        });
        const newVectors = await computeMissingVectors(chunked.windows);

        for (let i = 0; i < normalizedNewTurns.length; i++) {
            rawTurns.push(normalizedNewTurns[i]);
        }
        for (const id of batchIds) {
            knownTurnIds.add(id);
        }
        nextAutoTurnSeq = seqRef.value;
        serializedTurns = chunked.serializedTurns;
        windows = chunked.windows;
        for (const [hash, vec] of newVectors) {
            vectorByHash.set(hash, vec);
        }

        return {
            addedTurns: newTurns.length,
            totalTurns: rawTurns.length,
            totalWindows: windows.length,
            llmIngestionCalls: 0
        };
    }

    async function computeMissingVectors(targetWindows, knownVectors = vectorByHash) {
        const seenMissing = new Set();
        const missing = [];
        for (const win of targetWindows) {
            if (!knownVectors.has(win.contentHash) && !seenMissing.has(win.contentHash)) {
                seenMissing.add(win.contentHash);
                missing.push(win);
            }
        }
        const computed = new Map();
        if (missing.length === 0) return computed;

        if (config.offline) {
            for (const win of missing) {
                computed.set(
                    win.contentHash,
                    generateDeterministicVector(win.text, config.dimensions)
                );
            }
            return computed;
        }

        const vectors = await embedBatch(
            missing.map((w) => w.text),
            {
                model: config.model,
                dimensions: config.dimensions,
                host: config.host,
                mode: 'document',
                domain: config.domain,
                fetchImpl: options.fetchImpl
            }
        );
        for (let i = 0; i < missing.length; i++) {
            computed.set(missing[i].contentHash, vectors[i]);
        }
        return computed;
    }

    async function computeQueryVector(queryText) {
        if (config.offline) {
            return generateDeterministicVector(queryText, config.dimensions);
        }
        return await embed(queryText, {
            model: config.model,
            dimensions: config.dimensions,
            host: config.host,
            mode: 'query',
            domain: config.domain,
            fetchImpl: options.fetchImpl
        });
    }

    return {
        /**
         * Append verbatim conversation turns and incrementally embed only newly formed windows.
         * Performs zero LLM extraction, summarization, or mutation calls.
         *
         * @param {Array<object|string>} newTurns
         */
        async addTurns(newTurns = []) {
            return runSerializedMutation(() => addTurnsUnlocked(newTurns));
        },

        /**
         * Apply a memory write proposal under the `ADD` / `NONE` non-destructive policy.
         * Accepted `ADD` entries are also appended as source turns so they participate in retrieval.
         *
         * @param {object} proposal
         * @param {object} [writeOptions={}]
         */
        async applyWriteProposal(proposal = {}, writeOptions = {}) {
            return runSerializedMutation(async () => {
                const combinedTargets = [
                    ...sidecarRecords,
                    ...serializedTurns
                        .filter((t) => !erasedTurnIds.has(t.turnId) && !sidecarRecords.some((r) => r.id === t.turnId))
                        .map((t) => ({ id: t.turnId, text: t.content, deleted: false }))
                ];
                const normalized = normalizeAppendOnlyWriteOp(proposal, combinedTargets, writeOptions);

                if (normalized.action === 'ADD') {
                    const explicitCandidate = proposal.newId !== undefined && proposal.newId !== null && String(proposal.newId) !== ''
                        ? proposal.newId
                        : (normalized.originalAction === 'ADD' && proposal.id !== undefined && proposal.id !== null && String(proposal.id) !== ''
                            ? proposal.id
                            : undefined);
                    let recordId;
                    const idExists = (candidateId) =>
                        knownTurnIds.has(candidateId) ||
                        erasedTurnIds.has(candidateId) ||
                        serializedTurns.some((t) => t.turnId === candidateId) ||
                        sidecarRecords.some((r) => r.id === candidateId);

                    if (explicitCandidate !== undefined) {
                        recordId = String(explicitCandidate);
                        if (idExists(recordId)) {
                            throw new Error(`Sidecar ADD turnId collision: "${recordId}" already exists`);
                        }
                    } else {
                        let seq = sidecarRecords.length + 1;
                        while (idExists(`rec_${seq}`)) {
                            seq += 1;
                        }
                        recordId = `rec_${seq}`;
                    }

                    const entry = {
                        id: recordId,
                        text: normalized.text,
                        supersedesId: normalized.supersedesId,
                        date: proposal.date ?? 'unknown',
                        speaker: proposal.speaker ?? 'MemoryNote',
                        phase: proposal.phase ?? null
                    };
                    await addTurnsUnlocked([{
                        turnId: recordId,
                        date: entry.date,
                        speaker: entry.speaker,
                        content: normalized.supersedesId
                            ? `[Supersedes ${normalized.supersedesId}] ${entry.text}`
                            : entry.text,
                        phase: entry.phase
                    }]);
                    sidecarRecords.push(entry);
                    mutationLog.push(normalized);
                } else if (normalized.action === 'COMPLIANCE_TOMBSTONE' && normalized.targetId) {
                    mutationLog.push(normalized);
                    const target = sidecarRecords.find((r) => r.id === normalized.targetId);
                    if (target) target.deleted = true;
                    erasedTurnIds.add(normalized.targetId);

                    for (let i = rawTurns.length - 1; i >= 0; i--) {
                        const t = rawTurns[i];
                        if (t && typeof t === 'object' && String(t.turnId ?? t.id ?? '') === normalized.targetId) {
                            rawTurns.splice(i, 1);
                        }
                    }
                    const chunked = chunkConversationWindows(rawTurns, {
                        windowTokens: config.windowTokens,
                        overlapTokens: config.overlapTokens,
                        isolatePhases: config.isolatePhases,
                        idPrefix: config.idPrefix
                    });
                    const liveWindows = chunked.windows.filter(
                        (w) => !(w.turnIds || []).some((id) => erasedTurnIds.has(id))
                    );
                    const liveHashes = new Set(liveWindows.map((w) => w.contentHash));
                    for (const hash of Array.from(vectorByHash.keys())) {
                        if (!liveHashes.has(hash)) {
                            vectorByHash.delete(hash);
                        }
                    }
                    serializedTurns = chunked.serializedTurns;
                    windows = liveWindows;
                    if (liveWindows.length > 0) {
                        try {
                            const newVectors = await computeMissingVectors(liveWindows);
                            for (const [hash, vec] of newVectors) {
                                vectorByHash.set(hash, vec);
                            }
                        } catch {
                            // Keep erased data purged even if re-embedding newly merged windows fails
                        }
                    }
                } else {
                    mutationLog.push(normalized);
                }

                return normalized;
            });
        },

        /**
         * Execute `Top-128` dense retrieval + `Top-15` cross-encoder reranking + `5,000`-token
         * budget-safe turn assembly with optional `maxPhase` / `maxTimestamp` causal filtering.
         *
         * @param {string} query
         * @param {object} [retrieveOptions={}]
         */
        async retrieve(query, retrieveOptions = {}) {
            const cleanQuery = String(query || '').trim();
            const cloneWindow = (win) => ({
                ...win,
                turnIndices: Array.isArray(win.turnIndices) ? [...win.turnIndices] : [],
                turnIds: Array.isArray(win.turnIds) ? [...win.turnIds] : []
            });
            const snapshotSerializedTurns = serializedTurns.map((t) => ({ ...t }));
            const snapshotWindows = windows.map(cloneWindow);
            const snapshotErasedTurnIds = new Set(erasedTurnIds);
            const snapshotVectorByHash = new Map(vectorByHash);

            if (!cleanQuery || snapshotWindows.length === 0) {
                return {
                    query: cleanQuery,
                    contextText: '',
                    entries: [],
                    selectedWindows: [],
                    selectedWindowCount: 0,
                    retainedEntryCount: 0,
                    denseCandidateCount: 0,
                    tokenCount: 0,
                    turnExpansionApplied: false,
                    budgetPolicyTriggered: 'NONE',
                    llmIngestionCalls: 0
                };
            }

            const maxPhase = toFiniteNumberOrNull(retrieveOptions.maxPhase);
            const maxTimestamp = toFiniteNumberOrNull(retrieveOptions.maxTimestamp);

            const isTurnVisible = (turn) => {
                if (!turn) return false;
                if (snapshotErasedTurnIds.has(turn.turnId)) return false;
                if (maxPhase !== null && turn.phase !== null && turn.phase > maxPhase) return false;
                if (maxTimestamp !== null && turn.timestamp !== null && turn.timestamp > maxTimestamp) return false;
                return true;
            };

            let cachedTurnOffsets = null;
            let cachedTurnTokens = null;
            const ensureTurnTokenSpans = () => {
                if (cachedTurnOffsets) return;
                cachedTurnOffsets = new Array(snapshotSerializedTurns.length);
                cachedTurnTokens = new Array(snapshotSerializedTurns.length);
                let cursor = 0;
                for (let i = 0; i < snapshotSerializedTurns.length; i++) {
                    const toks = tokenizeWithOffsets(snapshotSerializedTurns[i]?.serialized || '');
                    cachedTurnOffsets[i] = cursor;
                    cachedTurnTokens[i] = toks;
                    cursor += toks.length;
                }
            };

            const visibleWindows = [];
            const boundaryWindows = [];
            const seenBoundaryHashes = new Set();

            for (const win of snapshotWindows) {
                const phaseBlocked = maxPhase !== null && win.maxPhase !== null && win.maxPhase > maxPhase;
                const tsBlocked = maxTimestamp !== null && win.maxTimestamp !== null && win.maxTimestamp > maxTimestamp;
                const erasedBlocked = snapshotErasedTurnIds.size > 0 && (win.turnIds || []).some((id) => snapshotErasedTurnIds.has(id));

                if (!phaseBlocked && !tsBlocked && !erasedBlocked) {
                    visibleWindows.push(win);
                    continue;
                }

                const eligibleTurnIndices = (win.turnIndices || []).filter((tIdx) => isTurnVisible(snapshotSerializedTurns[tIdx]));
                if (eligibleTurnIndices.length === 0) continue;

                ensureTurnTokenSpans();
                const clippedPieces = [];
                const clippedTurnIndices = [];
                const clippedTurns = [];
                let minClippedStart = null;
                let maxClippedEnd = null;
                let boundaryTokenCount = 0;

                for (const tIdx of eligibleTurnIndices) {
                    const turn = snapshotSerializedTurns[tIdx];
                    const toks = cachedTurnTokens[tIdx];
                    const turnStart = cachedTurnOffsets[tIdx];
                    if (!turn || !toks || toks.length === 0) continue;
                    const clipStart = Math.max(win.startToken, turnStart) - turnStart;
                    const clipEnd = Math.min(win.endToken, turnStart + toks.length) - turnStart;
                    if (clipEnd <= clipStart) continue;
                    clippedPieces.push(turn.serialized.slice(toks[clipStart].start, toks[clipEnd - 1].end));
                    clippedTurnIndices.push(tIdx);
                    clippedTurns.push(turn);
                    const globalClipStart = turnStart + clipStart;
                    const globalClipEnd = turnStart + clipEnd;
                    if (minClippedStart === null || globalClipStart < minClippedStart) {
                        minClippedStart = globalClipStart;
                    }
                    if (maxClippedEnd === null || globalClipEnd > maxClippedEnd) {
                        maxClippedEnd = globalClipEnd;
                    }
                    boundaryTokenCount += clipEnd - clipStart;
                }

                if (clippedPieces.length === 0) continue;

                const boundaryText = clippedPieces.join('\n');
                const boundaryHash = crypto.createHash('sha256').update(boundaryText).digest('hex');
                if (seenBoundaryHashes.has(boundaryHash)) continue;
                seenBoundaryHashes.add(boundaryHash);

                const phases = clippedTurns.map((t) => t.phase).filter((p) => p !== null);
                const timestamps = clippedTurns.map((t) => t.timestamp).filter((ts) => ts !== null);
                const boundaryStart = minClippedStart ?? win.startToken;
                const boundaryEnd = maxClippedEnd ?? (boundaryStart + boundaryTokenCount);
                const boundaryWin = {
                    windowId: `${win.windowId}_cutoff`,
                    windowIndex: win.windowIndex,
                    text: boundaryText,
                    contentHash: boundaryHash,
                    startToken: boundaryStart,
                    endToken: boundaryEnd,
                    tokenCount: boundaryTokenCount,
                    turnIndices: clippedTurnIndices,
                    turnIds: clippedTurns.map((t) => t.turnId),
                    minPhase: phases.length > 0 ? Math.min(...phases) : null,
                    maxPhase: phases.length > 0 ? Math.max(...phases) : null,
                    minTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : null,
                    maxTimestamp: timestamps.length > 0 ? Math.max(...timestamps) : null
                };
                visibleWindows.push(boundaryWin);
                boundaryWindows.push(boundaryWin);
            }

            if (visibleWindows.length === 0) {
                return {
                    query: cleanQuery,
                    contextText: '',
                    entries: [],
                    selectedWindows: [],
                    selectedWindowCount: 0,
                    retainedEntryCount: 0,
                    denseCandidateCount: 0,
                    tokenCount: 0,
                    turnExpansionApplied: false,
                    budgetPolicyTriggered: 'NONE',
                    llmIngestionCalls: 0
                };
            }

            const tempVectors = boundaryWindows.length > 0
                ? await computeMissingVectors(boundaryWindows, snapshotVectorByHash)
                : new Map();

            const queryVector = await computeQueryVector(cleanQuery);
            const denseCandidateK = Math.max(
                1,
                Number(retrieveOptions.denseCandidateK ?? config.denseCandidateK)
            );
            const finalRerankK = Math.max(
                1,
                Number(retrieveOptions.finalRerankK ?? retrieveOptions.topK ?? config.finalRerankK)
            );

            const denseScored = visibleWindows.map((win) => {
                const docVec = tempVectors.get(win.contentHash) ?? snapshotVectorByHash.get(win.contentHash);
                const rawCos = docVec ? cosineSimilarity(queryVector, docVec) : 0;
                const calibrated = config.offline
                    ? Math.max(0, rawCos)
                    : calibrateQuerySimilarity(rawCos, { model: config.model, queryVec: queryVector });
                return {
                    ...cloneWindow(win),
                    rawCosine: Number(rawCos.toFixed(6)),
                    denseScore: Number(calibrated.toFixed(6))
                };
            });

            denseScored.sort((a, b) => {
                if (b.denseScore !== a.denseScore) return b.denseScore - a.denseScore;
                return a.windowIndex - b.windowIndex;
            });

            const densePool = denseScored.slice(0, denseCandidateK);
            const selectedWindows = await rerankCandidateWindows(cleanQuery, densePool, {
                topK: finalRerankK,
                domain: retrieveOptions.domain ?? config.domain,
                offline: retrieveOptions.offline ?? config.offline,
                rerankerFn: retrieveOptions.rerankerFn ?? options.rerankerFn,
                endpoint: retrieveOptions.endpoint ?? options.endpoint,
                rerankerModel: retrieveOptions.rerankerModel ?? options.rerankerModel,
                fetchImpl: retrieveOptions.fetchImpl ?? options.fetchImpl
            });

            const assembled = assembleReaderEvidence(selectedWindows, snapshotSerializedTurns, {
                maxEvidenceTokens: retrieveOptions.maxEvidenceTokens ?? config.maxEvidenceTokens,
                turnExpansion: retrieveOptions.turnExpansion ?? config.turnExpansion,
                deduplicateTurns: retrieveOptions.deduplicateTurns ?? config.deduplicateTurns,
                chronologicalOrder: retrieveOptions.chronologicalOrder ?? config.chronologicalOrder
            });

            return {
                query: cleanQuery,
                ...assembled,
                selectedWindows: selectedWindows.map(cloneWindow),
                denseCandidateCount: densePool.length,
                llmIngestionCalls: 0
            };
        },

        getStats() {
            return {
                turnCount: rawTurns.length,
                windowCount: windows.length,
                cachedVectors: vectorByHash.size,
                sidecarRecordCount: sidecarRecords.filter((r) => !r.deleted).length,
                mutationProposalCount: mutationLog.length,
                llmIngestionCalls: 0,
                config: { ...config }
            };
        },

        exportSnapshot() {
            return {
                serializedTurns: serializedTurns.map((t) => ({ ...t })),
                windows: windows.map((w) => ({ ...w, turnIndices: [...w.turnIndices], turnIds: [...w.turnIds] })),
                sidecarRecords: sidecarRecords.map((r) => ({ ...r })),
                mutationLog: mutationLog.map((m) => ({ ...m }))
            };
        }
    };
}

// ============================================================================
// Harvested QM Patterns: Prompt-Injection-Safe Untrusted Block Framing,
// Multi-Source Round-Robin Recall Fusion & Cross-Turn Recall-Delta Tracking
// ============================================================================

const RECALL_DENIED_CODES = new Set([
    'denied',
    'disabled',
    'forbidden',
    'unauthorized',
    'access_denied',
    'revoked',
    'withheld'
]);

function sliceSurrogateSafe(text, maxChars) {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    const cut = text.slice(0, maxChars);
    const lastCode = cut.charCodeAt(cut.length - 1);
    return lastCode >= 0xd800 && lastCode <= 0xdbff ? cut.slice(0, -1) : cut;
}

function normalizeRecallClaim(text) {
    return String(text ?? '')
        .replace(/[\s\u0085\u2028\u2029]+/g, ' ')
        .trim()
        .toLowerCase();
}

function shortFactHash(text) {
    return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Neutralize prompt-escape vectors inside untrusted text before prompt inclusion:
 * - Replaces triple backticks with modifier apostrophes (`ʼʼʼ`) so fenced blocks cannot be closed
 * - Normalizes CR, CRLF, and Unicode line breaks (`\u0085`, `\u2028`, `\u2029`) to `\n`
 * - Escapes XML closing tags (`</` -> `<\/`) so enclosing XML blocks cannot be closed
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeUntrustedPromptText(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replaceAll('```', 'ʼʼʼ')
        .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n')
        .replaceAll('</', '<\\/');
}

/**
 * Quote untrusted text inside a fenced block while neutralizing closing fences,
 * closing XML tags, Unicode line separators, and leading Markdown headings (`# `, `##`, `#\t`)
 * so recalled facts can never spoof prompt structure.
 *
 * @param {unknown} value
 * @param {string} [fenceLabel='untrusted-data']
 * @returns {string}
 */
export function quoteUntrustedBlock(value, fenceLabel = 'untrusted-data') {
    const safeFence =
        typeof fenceLabel === 'string' && fenceLabel.trim()
            ? fenceLabel.trim().replace(/[`\s\r\n<>]/g, '') || 'untrusted-data'
            : 'untrusted-data';
    const escaped = escapeUntrustedPromptText(value);
    const lines = escaped.split('\n').map((line) => {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('#') && (trimmed.length === 1 || '# \t'.includes(trimmed[1]))) {
            return `\\${line}`;
        }
        return line;
    });
    return ['```' + safeFence, ...lines, '```'].join('\n');
}

function formatRecallBlockHeading(scope, provider, labels) {
    const rawScope =
        labels instanceof Map
            ? labels.get(scope) ?? scope
            : labels && typeof labels === 'object' && Object.hasOwn(labels, scope)
                ? labels[scope]
                : scope;
    const cleanScope = escapeUntrustedPromptText(rawScope).replace(/\s+/g, ' ').trim() || 'default';
    if (provider && provider !== 'default') {
        const cleanProv = escapeUntrustedPromptText(provider).replace(/\s+/g, ' ').trim();
        return `### ${cleanScope} · ${cleanProv}`;
    }
    return `### ${cleanScope}`;
}

function renderGroupedRecallBlocks(facts, labels, fenceLabel) {
    /** @type {Map<string, { scope: string, provider: string, rows: string[] }>} */
    const blocks = new Map();
    for (const fact of facts) {
        const scope = String(fact.scope ?? 'default');
        const provider = String(fact.provider ?? 'default');
        const key = JSON.stringify([scope, provider]);
        let block = blocks.get(key);
        if (!block) {
            block = { scope, provider, rows: [] };
            blocks.set(key, block);
        }
        block.rows.push(fact.text);
    }
    return [...blocks.values()]
        .map(
            ({ scope, provider, rows }) =>
                `${formatRecallBlockHeading(scope, provider, labels)}\n${quoteUntrustedBlock(rows.join('\n'), fenceLabel)}`
        )
        .join('\n\n');
}

/**
 * Fuse recalled facts from heterogeneous scopes/providers WITHOUT comparing incompatible
 * raw similarity scores:
 * 1. Deduplicates normalized claims across sources (preferring canonical ID-bearing rows)
 *    and records cross-source provenance in `also`.
 * 2. Interleaves surviving entries **round-robin per `(scope, provider)` bucket** so no noisy
 *    source starves another and skipped duplicates never rob a source's turn.
 * 3. Accounts for exact `quoteUntrustedBlock` escaped length + block headers under `maxChars`
 *    with surrogate-pair-safe clipping for non-ID snippets.
 *
 * @param {Array<{ scope?: string, provider?: string, id?: string, ref?: string, claim?: string, text: string }>} entries
 * @param {object} [options={}]
 * @param {number} [options.maxChars=12000]
 * @param {Map<string, string>|Record<string, string>} [options.labels]
 * @param {string} [options.fenceLabel='untrusted-data']
 * @param {boolean} [options.includeAlsoSuffix=false]
 * @returns {{ selected: Array<{ scope: string, provider: string, id?: string, text: string, also: string[] }>, rendered: string, totalChars: number, droppedCount: number }}
 */
export function fuseHeterogeneousRecall(entries = [], options = {}) {
    const budget =
        typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars)
            ? Math.max(0, Math.floor(options.maxChars))
            : 12_000;
    const fenceLabel = options?.fenceLabel || 'untrusted-data';
    const labels = options?.labels ?? null;
    const includeAlsoSuffix = options?.includeAlsoSuffix === true;

    if (!Array.isArray(entries) || entries.length === 0 || budget === 0) {
        return { selected: [], rendered: '', totalChars: 0, droppedCount: Array.isArray(entries) ? entries.length : 0 };
    }

    const normalized = [];
    for (const raw of entries) {
        if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) continue;
        const scope = String(raw.scope ?? 'default');
        const provider = String(raw.provider ?? 'default');
        const id = raw.id !== undefined && raw.id !== null && String(raw.id).length > 0 ? String(raw.id) : undefined;
        const ref = raw.ref !== undefined && raw.ref !== null && String(raw.ref).length > 0 ? String(raw.ref) : undefined;
        const claimKey = normalizeRecallClaim(raw.claim ?? raw.text);
        if (!claimKey) continue;
        normalized.push({ scope, provider, id, ref, claimKey, text: raw.text.trim(), hasClaim: raw.claim !== undefined });
    }

    // Group identical normalized claims; keep canonical ID-bearing copy when available
    /** @type {Map<string, typeof normalized>} */
    const byClaim = new Map();
    for (const row of normalized) {
        let group = byClaim.get(row.claimKey);
        if (!group) {
            group = [];
            byClaim.set(row.claimKey, group);
        }
        group.push(row);
    }

    const keptSet = new Set();
    for (const group of byClaim.values()) {
        const canonical = group.find((r) => r.id !== undefined) ?? group[0];
        keptSet.add(canonical);
    }

    // Group kept entries by (scope, provider) preserving per-source rank order
    /** @type {Map<string, typeof normalized>} */
    const buckets = new Map();
    for (const row of normalized) {
        if (!keptSet.has(row)) continue;
        const bKey = JSON.stringify([row.scope, row.provider]);
        let list = buckets.get(bKey);
        if (!list) {
            list = [];
            buckets.set(bKey, list);
        }
        list.push(row);
    }

    // Round-robin interleave across buckets
    const bucketLists = [...buckets.values()];
    const maxRounds = bucketLists.reduce((m, l) => Math.max(m, l.length), 0);
    const orderedGroups = [];
    for (let round = 0; round < maxRounds; round += 1) {
        for (const list of bucketLists) {
            if (round < list.length) {
                const primary = list[round];
                const copies = (byClaim.get(primary.claimKey) ?? []).filter((c) => c !== primary);
                orderedGroups.push([primary, ...copies]);
            }
        }
    }

    const blockFrameLen = quoteUntrustedBlock('', fenceLabel).length;
    const quotedBodyLen = (str) => quoteUntrustedBlock(str, fenceLabel).length - blockFrameLen;

    const selected = [];
    const openedBlocks = new Set();
    let usedChars = 0;
    let droppedCount = 0;

    const formatAddress = (row) => {
        if (row.ref) return row.ref;
        if (row.provider !== 'default' && row.id !== undefined) return `${row.provider}:${row.id}`;
        if (row.id !== undefined) return `[${row.scope}] #${row.id}`;
        return `${row.provider}@${row.scope}`;
    };

    for (const group of orderedGroups) {
        let placed = false;

        for (const candidate of group) {
            const candAddr = formatAddress(candidate);
            const also = [...new Set(group.filter((c) => c !== candidate).map(formatAddress))].filter(
                (a) => a !== candAddr
            );
            const bKey = JSON.stringify([candidate.scope, candidate.provider]);
            const headingStr = formatRecallBlockHeading(candidate.scope, candidate.provider, labels);
            const overhead = openedBlocks.has(bKey)
                ? 1
                : (openedBlocks.size > 0 ? 2 : 0) + headingStr.length + 1 + blockFrameLen;
            const room = Math.max(0, budget - usedChars - overhead);
            if (room <= 0) continue;

            const baseText =
                includeAlsoSuffix && also.length > 0
                    ? `${candidate.text} (also ${also.join(', ')})`
                    : candidate.text;

            let textToPlace = baseText;
            const fullQuotedLen = quotedBodyLen(baseText);
            if (fullQuotedLen > room) {
                if (candidate.id !== undefined || candidate.hasClaim) {
                    continue;
                }
                let clipped = sliceSurrogateSafe(baseText, room);
                let escapedLen = quotedBodyLen(clipped);
                while (clipped.length > 0 && escapedLen > room) {
                    const excess = escapedLen - room;
                    clipped = sliceSurrogateSafe(clipped, Math.max(0, clipped.length - excess));
                    escapedLen = quotedBodyLen(clipped);
                }
                textToPlace = clipped.trim();
                if (!textToPlace) continue;
            }

            const cost = quotedBodyLen(textToPlace) + overhead;
            if (usedChars + cost > budget) continue;

            usedChars += cost;
            openedBlocks.add(bKey);
            selected.push({
                scope: candidate.scope,
                provider: candidate.provider,
                ...(candidate.id !== undefined ? { id: candidate.id } : {}),
                text: textToPlace,
                also
            });
            placed = true;
            break;
        }
        if (!placed) droppedCount += 1;
    }

    const rendered = renderGroupedRecallBlocks(selected, labels, fenceLabel);
    return {
        selected,
        rendered,
        totalChars: rendered.length,
        droppedCount
    };
}

/**
 * Compute a cross-turn recall delta against the previous turn's shown snapshot:
 * - Emits only newly recalled or updated facts on subsequent turns
 * - Reports per-scope counts when previously shown ID-bearing facts were consolidated/removed
 * - Emits an explicit authorization-revocation notice when a previously shown scope or
 *   provider is later denied, disabled, or withheld
 *
 * @param {Array<{ scope?: string, provider?: string, id?: string, text: string }>} currentFacts
 * @param {{ shown?: Array<{ scope: string, provider: string, id?: string, hash: string }> }|null|undefined} previousSnapshot
 * @param {object} [options={}]
 * @param {Map<string, Map<string, string|{ text: string }>>|Record<string, Record<string, string|{ text: string }>>} [options.held] - Currently authorized scopes and their held ID->fact maps
 * @param {Array<{ scope: string, provider: string, outcome: string, code?: string }>} [options.outcomes=[]]
 * @param {Map<string, string>|Record<string, string>} [options.labels]
 * @param {string} [options.fenceLabel='untrusted-data']
 * @returns {{
 *   text: string,
 *   snapshot: { shown: Array<{ scope: string, provider: string, id?: string, hash: string }> },
 *   addedCount: number,
 *   withdrawnByScope: Record<string, number>,
 *   unauthorized: boolean
 * }}
 */
export function computeRecallDelta(currentFacts = [], previousSnapshot = null, options = {}) {
    const labels = options?.labels ?? null;
    const fenceLabel = options?.fenceLabel || 'untrusted-data';
    const outcomes = Array.isArray(options?.outcomes) ? options.outcomes : [];

    const hasScopeInHeld = (scope) => {
        const held = options?.held;
        if (!held) return true;
        if (held instanceof Map) return held.has(scope);
        if (typeof held === 'object') return Object.hasOwn(held, scope);
        return true;
    };

    const getHeldFactHash = (scope, id) => {
        const held = options?.held;
        if (!held) return null;
        let scopeMap = null;
        if (held instanceof Map) scopeMap = held.get(scope);
        else if (typeof held === 'object' && Object.hasOwn(held, scope)) scopeMap = held[scope];
        if (!scopeMap) return null;
        let raw = null;
        if (scopeMap instanceof Map) raw = scopeMap.get(id);
        else if (typeof scopeMap === 'object' && Object.hasOwn(scopeMap, id)) raw = scopeMap[id];
        if (raw === null || raw === undefined) return null;
        const text = typeof raw === 'string' ? raw : typeof raw.text === 'string' ? raw.text : null;
        return text === null ? null : shortFactHash(text);
    };

    const currentNormalized = (Array.isArray(currentFacts) ? currentFacts : [])
        .filter((f) => f && typeof f.text === 'string' && f.text.trim())
        .map((f) => ({
            scope: String(f.scope ?? 'default'),
            provider: String(f.provider ?? 'default'),
            ...(f.id !== undefined && f.id !== null && String(f.id).length > 0 ? { id: String(f.id) } : {}),
            text: f.text.trim()
        }));

    const currentShown = currentNormalized.map((f) => ({
        scope: f.scope,
        provider: f.provider,
        ...(f.id !== undefined ? { id: f.id } : {}),
        hash: shortFactHash(f.text)
    }));

    const entryKey = (s) => JSON.stringify([s.scope, s.id ?? null, s.provider ?? 'default', s.hash]);
    const sourceKey = (s) => JSON.stringify([s.scope, s.provider ?? 'default']);

    if (!previousSnapshot || !Array.isArray(previousSnapshot.shown)) {
        const rendered = renderGroupedRecallBlocks(currentNormalized, labels, fenceLabel);
        return {
            text: rendered,
            snapshot: { shown: currentShown },
            addedCount: currentNormalized.length,
            withdrawnByScope: {},
            unauthorized: false
        };
    }

    const prevEntries = previousSnapshot.shown.filter(
        (s) => s !== null && typeof s === 'object' && !Array.isArray(s)
    );
    const prevMap = new Map(prevEntries.map((s) => [entryKey(s), s]));
    const currSet = new Set(currentShown.map(entryKey));
    const currIdSet = new Set(
        currentShown.filter((s) => s.id !== undefined).map((s) => JSON.stringify([s.scope, s.id]))
    );

    const addedFacts = currentNormalized.filter((_, idx) => !prevMap.has(entryKey(currentShown[idx])));
    const addedText = renderGroupedRecallBlocks(addedFacts, labels, fenceLabel);

    const answeredBySource = new Map();
    for (const s of currentShown) {
        if (s.id === undefined) {
            const sk = sourceKey(s);
            answeredBySource.set(sk, (answeredBySource.get(sk) ?? 0) + 1);
        }
    }

    const findOutcome = (scope, provider) =>
        outcomes.find((o) => o && String(o.scope) === scope && String(o.provider ?? 'default') === provider);

    const isRefused = (outcome) => {
        if (!outcome) return false;
        const out = String(outcome.outcome ?? '').toLowerCase();
        const code = String(outcome.code ?? '').toLowerCase();
        return out === 'denied' || out === 'disabled' || RECALL_DENIED_CODES.has(code);
    };

    const nextShown = [...currentShown];
    const keptBySource = new Map();
    /** @type {Map<string, number>} */
    const withdrawnMap = new Map();
    let unauthorized = false;

    for (const [key, prev] of prevMap.entries()) {
        if (currSet.has(key)) continue;
        const prevScope = String(prev.scope ?? 'default');
        if (!hasScopeInHeld(prevScope)) {
            unauthorized = true;
            continue;
        }
        const prevProvider = prev.provider ?? 'default';
        const outcome = findOutcome(prevScope, prevProvider);
        if (isRefused(outcome)) {
            unauthorized = true;
            continue;
        }

        if (prev.id !== undefined) {
            // In-place updated fact: already emitted in addedFacts, not withdrawn
            if (currIdSet.has(JSON.stringify([prevScope, prev.id]))) {
                continue;
            }
            const heldHash = getHeldFactHash(prevScope, prev.id);
            if (options?.held && heldHash !== prev.hash) {
                withdrawnMap.set(prevScope, (withdrawnMap.get(prevScope) ?? 0) + 1);
            } else {
                nextShown.push(prev);
            }
        } else {
            // When caller supplies provider outcomes, a previously shown external provider missing from outcomes is unrouted/unauthorized
            if (outcomes.length > 0 && prevProvider !== 'default' && !outcome) {
                unauthorized = true;
                continue;
            }
            const sk = sourceKey(prev);
            const room = outcome?.outcome === 'ok' ? Math.max(1, answeredBySource.get(sk) ?? 0) : Infinity;
            const kept = keptBySource.get(sk) ?? 0;
            if (kept < room) {
                nextShown.push(prev);
                keptBySource.set(sk, kept + 1);
            }
        }
    }

    /** @type {Record<string, number>} */
    const withdrawnByScope = {};
    for (const [scope, count] of withdrawnMap.entries()) {
        Object.defineProperty(withdrawnByScope, scope, {
            value: count,
            enumerable: true,
            writable: true,
            configurable: true
        });
    }

    const parts = [];
    if (addedText) {
        parts.push(`New or updated memory facts:\n\n${addedText}`);
    }
    const withdrawnEntries = [...withdrawnMap.entries()];
    if (withdrawnEntries.length > 0) {
        parts.push(
            withdrawnEntries
                .map(([scope, count]) => {
                    const label =
                        labels instanceof Map
                            ? labels.get(scope) ?? scope
                            : labels && typeof labels === 'object' && Object.hasOwn(labels, scope)
                                ? labels[scope]
                                : scope;
                    const clean = escapeUntrustedPromptText(label).replace(/\s+/g, ' ').trim() || scope;
                    return `${clean}: ${count} earlier ${count === 1 ? 'fact was' : 'facts were'} consolidated or removed; rely only on the current list.`;
                })
                .join('\n')
        );
    }
    if (unauthorized) {
        parts.push(
            'Some previously recalled memory sources are no longer included. Do not rely on memory from sources that are not currently authorized.'
        );
    }

    return {
        text: parts.join('\n\n'),
        snapshot: { shown: nextShown },
        addedCount: addedFacts.length,
        withdrawnByScope,
        unauthorized
    };
}

// ── Information-Theoretic Relevance Re-Ranker (arXiv:2611.28231, Memanto) ────

const INFO_TOKEN_RE = /[a-zA-Z0-9_'-]{2,}/g;
const INFO_EXTRA_STOPWORDS = new Set([
    'please', 'need', 'needs', 'want', 'wants', 'make', 'just', 'also',
    'appropriate', 'today', 'right', 'now', 'yours', 'ours', 'hers'
]);

function tokenizeInfoTerms(text, extraStopwords = null) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const out = [];
    INFO_TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = INFO_TOKEN_RE.exec(text)) !== null) {
        const clean = match[0].toLowerCase().replace(/^['_-]+|['_-]+$/g, '');
        if (clean.length < 2) continue;
        if (STOPWORDS.has(clean) || INFO_EXTRA_STOPWORDS.has(clean)) continue;
        if (extraStopwords && extraStopwords.has(clean)) continue;
        out.push(clean);
    }
    return out;
}

function parseFiniteNumber(value, fallback = null) {
    if (typeof value === 'boolean' || value === null || value === undefined) return fallback;
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function normalizeStopwords(raw) {
    if (!raw) return null;
    if (raw instanceof Set || Array.isArray(raw)) {
        const out = new Set();
        for (const item of raw) {
            const s = String(item ?? '').trim().toLowerCase();
            if (s) out.add(s);
        }
        return out.size > 0 ? out : null;
    }
    return null;
}

function normalizedShannonEntropy(weights) {
    if (!Array.isArray(weights) || weights.length <= 1) return 0;
    const valid = weights
        .map((w) => parseFiniteNumber(w, null))
        .filter((w) => w !== null && w >= 0);
    if (valid.length <= 1) return 0;
    const positives = valid.filter((w) => w > 0);
    if (positives.length <= 1) return 0;
    const total = positives.reduce((acc, v) => acc + v, 0);
    if (total <= 0) return 0;
    let h = 0;
    for (const w of positives) {
        const p = w / total;
        h -= p * Math.log2(p);
    }
    return Math.min(1, h / Math.log2(valid.length));
}

function lookupIdf(idfStore, token, defaultIdf) {
    if (idfStore instanceof Map) {
        const val = parseFiniteNumber(idfStore.get(token), null);
        return val !== null ? val : defaultIdf;
    }
    if (idfStore && typeof idfStore === 'object' && Object.hasOwn(idfStore, token)) {
        const val = parseFiniteNumber(idfStore[token], null);
        return val !== null ? val : defaultIdf;
    }
    return defaultIdf;
}

/**
 * Build an unsupervised corpus Shannon self-information (IDF) index over memory documents
 * (`I(w) = log2((N + 1) / (df(w) + 1))`) with zero LLM calls.
 *
 * @param {Array<string|{ text?: string, content?: string }>} documents
 * @param {{ stopwords?: Set<string>|string[] }} [options={}]
 * @returns {{ docCount: number, defaultIdf: number, idf: Map<string, number> }}
 */
export function buildCorpusInformationIndex(documents = [], options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const list = Array.isArray(documents) ? documents : [];
    const extraStopwords = normalizeStopwords(opts.stopwords);
    const df = new Map();
    for (const doc of list) {
        const text = typeof doc === 'string'
            ? doc
            : (typeof doc?.content === 'string' ? doc.content : (typeof doc?.text === 'string' ? doc.text : ''));
        const unique = new Set(tokenizeInfoTerms(text, extraStopwords));
        for (const tok of unique) {
            df.set(tok, (df.get(tok) || 0) + 1);
        }
    }
    const docCount = Math.max(1, list.length);
    const idf = new Map();
    for (const [tok, count] of df.entries()) {
        idf.set(tok, Math.log2((docCount + 1) / (count + 1)));
    }
    return {
        docCount,
        defaultIdf: Math.log2(docCount + 1),
        idf
    };
}

/**
 * Re-rank a hybrid retrieval candidate pool using unsupervised information-theoretic
 * relevance (`arXiv:2611.28231`, verified on all 600 DolphinBench tasks:
 * Hit@1 +6.83 pts / MRR +5.84 pts / NDCG@10 +4.16 pts at +11.9 ms median latency):
 *   1. Corpus Shannon Surprisal (`corpusInfoGain`)
 *   2. Candidate-Pool Discriminative Mutual Information (`poolInfoGain`)
 *   3. Information Density (`infoDensity`, penalizing verbose low-signal dumps)
 *   4. Multi-View Signal Consensus Entropy (`signalConsensus`)
 *   5. Calibrated Dense Z-Score Surprisal (`denseSurprisal`)
 *
 * @param {string} query
 * @param {Array<object>} candidates
 * @param {object} [options={}]
 * @returns {Array<object>}
 */
export function rerankWithInformationTheoreticRelevance(query, candidates = [], options = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    const opts = options && typeof options === 'object' ? options : {};
    const infoWeightRaw = parseFiniteNumber(opts.infoWeight, null);
    const infoWeight = infoWeightRaw !== null
        ? Math.max(0, Math.min(1, infoWeightRaw))
        : 0.40;
    const extraStopwords = normalizeStopwords(opts.stopwords);

    const getText = (cand) => (
        typeof cand?.text === 'string'
            ? cand.text
            : (typeof cand?.content === 'string' ? cand.content : '')
    );

    const hasCustomIndex = opts.corpusIndex
        && typeof opts.corpusIndex === 'object'
        && (opts.corpusIndex.idf instanceof Map
            || (opts.corpusIndex.idf && typeof opts.corpusIndex.idf === 'object' && !Array.isArray(opts.corpusIndex.idf)));

    const builtFallback = hasCustomIndex
        ? null
        : buildCorpusInformationIndex(candidates.map(getText), { stopwords: extraStopwords });
    const idfStore = hasCustomIndex ? opts.corpusIndex.idf : builtFallback.idf;
    const defaultIdf = hasCustomIndex
        ? (parseFiniteNumber(opts.corpusIndex.defaultIdf ?? opts.corpusIndex.default_idf, null) ?? Math.log2(candidates.length + 1))
        : builtFallback.defaultIdf;

    const qTokens = new Set(tokenizeInfoTerms(query, extraStopwords));
    let qTotalInfo = 0;
    for (const tok of qTokens) {
        qTotalInfo += lookupIdf(idfStore, tok, defaultIdf);
    }
    if (qTotalInfo <= 0) qTotalInfo = 1;

    const poolDf = new Map();
    const candTokenSets = candidates.map((cand) => {
        const toks = new Set(tokenizeInfoTerms(getText(cand), extraStopwords));
        for (const tok of toks) {
            poolDf.set(tok, (poolDf.get(tok) || 0) + 1);
        }
        return toks;
    });
    const poolN = Math.max(1, candidates.length);

    const denseVals = candidates.map((c) => {
        const raw = c?.denseScore ?? c?.dense_score ?? c?.similarity;
        return parseFiniteNumber(raw, 0);
    });
    const denseMean = denseVals.reduce((acc, v) => acc + v, 0) / denseVals.length;
    const denseVar = denseVals.reduce((acc, v) => acc + (v - denseMean) ** 2, 0) / denseVals.length;
    const denseStd = Math.max(Math.sqrt(denseVar), 1e-4);

    const scoredEntries = candidates.map((cand, idx) => {
        const safeCand = cand && typeof cand === 'object' ? cand : { text: getText(cand) };
        const cToks = candTokenSets[idx];
        const shared = [];
        for (const tok of qTokens) {
            if (cToks.has(tok)) shared.push(tok);
        }

        let sharedCorpusInfo = 0;
        let poolInfoSum = 0;
        for (const tok of shared) {
            sharedCorpusInfo += lookupIdf(idfStore, tok, defaultIdf);
            poolInfoSum += Math.log2((poolN + 1) / ((poolDf.get(tok) || 0) + 1));
        }

        const corpusInfoGain = Math.min(1, sharedCorpusInfo / qTotalInfo);
        const poolNormDenom = Math.max(1, Math.log2(poolN + 1) * Math.max(1, Math.min(qTokens.size, 4)));
        const poolInfoGain = Math.min(1, poolInfoSum / poolNormDenom);

        const tokenLen = Math.max(12, cToks.size);
        const infoDensity = Math.min(1, (corpusInfoGain * 18) / Math.log2(tokenLen + 2));

        const rawChannels = Array.isArray(safeCand.channelScores)
            ? safeCand.channelScores
            : (Array.isArray(safeCand.channel_scores) ? safeCand.channel_scores : null);
        let signalConsensus = 0.5;
        if (rawChannels && rawChannels.length > 0) {
            const validChannels = rawChannels
                .map((v) => parseFiniteNumber(v, null))
                .filter((v) => v !== null && v >= 0);
            if (validChannels.length > 0) {
                const active = validChannels.filter((v) => v > 0).length;
                signalConsensus = (active / validChannels.length) * (0.5 + 0.5 * normalizedShannonEntropy(validChannels));
            }
        }

        const zDense = Math.max(-6, Math.min(6, (denseVals[idx] - denseMean) / denseStd));
        const denseSurprisal = 1 / (1 + Math.exp(-zDense));

        const infoRelevanceScore = Number(
            Math.max(
                0,
                Math.min(
                    1,
                    0.35 * corpusInfoGain
                    + 0.25 * poolInfoGain
                    + 0.15 * infoDensity
                    + 0.15 * signalConsensus
                    + 0.10 * denseSurprisal
                )
            ).toFixed(6)
        );

        const baseRaw =
            safeCand.baseScore
            ?? safeCand.base_score
            ?? safeCand.rerankScore
            ?? safeCand.rerank_score
            ?? safeCand.score
            ?? denseVals[idx];
        const parsedBase = parseFiniteNumber(baseRaw, denseVals[idx]);
        const baseScore = Math.max(0, Math.min(1, parsedBase));
        const blendedScore = Number(
            Math.max(0, Math.min(1, (1 - infoWeight) * baseScore + infoWeight * infoRelevanceScore)).toFixed(6)
        );

        return {
            origIdx: idx,
            baseScore,
            denseVal: denseVals[idx],
            item: {
                ...safeCand,
                infoRelevanceScore,
                blendedScore,
                infoBreakdown: {
                    corpusInfoGain: Number(corpusInfoGain.toFixed(6)),
                    poolInfoGain: Number(poolInfoGain.toFixed(6)),
                    infoDensity: Number(infoDensity.toFixed(6)),
                    signalConsensus: Number(signalConsensus.toFixed(6)),
                    denseSurprisal: Number(denseSurprisal.toFixed(6))
                }
            }
        };
    });

    scoredEntries.sort((a, b) => {
        if (b.item.blendedScore !== a.item.blendedScore) return b.item.blendedScore - a.item.blendedScore;
        if (b.denseVal !== a.denseVal) return b.denseVal - a.denseVal;
        return a.origIdx - b.origIdx;
    });

    const headLimit = parseFiniteNumber(opts.headLimit ?? opts.head_limit, null);
    let orderedEntries = scoredEntries;
    if (headLimit !== null && Number.isInteger(headLimit) && headLimit > 0 && headLimit < scoredEntries.length) {
        const head = scoredEntries.slice(0, headLimit);
        const tail = scoredEntries.slice(headLimit).sort((a, b) => {
            if (b.baseScore !== a.baseScore) return b.baseScore - a.baseScore;
            if (b.denseVal !== a.denseVal) return b.denseVal - a.denseVal;
            return a.origIdx - b.origIdx;
        });
        orderedEntries = [...head, ...tail];
    }

    const scored = orderedEntries.map((entry) => entry.item);
    const topK = parseFiniteNumber(opts.topK ?? opts.top_k, null);
    return topK !== null && Number.isInteger(topK) && topK > 0 ? scored.slice(0, topK) : scored;
}

// ===========================================================================
// Harvested KITE Patterns (memoket/memoket-kite, Apache-2.0, arXiv:2610.41521)
// 1. Zero-LLM Premise Gate & Hedge-Contradiction Refusal Guard
// 2. Observation-Only ChannelLedger & Token-Neutral Evidence Displacement
// 3. Dead-Value Pruning + Ordered RELAX_ORDER & Dual-Date Relative-Time Rendering
// 4. Governed Topic DAG Lifecycle & Entity Digit-Guard Merge Proposals
// ===========================================================================

export const KITE_CANONICAL_REFUSAL = 'No information';

export const KITE_POSTPROC_RULES = Object.freeze(['premise', 'hedge']);

export const KITE_DEFAULT_RELAX_ORDER = Object.freeze([
    'grep',
    'event',
    'obj',
    'kind',
    'place',
    'who',
    'entities',
    'time',
    'topics'
]);

const KITE_POSSESSIVE_RE = /\b([A-Z][a-z]{2,})'s\s+\w+/g;
const KITE_PROPER_RUN_RE = /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z0-9]{1,})*\b/g;
const KITE_ASCII_WORD_RE = /[a-zA-Z][a-zA-Z']{2,}/g;
const KITE_CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
const KITE_ADVICE_QUESTION_RE = /\b(?:suggest|recommend(?:ations?)?|advice|advise|help me choose|what would (?:be a good|suit|you recommend)|should i|could i)\b|\bwould\s+\S+(?:\s+\S+){0,4}\s+(?:enjoy|like|prefer|suit)\b/i;
const KITE_REFUSAL_LIKE_RE = /\b(?:no information|cannot be determined|not mentioned|not specified|not stated|insufficient (?:evidence|information)|no record|don't know|do not know|does not mention|never mentioned)\b/i;
const KITE_HEDGE_RE = /there is no (?:evidence|information|record)|no (?:evidence|information) (?:that|about|of)|it is not (?:mentioned|specified|stated)/i;
const KITE_RELATIVE_TIME_RE = /\b(?:yesterday|today|tomorrow|tonight|last\s+(?:night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)|next\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)|this\s+(?:morning|afternoon|evening|week|month|year|weekend)|(?:\d+|a|an|few|several|couple\s+of)\s+(?:days?|weeks?|months?|years?)\s+(?:ago|later|earlier|from\s+now)|in\s+(?:\d+|a|an|few|several)\s+(?:days?|weeks?|months?|years?)|earlier\s+this\s+(?:week|month|year)|recently)\b/i;
const KITE_ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}(?:-\d{2})?/;

const KITE_QUESTION_STARTERS = new Set([
    'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'how', 'why',
    'did', 'do', 'does', 'have', 'has', 'had', 'was', 'were', 'is', 'are',
    'am', 'can', 'could', 'would', 'should', 'will', 'the'
]);

/**
 * Language-agnostic lexical stemmer: 6-char lowercase ASCII prefixes + CJK bigrams.
 * Matches KITE's deterministic posting tokenizer with zero external dependencies.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function stemLexicalTokens(text) {
    if (typeof text !== 'string' || !text) return [];
    const out = [];
    const lower = text.toLowerCase();
    for (const match of lower.matchAll(KITE_ASCII_WORD_RE)) {
        out.push(match[0].slice(0, 6));
    }
    for (const match of text.matchAll(KITE_CJK_RUN_RE)) {
        const run = match[0];
        for (let i = 0; i < run.length - 1; i++) {
            out.push(run.slice(i, i + 2));
        }
    }
    return out;
}

const KITE_TIME_WORD_STEMS = new Set(
    stemLexicalTokens(
        'monday tuesday wednesday thursday friday saturday sunday january '
        + 'february march april may june july august september october november '
        + 'december today tomorrow yesterday weekend'
    )
);

/**
 * Build a deterministic per-stem document frequency index over a corpus.
 *
 * @param {ReadonlyArray<string | { text?: string, content?: string }>} [documents=[]]
 * @returns {{ docCount: number, byToken: Record<string, number> }}
 */
export function buildDocumentFrequencyIndex(documents = []) {
    const byToken = Object.create(null);
    let docCount = 0;
    if (!Array.isArray(documents)) {
        return { docCount: 0, byToken: {} };
    }
    for (const doc of documents) {
        const text = typeof doc === 'string'
            ? doc
            : (doc && typeof doc === 'object' ? String(doc.text ?? doc.content ?? '') : '');
        docCount += 1;
        const uniqueStems = new Set(stemLexicalTokens(text));
        for (const stem of uniqueStems) {
            byToken[stem] = (byToken[stem] || 0) + 1;
        }
    }
    return { docCount, byToken: { ...byToken } };
}

function lookupStemDf(stem, dfIndex) {
    if (!dfIndex || typeof stem !== 'string' || !stem) return 0;
    let table = dfIndex;
    if (typeof dfIndex === 'object' && !(dfIndex instanceof Map)) {
        if (dfIndex.byToken && typeof dfIndex.byToken === 'object') {
            table = dfIndex.byToken;
        } else if (dfIndex.by_token && typeof dfIndex.by_token === 'object') {
            table = dfIndex.by_token;
        }
    }
    let val;
    if (table instanceof Map) {
        val = table.get(stem);
    } else if (table && typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, stem)) {
        val = table[stem];
    } else {
        return 0;
    }
    if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.floor(val));
    if (val instanceof Set) return val.size;
    if (Array.isArray(val)) return val.length;
    return 0;
}

/**
 * Zero-LLM false-premise gate: detects factual questions whose proper-noun or
 * possessive subject anchors have zero document frequency in the memory store.
 * Automatically stands down on speculative or advice/recommendation intents.
 *
 * @param {string} question
 * @param {object | Map<string, number | Set<any> | any[]>} dfIndex
 * @param {{ intent?: string, advicePattern?: RegExp }} [options={}]
 * @returns {{ subjects: string[], absentSubjects: string[], premiseRisk: boolean, stoodDownReason: string | null }}
 */
export function evaluatePremiseGate(question, dfIndex, options = {}) {
    const q = typeof question === 'string' ? question : '';
    const opts = options && typeof options === 'object' ? options : {};
    const intent = String(opts.intent || '').trim().toLowerCase();
    const adviceRe = opts.advicePattern instanceof RegExp ? opts.advicePattern : KITE_ADVICE_QUESTION_RE;

    const candidates = [];
    for (const match of q.matchAll(KITE_POSSESSIVE_RE)) {
        candidates.push(match[1]);
    }
    for (const match of q.matchAll(KITE_PROPER_RUN_RE)) {
        if (match.index === 0) continue; // sentence-initial capitalization is not a name
        candidates.push(match[0]);
    }

    const subjects = [];
    const seen = new Set();
    for (const rawName of candidates) {
        const cleaned = rawName.trim();
        const key = cleaned.toLowerCase();
        if (!key || seen.has(key) || KITE_QUESTION_STARTERS.has(key)) continue;
        seen.add(key);
        subjects.push(cleaned);
    }

    const absentSubjects = [];
    for (const subject of subjects) {
        const stems = stemLexicalTokens(subject).filter(
            (stem) => stem.length >= 3 && !KITE_TIME_WORD_STEMS.has(stem)
        );
        if (stems.length > 0 && stems.every((stem) => lookupStemDf(stem, dfIndex) === 0)) {
            absentSubjects.push(subject);
        }
    }

    let premiseRisk = absentSubjects.length > 0;
    let stoodDownReason = null;
    if (premiseRisk && (intent === 'speculative' || adviceRe.test(q))) {
        premiseRisk = false;
        stoodDownReason = intent === 'speculative' ? 'speculative_intent' : 'advice_question';
    }

    return {
        subjects,
        absentSubjects,
        premiseRisk,
        stoodDownReason
    };
}

/**
 * Deterministic zero-LLM answer post-processing with closed rule registry (`premise`, `hedge`).
 * Replaces unsupported false-premise answers or self-contradicting hedged answers with a
 * canonical refusal, while standing down when `allowRefusal === false` or on advice questions.
 *
 * @param {{
 *   question: string,
 *   answer: string,
 *   premiseGate?: { subjects?: string[], absentSubjects?: string[], premiseRisk?: boolean } | null,
 *   allowRefusal?: boolean,
 *   advicePattern?: RegExp
 * }} input
 * @param {{ rules?: ReadonlyArray<string> | string, canonicalRefusal?: string }} [options={}]
 * @returns {{ answer: string, prePostprocAnswer: string, refusedByPostproc: boolean, fired: Array<Record<string, any>> }}
 */
export function applyEpistemicPostproc(input, options = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const opts = options && typeof options === 'object' ? options : {};
    const canonicalRefusal = typeof opts.canonicalRefusal === 'string' && opts.canonicalRefusal.trim()
        ? opts.canonicalRefusal.trim()
        : KITE_CANONICAL_REFUSAL;

    let rawRules;
    if (opts.rules === undefined) {
        rawRules = KITE_POSTPROC_RULES;
    } else if (typeof opts.rules === 'string') {
        rawRules = opts.rules.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (Array.isArray(opts.rules)) {
        rawRules = opts.rules.map((s) => String(s).trim()).filter(Boolean);
    } else {
        throw new TypeError('rules must be a string or array of rule names');
    }

    const enabled = new Set();
    const unknown = [];
    for (const r of rawRules) {
        const norm = r.toLowerCase();
        if (!KITE_POSTPROC_RULES.includes(norm)) {
            unknown.push(norm);
        } else {
            enabled.add(norm);
        }
    }
    if (unknown.length > 0) {
        throw new Error(`unknown post-processing rule(s): ${unknown.sort().join(', ')}`);
    }

    const question = typeof data.question === 'string' ? data.question : '';
    const originalAnswer = typeof data.answer === 'string' ? data.answer : '';
    const allowRefusal = data.allowRefusal !== false;
    const adviceRe = data.advicePattern instanceof RegExp ? data.advicePattern : KITE_ADVICE_QUESTION_RE;
    const isAdvice = adviceRe.test(question);

    if (enabled.size === 0 || !allowRefusal || isAdvice) {
        return {
            answer: originalAnswer,
            prePostprocAnswer: originalAnswer,
            refusedByPostproc: false,
            fired: []
        };
    }

    const fired = [];
    let current = originalAnswer;
    const gate = data.premiseGate && typeof data.premiseGate === 'object' ? data.premiseGate : null;

    for (const ruleName of KITE_POSTPROC_RULES) {
        if (!enabled.has(ruleName) || fired.length > 0) continue;

        if (ruleName === 'premise') {
            const trimmed = current.trim();
            const gateRisk = Boolean(gate && (gate.premiseRisk === true || gate.premise_risk === true));
            if (gateRisk && trimmed && !KITE_REFUSAL_LIKE_RE.test(trimmed)) {
                current = canonicalRefusal;
                const rawAbsent = gate.absentSubjects ?? gate.absent_subjects;
                fired.push({
                    rule: 'premise_refusal',
                    subjects: Array.isArray(gate.subjects) ? [...gate.subjects] : [],
                    absentSubjects: Array.isArray(rawAbsent) ? [...rawAbsent] : []
                });
            }
        } else if (ruleName === 'hedge') {
            const trimmed = current.trim();
            if (trimmed.length >= 40) {
                const match = KITE_HEDGE_RE.exec(trimmed);
                if (match) {
                    const remainder = (trimmed.slice(0, match.index) + trimmed.slice(match.index + match[0].length))
                        .replace(/^[\s.,;\u2014-]+|[\s.,;\u2014-]+$/g, '');
                    const startsWithRefusal = KITE_REFUSAL_LIKE_RE.exec(trimmed);
                    const isLeadingRefusal = Boolean(startsWithRefusal && startsWithRefusal.index === 0);
                    if (remainder.length >= 25 && !isLeadingRefusal) {
                        current = canonicalRefusal;
                        fired.push({
                            rule: 'hedge_refusal',
                            hedge: match[0]
                        });
                    }
                }
            }
        }
    }

    return {
        answer: current,
        prePostprocAnswer: originalAnswer,
        refusedByPostproc: fired.length > 0,
        fired
    };
}

/**
 * Create an observation-only per-query channel token ledger.
 * Tracks compact admission budget, real rendered tokens, LLM call prompts,
 * and diagnostic notes without mutating retrieval or prompt topology.
 * Channels listed in `subsetChannels` (default `['bound_rows']`) are reported
 * for diagnosis but excluded from totals to prevent double-counting.
 *
 * @param {{
 *   tokenCounter?: (text: string) => number,
 *   subsetChannels?: ReadonlyArray<string> | Set<string>
 * }} [options={}]
 */
export function createChannelLedger(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const tokenCounter = typeof opts.tokenCounter === 'function' ? opts.tokenCounter : estimateTokenCount;
    const subsetSet = new Set(
        opts.subsetChannels !== undefined
            ? Array.from(opts.subsetChannels, (c) => String(c))
            : ['bound_rows']
    );

    const channels = new Map();
    const calls = [];
    const notes = Object.create(null);

    function nonNegInt(value, fallback = 0) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
        return Math.max(0, Math.trunc(value));
    }

    return {
        charge(channel, { compact = 0, real = 0, count = 1 } = {}) {
            const name = String(channel || '').trim();
            if (!name) throw new Error('channel name must be non-empty');
            let entry = channels.get(name);
            if (!entry) {
                entry = { compact: 0, real: 0, n: 0 };
                channels.set(name, entry);
            }
            entry.compact += nonNegInt(compact, 0);
            entry.real += nonNegInt(real, 0);
            entry.n += nonNegInt(count, 0);
        },

        recordCall(site, promptText = '') {
            const siteName = String(site || '').trim() || 'unknown';
            const rawTokens = tokenCounter(typeof promptText === 'string' ? promptText : '');
            const tokens = nonNegInt(rawTokens, 0);
            calls.push({ site: siteName, promptTokens: tokens });
            return tokens;
        },

        note(key, value) {
            const k = String(key || '').trim();
            if (!k) return;
            notes[k] = value;
        },

        snapshot() {
            const channelsObj = {};
            let compactTotal = 0;
            let realTotal = 0;
            for (const [name, entry] of channels.entries()) {
                Object.defineProperty(channelsObj, name, {
                    value: { compact: entry.compact, real: entry.real, n: entry.n },
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
                if (!subsetSet.has(name)) {
                    compactTotal += entry.compact;
                    realTotal += entry.real;
                }
            }
            const readerCalls = calls.map((c) => ({ site: c.site, promptTokens: c.promptTokens }));
            const promptTokensMax = readerCalls.reduce((m, c) => (c.promptTokens > m ? c.promptTokens : m), 0);
            const notesCopy = {};
            for (const k of Object.keys(notes)) {
                Object.defineProperty(notesCopy, k, {
                    value: notes[k],
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
            return {
                channels: channelsObj,
                readerCalls,
                compactTotal,
                realTotal,
                callTotal: readerCalls.length,
                promptTokensMax,
                notes: notesCopy
            };
        },

        reset() {
            channels.clear();
            calls.length = 0;
            for (const k of Object.keys(notes)) {
                delete notes[k];
            }
        }
    };
}

/**
 * Token-neutral second-round evidence displacement: injects targeted follow-up
 * evidence while evicting equal token mass from the lowest-scoring unbound rows,
 * preserving tight local-GPU context budgets without touching bound/pinned rows.
 *
 * @param {ReadonlyArray<Record<string, any>>} existingRows
 * @param {ReadonlyArray<Record<string, any>>} incomingRows
 * @param {{
 *   tokenCap?: number,
 *   strictSwap?: boolean,
 *   enforceHardCap?: boolean,
 *   maxIncoming?: number,
 *   rowOverheadTokens?: number,
 *   chronologicalOrder?: boolean,
 *   tokenCounter?: (row: Record<string, any>) => number
 * }} [options={}]
 */
export function displaceEvidenceTokenNeutral(existingRows = [], incomingRows = [], options = {}) {
    const existing = Array.isArray(existingRows) ? existingRows.filter((r) => r && typeof r === 'object') : [];
    const incoming = Array.isArray(incomingRows) ? incomingRows.filter((r) => r && typeof r === 'object') : [];
    const opts = options && typeof options === 'object' ? options : {};

    const tokenCap = typeof opts.tokenCap === 'number' && Number.isFinite(opts.tokenCap) && opts.tokenCap > 0
        ? Math.trunc(opts.tokenCap)
        : 0;
    const strictSwap = opts.strictSwap !== undefined ? Boolean(opts.strictSwap) : (tokenCap === 0);
    const enforceHardCap = opts.enforceHardCap !== false;
    const maxIncoming = typeof opts.maxIncoming === 'number' && Number.isInteger(opts.maxIncoming) && opts.maxIncoming > 0
        ? opts.maxIncoming
        : 8;
    const rowOverhead = typeof opts.rowOverheadTokens === 'number' && Number.isFinite(opts.rowOverheadTokens) && opts.rowOverheadTokens >= 0
        ? Math.trunc(opts.rowOverheadTokens)
        : 8;
    const chronologicalOrder = Boolean(opts.chronologicalOrder);

    const rowId = (row, fallbackIdx) => {
        const raw = row.id ?? row.entryId ?? row.windowId;
        return raw !== undefined && raw !== null && String(raw).trim() !== ''
            ? String(raw)
            : `__row_${fallbackIdx}`;
    };

    const rowCost = (row) => {
        if (typeof opts.tokenCounter === 'function') {
            const val = Number(opts.tokenCounter(row));
            return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
        }
        if (typeof row.tokenCount === 'number' && Number.isFinite(row.tokenCount) && row.tokenCount >= 0) {
            return Math.trunc(row.tokenCount) + rowOverhead;
        }
        const text = String(row.text ?? row.content ?? '');
        return estimateTokenCount(text) + rowOverhead;
    };

    const existingIdSet = new Set();
    const existingWithMeta = existing.map((row, idx) => {
        const id = rowId(row, idx);
        existingIdSet.add(id);
        const rawScore = row.score ?? row.blendedScore ?? row.rerankScore ?? row.denseScore ?? 0;
        const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : 0;
        const pinned = Boolean(row.bound || row.pinned);
        return { row, id, cost: rowCost(row), score, pinned, origIdx: idx };
    });

    const dedupIncoming = [];
    const seenIncoming = new Set();
    for (let i = 0; i < incoming.length && dedupIncoming.length < maxIncoming; i++) {
        const row = incoming[i];
        const id = rowId(row, existing.length + i);
        if (existingIdSet.has(id) || seenIncoming.has(id)) continue;
        seenIncoming.add(id);
        dedupIncoming.push({ row, id, cost: rowCost(row) });
    }

    const currentTotal = existingWithMeta.reduce((sum, item) => sum + item.cost, 0);
    if (dedupIncoming.length === 0) {
        return {
            rows: existingWithMeta.map((e) => e.row),
            addedRows: [],
            droppedRows: [],
            addedIds: [],
            droppedIds: [],
            incomingTokens: 0,
            freedTokens: 0,
            totalTokens: currentTotal
        };
    }

    const removable = existingWithMeta
        .filter((item) => !item.pinned)
        .sort((a, b) => {
            if (a.score !== b.score) return a.score - b.score;
            if (a.id !== b.id) return a.id < b.id ? -1 : 1;
            return a.origIdx - b.origIdx;
        });

    const maxEvictable = removable.reduce((sum, item) => sum + item.cost, 0);
    const pinnedTotal = currentTotal - maxEvictable;

    // Admit incoming rows respecting hard tokenCap and strictSwap unpinned budget
    let admitted = dedupIncoming;
    if ((tokenCap > 0 && enforceHardCap) || strictSwap) {
        const capBudget = tokenCap > 0 && enforceHardCap
            ? Math.max(0, tokenCap - pinnedTotal)
            : Infinity;
        const swapBudget = strictSwap ? maxEvictable : Infinity;
        const maxIncomingBudget = Math.min(capBudget, swapBudget);
        admitted = [];
        let acc = 0;
        for (const item of dedupIncoming) {
            if (acc + item.cost <= maxIncomingBudget) {
                admitted.push(item);
                acc += item.cost;
            }
        }
    }

    const incomingTokens = admitted.reduce((sum, item) => sum + item.cost, 0);
    if (admitted.length === 0) {
        return {
            rows: existingWithMeta.map((e) => e.row),
            addedRows: [],
            droppedRows: [],
            addedIds: [],
            droppedIds: [],
            incomingTokens: 0,
            freedTokens: 0,
            totalTokens: currentTotal
        };
    }

    const overflow = tokenCap > 0 ? Math.max(0, currentTotal + incomingTokens - tokenCap) : 0;
    const toFree = strictSwap ? Math.max(overflow, incomingTokens) : overflow;

    const droppedIdxSet = new Set();
    const droppedRows = [];
    const droppedIds = [];
    let freedTokens = 0;
    if (toFree > 0) {
        for (const item of removable) {
            if (freedTokens >= toFree) break;
            droppedIdxSet.add(item.origIdx);
            droppedRows.push(item.row);
            droppedIds.push(item.id);
            freedTokens += item.cost;
        }
    }

    const keptEntries = existingWithMeta.filter((item) => !droppedIdxSet.has(item.origIdx));
    const combinedEntries = [...keptEntries, ...admitted];

    if (chronologicalOrder) {
        const sortDate = (r) => String(r.date ?? r.eventDate ?? r.event_date ?? r.sessionDate ?? r.session_date ?? '');
        const sortNum = (r) => {
            const v = r.timestamp ?? r.orderKey ?? r.order_key;
            return typeof v === 'number' && Number.isFinite(v) ? v : null;
        };
        combinedEntries.sort((a, b) => {
            const da = sortDate(a.row);
            const db = sortDate(b.row);
            if (da !== db) return da < db ? -1 : 1;
            const na = sortNum(a.row);
            const nb = sortNum(b.row);
            const ha = na !== null ? 0 : 1;
            const hb = nb !== null ? 0 : 1;
            if (ha !== hb) return ha - hb;
            if (na !== null && nb !== null && na !== nb) return na - nb;
            return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        });
    }

    const totalTokens = combinedEntries.reduce((sum, item) => sum + item.cost, 0);
    return {
        rows: combinedEntries.map((e) => e.row),
        addedRows: admitted.map((e) => e.row),
        droppedRows,
        addedIds: admitted.map((e) => e.id),
        droppedIds,
        incomingTokens,
        freedTokens,
        totalTokens
    };
}

/**
 * Returns true if text contains relative temporal phrasing ("yesterday",
 * "last week", "3 days ago", etc.) that risks double-resolution by a reader.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasRelativeTimePhrase(text) {
    if (typeof text !== 'string' || !text) return false;
    return KITE_RELATIVE_TIME_RE.test(text);
}

/**
 * Execute symbolic constraint filtering with KITE's two-phase guard:
 *   1. Dead-value pruning: strips posting-backed filter values with zero postings
 *      before running or relaxing live constraints.
 *   2. Ordered relaxation (`RELAX_ORDER`): drops weakest constraints first while
 *      never relaxing `pinnedKeys` (e.g. multi-hop `$anchor` unit bindings) and
 *      never relaxing away the last remaining content anchor into a full-corpus scan.
 *
 * @param {Record<string, any>} queryConstraints
 * @param {{
 *   match: (constraints: Record<string, any>) => ReadonlyArray<string> | Set<string>,
 *   hasPostings?: (key: string, value: any) => boolean,
 *   relaxStep?: (constraints: Record<string, any>, key: string) => Record<string, any> | null
 * }} evaluators
 * @param {{
 *   minHits?: number,
 *   relaxOrder?: ReadonlyArray<string>,
 *   postingKeys?: ReadonlyArray<string>,
 *   pinnedKeys?: ReadonlyArray<string>,
 *   contentKeys?: ReadonlyArray<string>,
 *   requireContentAnchor?: boolean
 * }} [options={}]
 */
export function executeConstraintRelaxation(queryConstraints, evaluators, options = {}) {
    if (!evaluators || typeof evaluators.match !== 'function') {
        throw new TypeError('evaluators.match must be a function');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const minHits = typeof opts.minHits === 'number' && Number.isInteger(opts.minHits) && opts.minHits >= 1
        ? opts.minHits
        : 1;
    const relaxOrder = Array.isArray(opts.relaxOrder) ? opts.relaxOrder : KITE_DEFAULT_RELAX_ORDER;
    const postingKeys = new Set(
        Array.isArray(opts.postingKeys)
            ? opts.postingKeys
            : ['topics', 'kind', 'entities', 'obj', 'place', 'event']
    );
    const pinnedKeys = new Set(Array.isArray(opts.pinnedKeys) ? opts.pinnedKeys : ['units']);
    const contentKeys = new Set(
        Array.isArray(opts.contentKeys)
            ? opts.contentKeys
            : ['topics', 'entities', 'obj', 'place', 'event', 'kind', 'units', 'grep', 'grep_all', 'grepAll', 'entity_kind', 'entityKind']
    );
    const requireContentAnchor = opts.requireContentAnchor !== false;

    const cloneConstraints = (src) => {
        const out = {};
        if (!src || typeof src !== 'object') return out;
        for (const [k, v] of Object.entries(src)) {
            if (Array.isArray(v)) {
                out[k] = v.map((item) => (item && typeof item === 'object' ? { ...item } : item));
            } else if (v && typeof v === 'object') {
                out[k] = { ...v };
            } else {
                out[k] = v;
            }
        }
        return out;
    };

    const isConstraintActive = (c, key) => {
        if (!Object.prototype.hasOwnProperty.call(c, key)) return false;
        const v = c[key];
        if (v === null || v === undefined || v === '') return false;
        if (Array.isArray(v)) {
            if (key === 'time') return v.some((part) => typeof part === 'string' && part.trim() !== '');
            return v.length > 0;
        }
        return true;
    };

    const countContentAnchors = (c) => {
        let count = 0;
        for (const key of contentKeys) {
            if (isConstraintActive(c, key)) count += 1;
        }
        return count;
    };

    const defaultRelaxKey = (c, key) => {
        if (!isConstraintActive(c, key)) return null;
        const next = cloneConstraints(c);
        if (key === 'topics' && Array.isArray(next.topics)) {
            const hasClosed = next.topics.some(
                (t) => t && typeof t === 'object' && t.closure === false
            );
            if (hasClosed) {
                next.topics = next.topics.map((t) =>
                    (t && typeof t === 'object' ? { ...t, closure: true } : t)
                );
                return next;
            }
            next.topics = [];
            return next;
        }
        if (key === 'time') {
            next.time = ['', ''];
            return next;
        }
        if (Array.isArray(next[key])) {
            next[key] = [];
            return next;
        }
        next[key] = '';
        return next;
    };

    const normalizeMatchIds = (res) => {
        if (res instanceof Set) return Array.from(res, String).sort();
        if (Array.isArray(res)) return Array.from(new Set(res.map(String)));
        return [];
    };

    let active = cloneConstraints(queryConstraints);
    const hadContentOriginally = countContentAnchors(active) > 0;
    const trace = [];
    const prunedValues = {};

    // Phase 1: Dead-value pruning on posting-backed constraints
    if (typeof evaluators.hasPostings === 'function') {
        for (const key of Array.from(postingKeys).sort()) {
            if (!Array.isArray(active[key]) || active[key].length === 0) continue;
            const live = [];
            const dead = [];
            for (const val of active[key]) {
                if (evaluators.hasPostings(key, val)) {
                    live.push(val);
                } else {
                    dead.push(val);
                }
            }
            if (dead.length > 0) {
                if (pinnedKeys.has(key)) {
                    prunedValues[key] = dead;
                    trace.push({ stage: 'prune_dead', pruned: prunedValues });
                    trace.push({ stage: 'halt_pinned_dead_value', key, hits: 0 });
                    return {
                        ids: [],
                        activeConstraints: active,
                        prunedValues,
                        relaxedKeys: [],
                        exhausted: true,
                        trace
                    };
                }
                active[key] = live;
                prunedValues[key] = dead;
            }
        }
        if (Object.keys(prunedValues).length > 0) {
            trace.push({ stage: 'prune_dead', pruned: prunedValues });
        }
    }

    if (requireContentAnchor && hadContentOriginally && countContentAnchors(active) === 0) {
        trace.push({ stage: 'halt_empty_anchor', hits: 0 });
        return {
            ids: [],
            activeConstraints: active,
            prunedValues,
            relaxedKeys: [],
            exhausted: true,
            trace
        };
    }

    let ids = normalizeMatchIds(evaluators.match(cloneConstraints(active)));
    trace.push({ stage: 'initial_match', hits: ids.length });

    const relaxedKeys = [];
    if (ids.length < minHits) {
        for (const key of relaxOrder) {
            if (ids.length >= minHits) break;
            if (pinnedKeys.has(key) || !isConstraintActive(active, key)) continue;

            const candidate = typeof evaluators.relaxStep === 'function'
                ? evaluators.relaxStep(cloneConstraints(active), key)
                : defaultRelaxKey(active, key);
            if (!candidate) continue;

            if (requireContentAnchor && hadContentOriginally && countContentAnchors(candidate) === 0) {
                trace.push({ stage: 'skip_last_anchor', key });
                continue;
            }

            active = candidate;
            relaxedKeys.push(key);
            ids = normalizeMatchIds(evaluators.match(cloneConstraints(active)));
            trace.push({ stage: 'relax', key, hits: ids.length });
        }
    }

    return {
        ids,
        activeConstraints: active,
        prunedValues,
        relaxedKeys,
        exhausted: ids.length < minHits,
        trace
    };
}

/**
 * Dual-date + bounded speaker-label renderer.
 * When a fact's `eventDate` differs from its `sessionDate` and the text contains
 * relative phrasing (or `annotateAll: true`), annotates BOTH dates so downstream
 * readers do not double-shift relative time references.
 *
 * @param {{
 *   id?: string,
 *   text?: string,
 *   content?: string,
 *   eventDate?: string,
 *   sessionDate?: string,
 *   speaker?: string,
 *   src?: string | ReadonlyArray<string>
 * }} record
 * @param {{
 *   dualDate?: boolean,
 *   annotateAll?: boolean,
 *   speakerLabel?: boolean,
 *   maxSpeakerChars?: number
 * }} [options={}]
 */
export function renderDualDateFact(record, options = {}) {
    const rec = record && typeof record === 'object' ? record : {};
    const opts = options && typeof options === 'object' ? options : {};
    const dualDate = opts.dualDate !== false;
    const annotateAll = Boolean(opts.annotateAll);
    const speakerLabel = Boolean(opts.speakerLabel);
    const maxSpeakerChars = typeof opts.maxSpeakerChars === 'number'
        && Number.isFinite(opts.maxSpeakerChars)
        && Math.trunc(opts.maxSpeakerChars) >= 1
        ? Math.trunc(opts.maxSpeakerChars)
        : 32;

    const text = String(rec.text ?? rec.content ?? '').trim();
    const rawEvent = String(rec.eventDate ?? rec.event_date ?? '').trim();
    const rawSession = String(rec.sessionDate ?? rec.session_date ?? '').trim();
    const eventMatch = KITE_ISO_DATE_PREFIX_RE.exec(rawEvent);
    const sessionMatch = KITE_ISO_DATE_PREFIX_RE.exec(rawSession);
    const eventDate = eventMatch ? eventMatch[0] : '';
    const sessionDate = sessionMatch ? sessionMatch[0] : '';
    const hasRelativePhrase = hasRelativeTimePhrase(text);

    const datesDiffer = Boolean(eventDate && sessionDate && eventDate !== sessionDate);
    const dualDateApplied = Boolean(dualDate && datesDiffer && (annotateAll || hasRelativePhrase));
    const effectiveDate = eventDate || sessionDate;

    let dateTag = '';
    if (dualDateApplied) {
        dateTag = `[event: ${eventDate} | said: ${sessionDate}]`;
    } else if (effectiveDate) {
        dateTag = `[${effectiveDate}]`;
    }

    const idPart = rec.id !== undefined && rec.id !== null && String(rec.id).trim() !== ''
        ? `(${String(rec.id).trim()})`
        : '';
    const srcArr = Array.isArray(rec.src)
        ? rec.src.map((s) => String(s).trim()).filter(Boolean)
        : (typeof rec.src === 'string' ? rec.src.trim().split(/\s+/).filter(Boolean) : []);
    const srcPart = srcArr.length > 0 ? `(src=${srcArr.join(' ')})` : '';

    let body = text;
    if (speakerLabel && rec.speaker) {
        const cleanSpeaker = String(rec.speaker).replace(/\s+/g, ' ').trim().slice(0, maxSpeakerChars);
        if (cleanSpeaker) {
            body = `${cleanSpeaker}: ${body}`;
        }
    }

    const prefix = [dateTag, idPart, srcPart].filter(Boolean).join(' ');
    const rendered = prefix ? `${prefix} ${body}`.trim() : body;

    return {
        rendered,
        dualDateApplied,
        hasRelativePhrase,
        effectiveDate
    };
}

/**
 * Normalize a governed vocabulary / entity code (lowercase ASCII + CJK, `_` separator).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeVocabCode(value) {
    const s = String(value ?? '').trim().toLowerCase();
    return s.replace(/[^a-z0-9_\u4e00-\u9fff]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Create a governed Topic DAG with admission caps, candidate->canonical promotion,
 * acyclicity invariants, consolidation proposals, and deterministic merge rewrite maps.
 *
 * @param {{
 *   admissionK?: number,
 *   promoteUnits?: number,
 *   promoteBuckets?: number,
 *   poolMax?: number
 * }} [options={}]
 */
export function createGovernedTopicDag(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const admissionK = typeof opts.admissionK === 'number' && Number.isInteger(opts.admissionK) && opts.admissionK > 0
        ? opts.admissionK
        : 5;
    const promoteUnits = typeof opts.promoteUnits === 'number' && Number.isInteger(opts.promoteUnits) && opts.promoteUnits > 0
        ? opts.promoteUnits
        : 3;
    const promoteBuckets = typeof opts.promoteBuckets === 'number' && Number.isInteger(opts.promoteBuckets) && opts.promoteBuckets > 0
        ? opts.promoteBuckets
        : 2;
    const defaultPoolMax = typeof opts.poolMax === 'number' && Number.isInteger(opts.poolMax) && opts.poolMax > 0
        ? opts.poolMax
        : 60;

    const topics = new Map(); // code -> { code, parents: Set, status, aliases: Set, born, usage: Map }
    const aliasToTopic = new Map();
    const oplog = [];

    function assertAcyclic() {
        const color = new Map(); // 0=unvisited, 1=visiting, 2=done
        const sortedKeys = Array.from(topics.keys()).sort();
        for (const start of sortedKeys) {
            if ((color.get(start) || 0) !== 0) continue;
            const stack = [{ code: start, parents: null, idx: 0 }];
            while (stack.length > 0) {
                const frame = stack[stack.length - 1];
                if (frame.parents === null) {
                    color.set(frame.code, 1);
                    const t = topics.get(frame.code);
                    frame.parents = t ? Array.from(t.parents).sort() : [];
                }
                if (frame.idx >= frame.parents.length) {
                    color.set(frame.code, 2);
                    stack.pop();
                    continue;
                }
                const p = frame.parents[frame.idx++];
                if (!topics.has(p)) continue;
                const st = color.get(p) || 0;
                if (st === 1) throw new Error(`taxonomy cycle at ${p}`);
                if (st === 0) {
                    stack.push({ code: p, parents: null, idx: 0 });
                }
            }
        }
    }

    function childrenOf(code) {
        const out = [];
        for (const [c, t] of topics.entries()) {
            if (t.parents.has(code)) out.push(c);
        }
        return out.sort();
    }

    function resolveTopic(surface) {
        const s = normalizeVocabCode(surface);
        if (!s) return null;
        const direct = topics.get(s);
        if (direct && direct.status !== 'deprecated') return s;
        return aliasToTopic.get(s) ?? null;
    }

    function touchTopic(code, unitId, bucket = '') {
        const t = topics.get(code);
        if (t && unitId) {
            t.usage.set(String(unitId), String(bucket ?? ''));
        }
    }

    return {
        defineRoot(code) {
            const norm = normalizeVocabCode(code);
            if (!norm) throw new Error('root topic code must be non-empty');
            if (topics.has(norm)) return norm;
            topics.set(norm, {
                code: norm,
                parents: new Set(),
                status: 'canonical',
                aliases: new Set(),
                born: '',
                usage: new Map()
            });
            oplog.push(`define_root ${norm}`);
            return norm;
        },

        resolveTopic,

        proposeTopic(code, parent, unitId, bucket = '') {
            const norm = normalizeVocabCode(code);
            const normParent = normalizeVocabCode(parent);
            const unit = String(unitId ?? '').trim();
            if (!norm) return null;

            const existing = resolveTopic(norm);
            if (existing) {
                touchTopic(existing, unit, bucket);
                return existing;
            }
            const parentCode = resolveTopic(normParent);
            if (!parentCode) return null; // orphan proposals are rejected

            let admittedThisUnit = 0;
            if (unit) {
                for (const t of topics.values()) {
                    if (t.born === unit) admittedThisUnit += 1;
                }
            }
            if (unit && admittedThisUnit >= admissionK) {
                touchTopic(parentCode, unit, bucket);
                return parentCode; // over per-unit admission cap -> fold into parent
            }

            const usage = new Map();
            if (unit) usage.set(unit, String(bucket ?? ''));
            topics.set(norm, {
                code: norm,
                parents: new Set([parentCode]),
                status: 'candidate',
                aliases: new Set(),
                born: unit,
                usage
            });
            oplog.push(`propose ${norm} < ${parentCode} @${unit}`);
            return norm;
        },

        aliasTopic(surface, targetCode) {
            const s = normalizeVocabCode(surface);
            const code = normalizeVocabCode(targetCode);
            if (!s) throw new Error('alias surface must be non-empty');
            const t = topics.get(code);
            if (!t) throw new Error(`alias target missing: ${code}`);
            if (topics.has(s) && s !== code) {
                throw new Error(`alias conflicts with existing topic code: ${s}`);
            }
            if (s !== code) {
                t.aliases.add(s);
                aliasToTopic.set(s, code);
                oplog.push(`alias ${s} -> ${code}`);
            }
        },

        downset(code, { maxDepth = 3, maxWidth = 40, includeCandidates = false } = {}) {
            const root = normalizeVocabCode(code);
            if (!topics.has(root)) return [];
            const boundedWidth = Math.max(1, Number.isInteger(maxWidth) ? maxWidth : 40);
            const boundedDepth = Math.max(0, Number.isInteger(maxDepth) ? maxDepth : 3);
            const out = new Set([root]);
            let frontier = [root];

            for (let depth = 0; depth < boundedDepth && frontier.length > 0; depth++) {
                const nextSet = new Set();
                for (const c of frontier) {
                    for (const ch of childrenOf(c)) {
                        const t = topics.get(ch);
                        if (!t || t.status === 'deprecated') continue;
                        if (t.status === 'candidate' && !includeCandidates) continue;
                        if (!out.has(ch)) nextSet.add(ch);
                    }
                }
                const remaining = boundedWidth - out.size;
                if (remaining <= 0) break;
                const sortedNext = Array.from(nextSet).sort();
                const admitted = sortedNext.slice(0, remaining);
                for (const item of admitted) out.add(item);
                if (admitted.length < sortedNext.length) break;
                frontier = admitted;
            }
            return Array.from(out).sort();
        },

        runPromotionPass() {
            const promoted = [];
            for (const c of Array.from(topics.keys()).sort()) {
                const t = topics.get(c);
                if (t.status !== 'candidate') continue;
                const distinctBuckets = new Set(Array.from(t.usage.values()).filter((b) => b !== ''));
                if (t.usage.size >= promoteUnits && distinctBuckets.size >= promoteBuckets) {
                    t.status = 'canonical';
                    promoted.push(c);
                    oplog.push(`promote ${c}`);
                }
            }
            return promoted;
        },

        hasConsolidationPressure(poolMax = defaultPoolMax) {
            let count = 0;
            for (const t of topics.values()) {
                if (t.status === 'candidate') count += 1;
            }
            return count > poolMax;
        },

        proposeTopicMerges({ minShared = 2 } = {}) {
            const byParent = new Map();
            for (const t of topics.values()) {
                if (t.status !== 'candidate') continue;
                for (const p of t.parents) {
                    if (!byParent.has(p)) byParent.set(p, []);
                    byParent.get(p).push(t);
                }
            }
            const seen = new Set();
            const pairs = [];
            for (const group of byParent.values()) {
                group.sort((a, b) => (a.code < b.code ? -1 : 1));
                for (let i = 0; i < group.length; i++) {
                    for (let j = i + 1; j < group.length; j++) {
                        const a = group[i];
                        const b = group[j];
                        const key = `${a.code}\0${b.code}`;
                        if (seen.has(key)) continue;
                        let shared = 0;
                        for (const u of a.usage.keys()) {
                            if (b.usage.has(u)) shared += 1;
                        }
                        const affix = a.code.startsWith(b.code)
                            || b.code.startsWith(a.code)
                            || a.code.endsWith(b.code)
                            || b.code.endsWith(a.code);
                        if (shared >= minShared || affix) {
                            seen.add(key);
                            pairs.push([a.code, b.code]);
                        }
                    }
                }
            }
            pairs.sort((p1, p2) => (p1[0] !== p2[0] ? (p1[0] < p2[0] ? -1 : 1) : (p1[1] < p2[1] ? -1 : 1)));
            return pairs;
        },

        mergeTopics(losers, winner) {
            const winCode = normalizeVocabCode(winner);
            if (!topics.has(winCode)) throw new Error(`merge winner missing: ${winCode}`);

            // Snapshot for atomic rollback if merge would induce a cycle
            const backupTopics = new Map();
            for (const [k, t] of topics.entries()) {
                backupTopics.set(k, {
                    code: t.code,
                    parents: new Set(t.parents),
                    status: t.status,
                    aliases: new Set(t.aliases),
                    born: t.born,
                    usage: new Map(t.usage)
                });
            }
            const backupAliases = new Map(aliasToTopic);
            const backupOplogLen = oplog.length;

            try {
                const rewrite = {};
                const winObj = topics.get(winCode);
                for (const rawLo of (Array.isArray(losers) ? losers : [])) {
                    const lo = normalizeVocabCode(rawLo);
                    if (!lo || lo === winCode || !topics.has(lo)) continue;
                    const loObj = topics.get(lo);
                    for (const ch of childrenOf(lo)) {
                        const chObj = topics.get(ch);
                        chObj.parents.delete(lo);
                        if (ch === winCode) {
                            for (const gp of loObj.parents) {
                                if (gp !== winCode && gp !== lo && topics.has(gp)) {
                                    chObj.parents.add(gp);
                                }
                            }
                        } else {
                            chObj.parents.add(winCode);
                        }
                    }
                    for (const [u, b] of loObj.usage.entries()) {
                        winObj.usage.set(u, b);
                    }
                    const newAliases = new Set([...loObj.aliases, lo]);
                    for (const a of newAliases) {
                        if (a !== winCode) {
                            winObj.aliases.add(a);
                            aliasToTopic.set(a, winCode);
                        }
                    }
                    for (const [surf, tgt] of aliasToTopic.entries()) {
                        if (tgt === lo) aliasToTopic.set(surf, winCode);
                    }
                    topics.delete(lo);
                    rewrite[lo] = winCode;
                    oplog.push(`merge ${lo} -> ${winCode}`);
                }
                assertAcyclic();
                return rewrite;
            } catch (err) {
                topics.clear();
                for (const [k, v] of backupTopics.entries()) topics.set(k, v);
                aliasToTopic.clear();
                for (const [k, v] of backupAliases.entries()) aliasToTopic.set(k, v);
                oplog.length = backupOplogLen;
                throw err;
            }
        },

        checkInvariants() {
            const problems = [];
            try {
                assertAcyclic();
            } catch (err) {
                problems.push(err.message);
            }
            for (const c of Array.from(topics.keys()).sort()) {
                const t = topics.get(c);
                for (const p of Array.from(t.parents).sort()) {
                    if (!topics.has(p)) problems.push(`missing parent ${p} of ${c}`);
                }
                if (t.status === 'candidate' && t.parents.size === 0) {
                    problems.push(`orphan candidate ${c}`);
                }
            }
            for (const s of Array.from(aliasToTopic.keys()).sort()) {
                const c = aliasToTopic.get(s);
                if (!topics.has(c)) problems.push(`dangling topic alias ${s}->${c}`);
                if (topics.has(s)) problems.push(`topic alias conflicts with topic code ${s}`);
            }
            return problems;
        },

        renderTree({ maxLines = 200, includeCandidates = true } = {}) {
            if (maxLines <= 0) return '';
            const childrenMap = new Map();
            const roots = [];
            for (const [c, t] of topics.entries()) {
                if (t.parents.size === 0 && t.status !== 'deprecated') {
                    roots.push(c);
                }
                for (const p of t.parents) {
                    if (!childrenMap.has(p)) childrenMap.set(p, []);
                    childrenMap.get(p).push(c);
                }
            }
            roots.sort();
            for (const list of childrenMap.values()) list.sort();

            const lines = [];
            const stack = [];
            for (let i = roots.length - 1; i >= 0; i--) {
                stack.push({ code: roots[i], depth: 0 });
            }
            while (stack.length > 0 && lines.length < maxLines) {
                const { code, depth } = stack.pop();
                const t = topics.get(code);
                if (!t || t.status === 'deprecated') continue;
                if (t.status === 'candidate' && !includeCandidates) continue;
                lines.push(`${'  '.repeat(depth)}${code}${t.status === 'candidate' ? '?' : ''}`);
                const children = childrenMap.get(code);
                if (children && children.length > 0 && lines.length < maxLines) {
                    for (let i = children.length - 1; i >= 0; i--) {
                        stack.push({ code: children[i], depth: depth + 1 });
                    }
                }
            }
            return lines.join('\n');
        },

        snapshot() {
            const topicList = {};
            for (const c of Array.from(topics.keys()).sort()) {
                const t = topics.get(c);
                topicList[c] = {
                    code: t.code,
                    status: t.status,
                    parents: Array.from(t.parents).sort(),
                    aliases: Array.from(t.aliases).sort(),
                    born: t.born,
                    usage: Object.fromEntries(Array.from(t.usage.entries()).sort())
                };
            }
            return {
                topics: topicList,
                aliases: Object.fromEntries(Array.from(aliasToTopic.entries()).sort()),
                oplog: [...oplog]
            };
        }
    };
}

/**
 * Deterministic entity alias-merge proposals with KITE's digit guardrail.
 * Codes containing digits represent values (prices, model numbers, versions,
 * dosages) where a 1-character difference changes the fact rather than spelling,
 * so they are strictly excluded from merge proposals.
 *
 * @param {ReadonlyArray<string>} entityCodes
 * @param {{ minLen?: number, minContainLen?: number, minHammingLen?: number }} [options={}]
 * @returns {Array<{ pair: [string, string], reason: 'containment' | 'hamming_1' }>}
 */
export function proposeEntityMerges(entityCodes = [], options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const minLen = typeof opts.minLen === 'number' && Number.isInteger(opts.minLen) && opts.minLen >= 1
        ? opts.minLen
        : 2;
    const minContainLen = typeof opts.minContainLen === 'number' && Number.isInteger(opts.minContainLen) && opts.minContainLen >= 1
        ? opts.minContainLen
        : 3;
    const minHammingLen = typeof opts.minHammingLen === 'number' && Number.isInteger(opts.minHammingLen) && opts.minHammingLen >= 1
        ? opts.minHammingLen
        : 4;

    if (!Array.isArray(entityCodes)) return [];
    const cleaned = Array.from(
        new Set(
            entityCodes
                .map((c) => normalizeVocabCode(c))
                .filter((c) => c.length >= minLen && !/\d/.test(c))
        )
    ).sort();

    const proposals = [];
    for (let i = 0; i < cleaned.length; i++) {
        const a = cleaned[i];
        for (let j = i + 1; j < cleaned.length; j++) {
            const b = cleaned[j];
            if (a.includes(b) || b.includes(a)) {
                if (Math.min(a.length, b.length) >= minContainLen) {
                    proposals.push({ pair: [a, b], reason: 'containment' });
                }
            } else if (a.length === b.length && a.length >= minHammingLen) {
                let diff = 0;
                for (let k = 0; k < a.length; k++) {
                    if (a[k] !== b[k]) {
                        diff += 1;
                        if (diff > 1) break;
                    }
                }
                if (diff === 1) {
                    proposals.push({ pair: [a, b], reason: 'hamming_1' });
                }
            }
        }
    }
    return proposals;
}
