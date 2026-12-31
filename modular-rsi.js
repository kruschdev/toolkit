/**
 * @module modular-rsi
 * @description Modular and Continual Recursive Harness Self-Improvement based on:
 * - "ModularRSI: Modular and Generalizable Recursive Harness Self-Improvement"
 *   (arXiv: 2609.14857 - Wu, Ren, Li et al., September 2026)
 * - "Self-Improvement Memory Enables Continual Recursive Self-Improvement"
 *   (arXiv: 2611.18856 - Yu, Xia, Pan et al., November 2026)
 * - "GUARD: Stabilizing Recursive Self-Improvement with Regret Guidance"
 *   (arXiv: 2611.23476 - Zhang, Kang, Ming et al., November 2026)
 *
 * Decomposes agent harnesses into 5 independently evolvable functional modules:
 * 1. AgentLoop: execution pacing, step quotas, loop detection, and retry policies.
 * 2. ToolUse: schema validation, parameter repair, and fallback logic.
 * 3. ObservationManagement: noise reduction, log truncation, and relevance filtering.
 * 4. ContextManagement: lifecycle transitions, memory retrieval gating, and budget enforcement.
 * 5. TaskCompletionDetection: outcome verification, stopping criteria audits, and premature termination prevention.
 *
 * Pairs contrastive trajectory attribution with Self-Improvement Memory (SIM) and
 * GUARD's deterministic stabilization primitives (paired directional criterion regret,
 * Soft-HURT non-regressive promotion gating, and bounded deduplicated rejection ledgers)
 * so outer-loop harness optimizers retain provenance and prevent regression/forgetting
 * across continual transitions without retraining weights.
 */

/**
 * Standard module keys in a ModularRSI harness.
 */
export const RSI_MODULES = Object.freeze({
    AGENT_LOOP: 'AgentLoop',
    TOOL_USE: 'ToolUse',
    OBSERVATION_MGMT: 'ObservationManagement',
    CONTEXT_MGMT: 'ContextManagement',
    TASK_COMPLETION: 'TaskCompletionDetection'
});

/**
 * Default configurations for each of the 5 functional harness modules.
 */
export const DEFAULT_HARNESS_SPECS = Object.freeze({
    [RSI_MODULES.AGENT_LOOP]: {
        version: 1,
        maxIterations: 20,
        iterationPacingMs: 0,
        stopOnUnhandledError: false,
        maxConsecutiveErrors: 3,
        circuitBreakerThreshold: 5
    },
    [RSI_MODULES.TOOL_USE]: {
        version: 1,
        enforceSchemaTypes: true,
        autoCoerceJsonStrings: true,
        allowUnknownParams: false,
        retryOnMalformedArgs: true,
        maxToolRetries: 2
    },
    [RSI_MODULES.OBSERVATION_MGMT]: {
        version: 1,
        maxObservationBytes: 4096,
        stripAnsiCodes: true,
        truncateMiddle: true,
        relevanceFilter: false
    },
    [RSI_MODULES.CONTEXT_MGMT]: {
        version: 1,
        maxContextTokens: 16384,
        evictIntermediateReasoning: true,
        retrievalGateThreshold: 0.72,
        preserveSystemPrompt: true
    },
    [RSI_MODULES.TASK_COMPLETION]: {
        version: 1,
        requireDeterministicVerdict: true,
        verifyAllSubtasksComplete: true,
        preventZeroStepSuccess: true,
        minimumConfidenceScore: 0.80
    }
});

/**
 * Continual RSI (CRSI) transfer modes from arXiv:2611.18856 (§3.3).
 */
export const SIM_TRANSFER_MODES = Object.freeze({
    COLD_START: 'cold_start',
    HARNESS_TRANSFER: 'harness_transfer',
    PROBLEM_ONLY: 'problem_only',
    FULL_SIM: 'full_sim'
});

/**
 * Self-Improvement Memory context rendering modes incorporating arXiv:2611.28244
 * ("Demystifying the Autoresearch Harness: How Context and Skills Shape Self-Evolving Agents"):
 * - `full`: untruncated SIM JSON record (default backward-compatible mode).
 * - `folded`: individually addressable compact attempt index (`P1@R1.2`) + expanded active tail.
 * - `rolling_summary`: lossy rolling aggregate summary + recency truncation baseline.
 */
export const SIM_CONTEXT_MODES = Object.freeze({
    FULL: 'full',
    FOLDED: 'folded',
    ROLLING_SUMMARY: 'rolling_summary'
});

/**
 * Trajectory-level failure-localization trigger reasons for SPLICE bounded-option replay
 * (arXiv:2611.34777 — trajectory-level localization without engine KV/state mutation).
 */
export const SPLICE_TRIGGER_REASONS = Object.freeze({
    TOOL_ERROR: 'tool_error',
    VERIFY_FAILURE: 'verify_failure',
    PREMATURE_COMMIT_ORACLE_FAIL: 'premature_commit_oracle_fail',
    PHASE_STALL: 'phase_stall',
    CONTEXT_OVERFLOW: 'context_overflow',
    NONE: 'none'
});

/**
 * DetourBench trajectory efficiency classifications relative to exact minimum-action bounds
 * and post-run residual work (arXiv:2611.20844).
 */
export const DETOUR_EFFICIENCY_CLASSES = Object.freeze({
    OPTIMAL: 'optimal',
    BOUNDED_DETOUR: 'bounded_detour',
    STOPPED_SHORT: 'stopped_short',
    WANDERING_EXHAUSTED: 'wandering_exhausted'
});

/**
 * Canonical Proposer & Selector SIM guidance rules from arXiv:2611.18856 (Appendix D.2).
 */
export const SIM_GUIDANCE_RULES = Object.freeze([
    'Treat entries as prior experience, with flexibility to choose a different edit.',
    'Check the domain, benchmark, and model behind each entry.',
    'Start with an existing diagnosis when it explains the current failure.',
    'Reuse the rationale and reassess the edit after a benchmark or model change.',
    'Revise, replace, or override a harness modification when new evidence warrants it.',
    'Revisit a tested direction only when new evidence justifies it.',
    'Create a new problem entry when existing diagnoses do not explain the failure.',
    'Give task-specific evidence more weight in similar settings and less when both benchmark and model change.'
]);

function normalizeRootCauseKey(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function uniqueStringList(items) {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of items) {
        if (raw === null || raw === undefined) continue;
        const val = String(raw).trim();
        if (!val || seen.has(val)) continue;
        seen.add(val);
        out.push(val);
    }
    return out;
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

/**
 * Creates a Self-Improvement Memory (SIM) store for outer-loop harness optimization
 * (Proposer & Selector) across continual dataset and policy-model transitions (arXiv:2611.18856).
 *
 * Schema follows Appendix D.3:
 * `{ next_id, carried_from, aliases, problems: [{ id, name, opened_round, attempts[] }] }`
 *
 * @param {Object} [initialState={}]
 * @returns {Object} SelfImprovementMemory instance.
 */
export function createSelfImprovementMemory(initialState = {}) {
    let nextId = Number.isInteger(initialState.next_id) && initialState.next_id >= 1
        ? initialState.next_id
        : 1;
    let carriedFrom = initialState.carried_from ? cloneJson(initialState.carried_from) : null;
    const aliases = Object.create(null);
    if (initialState.aliases && typeof initialState.aliases === 'object' && !Array.isArray(initialState.aliases)) {
        for (const [k, v] of Object.entries(initialState.aliases)) {
            if (typeof v === 'string' && v.trim()) {
                aliases[k] = v.trim();
            }
        }
    }
    const problems = [];
    const lessonUsage = new Map();

    function getProblemLastActiveRound(problem) {
        let bestRound = Number.isInteger(problem.opened_round) ? problem.opened_round : 0;
        for (const a of problem.attempts) {
            if (Array.isArray(a.fixed) && a.fixed.length > 0 && Number.isInteger(a.round)) {
                bestRound = Math.max(bestRound, a.round);
            }
        }
        const meta = lessonUsage.get(problem.id);
        if (meta && Number.isInteger(meta.lastUsedRound)) {
            bestRound = Math.max(bestRound, meta.lastUsedRound);
        }
        return bestRound;
    }

    function getCurrentMaxRound() {
        let maxR = 0;
        for (const p of problems) {
            if (Number.isInteger(p.opened_round)) maxR = Math.max(maxR, p.opened_round);
            for (const a of p.attempts) {
                if (Number.isInteger(a.round)) maxR = Math.max(maxR, a.round);
            }
            const meta = lessonUsage.get(p.id);
            if (meta && Number.isInteger(meta.lastUsedRound)) {
                maxR = Math.max(maxR, meta.lastUsedRound);
            }
        }
        return maxR;
    }

    function allocateProblemId() {
        while (
            Object.hasOwn(aliases, `P${nextId}`) ||
            problems.some((entry) => entry.id === `P${nextId}`)
        ) {
            nextId += 1;
        }
        const id = `P${nextId}`;
        nextId += 1;
        return id;
    }

    function resolveProblemId(idOrAlias) {
        if (!idOrAlias || typeof idOrAlias !== 'string') return null;
        let cur = idOrAlias.trim();
        const visited = new Set();
        while (Object.hasOwn(aliases, cur) && typeof aliases[cur] === 'string') {
            if (visited.has(cur)) break;
            visited.add(cur);
            cur = aliases[cur];
        }
        return cur;
    }

    function findProblemIndex(idOrName) {
        if (!idOrName) return -1;
        const resolvedId = resolveProblemId(String(idOrName));
        const byId = problems.findIndex((p) => p.id === resolvedId);
        if (byId !== -1) return byId;
        const targetKey = normalizeRootCauseKey(idOrName);
        if (!targetKey) return -1;
        return problems.findIndex((p) => normalizeRootCauseKey(p.name) === targetKey);
    }

    function normalizeAttemptRecord(raw = {}) {
        const predicted = uniqueStringList(raw.predicted);
        const hasAfterPassed = Array.isArray(raw.afterPassed);
        const afterSet = hasAfterPassed ? new Set(uniqueStringList(raw.afterPassed)) : null;
        const beforeSet = Array.isArray(raw.beforePassed) ? new Set(uniqueStringList(raw.beforePassed)) : null;

        let fixed;
        if (Array.isArray(raw.fixed)) {
            fixed = uniqueStringList(raw.fixed);
        } else if (afterSet) {
            const predictedFixed = predicted.filter((t) => afterSet.has(t));
            const newlyFixed = beforeSet
                ? [...afterSet].filter((t) => !beforeSet.has(t) && !predictedFixed.includes(t))
                : [];
            fixed = [...predictedFixed, ...newlyFixed];
        } else {
            fixed = [];
        }

        let missed;
        if (Array.isArray(raw.missed)) {
            missed = uniqueStringList(raw.missed);
        } else if (afterSet) {
            missed = predicted.filter((t) => !afterSet.has(t));
        } else {
            const fixedSet = new Set(fixed);
            missed = raw.computeMissedFromFixed ? predicted.filter((t) => !fixedSet.has(t)) : [];
        }

        const passed = typeof raw.passed === 'number'
            ? raw.passed
            : (afterSet ? afterSet.size : 0);
        const total = typeof raw.total === 'number'
            ? raw.total
            : Math.max(passed, predicted.length);

        return {
            round: Number.isInteger(raw.round) ? raw.round : 0,
            sample: Number.isInteger(raw.sample) ? raw.sample : 0,
            accepted: raw.accepted !== false,
            backfilled: Boolean(raw.backfilled),
            what: String(raw.what || raw.modification || '').trim(),
            rationale: String(raw.rationale || '').trim(),
            files: uniqueStringList(raw.files),
            predicted,
            fixed,
            missed,
            passed,
            total,
            domain: String(raw.domain || 'default').trim(),
            benchmark: raw.benchmark ? String(raw.benchmark).trim() : null,
            policyModel: raw.policyModel ? String(raw.policyModel).trim() : null,
            moduleName: raw.moduleName ? String(raw.moduleName).trim() : null,
            ...(typeof raw.originAttemptId === 'string' && raw.originAttemptId.trim()
                ? { originAttemptId: raw.originAttemptId.trim() }
                : {}),
            ...(Array.isArray(raw.aliasAttemptIds) && raw.aliasAttemptIds.length > 0
                ? { aliasAttemptIds: uniqueStringList(raw.aliasAttemptIds) }
                : {}),
            timestamp: raw.timestamp ? String(raw.timestamp) : new Date().toISOString()
        };
    }

    if (Array.isArray(initialState.problems)) {
        for (const rawProblem of initialState.problems) {
            if (!rawProblem || typeof rawProblem !== 'object') continue;
            const name = String(rawProblem.name || rawProblem.rootCause || '').trim();
            if (!name) continue;
            const openedRound = Number.isInteger(rawProblem.opened_round) ? rawProblem.opened_round : 0;
            const incomingAttempts = Array.isArray(rawProblem.attempts)
                ? rawProblem.attempts.map((a) => normalizeAttemptRecord(a))
                : [];

            // Deterministic identical root-cause deduplication on load (§3.2 & Appendix D.1)
            const existingIdx = problems.findIndex((p) => normalizeRootCauseKey(p.name) === normalizeRootCauseKey(name));
            if (existingIdx !== -1) {
                const target = problems[existingIdx];
                const sourceId = rawProblem.id ? String(rawProblem.id).trim() : null;
                if (sourceId && sourceId !== target.id) {
                    aliases[sourceId] = target.id;
                }
                target.opened_round = Math.min(target.opened_round, openedRound);
                const targetByKey = new Map();
                for (const existingAttempt of target.attempts) {
                    const key = `${existingAttempt.round}.${existingAttempt.sample}`;
                    if (!targetByKey.has(key)) targetByKey.set(key, []);
                    targetByKey.get(key).push(existingAttempt);
                }
                const sourceCountByKey = new Map();
                for (const srcAttempt of incomingAttempts) {
                    const key = `${srcAttempt.round}.${srcAttempt.sample}`;
                    sourceCountByKey.set(key, (sourceCountByKey.get(key) || 0) + 1);
                }
                const mergedIncoming = incomingAttempts.map((srcAttempt) => {
                    const key = `${srcAttempt.round}.${srcAttempt.sample}`;
                    const colliding = targetByKey.get(key);
                    if (colliding && colliding.length === 1) {
                        const tAttempt = colliding[0];
                        const targetCoordId = `${target.id}@R${tAttempt.round}.${tAttempt.sample}`;
                        if (!tAttempt.originAttemptId) {
                            tAttempt.originAttemptId = targetCoordId;
                        } else if (tAttempt.originAttemptId.toLowerCase() !== targetCoordId.toLowerCase()) {
                            const prevAliases = Array.isArray(tAttempt.aliasAttemptIds) ? tAttempt.aliasAttemptIds : [];
                            if (!prevAliases.some((id) => typeof id === 'string' && id.toLowerCase() === targetCoordId.toLowerCase())) {
                                tAttempt.aliasAttemptIds = [...prevAliases, targetCoordId];
                            }
                        }
                    } else if (colliding && colliding.length > 1) {
                        for (const tAttempt of colliding) {
                            if (!tAttempt.originAttemptId) {
                                tAttempt.originAttemptId = `${target.id}@R${tAttempt.round}.${tAttempt.sample}`;
                            }
                        }
                    }
                    if (sourceId && sourceId !== target.id) {
                        const sourceCoordId = `${sourceId}@R${srcAttempt.round}.${srcAttempt.sample}`;
                        if (!srcAttempt.originAttemptId) {
                            return {
                                ...srcAttempt,
                                originAttemptId: sourceCoordId
                            };
                        }
                        if (
                            sourceCountByKey.get(key) === 1 &&
                            srcAttempt.originAttemptId.toLowerCase() !== sourceCoordId.toLowerCase()
                        ) {
                            const prevAliases = Array.isArray(srcAttempt.aliasAttemptIds) ? srcAttempt.aliasAttemptIds : [];
                            if (!prevAliases.some((id) => typeof id === 'string' && id.toLowerCase() === sourceCoordId.toLowerCase())) {
                                return {
                                    ...srcAttempt,
                                    aliasAttemptIds: [...prevAliases, sourceCoordId]
                                };
                            }
                        }
                    }
                    return srcAttempt;
                });
                for (let i = 0; i < mergedIncoming.length; i += 1) {
                    target.attempts.push(mergedIncoming[i]);
                }
                if (
                    Number.isInteger(rawProblem.last_used_round) ||
                    Number.isInteger(rawProblem.usage_count)
                ) {
                    const prevMeta = lessonUsage.get(target.id) || {
                        lastUsedRound: target.opened_round,
                        usageCount: 0
                    };
                    lessonUsage.set(target.id, {
                        lastUsedRound: Number.isInteger(rawProblem.last_used_round)
                            ? Math.max(prevMeta.lastUsedRound, rawProblem.last_used_round)
                            : prevMeta.lastUsedRound,
                        usageCount: Number.isInteger(rawProblem.usage_count) && rawProblem.usage_count >= 0
                            ? prevMeta.usageCount + rawProblem.usage_count
                            : prevMeta.usageCount
                    });
                }
            } else {
                const id = rawProblem.id ? String(rawProblem.id).trim() : allocateProblemId();
                const matchNum = /^P(\d+)$/i.exec(id);
                if (matchNum) {
                    nextId = Math.max(nextId, Number(matchNum[1]) + 1);
                }
                problems.push({
                    id,
                    name,
                    opened_round: openedRound,
                    attempts: incomingAttempts
                });
                if (
                    Number.isInteger(rawProblem.last_used_round) ||
                    Number.isInteger(rawProblem.usage_count)
                ) {
                    lessonUsage.set(id, {
                        lastUsedRound: Number.isInteger(rawProblem.last_used_round)
                            ? rawProblem.last_used_round
                            : openedRound,
                        usageCount: Number.isInteger(rawProblem.usage_count) && rawProblem.usage_count >= 0
                            ? rawProblem.usage_count
                            : 0
                    });
                }
            }
        }
    }

    return {
        /**
         * Resolves an entry ID through any merged aliases (e.g., `P6 -> P5`).
         * @param {string} idOrAlias
         * @returns {string|null}
         */
        resolveProblemId,

        /**
         * Records a selected harness modification attempt into SIM (`U(M_t, e_t)` in §3.2).
         * Per Eq. (3), unaccepted candidates (`accepted: false`) leave SIM unchanged unless
         * `includeRejected: true` is explicitly supplied; accepted candidates are recorded
         * even when predicted task fixes miss or overall scores regress.
         *
         * @param {Object} attemptInput
         * @returns {{ updated: boolean, problemId: string|null, createdNewProblem: boolean, attempt: Object|null }}
         */
        recordAttempt(attemptInput = {}) {
            if (!attemptInput || typeof attemptInput !== 'object') {
                throw new Error('[SIM] recordAttempt requires an attempt object.');
            }

            if (attemptInput.accepted === false && attemptInput.includeRejected !== true) {
                return { updated: false, problemId: null, createdNewProblem: false, attempt: null };
            }

            const attempt = normalizeAttemptRecord({
                ...attemptInput,
                computeMissedFromFixed: Array.isArray(attemptInput.fixed) && !Array.isArray(attemptInput.missed)
            });

            let targetIdx = -1;
            if (attemptInput.problemId) {
                const resolved = resolveProblemId(String(attemptInput.problemId));
                targetIdx = problems.findIndex((p) => p.id === resolved);
            }

            const rootCause = String(attemptInput.rootCause || attemptInput.name || '').trim();
            if (targetIdx === -1 && rootCause) {
                targetIdx = problems.findIndex(
                    (p) => normalizeRootCauseKey(p.name) === normalizeRootCauseKey(rootCause)
                );
            }

            let createdNewProblem = false;
            if (targetIdx === -1) {
                if (!rootCause) {
                    throw new Error('[SIM] New problem entry requires a non-empty `rootCause` (or existing `problemId`).');
                }
                const id = allocateProblemId();
                problems.push({
                    id,
                    name: rootCause,
                    opened_round: attempt.round,
                    attempts: [attempt]
                });
                lessonUsage.set(id, {
                    lastUsedRound: attempt.round,
                    usageCount: attempt.fixed.length > 0 ? 1 : 0
                });
                targetIdx = problems.length - 1;
                createdNewProblem = true;
            } else {
                problems[targetIdx].attempts.push(attempt);
                if (attempt.fixed.length > 0) {
                    const pid = problems[targetIdx].id;
                    const prev = lessonUsage.get(pid) || {
                        lastUsedRound: problems[targetIdx].opened_round,
                        usageCount: 0
                    };
                    lessonUsage.set(pid, {
                        lastUsedRound: Math.max(prev.lastUsedRound, attempt.round),
                        usageCount: prev.usageCount + 1
                    });
                }
            }

            return {
                updated: true,
                problemId: problems[targetIdx].id,
                createdNewProblem,
                attempt: cloneJson(attempt)
            };
        },

        /**
         * Merges `sourceId` into `targetId`, preserving all attempts in `(round, sample)` order
         * and recording `aliases[sourceId] = targetId` (Appendix D.3).
         *
         * @param {string} sourceId
         * @param {string} targetId
         * @returns {{ merged: boolean, targetId: string, aliases: Object }}
         */
        mergeProblems(sourceId, targetId) {
            const resolvedSource = resolveProblemId(sourceId);
            const resolvedTarget = resolveProblemId(targetId);
            if (!resolvedSource || !resolvedTarget) {
                throw new Error('[SIM] mergeProblems requires valid sourceId and targetId.');
            }
            if (resolvedSource === resolvedTarget) {
                return { merged: false, targetId: resolvedTarget, aliases: { ...aliases } };
            }

            const sourceIdx = problems.findIndex((p) => p.id === resolvedSource);
            const targetIdx = problems.findIndex((p) => p.id === resolvedTarget);
            if (sourceIdx === -1 || targetIdx === -1) {
                throw new Error(`[SIM] Cannot merge unknown problem IDs: "${sourceId}" -> "${targetId}"`);
            }

            const sourceEntry = problems[sourceIdx];
            const targetEntry = problems[targetIdx];
            targetEntry.opened_round = Math.min(targetEntry.opened_round, sourceEntry.opened_round);
            const targetByKey = new Map();
            for (const existingAttempt of targetEntry.attempts) {
                const key = `${existingAttempt.round}.${existingAttempt.sample}`;
                if (!targetByKey.has(key)) targetByKey.set(key, []);
                targetByKey.get(key).push(existingAttempt);
            }
            const sourceCountByKey = new Map();
            for (const srcAttempt of sourceEntry.attempts) {
                const key = `${srcAttempt.round}.${srcAttempt.sample}`;
                sourceCountByKey.set(key, (sourceCountByKey.get(key) || 0) + 1);
            }
            const mergedSourceAttempts = sourceEntry.attempts.map((srcAttempt) => {
                const key = `${srcAttempt.round}.${srcAttempt.sample}`;
                const colliding = targetByKey.get(key);
                if (colliding && colliding.length === 1) {
                    const tAttempt = colliding[0];
                    const targetCoordId = `${targetEntry.id}@R${tAttempt.round}.${tAttempt.sample}`;
                    if (!tAttempt.originAttemptId) {
                        tAttempt.originAttemptId = targetCoordId;
                    } else if (tAttempt.originAttemptId.toLowerCase() !== targetCoordId.toLowerCase()) {
                        const prevAliases = Array.isArray(tAttempt.aliasAttemptIds) ? tAttempt.aliasAttemptIds : [];
                        if (!prevAliases.some((id) => typeof id === 'string' && id.toLowerCase() === targetCoordId.toLowerCase())) {
                            tAttempt.aliasAttemptIds = [...prevAliases, targetCoordId];
                        }
                    }
                } else if (colliding && colliding.length > 1) {
                    for (const tAttempt of colliding) {
                        if (!tAttempt.originAttemptId) {
                            tAttempt.originAttemptId = `${targetEntry.id}@R${tAttempt.round}.${tAttempt.sample}`;
                        }
                    }
                }
                const sourceCoordId = `${sourceEntry.id}@R${srcAttempt.round}.${srcAttempt.sample}`;
                if (!srcAttempt.originAttemptId) {
                    return {
                        ...srcAttempt,
                        originAttemptId: sourceCoordId
                    };
                }
                if (
                    sourceCountByKey.get(key) === 1 &&
                    srcAttempt.originAttemptId.toLowerCase() !== sourceCoordId.toLowerCase()
                ) {
                    const prevAliases = Array.isArray(srcAttempt.aliasAttemptIds) ? srcAttempt.aliasAttemptIds : [];
                    if (!prevAliases.some((id) => id.toLowerCase() === sourceCoordId.toLowerCase())) {
                        return {
                            ...srcAttempt,
                            aliasAttemptIds: [...prevAliases, sourceCoordId]
                        };
                    }
                }
                return srcAttempt;
            });
            targetEntry.attempts = [...targetEntry.attempts, ...mergedSourceAttempts].sort(
                (a, b) => (a.round - b.round) || (a.sample - b.sample)
            );

            problems.splice(sourceIdx, 1);
            const srcMeta = lessonUsage.get(resolvedSource);
            const dstMeta = lessonUsage.get(resolvedTarget);
            if (srcMeta || dstMeta) {
                lessonUsage.set(resolvedTarget, {
                    lastUsedRound: Math.max(
                        srcMeta?.lastUsedRound ?? targetEntry.opened_round,
                        dstMeta?.lastUsedRound ?? targetEntry.opened_round
                    ),
                    usageCount: (srcMeta?.usageCount || 0) + (dstMeta?.usageCount || 0)
                });
                lessonUsage.delete(resolvedSource);
            }
            aliases[resolvedSource] = resolvedTarget;
            for (const [aliasKey, aliasVal] of Object.entries(aliases)) {
                if (aliasVal === resolvedSource) {
                    aliases[aliasKey] = resolvedTarget;
                }
            }

            return { merged: true, targetId: resolvedTarget, aliases: { ...aliases } };
        },

        /**
         * Looks up a problem entry by ID, alias, or exact normalized root-cause text.
         * @param {string} idOrName
         * @returns {Object|null}
         */
        getProblem(idOrName) {
            const idx = findProblemIndex(idOrName);
            return idx === -1 ? null : cloneJson(problems[idx]);
        },

        /**
         * Resolves an individually addressable attempt record by `<problemId>@R<round>.<sample>`
         * (with automatic merged-alias resolution, arXiv:2611.28244 context folding).
         *
         * @param {string} attemptId
         * @returns {Object|null}
         */
        getAttempt(attemptId) {
            if (!attemptId || typeof attemptId !== 'string') return null;
            const match = /^\s*([A-Za-z0-9_-]+)@R(-?\d+)\.(-?\d+)\s*$/i.exec(attemptId);
            if (!match) return null;
            const rawPid = match[1];
            const resolvedPid = resolveProblemId(rawPid);
            const round = Number(match[2]);
            const sample = Number(match[3]);
            const p = problems.find((item) => item.id === resolvedPid);
            if (!p) return null;
            const sameCoord = p.attempts.filter((a) => a.round === round && a.sample === sample);
            const reqKey = `${rawPid}@R${round}.${sample}`.toLowerCase();
            const byOrigin = p.attempts.find(
                (a) => typeof a.originAttemptId === 'string' && a.originAttemptId.toLowerCase() === reqKey
            );
            const byAlias = !byOrigin
                ? p.attempts.find(
                    (a) => Array.isArray(a.aliasAttemptIds) && a.aliasAttemptIds.some(
                        (aliasId) => typeof aliasId === 'string' && aliasId.toLowerCase() === reqKey
                    )
                )
                : null;
            const found = byOrigin
                || byAlias
                || sameCoord.find((a) => !a.originAttemptId)
                || (sameCoord.length === 1 ? sameCoord[0] : null);
            if (!found) return null;
            const resolvedAttemptId = sameCoord.length > 1
                ? (found.originAttemptId || `${p.id}@R${found.round}.${found.sample}`)
                : `${p.id}@R${found.round}.${found.sample}`;
            return {
                attemptId: resolvedAttemptId,
                problemId: p.id,
                rootCause: p.name,
                attempt: cloneJson(found)
            };
        },

        /**
         * Lists compact, individually addressable folded attempt summaries across all stored problems.
         *
         * @returns {Array<Object>}
         */
        listFoldedAttempts() {
            const rows = [];
            for (const p of problems) {
                const lastUsedRound = getProblemLastActiveRound(p);
                const usageCount = lessonUsage.get(p.id)?.usageCount || 0;
                for (const a of p.attempts) {
                    rows.push({
                        attemptId: a.originAttemptId || `${p.id}@R${a.round}.${a.sample}`,
                        problemId: p.id,
                        rootCause: p.name,
                        round: a.round,
                        sample: a.sample,
                        files: [...a.files],
                        fixedCount: a.fixed.length,
                        missedCount: a.missed.length,
                        passed: a.passed,
                        total: a.total,
                        outcome: `+${a.fixed.length}/-${a.missed.length} (${a.passed}/${a.total})`,
                        shortLesson: a.what || p.name,
                        lastUsedRound,
                        usageCount
                    });
                }
            }
            return rows.sort(
                (a, b) => (a.round - b.round) || (a.sample - b.sample) || a.problemId.localeCompare(b.problemId)
            );
        },

        /**
         * Marks a problem/skill lesson as actively exercised during `round` so active
         * lessons survive unused-skill deletion passes (arXiv:2611.28244).
         *
         * @param {string} idOrName
         * @param {number} [round]
         * @returns {{ updated: boolean, problemId: string|null, lastUsedRound: number|null, usageCount: number }}
         */
        markLessonUsed(idOrName, round = undefined) {
            const idx = findProblemIndex(idOrName);
            if (idx === -1) {
                return { updated: false, problemId: null, lastUsedRound: null, usageCount: 0 };
            }
            const p = problems[idx];
            const effectiveRound = Number.isInteger(round) ? round : getCurrentMaxRound();
            const prev = lessonUsage.get(p.id) || {
                lastUsedRound: getProblemLastActiveRound(p),
                usageCount: 0
            };
            const next = {
                lastUsedRound: Math.max(prev.lastUsedRound, effectiveRound),
                usageCount: prev.usageCount + 1
            };
            lessonUsage.set(p.id, next);
            return {
                updated: true,
                problemId: p.id,
                lastUsedRound: next.lastUsedRound,
                usageCount: next.usageCount
            };
        },

        /**
         * Selectively deletes persistently unused lessons/problems whose idle span
         * `currentRound - lastUsedRound >= maxIdleRounds` (arXiv:2611.28244 skill deletion).
         *
         * @param {Object} [options={}]
         * @returns {{ prunedIds: string[], retainedIds: string[], prunedCount: number, retainedCount: number, currentRound: number, maxIdleRounds: number }}
         */
        pruneUnusedLessons(options = {}) {
            const safeMaxIdle = Math.max(1, Math.trunc(Number(options.maxIdleRounds ?? 3) || 3));
            const effectiveCurrentRound = Number.isInteger(options.currentRound)
                ? options.currentRound
                : getCurrentMaxRound();
            const protectUnresolved = options.protectUnresolved === true;
            const dryRun = options.dryRun === true;

            const prunedIds = [];
            const retainedIds = [];

            for (let i = problems.length - 1; i >= 0; i--) {
                const p = problems[i];
                const lastAttempt = p.attempts.length > 0 ? p.attempts[p.attempts.length - 1] : null;
                const hasUnresolved = Boolean(lastAttempt && lastAttempt.missed.length > 0);
                const lastActive = getProblemLastActiveRound(p);
                const idleSpan = effectiveCurrentRound - lastActive;

                if (idleSpan >= safeMaxIdle && !(protectUnresolved && hasUnresolved)) {
                    prunedIds.unshift(p.id);
                    if (!dryRun) {
                        problems.splice(i, 1);
                        lessonUsage.delete(p.id);
                    }
                } else {
                    retainedIds.unshift(p.id);
                }
            }

            if (!dryRun && prunedIds.length > 0) {
                const prunedSet = new Set(prunedIds);
                for (const [aliasKey, targetVal] of Object.entries(aliases)) {
                    if (prunedSet.has(aliasKey) || prunedSet.has(targetVal)) {
                        delete aliases[aliasKey];
                    }
                }
            }

            return {
                prunedIds,
                retainedIds,
                prunedCount: prunedIds.length,
                retainedCount: retainedIds.length,
                currentRound: effectiveCurrentRound,
                maxIdleRounds: safeMaxIdle
            };
        },

        /**
         * Produces a transferred SIM instance under one of the four CRSI conditions (§3.3):
         * - `cold_start` / `harness_transfer`: empty SIM `(H, ∅)`
         * - `problem_only`: root-cause hypotheses without attempts `(H_S, M_S^c)`
         * - `full_sim`: full problem & counterfactual outcome history `(H_S, M_S)`
         *
         * @param {Object} [options={}]
         * @returns {Object} Transferred SelfImprovementMemory instance.
         */
        transferTo(options = {}) {
            const {
                arm = 'source_rsi',
                domain = 'default',
                into = 'target_rsi',
                mode = SIM_TRANSFER_MODES.FULL_SIM
            } = options;

            if (!Object.values(SIM_TRANSFER_MODES).includes(mode)) {
                throw new Error(
                    `[SIM] Unknown transfer mode: "${mode}". Valid modes: ${Object.values(SIM_TRANSFER_MODES).join(', ')}`
                );
            }

            const provenanceHeader = mode === SIM_TRANSFER_MODES.COLD_START
                ? null
                : { arm, domain, into, mode };

            if (mode === SIM_TRANSFER_MODES.COLD_START || mode === SIM_TRANSFER_MODES.HARNESS_TRANSFER) {
                return createSelfImprovementMemory({
                    next_id: 1,
                    carried_from: provenanceHeader,
                    aliases: {},
                    problems: []
                });
            }

            if (mode === SIM_TRANSFER_MODES.PROBLEM_ONLY) {
                return createSelfImprovementMemory({
                    next_id: nextId,
                    carried_from: provenanceHeader,
                    aliases: { ...aliases },
                    problems: problems.map((p) => ({
                        id: p.id,
                        name: p.name,
                        opened_round: p.opened_round,
                        attempts: []
                    }))
                });
            }

            return createSelfImprovementMemory({
                next_id: nextId,
                carried_from: provenanceHeader,
                aliases: { ...aliases },
                problems: problems.map((p) => {
                    const cloned = cloneJson(p);
                    const meta = lessonUsage.get(p.id);
                    if (meta) {
                        cloned.last_used_round = meta.lastUsedRound;
                        cloned.usage_count = meta.usageCount;
                    }
                    return cloned;
                })
            });
        },

        /**
         * Returns aggregate diagnostics across stored problems and attempts.
         * @returns {Object}
         */
        getSummary() {
            let totalAttempts = 0;
            let unresolvedPredictionsCount = 0;
            const models = new Set();
            const benchmarks = new Set();
            const domains = new Set();

            for (const p of problems) {
                for (const a of p.attempts) {
                    totalAttempts += 1;
                    unresolvedPredictionsCount += a.missed.length;
                    if (a.policyModel) models.add(a.policyModel);
                    if (a.benchmark) benchmarks.add(a.benchmark);
                    if (a.domain) domains.add(a.domain);
                }
            }

            return {
                problemCount: problems.length,
                totalAttempts,
                aliasCount: Object.keys(aliases).length,
                unresolvedPredictionsCount,
                carriedFrom: carriedFrom ? cloneJson(carriedFrom) : null,
                domains: [...domains],
                benchmarks: [...benchmarks],
                policyModels: [...models]
            };
        },

        /**
         * Compiles the untruncated Proposer/Selector system-prompt block (§3.2, Appendix D.2 & F.5.4).
         * Never truncates entries so earlier replaced edits and unresolved predictions remain visible.
         *
         * @param {Object} [targetContext={}]
         * @returns {{ prompt: string, benchmarkShift: boolean, modelShift: boolean, summary: Object }}
         */
        compileOptimizerPrompt(targetContext = {}) {
            const {
                targetDomain = null,
                targetBenchmark = null,
                targetPolicyModel = null,
                contextMode = SIM_CONTEXT_MODES.FULL,
                maxRecentExpanded = 2,
                recencyWindow = 2,
                pruneMaxIdleRounds = null,
                currentRound = null
            } = targetContext;

            let pruneReport = null;
            if (Number.isFinite(pruneMaxIdleRounds) && Number(pruneMaxIdleRounds) >= 1) {
                pruneReport = this.pruneUnusedLessons({
                    currentRound: Number.isInteger(currentRound) ? currentRound : undefined,
                    maxIdleRounds: Number(pruneMaxIdleRounds)
                });
            }

            const summary = this.getSummary();
            const benchmarkShift = Boolean(
                targetBenchmark &&
                summary.benchmarks.length > 0 &&
                summary.benchmarks.some((b) => b !== targetBenchmark)
            );
            const modelShift = Boolean(
                targetPolicyModel &&
                summary.policyModels.length > 0 &&
                summary.policyModels.some((m) => m !== targetPolicyModel)
            );

            const advisories = [];
            if (benchmarkShift) {
                advisories.push(
                    `BENCHMARK_SHIFT_DETECTED (${summary.benchmarks.join(', ')} -> ${targetBenchmark}): Retain transferable rationale, but re-verify completion gate sufficiency (e.g., execution success vs. optimality/rubric compliance).`
                );
            }
            if (modelShift) {
                advisories.push(
                    `MODEL_SHIFT_DETECTED (${summary.policyModels.join(', ')} -> ${targetPolicyModel}): Preserve model-independent deliverable/state checks, but re-evaluate parser repairs and re-calibrate budget triggers (e.g., wall-clock vs. step-ratio thresholds).`
                );
            }
            if (targetDomain && summary.domains.length > 0 && !summary.domains.includes(targetDomain)) {
                advisories.push(
                    `DOMAIN_SHIFT_DETECTED (${summary.domains.join(', ')} -> ${targetDomain}): Down-weight task-specific heuristics when both benchmark and model context differ.`
                );
            }

            const rulesBlock = SIM_GUIDANCE_RULES.map((rule, idx) => `${idx + 1}. ${rule}`).join('\n');
            const advisoryBlock = advisories.length > 0
                ? `\n### Transition Advisories\n${advisories.map((line) => `- ${line}`).join('\n')}\n`
                : '';

            let bodyHeading = '## Self-Improvement Memory (SIM — Untruncated Optimizer Record)';
            let bodyBlock = '';

            if (contextMode === SIM_CONTEXT_MODES.FOLDED) {
                bodyHeading = '## Self-Improvement Memory (SIM — Folded Addressable Context)';
                const folded = this.listFoldedAttempts();
                const numExpand = Number(maxRecentExpanded);
                const safeExpand = Number.isFinite(numExpand) ? Math.max(0, Math.trunc(numExpand)) : 2;
                const expandStart = Math.max(0, folded.length - safeExpand);
                const indexLines = folded.length === 0
                    ? ['(no recorded attempts)']
                    : folded.map(
                        (f) =>
                            `- [${f.attemptId}] root_cause="${f.rootCause}" files=[${f.files.join(', ')}] outcome=${f.outcome} used_round=${f.lastUsedRound}: ${f.shortLesson}`
                    );
                const expandedItems = folded
                    .slice(expandStart)
                    .map((f) => this.getAttempt(f.attemptId))
                    .filter(Boolean);
                bodyBlock = [
                    '### Folded Attempt Directory (Addressable via getAttempt("<id>"))',
                    indexLines.join('\n'),
                    expandedItems.length > 0
                        ? `### Active Recent Attempts (${expandedItems.length})\n${JSON.stringify(expandedItems, null, 2)}`
                        : ''
                ]
                    .filter(Boolean)
                    .join('\n\n');
            } else if (contextMode === SIM_CONTEXT_MODES.ROLLING_SUMMARY) {
                bodyHeading = '## Self-Improvement Memory (SIM — Rolling Summary Baseline)';
                const allFolded = this.listFoldedAttempts();
                const numRecent = Number(recencyWindow);
                const safeRecent = Number.isFinite(numRecent) ? Math.max(0, Math.trunc(numRecent)) : 2;
                const olderCount = Math.max(0, allFolded.length - safeRecent);
                const recentSlice = allFolded.slice(Math.max(0, allFolded.length - safeRecent));
                const lessonBullets = problems.length === 0
                    ? ['(none)']
                    : problems.map((p) => `- ${p.id} (${p.name}): ${p.attempts.length} attempt(s)`);
                bodyBlock = [
                    `### Consolidated Skill Summary (${problems.length} lessons, ${olderCount} older attempt(s) collapsed)`,
                    lessonBullets.join('\n'),
                    recentSlice.length > 0
                        ? `### Recent Window (${recentSlice.length})\n${recentSlice.map((r) => `- R${r.round}: ${r.shortLesson} -> ${r.outcome}`).join('\n')}`
                        : ''
                ]
                    .filter(Boolean)
                    .join('\n\n');
            } else {
                const recordJson = JSON.stringify(this.toJSON(), null, 2);
                bodyBlock = `### SIM Record JSON\n\n${recordJson}`;
            }

            const prompt = [
                bodyHeading,
                '### Proposer & Selector Guidance',
                rulesBlock,
                advisoryBlock.trimEnd(),
                bodyBlock
            ].filter(Boolean).join('\n\n');

            return {
                prompt,
                contextMode,
                benchmarkShift,
                modelShift,
                summary,
                ...(pruneReport ? { pruneReport } : {})
            };
        },

        /**
         * Exports the canonical Appendix D.3 JSON object.
         * @returns {{ next_id: number, carried_from: Object|null, aliases: Object, problems: Array<Object> }}
         */
        toJSON() {
            return {
                next_id: nextId,
                carried_from: carriedFrom ? cloneJson(carriedFrom) : null,
                aliases: { ...aliases },
                problems: problems.map((p) => {
                    const cloned = cloneJson(p);
                    const meta = lessonUsage.get(p.id);
                    if (meta) {
                        if (Number.isInteger(meta.lastUsedRound)) {
                            cloned.last_used_round = meta.lastUsedRound;
                        }
                        if (Number.isInteger(meta.usageCount) && meta.usageCount >= 0) {
                            cloned.usage_count = meta.usageCount;
                        }
                    }
                    return cloned;
                })
            };
        }
    };
}

/**
 * Soft-HURT promotion gate decisions from GUARD (arXiv:2611.23476 §4.4).
 */
export const SOFT_HURT_DECISIONS = Object.freeze({
    PROMOTE: 'PROMOTE',
    REPAIR_IFF: 'REPAIR_IFF',
    REJECT: 'REJECT'
});

/**
 * Default constants from GUARD (arXiv:2611.23476 §4.3–§4.4, Appendix B).
 */
export const GUARD_DEFAULTS = Object.freeze({
    noiseFloor: 15,
    maxHurt: 1,
    minMargin: 1.5,
    maxRepairHurt: 2,
    maxLedgerEntries: 40,
    hurtWeight: 3.5,
    helpWeight: 1.5
});

const NUMERIC_EPSILON = 1e-12;

function clampUnit(value) {
    if (typeof value === 'boolean') return value ? 1 : 0;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    if (num <= 0) return 0;
    if (num >= 1) return 1;
    return num;
}

function cleanZero(value) {
    return Math.abs(value) < NUMERIC_EPSILON ? 0 : value;
}

function canonicalStringify(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function fnv1a64(text, seedHex) {
    let hash = BigInt(seedHex);
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= BigInt(text.charCodeAt(i));
        hash = (hash * prime) & mask;
    }
    return hash.toString(16).padStart(16, '0');
}

function computeDeterministicFingerprint(text) {
    const normalized = String(text || '');
    return `${fnv1a64(normalized, '0xcbf29ce484222325')}${fnv1a64(`guard:${normalized}`, '0xaf63dc4c8601ec8c')}`;
}

function scrubTaskIdentifiers(text) {
    return String(text || '').replace(/\b(?:task|episode|eval)[-_#: ]?\d+\b/gi, '<TASK_ID>');
}

/**
 * Normalizes criterion verdicts from either a map `{ [criterionId]: bool|num|Array }`
 * or an array `[{ criterionId, passed }]` into `{ [criterionId]: { obey, count } }`.
 */
function normalizeCriterionVerdictMap(input) {
    const buckets = new Map();
    if (!input || typeof input !== 'object') {
        return buckets;
    }

    const pushVal = (rawId, rawVerdict) => {
        const id = String(rawId || '').trim();
        if (!id) return;
        const unit = clampUnit(rawVerdict);
        if (unit === null) return;
        if (!buckets.has(id)) {
            buckets.set(id, { sum: 0, count: 0 });
        }
        const entry = buckets.get(id);
        entry.sum += unit;
        entry.count += 1;
    };

    if (Array.isArray(input)) {
        for (const item of input) {
            if (!item || typeof item !== 'object') continue;
            const id = item.criterionId ?? item.criterion ?? item.id;
            const verdict = item.passed ?? item.obey ?? item.verdict ?? item.score;
            if (Array.isArray(verdict)) {
                for (const v of verdict) pushVal(id, v);
            } else {
                pushVal(id, verdict);
            }
        }
    } else {
        for (const [id, raw] of Object.entries(input)) {
            if (Array.isArray(raw)) {
                for (const v of raw) pushVal(id, v);
            } else if (raw && typeof raw === 'object' && ('passed' in raw || 'obey' in raw)) {
                pushVal(id, raw.passed ?? raw.obey);
            } else {
                pushVal(id, raw);
            }
        }
    }

    const out = new Map();
    for (const [id, stat] of buckets.entries()) {
        if (stat.count > 0) {
            out.set(id, {
                obey: cleanZero(stat.sum / stat.count),
                count: stat.count
            });
        }
    }
    return out;
}

/**
 * Normalizes task scores on `[0, 100]` from either a map `{ [taskId]: number|number[] }`
 * or an array `[{ taskId, score }]` into `Map<string, number>` (replicate mean per Eq. 7).
 */
function normalizeTaskScoreMap(input) {
    const buckets = new Map();
    if (!input || typeof input !== 'object') {
        return new Map();
    }

    const pushScore = (rawId, rawScore) => {
        const id = String(rawId || '').trim();
        if (!id) return;
        const num = Number(rawScore);
        if (!Number.isFinite(num)) return;
        if (!buckets.has(id)) {
            buckets.set(id, { sum: 0, count: 0 });
        }
        const entry = buckets.get(id);
        entry.sum += num;
        entry.count += 1;
    };

    if (Array.isArray(input)) {
        for (const item of input) {
            if (!item || typeof item !== 'object') continue;
            const id = item.taskId ?? item.id;
            const score = item.score ?? item.value;
            if (Array.isArray(score)) {
                for (const s of score) pushScore(id, s);
            } else {
                pushScore(id, score);
            }
        }
    } else {
        for (const [id, raw] of Object.entries(input)) {
            if (Array.isArray(raw)) {
                for (const s of raw) pushScore(id, s);
            } else if (raw && typeof raw === 'object' && 'score' in raw) {
                pushScore(id, raw.score);
            } else {
                pushScore(id, raw);
            }
        }
    }

    const out = new Map();
    for (const [id, stat] of buckets.entries()) {
        if (stat.count > 0) {
            out.set(id, stat.sum / stat.count);
        }
    }
    return out;
}

/**
 * Computes GUARD Paired Directional Criterion Regret (arXiv:2611.23476 §4.2, Eq. 3–4, Prop. 1).
 *
 * Separates newly broken criteria (`deltaHurt > 0`, requesting `[iff]` precondition scoping)
 * from persistent unsolved gaps (`deltaHurt === 0 && deltaGap > 0`) and mastered invariants
 * (`priority === 0`, pinned against overwrite).
 *
 * After a rejected round (`W_{t-1} = W_{t-2}`), pass `options.rejectedCandidateVerdicts` so
 * `deltaHurt` measures what the refused edit broke relative to the incumbent while `deltaGap`
 * and `masteredPinned` remain anchored to `currVerdicts` (incumbent).
 *
 * @param {Object|Array|null} prevVerdicts - Prior incumbent verdicts (`W_{t-2}`), or null on Round 1.
 * @param {Object|Array} currVerdicts - Current incumbent verdicts (`W_{t-1}`).
 * @param {Object} [options={}]
 * @param {Object|Array|null} [options.rejectedCandidateVerdicts=null] - Rejected winner verdicts when last round rejected.
 * @returns {Object} Regret partitions, ranked criteria, `priorityMap`, and summary stats.
 */
export function computePairedCriterionRegret(prevVerdicts = null, currVerdicts = {}, options = {}) {
    const prevMap = normalizeCriterionVerdictMap(prevVerdicts);
    const currMap = normalizeCriterionVerdictMap(currVerdicts);
    const rejectedMap = options?.rejectedCandidateVerdicts
        ? normalizeCriterionVerdictMap(options.rejectedCandidateVerdicts)
        : null;

    const regressed = [];
    const unsolvedGaps = [];
    const masteredPinned = [];
    const priorityMap = {};
    let obeySum = 0;

    for (const [criterionId, currStat] of currMap.entries()) {
        const currObey = currStat.obey;
        obeySum += currObey;

        let prevObey = null;
        let deltaHurt = 0;

        if (rejectedMap) {
            const rejectedStat = rejectedMap.get(criterionId);
            prevObey = currObey;
            deltaHurt = rejectedStat ? cleanZero(Math.max(0, currObey - rejectedStat.obey)) : 0;
        } else if (prevMap.has(criterionId)) {
            prevObey = prevMap.get(criterionId).obey;
            deltaHurt = cleanZero(Math.max(0, prevObey - currObey));
        }

        const deltaGap = cleanZero(Math.max(0, 1 - currObey));
        const priority = cleanZero(deltaHurt + deltaGap);
        priorityMap[criterionId] = priority;

        const action = deltaHurt > 0
            ? 'wrap_in_iff_guard'
            : (deltaGap > 0 ? 'add_method_and_check' : 'pin_mastered');

        const record = {
            criterionId,
            prevObey,
            currObey,
            deltaHurt,
            deltaGap,
            priority,
            count: currStat.count,
            action
        };

        if (deltaHurt > 0) {
            regressed.push(record);
        } else if (deltaGap > 0) {
            unsolvedGaps.push(record);
        } else {
            masteredPinned.push(record);
        }
    }

    const sortByPriority = (a, b) =>
        (b.priority - a.priority) ||
        (b.deltaHurt - a.deltaHurt) ||
        a.criterionId.localeCompare(b.criterionId);

    regressed.sort(sortByPriority);
    unsolvedGaps.sort(sortByPriority);
    masteredPinned.sort((a, b) => a.criterionId.localeCompare(b.criterionId));

    const ranked = [...regressed, ...unsolvedGaps, ...masteredPinned];
    const totalCriteria = currMap.size;

    return {
        regressed,
        unsolvedGaps,
        masteredPinned,
        ranked,
        priorityMap,
        summary: {
            totalCriteria,
            regressedCount: regressed.length,
            unsolvedGapCount: unsolvedGaps.length,
            masteredCount: masteredPinned.length,
            meanObey: totalCriteria > 0 ? cleanZero(obeySum / totalCriteria) : 0
        }
    };
}

/**
 * Evaluates GUARD's Soft-HURT Non-Regressive Promotion Gate (arXiv:2611.23476 §4.4, Eq. 7, 11–13, Thm. 1).
 *
 * Promotes a candidate harness only when:
 * 1. Hurt task count `|Q^-| <= maxHurt`,
 * 2. When any task is hurt (`|Q^-| > 0`), at least `minHelpedWhenHurt` tasks improve (`|Q^+| >= 1`), and
 * 3. Net mean gain strictly exceeds `max(Hurt(W_tilde, W_{t-1}), minMargin * I[|Q^-| > 0])`.
 *
 * When a candidate fails solely due to isolated regressions (`1 <= |Q^-| <= maxRepairHurt`) while
 * showing positive progress (`|Q^+| > 0` or `meanGain > 0`) and `isRepaired !== true`, returns
 * `REPAIR_IFF` to trigger at most one in-round `[iff <precondition>]` scope-guard repair pass.
 *
 * @param {Object|Array} incumbentTaskScores - Incumbent task scores on `[0, 100]` (`{ [taskId]: num|num[] }`).
 * @param {Object|Array} candidateTaskScores - Candidate task scores on `[0, 100]` (`{ [taskId]: num|num[] }`).
 * @param {Object} [options={}]
 * @returns {Object} Gate decision, hurt/help attribution, and per-task deltas.
 */
export function evaluateSoftHurtGate(incumbentTaskScores, candidateTaskScores, options = {}) {
    const noiseFloor = Number.isFinite(Number(options.noiseFloor))
        ? Math.max(0, Number(options.noiseFloor))
        : GUARD_DEFAULTS.noiseFloor;
    const maxHurt = Number.isInteger(options.maxHurt) && options.maxHurt >= 0
        ? options.maxHurt
        : GUARD_DEFAULTS.maxHurt;
    const isRepaired = Boolean(options.isRepaired);
    const rawMinMargin = Number.isFinite(Number(options.minMargin))
        ? Math.max(0, Number(options.minMargin))
        : GUARD_DEFAULTS.minMargin;
    const effectiveMinMargin = isRepaired ? 0 : rawMinMargin;
    const maxRepairHurt = Number.isInteger(options.maxRepairHurt) && options.maxRepairHurt >= 0
        ? options.maxRepairHurt
        : GUARD_DEFAULTS.maxRepairHurt;
    const requireHelpedWhenHurt = options.requireHelpedWhenHurt !== false;
    const minHelpedWhenHurt = Number.isInteger(options.minHelpedWhenHurt) && options.minHelpedWhenHurt >= 1
        ? options.minHelpedWhenHurt
        : 1;

    const incMap = normalizeTaskScoreMap(incumbentTaskScores);
    const candMap = normalizeTaskScoreMap(candidateTaskScores);
    const sharedIds = [...incMap.keys()].filter((id) => candMap.has(id)).sort();

    const config = {
        noiseFloor,
        maxHurt,
        minMargin: effectiveMinMargin,
        maxRepairHurt,
        isRepaired,
        requireHelpedWhenHurt,
        minHelpedWhenHurt
    };

    if (sharedIds.length === 0) {
        return {
            decision: SOFT_HURT_DECISIONS.REJECT,
            promoted: false,
            needsIffRepair: false,
            reason: 'EMPTY_SHARED_BUFFER',
            sharedTaskCount: 0,
            incumbentMean: 0,
            candidateMean: 0,
            meanGain: 0,
            hurtPenalty: 0,
            requiredGain: 0,
            helpedIds: [],
            hurtIds: [],
            taskDeltas: {},
            config
        };
    }

    let incSum = 0;
    let candSum = 0;
    let hurtDropSum = 0;
    const helpedIds = [];
    const hurtIds = [];
    const taskDeltas = {};

    for (const taskId of sharedIds) {
        const inc = incMap.get(taskId);
        const cand = candMap.get(taskId);
        const delta = cleanZero(cand - inc);
        incSum += inc;
        candSum += cand;

        let status = 'neutral';
        if (delta > noiseFloor + NUMERIC_EPSILON) {
            status = 'helped';
            helpedIds.push(taskId);
        } else if (-delta > noiseFloor + NUMERIC_EPSILON) {
            status = 'hurt';
            hurtIds.push(taskId);
            hurtDropSum += (inc - cand);
        }

        taskDeltas[taskId] = {
            incumbent: inc,
            candidate: cand,
            delta,
            status
        };
    }

    const n = sharedIds.length;
    const incumbentMean = cleanZero(incSum / n);
    const candidateMean = cleanZero(candSum / n);
    const meanGain = cleanZero(candidateMean - incumbentMean);
    const hurtPenalty = cleanZero(hurtDropSum / n);
    const requiredGain = cleanZero(
        Math.max(hurtPenalty, hurtIds.length > 0 ? effectiveMinMargin : 0)
    );

    const withinHurtBudget = hurtIds.length <= maxHurt;
    const helpedClearsBudget = hurtIds.length === 0
        || !requireHelpedWhenHurt
        || helpedIds.length >= minHelpedWhenHurt;
    const gainClearsThreshold = meanGain > requiredGain + NUMERIC_EPSILON;

    let decision = SOFT_HURT_DECISIONS.REJECT;
    let reason = 'NO_POSITIVE_GAIN';

    if (withinHurtBudget && helpedClearsBudget && gainClearsThreshold) {
        decision = SOFT_HURT_DECISIONS.PROMOTE;
        reason = hurtIds.length === 0 ? 'CLEAN_PROMOTION' : 'NET_POSITIVE_SOFT_HURT_PROMOTION';
    } else if (
        !isRepaired &&
        hurtIds.length >= 1 &&
        hurtIds.length <= maxRepairHurt &&
        (helpedIds.length > 0 || meanGain > NUMERIC_EPSILON)
    ) {
        decision = SOFT_HURT_DECISIONS.REPAIR_IFF;
        reason = !withinHurtBudget
            ? 'ISOLATED_HURTS_EXCEED_BUDGET_REPAIR_IFF'
            : (!helpedClearsBudget
                ? 'HURT_WITHOUT_MIN_HELPED_REPAIR_IFF'
                : 'GAIN_BELOW_HURT_MARGIN_REPAIR_IFF');
    } else if (hurtIds.length > maxRepairHurt) {
        reason = 'WIDESPREAD_REGRESSION_EXCEEDS_REPAIR_BUDGET';
    } else if (isRepaired && hurtIds.length > 0) {
        reason = 'POST_REPAIR_REGRESSION_REJECTED';
    } else if (hurtIds.length > 0 && helpedIds.length === 0 && meanGain <= NUMERIC_EPSILON) {
        reason = 'PURE_REGRESSION_REJECTED';
    } else if (!gainClearsThreshold) {
        reason = meanGain <= NUMERIC_EPSILON ? 'NO_POSITIVE_GAIN' : 'GAIN_BELOW_REQUIRED_MARGIN';
    }

    return {
        decision,
        promoted: decision === SOFT_HURT_DECISIONS.PROMOTE,
        needsIffRepair: decision === SOFT_HURT_DECISIONS.REPAIR_IFF,
        reason,
        sharedTaskCount: n,
        incumbentMean,
        candidateMean,
        meanGain,
        hurtPenalty,
        requiredGain,
        helpedIds,
        hurtIds,
        taskDeltas,
        config
    };
}

/**
 * Creates a bounded, deduplicated JSONL-backed Rejection Ledger (GUARD §4.4).
 *
 * Keeps proposer/distiller prompt overhead `O(1)` in round count `T` via a fixed read-back
 * window (`maxEntries`, default 40) while preventing verbatim repetition of refused edits
 * and allowing narrowed `[iff <precondition>]` refinements (distinct fingerprint).
 *
 * @param {Object} [options={}]
 * @param {number} [options.maxEntries=40]
 * @param {Array<Object>} [options.initialEntries=[]]
 * @returns {Object} RejectionLedger instance.
 */
export function createRejectionLedger(options = {}) {
    const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries >= 1
        ? options.maxEntries
        : GUARD_DEFAULTS.maxLedgerEntries;

    const entries = [];

    function buildFingerprint(candidate = {}) {
        if (typeof candidate === 'string') {
            return candidate.trim();
        }
        if (candidate.fingerprint && typeof candidate.fingerprint === 'string') {
            return candidate.fingerprint.trim();
        }
        const hasStructuredPatch = candidate.patch !== undefined && candidate.patch !== null;
        const keyPayload = {
            moduleName: String(candidate.moduleName || 'global').trim(),
            rootCause: normalizeRootCauseKey(candidate.rootCause || ''),
            patch: hasStructuredPatch ? candidate.patch : null,
            ruleExcerpt: hasStructuredPatch
                ? ''
                : scrubTaskIdentifiers(String(candidate.ruleExcerpt || '').trim()).replace(/\s+/g, ' ').toLowerCase(),
            iffCondition: String(candidate.iffCondition || '').trim().replace(/\s+/g, ' ').toLowerCase()
        };
        return computeDeterministicFingerprint(canonicalStringify(keyPayload));
    }

    function trimToWindow() {
        if (entries.length > maxEntries) {
            entries.splice(0, entries.length - maxEntries);
        }
    }

    function recordRejection(raw = {}) {
        if (!raw || typeof raw !== 'object') {
            throw new Error('[RejectionLedger] recordRejection requires an entry object.');
        }

        const fingerprint = buildFingerprint(raw);
        const now = raw.timestamp ? String(raw.timestamp) : new Date().toISOString();
        const hasExplicitFirstRound = Number.isInteger(raw.firstRound);
        const hasExplicitLastRound = Number.isInteger(raw.lastRound);
        const round = Number.isInteger(raw.round)
            ? raw.round
            : (hasExplicitLastRound ? raw.lastRound : (hasExplicitFirstRound ? raw.firstRound : 0));
        const firstRound = hasExplicitFirstRound ? raw.firstRound : round;
        const lastRound = hasExplicitLastRound ? raw.lastRound : Math.max(firstRound, round);
        const scrubbedExcerpt = scrubTaskIdentifiers(String(raw.ruleExcerpt || raw.rationale || '').trim()).slice(0, 400);
        const hasHurtIds = Array.isArray(raw.hurtIds) || Array.isArray(raw.gateResult?.hurtIds);
        const hasHelpedIds = Array.isArray(raw.helpedIds) || Array.isArray(raw.gateResult?.helpedIds);
        const hurtIds = uniqueStringList(raw.hurtIds !== undefined ? raw.hurtIds : raw.gateResult?.hurtIds);
        const helpedIds = uniqueStringList(raw.helpedIds !== undefined ? raw.helpedIds : raw.gateResult?.helpedIds);
        const meanGain = Number.isFinite(Number(raw.meanGain ?? raw.gateResult?.meanGain))
            ? Number(raw.meanGain ?? raw.gateResult?.meanGain)
            : null;
        const hurtPenalty = Number.isFinite(Number(raw.hurtPenalty ?? raw.gateResult?.hurtPenalty))
            ? Number(raw.hurtPenalty ?? raw.gateResult?.hurtPenalty)
            : null;

        const existingIdx = entries.findIndex((e) => e.fingerprint === fingerprint);
        if (existingIdx !== -1) {
            const existing = entries.splice(existingIdx, 1)[0];
            existing.rejectCount += 1;
            existing.firstRound = Math.min(existing.firstRound, firstRound);
            existing.lastRound = Math.max(existing.lastRound, lastRound);
            existing.lastTimestamp = now;
            if (raw.reason || raw.gateResult?.reason) {
                existing.reason = String(raw.reason || raw.gateResult?.reason);
            }
            if (raw.decision || raw.gateResult?.decision) {
                existing.decision = String(raw.decision || raw.gateResult?.decision);
            }
            if (meanGain !== null) existing.meanGain = meanGain;
            if (hurtPenalty !== null) existing.hurtPenalty = hurtPenalty;
            if (hasHurtIds) {
                existing.hurtIds = hurtIds;
                existing.hurtCount = hurtIds.length;
            }
            if (hasHelpedIds) {
                existing.helpedIds = helpedIds;
                existing.helpedCount = helpedIds.length;
            }
            entries.push(existing);
            trimToWindow();
            return {
                recorded: true,
                deduplicated: true,
                fingerprint,
                entry: cloneJson(existing),
                activeCount: entries.length
            };
        }

        const record = {
            fingerprint,
            moduleName: String(raw.moduleName || 'global').trim(),
            rootCause: String(raw.rootCause || '').trim(),
            patch: raw.patch !== undefined ? cloneJson(raw.patch) : null,
            iffCondition: raw.iffCondition ? String(raw.iffCondition).trim() : null,
            ruleExcerpt: scrubbedExcerpt,
            decision: String(raw.decision || raw.gateResult?.decision || SOFT_HURT_DECISIONS.REJECT),
            reason: String(raw.reason || raw.gateResult?.reason || 'REJECTED'),
            meanGain,
            hurtPenalty,
            hurtCount: hurtIds.length,
            helpedCount: helpedIds.length,
            hurtIds,
            helpedIds,
            firstRound,
            lastRound,
            rejectCount: Number.isInteger(raw.rejectCount) && raw.rejectCount >= 1 ? raw.rejectCount : 1,
            firstTimestamp: raw.firstTimestamp ? String(raw.firstTimestamp) : now,
            lastTimestamp: raw.lastTimestamp ? String(raw.lastTimestamp) : now
        };

        entries.push(record);
        trimToWindow();

        return {
            recorded: true,
            deduplicated: false,
            fingerprint,
            entry: cloneJson(record),
            activeCount: entries.length
        };
    }

    if (Array.isArray(options.initialEntries)) {
        for (const item of options.initialEntries) {
            if (item && typeof item === 'object') {
                recordRejection(item);
            }
        }
    } else if (Array.isArray(options.entries)) {
        for (const item of options.entries) {
            if (item && typeof item === 'object') {
                recordRejection(item);
            }
        }
    }

    return {
        computeFingerprint: buildFingerprint,
        recordRejection,

        hasRejected(candidateOrFingerprint) {
            if (!candidateOrFingerprint) return false;
            const fp = buildFingerprint(candidateOrFingerprint);
            return entries.some((e) => e.fingerprint === fp);
        },

        getActiveEntries(limit = maxEntries) {
            const cap = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, maxEntries) : maxEntries;
            if (cap === 0) return [];
            return cloneJson(entries.slice(-cap));
        },

        formatForPrompt(limit = maxEntries) {
            const active = this.getActiveEntries(limit);
            if (active.length === 0) {
                return '## Active Rejection Ledger (0 entries)\n- None.';
            }
            const lines = active.map((e, idx) => {
                const gainStr = e.meanGain === null ? 'n/a' : `${e.meanGain >= 0 ? '+' : ''}${e.meanGain.toFixed(2)}`;
                const hurtStr = e.hurtPenalty === null ? 'n/a' : e.hurtPenalty.toFixed(2);
                const scopeTag = e.iffCondition ? ` [iff ${e.iffCondition}]` : '';
                return `${idx + 1}. [${e.moduleName}${scopeTag}] ${e.decision} (${e.reason}, gain=${gainStr}, hurt=${hurtStr}, count=${e.rejectCount}): ${e.ruleExcerpt || canonicalStringify(e.patch)}`;
            });
            return `## Active Rejection Ledger (${active.length}/${maxEntries} active; do not re-emit verbatim)\n${lines.join('\n')}`;
        },

        toJsonl() {
            return entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : '');
        },

        loadJsonl(jsonlText) {
            let loaded = 0;
            let skipped = 0;
            const rawLines = String(jsonlText || '').split(/\r?\n/);
            for (const rawLine of rawLines) {
                const line = rawLine.trim();
                if (!line) continue;
                try {
                    const parsed = JSON.parse(line);
                    if (parsed && typeof parsed === 'object') {
                        recordRejection(parsed);
                        loaded += 1;
                    } else {
                        skipped += 1;
                    }
                } catch {
                    skipped += 1;
                }
            }
            return { loaded, skipped, activeCount: entries.length };
        },

        getSummary() {
            return {
                activeCount: entries.length,
                maxEntries,
                totalRejections: entries.reduce((sum, e) => sum + e.rejectCount, 0),
                modules: [...new Set(entries.map((e) => e.moduleName))]
            };
        },

        toJSON() {
            return {
                maxEntries,
                entries: cloneJson(entries)
            };
        }
    };
}

/**
 * Creates a ModularRSI Harness instance with integrated Self-Improvement Memory (SIM)
 * and GUARD Soft-HURT promotion gating + deduplicated rejection ledger.
 *
 * @param {Object} [initialSpecs={}] - Optional custom initial module specs.
 * @param {Object} [options={}] - Optional CRSI/SIM/GUARD context (`{ sim, rejectionLedger, domain, benchmark, policyModel }`).
 * @returns {Object} ModularRsiHarness instance.
 */
export function createModularRsiHarness(initialSpecs = {}, options = {}) {
    const moduleSpecs = {
        [RSI_MODULES.AGENT_LOOP]: { ...DEFAULT_HARNESS_SPECS[RSI_MODULES.AGENT_LOOP], ...(initialSpecs[RSI_MODULES.AGENT_LOOP] || {}) },
        [RSI_MODULES.TOOL_USE]: { ...DEFAULT_HARNESS_SPECS[RSI_MODULES.TOOL_USE], ...(initialSpecs[RSI_MODULES.TOOL_USE] || {}) },
        [RSI_MODULES.OBSERVATION_MGMT]: { ...DEFAULT_HARNESS_SPECS[RSI_MODULES.OBSERVATION_MGMT], ...(initialSpecs[RSI_MODULES.OBSERVATION_MGMT] || {}) },
        [RSI_MODULES.CONTEXT_MGMT]: { ...DEFAULT_HARNESS_SPECS[RSI_MODULES.CONTEXT_MGMT], ...(initialSpecs[RSI_MODULES.CONTEXT_MGMT] || {}) },
        [RSI_MODULES.TASK_COMPLETION]: { ...DEFAULT_HARNESS_SPECS[RSI_MODULES.TASK_COMPLETION], ...(initialSpecs[RSI_MODULES.TASK_COMPLETION] || {}) }
    };

    const harnessContext = {
        domain: options.domain || 'default',
        benchmark: options.benchmark || null,
        policyModel: options.policyModel || null
    };

    const sim = options.sim && typeof options.sim.recordAttempt === 'function'
        ? options.sim
        : createSelfImprovementMemory(options.sim || {});

    const rejectionLedger = options.rejectionLedger && typeof options.rejectionLedger.recordRejection === 'function'
        ? options.rejectionLedger
        : createRejectionLedger(options.rejectionLedger || {});

    const evolutionHistory = [];

    return {
        /**
         * Gets the active specification for a specific harness module.
         * @param {string} moduleName
         * @returns {Object}
         */
        getModuleSpec(moduleName) {
            if (!moduleSpecs[moduleName]) {
                throw new Error(`[ModularRSI] Unknown module: "${moduleName}". Valid modules: ${Object.values(RSI_MODULES).join(', ')}`);
            }
            return { ...moduleSpecs[moduleName] };
        },

        /**
         * Gets all current module specifications.
         * @returns {Object}
         */
        getAllSpecs() {
            return JSON.parse(JSON.stringify(moduleSpecs));
        },

        /**
         * Executes an observation management pass on raw tool/environment output.
         * @param {string|Object} rawObservation
         * @returns {{ observation: string, originalBytes: number, processedBytes: number, truncated: boolean }}
         */
        processObservation(rawObservation) {
            const spec = moduleSpecs[RSI_MODULES.OBSERVATION_MGMT];
            let str = typeof rawObservation === 'string' ? rawObservation : JSON.stringify(rawObservation, null, 2);
            const originalBytes = Buffer.byteLength(str, 'utf8');

            if (spec.stripAnsiCodes) {
                str = str.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
            }

            const maxBytes = Math.max(0, Number(spec.maxObservationBytes) || 0);
            const strBuf = Buffer.from(str, 'utf8');
            const sliceUtf8Head = (buf, budget) => {
                if (budget <= 0) return '';
                if (buf.length <= budget) return buf.toString('utf8');
                let end = budget;
                while (end > 0 && (buf[end] & 0xC0) === 0x80) end -= 1;
                return buf.subarray(0, end).toString('utf8');
            };
            const sliceUtf8Tail = (buf, budget) => {
                if (budget <= 0) return '';
                if (buf.length <= budget) return buf.toString('utf8');
                let start = buf.length - budget;
                while (start < buf.length && (buf[start] & 0xC0) === 0x80) start += 1;
                return buf.subarray(start).toString('utf8');
            };

            let truncated = false;
            if (strBuf.length > maxBytes) {
                truncated = true;
                if (spec.truncateMiddle) {
                    const marker = `\n... [TRUNCATED ${originalBytes - maxBytes} BYTES BY MODULAR-RSI] ...\n`;
                    const markerBytes = Buffer.byteLength(marker, 'utf8');
                    const contentBudget = maxBytes - markerBytes;
                    if (contentBudget <= 0) {
                        str = sliceUtf8Head(Buffer.from(marker.trim(), 'utf8'), maxBytes);
                    } else {
                        const headBudget = Math.floor(contentBudget / 2);
                        const tailBudget = contentBudget - headBudget;
                        const head = sliceUtf8Head(strBuf, headBudget);
                        const tail = sliceUtf8Tail(strBuf, tailBudget);
                        str = `${head}${marker}${tail}`;
                    }
                } else {
                    const marker = '\n... [TRUNCATED BY MODULAR-RSI]';
                    const markerBytes = Buffer.byteLength(marker, 'utf8');
                    const contentBudget = maxBytes - markerBytes;
                    if (contentBudget <= 0) {
                        str = sliceUtf8Head(Buffer.from(marker.trim(), 'utf8'), maxBytes);
                    } else {
                        str = sliceUtf8Head(strBuf, contentBudget) + marker;
                    }
                }
            }

            return {
                observation: str,
                originalBytes,
                processedBytes: Buffer.byteLength(str, 'utf8'),
                truncated
            };
        },

        /**
         * Validates and repairs a tool call argument payload before execution.
         * @param {Object} toolDefinition - Tool schema containing parameter specs.
         * @param {Object} candidateArgs - Raw arguments proposed by model.
         * @returns {{ valid: boolean, repairedArgs: Object, errors: string[] }}
         */
        sanitizeToolArgs(toolDefinition, candidateArgs = {}) {
            const spec = moduleSpecs[RSI_MODULES.TOOL_USE];
            const errors = [];
            let repairedArgs = { ...candidateArgs };

            if (!toolDefinition || typeof toolDefinition !== 'object') {
                return { valid: true, repairedArgs, errors: [] };
            }

            const expectedParams = toolDefinition.parameters?.properties || {};
            const requiredParams = toolDefinition.parameters?.required || [];

            // Check for unknown parameters
            if (!spec.allowUnknownParams) {
                for (const key of Object.keys(repairedArgs)) {
                    if (!Object.hasOwn(expectedParams, key)) {
                        delete repairedArgs[key];
                    }
                }
            }

            // Type check and coercion
            for (const [paramName, paramSchema] of Object.entries(expectedParams)) {
                let val = repairedArgs[paramName];
                if (val === undefined) {
                    if (requiredParams.includes(paramName)) {
                        errors.push(`Missing required parameter: "${paramName}"`);
                    }
                    continue;
                }

                if (spec.autoCoerceJsonStrings && typeof val === 'string' && (paramSchema.type === 'object' || paramSchema.type === 'array')) {
                    try {
                        val = JSON.parse(val);
                        repairedArgs[paramName] = val;
                    } catch {
                        // ignore parse error, will fail type check below
                    }
                }

                if (spec.enforceSchemaTypes) {
                    if (paramSchema.type === 'number' || paramSchema.type === 'integer') {
                        if (typeof val === 'string') {
                            const trimmed = val.trim();
                            const parsed = trimmed.length > 0 ? Number(trimmed) : NaN;
                            if (!Number.isFinite(parsed) || (paramSchema.type === 'integer' && !Number.isInteger(parsed))) {
                                errors.push(`Parameter "${paramName}" expected ${paramSchema.type}, got "${val}"`);
                            } else {
                                repairedArgs[paramName] = parsed;
                            }
                        } else if (
                            typeof val !== 'number' ||
                            !Number.isFinite(val) ||
                            (paramSchema.type === 'integer' && !Number.isInteger(val))
                        ) {
                            errors.push(`Parameter "${paramName}" expected type ${paramSchema.type}, got ${typeof val}`);
                        }
                    } else if (paramSchema.type === 'boolean') {
                        if (typeof val === 'string') {
                            const lower = val.trim().toLowerCase();
                            if (lower === 'true') repairedArgs[paramName] = true;
                            else if (lower === 'false') repairedArgs[paramName] = false;
                            else errors.push(`Parameter "${paramName}" expected boolean, got "${val}"`);
                        } else if (typeof val !== 'boolean') {
                            errors.push(`Parameter "${paramName}" expected boolean, got ${typeof val}`);
                        }
                    } else if (paramSchema.type === 'array' && !Array.isArray(val)) {
                        errors.push(`Parameter "${paramName}" expected array, got ${typeof val}`);
                    } else if (paramSchema.type === 'object' && (!val || typeof val !== 'object' || Array.isArray(val))) {
                        errors.push(`Parameter "${paramName}" expected object, got ${Array.isArray(val) ? 'array' : (val === null ? 'null' : typeof val)}`);
                    }
                }
            }

            return {
                valid: errors.length === 0,
                repairedArgs,
                errors
            };
        },

        /**
         * Audits whether a task completion claim should be accepted or rejected.
         * @param {Object} proposal - Task completion claims { subtasksTotal, subtasksDone, confidence, stepsRun }
         * @returns {{ approved: boolean, reason: string }}
         */
        verifyTaskCompletion(proposal = {}) {
            const spec = moduleSpecs[RSI_MODULES.TASK_COMPLETION];
            const { subtasksTotal = 0, subtasksDone = 0, confidence = 1.0, stepsRun = 1 } = proposal;

            if (spec.preventZeroStepSuccess && stepsRun <= 0) {
                return { approved: false, reason: 'Zero-step completion rejected by TaskCompletionDetection policy.' };
            }

            if (spec.verifyAllSubtasksComplete && subtasksTotal > 0 && subtasksDone < subtasksTotal) {
                return {
                    approved: false,
                    reason: `Incomplete subtasks: ${subtasksDone}/${subtasksTotal} finished.`
                };
            }

            if (confidence < spec.minimumConfidenceScore) {
                return {
                    approved: false,
                    reason: `Confidence ${confidence.toFixed(2)} below minimum threshold ${spec.minimumConfidenceScore}.`
                };
            }

            return { approved: true, reason: 'Task completion criteria satisfied.' };
        },

        /**
         * Contrastive Trajectory Attribution:
         * Compares a failed trajectory against expected criteria or a successful baseline,
         * attributing the root failure to one of the 5 functional harness modules.
         *
         * @param {Object} failedTrajectory
         * @param {Object} [contrastiveBaseline={}]
         * @returns {{ attributedModule: string, deficiencyType: string, rationale: string, suggestedPatch: Object }}
         */
        attributeFailure(failedTrajectory = {}, contrastiveBaseline = {}) {
            const {
                errorCount = 0,
                iterations = 0,
                malformedToolCalls = 0,
                contextTokenPeak = 0,
                observationBytesPeak = 0,
                prematureExit = false,
                subtasksRemaining = 0,
                errorMessage = ''
            } = failedTrajectory;

            // 1. Tool Use attribution
            if (malformedToolCalls > 0 || errorMessage.toLowerCase().includes('schema') || errorMessage.toLowerCase().includes('argument')) {
                return {
                    attributedModule: RSI_MODULES.TOOL_USE,
                    deficiencyType: 'SCHEMA_ARGUMENT_ERROR',
                    rationale: `Trajectory failed with ${malformedToolCalls} malformed tool calls or schema violations.`,
                    suggestedPatch: {
                        autoCoerceJsonStrings: true,
                        retryOnMalformedArgs: true,
                        maxToolRetries: Math.max(3, moduleSpecs[RSI_MODULES.TOOL_USE].maxToolRetries + 1)
                    }
                };
            }

            // 2. Task Completion Detection attribution
            if (prematureExit || (subtasksRemaining > 0 && errorMessage.toLowerCase().includes('done'))) {
                return {
                    attributedModule: RSI_MODULES.TASK_COMPLETION,
                    deficiencyType: 'PREMATURE_TERMINATION',
                    rationale: `Agent reported completion with ${subtasksRemaining} uncompleted subtasks.`,
                    suggestedPatch: {
                        verifyAllSubtasksComplete: true,
                        minimumConfidenceScore: Math.min(0.95, moduleSpecs[RSI_MODULES.TASK_COMPLETION].minimumConfidenceScore + 0.05)
                    }
                };
            }

            // 3. Observation Management attribution
            if (observationBytesPeak > moduleSpecs[RSI_MODULES.OBSERVATION_MGMT].maxObservationBytes * 1.5) {
                return {
                    attributedModule: RSI_MODULES.OBSERVATION_MGMT,
                    deficiencyType: 'OBSERVATION_BLOWUP',
                    rationale: `Observation output (${observationBytesPeak} bytes) exceeded budget, causing context pollution.`,
                    suggestedPatch: {
                        maxObservationBytes: Math.floor(moduleSpecs[RSI_MODULES.OBSERVATION_MGMT].maxObservationBytes * 0.75),
                        truncateMiddle: true
                    }
                };
            }

            // 4. Context Management attribution
            if (contextTokenPeak > moduleSpecs[RSI_MODULES.CONTEXT_MGMT].maxContextTokens * 0.9) {
                return {
                    attributedModule: RSI_MODULES.CONTEXT_MGMT,
                    deficiencyType: 'CONTEXT_BUDGET_EXHAUSTION',
                    rationale: `Context token peak reached ${contextTokenPeak} tokens, approaching limit.`,
                    suggestedPatch: {
                        evictIntermediateReasoning: true,
                        retrievalGateThreshold: Math.min(0.85, moduleSpecs[RSI_MODULES.CONTEXT_MGMT].retrievalGateThreshold + 0.05)
                    }
                };
            }

            // 5. Agent Loop attribution (default fallback for timeouts / iteration exhaustions)
            return {
                attributedModule: RSI_MODULES.AGENT_LOOP,
                deficiencyType: iterations >= moduleSpecs[RSI_MODULES.AGENT_LOOP].maxIterations ? 'ITERATION_QUOTA_EXHAUSTED' : 'UNHANDLED_ERROR_LOOP',
                rationale: `Agent loop halted after ${iterations} iterations with errorCount=${errorCount}.`,
                suggestedPatch: {
                    maxIterations: Math.min(50, moduleSpecs[RSI_MODULES.AGENT_LOOP].maxIterations + 10),
                    circuitBreakerThreshold: Math.max(3, moduleSpecs[RSI_MODULES.AGENT_LOOP].circuitBreakerThreshold + 1)
                }
            };
        },

        /**
         * Applies a recursive self-improvement patch to a targeted harness module,
         * and optionally records the structured counterfactual SIM entry (arXiv:2611.18856).
         *
         * @param {string} moduleName
         * @param {Object} patchConfig
         * @param {string} [rationale='']
         * @param {Object|null} [simMeta=null] - Optional SIM metadata (`{ problemId, rootCause, round, sample, predicted, fixed, missed, afterPassed, beforePassed, passed, total, files, domain, benchmark, policyModel }`).
         * @returns {{ updatedSpec: Object, version: number, simEntry: Object|null }}
         */
        applyRsiPatch(moduleName, patchConfig = {}, rationale = '', simMeta = null) {
            if (!moduleSpecs[moduleName]) {
                throw new Error(`[ModularRSI] Cannot patch unknown module: "${moduleName}"`);
            }

            const current = moduleSpecs[moduleName];
            const newVersion = (current.version || 1) + 1;
            const updatedSpec = {
                ...current,
                ...patchConfig,
                version: newVersion
            };

            moduleSpecs[moduleName] = updatedSpec;
            const timestamp = new Date().toISOString();

            const evolutionRecord = {
                moduleName,
                fromVersion: current.version,
                toVersion: newVersion,
                patch: patchConfig,
                rationale,
                timestamp
            };
            evolutionHistory.push(evolutionRecord);

            let simEntry = null;
            if (simMeta && typeof simMeta === 'object') {
                const defaultRootCause = simMeta.rootCause || simMeta.name || `${moduleName}_deficiency`;
                simEntry = sim.recordAttempt({
                    ...simMeta,
                    rootCause: defaultRootCause,
                    what: simMeta.what || `Patched ${moduleName} v${current.version}->v${newVersion}: ${JSON.stringify(patchConfig)}`,
                    rationale: simMeta.rationale || rationale,
                    domain: simMeta.domain || harnessContext.domain,
                    benchmark: simMeta.benchmark ?? harnessContext.benchmark,
                    policyModel: simMeta.policyModel ?? harnessContext.policyModel,
                    moduleName,
                    timestamp
                });
            }

            return {
                updatedSpec: { ...updatedSpec },
                version: newVersion,
                simEntry
            };
        },

        /**
         * Evaluates a candidate module patch against the active Rejection Ledger and
         * (when score buffers are provided) GUARD's Soft-HURT promotion gate before mutating specs.
         *
         * Blocks verbatim retries of previously rejected patches (while allowing `[iff]` scoped
         * refinements with a distinct `iffCondition`), records new rejections into the bounded
         * ledger, and mutates `moduleSpecs` only on `PROMOTE` (or when no score buffers are supplied).
         *
         * @param {string} moduleName
         * @param {Object} [patchConfig={}]
         * @param {string} [rationale='']
         * @param {Object|null} [simMeta=null]
         * @param {Object|null} [gateInput=null] - `{ incumbentScores, candidateScores, gateOptions, iffCondition, allowPreviouslyRejected, recordRejectedInSim }`
         * @returns {Object} Gate & application outcome.
         */
        evaluateAndApplyRsiPatch(moduleName, patchConfig = {}, rationale = '', simMeta = null, gateInput = null) {
            if (!moduleSpecs[moduleName]) {
                throw new Error(`[ModularRSI] Cannot patch unknown module: "${moduleName}"`);
            }

            const rootCause = String(simMeta?.rootCause || simMeta?.name || `${moduleName}_deficiency`).trim();
            const iffCondition = gateInput?.iffCondition ? String(gateInput.iffCondition).trim() : null;
            const candidateIdentity = {
                moduleName,
                rootCause,
                patch: patchConfig,
                iffCondition
            };

            if (!gateInput?.allowPreviouslyRejected && rejectionLedger.hasRejected(candidateIdentity)) {
                const rejectionEntry = rejectionLedger.recordRejection({
                    ...candidateIdentity,
                    ruleExcerpt: rationale,
                    round: Number.isInteger(simMeta?.round) ? simMeta.round : 0,
                    decision: SOFT_HURT_DECISIONS.REJECT,
                    reason: 'PREVIOUSLY_REJECTED_IN_LEDGER'
                });
                return {
                    applied: false,
                    decision: SOFT_HURT_DECISIONS.REJECT,
                    reason: 'PREVIOUSLY_REJECTED_IN_LEDGER',
                    gateResult: null,
                    rejectionEntry,
                    patchResult: null
                };
            }

            const hasScores = Boolean(
                gateInput &&
                gateInput.incumbentScores &&
                gateInput.candidateScores
            );

            if (!hasScores) {
                const patchResult = this.applyRsiPatch(moduleName, patchConfig, rationale, simMeta);
                return {
                    applied: true,
                    decision: SOFT_HURT_DECISIONS.PROMOTE,
                    reason: 'UNGATED_DIRECT_APPLY',
                    gateResult: null,
                    rejectionEntry: null,
                    patchResult
                };
            }

            const gateResult = evaluateSoftHurtGate(
                gateInput.incumbentScores,
                gateInput.candidateScores,
                gateInput.gateOptions || {}
            );

            if (gateResult.promoted) {
                const patchResult = this.applyRsiPatch(moduleName, patchConfig, rationale, simMeta);
                return {
                    applied: true,
                    decision: gateResult.decision,
                    reason: gateResult.reason,
                    gateResult,
                    rejectionEntry: null,
                    patchResult
                };
            }

            const rejectionEntry = rejectionLedger.recordRejection({
                ...candidateIdentity,
                ruleExcerpt: rationale,
                round: Number.isInteger(simMeta?.round) ? simMeta.round : 0,
                gateResult
            });

            if (gateInput.recordRejectedInSim && simMeta && typeof simMeta === 'object') {
                sim.recordAttempt({
                    ...simMeta,
                    rootCause,
                    accepted: false,
                    includeRejected: true,
                    what: simMeta.what || `Rejected ${moduleName} patch (${gateResult.decision}: ${gateResult.reason}): ${JSON.stringify(patchConfig)}`,
                    rationale: simMeta.rationale || rationale,
                    domain: simMeta.domain || harnessContext.domain,
                    benchmark: simMeta.benchmark ?? harnessContext.benchmark,
                    policyModel: simMeta.policyModel ?? harnessContext.policyModel,
                    moduleName
                });
            }

            return {
                applied: false,
                decision: gateResult.decision,
                reason: gateResult.reason,
                gateResult,
                rejectionEntry,
                patchResult: null
            };
        },

        /**
         * Gets the full audit trail of recursive self-improvement patches.
         * @returns {Array<Object>}
         */
        getEvolutionHistory() {
            return [...evolutionHistory];
        },

        /**
         * Gets the attached Self-Improvement Memory (SIM) instance.
         * @returns {Object}
         */
        getSim() {
            return sim;
        },

        /**
         * Gets the attached GUARD Rejection Ledger instance.
         * @returns {Object}
         */
        getRejectionLedger() {
            return rejectionLedger;
        },

        /**
         * Marks a SIM problem/lesson as exercised in `round` (arXiv:2611.28244).
         */
        markLessonUsed(idOrName, round = undefined) {
            return sim.markLessonUsed(idOrName, round);
        },

        /**
         * Prunes persistently unused SIM lessons across `maxIdleRounds` consecutive rounds (arXiv:2611.28244).
         */
        pruneUnusedLessons(pruneOptions = {}) {
            return sim.pruneUnusedLessons(pruneOptions);
        },

        /**
         * Continues harness optimization into a new dataset or policy-model setting
         * under one of the four CRSI transfer modes (`cold_start`, `harness_transfer`,
         * `problem_only`, `full_sim`).
         *
         * @param {Object} [transferOptions={}]
         * @returns {Object} Target-stage ModularRsiHarness instance.
         */
        continueHarness(transferOptions = {}) {
            const {
                mode = SIM_TRANSFER_MODES.FULL_SIM,
                arm = harnessContext.benchmark || 'source_rsi',
                domain = transferOptions.targetDomain || harnessContext.domain,
                into = transferOptions.benchmark || 'target_rsi',
                benchmark = harnessContext.benchmark,
                policyModel = harnessContext.policyModel,
                seedSpecs = {}
            } = transferOptions;

            const transferredSim = sim.transferTo({ arm, domain, into, mode });
            const nextSpecs = mode === SIM_TRANSFER_MODES.COLD_START
                ? seedSpecs
                : this.getAllSpecs();
            const nextRejectionLedger = (mode === SIM_TRANSFER_MODES.COLD_START || mode === SIM_TRANSFER_MODES.HARNESS_TRANSFER)
                ? createRejectionLedger({ maxEntries: rejectionLedger.toJSON().maxEntries })
                : createRejectionLedger(rejectionLedger.toJSON());

            return createModularRsiHarness(nextSpecs, {
                sim: transferredSim,
                rejectionLedger: nextRejectionLedger,
                domain,
                benchmark,
                policyModel
            });
        }
    };
}

function sanitizeSpliceSeedMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const cloned = cloneJson(messages).filter((m) => m && typeof m === 'object' && typeof m.role === 'string');
    // Validate assistant/tool exchanges across the entire retained history:
    // drop invalid/duplicate/unresponded/incomplete tool_call exchanges and orphan tool messages.
    const sanitized = [];
    let i = 0;
    while (i < cloned.length) {
        const msg = cloned[i];
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            let j = i + 1;
            while (j < cloned.length && cloned[j].role === 'tool') {
                j += 1;
            }
            const toolMessages = cloned.slice(i + 1, j);
            if (msg.tool_calls.length === 0) {
                sanitized.push(msg);
                i = j;
                continue;
            }
            const expectedIds = msg.tool_calls.map((tc) => (typeof tc?.id === 'string' ? tc.id.trim() : ''));
            const expectedSet = new Set(expectedIds);
            const hasValidExpectedIds =
                expectedIds.length > 0 &&
                expectedIds.every(Boolean) &&
                expectedSet.size === expectedIds.length;
            if (!hasValidExpectedIds || toolMessages.length === 0) {
                i = j;
                continue;
            }
            const matchedPrefix = [];
            const matchedIds = new Set();
            for (const tm of toolMessages) {
                const tid = typeof tm.tool_call_id === 'string' ? tm.tool_call_id.trim() : '';
                if (!tid || !expectedSet.has(tid) || matchedIds.has(tid)) {
                    break;
                }
                matchedIds.add(tid);
                matchedPrefix.push(tm);
            }
            if (matchedIds.size === expectedSet.size) {
                sanitized.push(msg);
                for (let p = 0; p < matchedPrefix.length; p += 1) {
                    sanitized.push(matchedPrefix[p]);
                }
            }
            i = j;
            continue;
        }
        if (msg.role === 'tool') {
            i += 1;
            continue;
        }
        sanitized.push(msg);
        i += 1;
    }
    return sanitized;
}

/**
 * Groups rollout trajectories by `taskId` and flags all-fail rollout groups (`passCount === 0`)
 * where standard outcome-only supervision yields zero positive signal (arXiv:2611.34777 §3.1).
 *
 * @param {Array<Object>} [rollouts=[]]
 * @returns {Object}
 */
export function tagAllFailRolloutGroups(rollouts = []) {
    const byTask = Object.create(null);
    let totalRollouts = 0;

    for (const item of Array.isArray(rollouts) ? rollouts : []) {
        if (!item || typeof item !== 'object') continue;
        const taskId = String(item.taskId || item.id || '').trim();
        if (!taskId) continue;

        const passed = typeof item.oraclePassed === 'boolean'
            ? item.oraclePassed
            : typeof item.passed === 'boolean'
                ? item.passed
                : Boolean(item.devPassed);

        if (!Object.hasOwn(byTask, taskId)) {
            byTask[taskId] = {
                taskId,
                rolloutCount: 0,
                passCount: 0,
                failCount: 0,
                passRate: 0,
                isAllFail: false,
                rolloutIds: []
            };
        }

        const bucket = byTask[taskId];
        bucket.rolloutCount += 1;
        totalRollouts += 1;
        if (passed) {
            bucket.passCount += 1;
        } else {
            bucket.failCount += 1;
        }
        if (item.rolloutId !== undefined && item.rolloutId !== null) {
            bucket.rolloutIds.push(String(item.rolloutId));
        }
    }

    const groups = [];
    const allFailTaskIds = [];
    const solvedTaskIds = [];
    const partialTaskIds = [];

    for (const taskId of Object.keys(byTask)) {
        const g = byTask[taskId];
        g.passRate = g.rolloutCount > 0 ? Number((g.passCount / g.rolloutCount).toFixed(4)) : 0;
        g.isAllFail = g.rolloutCount > 0 && g.passCount === 0;
        groups.push(g);
        if (g.isAllFail) {
            allFailTaskIds.push(taskId);
        } else if (g.passCount === g.rolloutCount) {
            solvedTaskIds.push(taskId);
        } else {
            partialTaskIds.push(taskId);
        }
    }

    return {
        groups,
        allFailTaskIds,
        solvedTaskIds,
        partialTaskIds,
        summary: {
            totalTasks: groups.length,
            totalRollouts,
            allFailCount: allFailTaskIds.length,
            partialCount: partialTaskIds.length,
            allPassCount: solvedTaskIds.length
        }
    };
}

/**
 * Deterministically localizes the earliest causal failure splice point in a failed agent trajectory
 * (`TOOL_ERROR`, `VERIFY_FAILURE`, `CONTEXT_OVERFLOW`, `PREMATURE_COMMIT_ORACLE_FAIL`, or `PHASE_STALL`)
 * and extracts the clean pre-failure discovery message prefix for bounded option replay (arXiv:2611.34777).
 *
 * @param {Object} [trajectory={}]
 * @returns {Object}
 */
export function localizeTrajectorySplicePoint(trajectory = {}) {
    if (!trajectory || typeof trajectory !== 'object') {
        return {
            spliceFound: false,
            reason: SPLICE_TRIGGER_REASONS.NONE,
            spliceTurnIndex: -1,
            errorTurnIndex: -1,
            prefixLength: 0,
            faultyTool: null,
            errorSummary: '',
            seedMessages: []
        };
    }

    const turns = Array.isArray(trajectory.turns) ? trajectory.turns : [];
    const overallPassed = typeof trajectory.oraclePassed === 'boolean'
        ? trajectory.oraclePassed
        : typeof trajectory.passed === 'boolean'
            ? trajectory.passed
            : null;

    if (overallPassed === true) {
        return {
            spliceFound: false,
            reason: SPLICE_TRIGGER_REASONS.NONE,
            spliceTurnIndex: -1,
            errorTurnIndex: -1,
            prefixLength: turns.length,
            faultyTool: null,
            errorSummary: '',
            seedMessages: []
        };
    }

    let firstMutationTurnIdx = -1;
    let lastDiscoveryTurnIdx = -1;
    let hasAnyLaterProgressAfter = (idx) => {
        for (let k = idx + 1; k < turns.length; k++) {
            const tcs = Array.isArray(turns[k]?.toolCalls) ? turns[k].toolCalls : [];
            if (tcs.some((c) => c && typeof c === 'object' && !c.hasError)) {
                return true;
            }
        }
        return false;
    };

    const extractSeedAt = (cutIdx) => {
        if (cutIdx >= 0 && cutIdx < turns.length && Array.isArray(turns[cutIdx]?.messagesSnapshotBefore)) {
            return sanitizeSpliceSeedMessages(turns[cutIdx].messagesSnapshotBefore);
        }
        if (Array.isArray(trajectory.initialMessages)) {
            return sanitizeSpliceSeedMessages(trajectory.initialMessages);
        }
        return [];
    };

    for (let i = 0; i < turns.length; i++) {
        const turn = turns[i] || {};
        const turnErr = typeof turn.error === 'string' ? turn.error.trim() : '';
        if (turnErr && /exceed_context_size_error|context\s+(?:size|length)|maximum context/i.test(turnErr)) {
            const cutIdx = firstMutationTurnIdx !== -1 ? firstMutationTurnIdx : Math.max(0, i - 1);
            return {
                spliceFound: true,
                reason: SPLICE_TRIGGER_REASONS.CONTEXT_OVERFLOW,
                spliceTurnIndex: cutIdx,
                errorTurnIndex: i,
                prefixLength: cutIdx,
                faultyTool: null,
                errorSummary: turnErr.slice(0, 500),
                seedMessages: extractSeedAt(cutIdx)
            };
        }

        const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
        for (const tc of toolCalls) {
            if (!tc || typeof tc !== 'object') continue;
            const toolName = String(tc.name || '').trim();
            const isReadOnlyProbe =
                toolName === 'read_file' || toolName === 'list_dir' || toolName === 'search_symbols';
            if (isReadOnlyProbe && !tc.hasError) {
                lastDiscoveryTurnIdx = i;
            }
            if ((toolName === 'edit_file' || toolName === 'stage_diff') && firstMutationTurnIdx === -1 && !tc.hasError) {
                firstMutationTurnIdx = i;
            }

            const isVerifyCmd = toolName === 'run_command';
            const verifyFailed =
                isVerifyCmd &&
                (tc.passed === false || (Number.isInteger(tc.exitCode) && tc.exitCode !== 0) || tc.hasError === true);

            if (verifyFailed) {
                const cutIdx = firstMutationTurnIdx !== -1 ? firstMutationTurnIdx : i;
                const summary = String(tc.errorSummary || tc.output || 'Verification command failed').trim().slice(0, 600);
                return {
                    spliceFound: true,
                    reason: SPLICE_TRIGGER_REASONS.VERIFY_FAILURE,
                    spliceTurnIndex: cutIdx,
                    errorTurnIndex: i,
                    prefixLength: cutIdx,
                    faultyTool: toolName,
                    errorSummary: summary,
                    seedMessages: extractSeedAt(cutIdx)
                };
            }

            if (!isVerifyCmd && tc.hasError === true) {
                // Benign exploratory PLAN probes (e.g. list_dir('test') -> not found) followed by clean progress
                // are not causal trajectory failures; preserve full discovery prefix up to actual mutation/failure.
                if (isReadOnlyProbe && hasAnyLaterProgressAfter(i)) {
                    continue;
                }
                const summary = String(tc.errorSummary || tc.error || `Tool ${toolName} returned an error`).trim().slice(0, 600);
                return {
                    spliceFound: true,
                    reason: SPLICE_TRIGGER_REASONS.TOOL_ERROR,
                    spliceTurnIndex: i,
                    errorTurnIndex: i,
                    prefixLength: i,
                    faultyTool: toolName || null,
                    errorSummary: summary,
                    seedMessages: extractSeedAt(i)
                };
            }
        }
    }

    const topLevelErr = typeof trajectory.error === 'string' ? trajectory.error.trim() : '';
    if (topLevelErr && /exceed_context_size_error|context\s+(?:size|length)|maximum context/i.test(topLevelErr)) {
        const cutIdx = firstMutationTurnIdx !== -1 ? firstMutationTurnIdx : Math.max(0, turns.length - 1);
        return {
            spliceFound: true,
            reason: SPLICE_TRIGGER_REASONS.CONTEXT_OVERFLOW,
            spliceTurnIndex: cutIdx,
            errorTurnIndex: Math.max(0, turns.length - 1),
            prefixLength: cutIdx,
            faultyTool: null,
            errorSummary: topLevelErr.slice(0, 500),
            seedMessages: extractSeedAt(cutIdx)
        };
    }

    if (firstMutationTurnIdx !== -1) {
        const oracleErr = String(trajectory.oracleError || trajectory.errorSummary || 'Committed edit failed held-out specification').trim();
        return {
            spliceFound: true,
            reason: SPLICE_TRIGGER_REASONS.PREMATURE_COMMIT_ORACLE_FAIL,
            spliceTurnIndex: firstMutationTurnIdx,
            errorTurnIndex: Math.max(firstMutationTurnIdx, turns.length - 1),
            prefixLength: firstMutationTurnIdx,
            faultyTool: 'edit_file',
            errorSummary: oracleErr.slice(0, 600),
            seedMessages: extractSeedAt(firstMutationTurnIdx)
        };
    }

    if (turns.length > 0 || topLevelErr) {
        const cutIdx = lastDiscoveryTurnIdx !== -1
            ? Math.min(lastDiscoveryTurnIdx + 1, Math.max(0, turns.length - 1))
            : 0;
        return {
            spliceFound: true,
            reason: SPLICE_TRIGGER_REASONS.PHASE_STALL,
            spliceTurnIndex: cutIdx,
            errorTurnIndex: Math.max(0, turns.length - 1),
            prefixLength: cutIdx,
            faultyTool: null,
            errorSummary: (topLevelErr || 'Trajectory exhausted turn budget before staging a valid fix').slice(0, 500),
            seedMessages: extractSeedAt(cutIdx)
        };
    }

    return {
        spliceFound: false,
        reason: SPLICE_TRIGGER_REASONS.NONE,
        spliceTurnIndex: -1,
        errorTurnIndex: -1,
        prefixLength: 0,
        faultyTool: null,
        errorSummary: '',
        seedMessages: []
    };
}

function computeAverageRanks(values) {
    const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v);
    const ranks = new Array(values.length);
    let i = 0;
    while (i < indexed.length) {
        let j = i + 1;
        while (j < indexed.length && Math.abs(indexed[j].v - indexed[i].v) <= 1e-12) {
            j += 1;
        }
        const avgRank = (i + 1 + j) / 2;
        for (let k = i; k < j; k++) {
            ranks[indexed[k].idx] = avgRank;
        }
        i = j;
    }
    return ranks;
}

function pearsonFromArrays(xs, ys) {
    const n = xs.length;
    if (n < 2 || ys.length !== n) return null;
    const meanX = xs.reduce((s, x) => s + x, 0) / n;
    const meanY = ys.reduce((s, y) => s + y, 0) / n;
    let cov = 0;
    let varX = 0;
    let varY = 0;
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - meanX;
        const dy = ys[i] - meanY;
        cov += dx * dy;
        varX += dx * dx;
        varY += dy * dy;
    }
    if (varX <= 1e-12 || varY <= 1e-12) return null;
    return Number((cov / Math.sqrt(varX * varY)).toFixed(4));
}

/**
 * Evaluates whether local option continuation success ($\hat{V}(o_k)$) predicts downstream
 * held-out task success across `(option, continuation)` or `(task, option)` observations (arXiv:2611.34777).
 *
 * @param {Array<{ continuationValue: number, taskPassed: number | boolean }>} [pairs=[]]
 * @returns {Object}
 */
export function computeContinuationTaskCorrelation(pairs = []) {
    const clean = [];
    for (const p of Array.isArray(pairs) ? pairs : []) {
        if (!p || typeof p !== 'object') continue;
        const x = Number(p.continuationValue);
        const y = typeof p.taskPassed === 'boolean' ? (p.taskPassed ? 1 : 0) : Number(p.taskPassed);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        clean.push({ x, y });
    }

    const n = clean.length;
    const xs = clean.map((c) => c.x);
    const ys = clean.map((c) => c.y);
    const pearsonR = pearsonFromArrays(xs, ys);
    const spearmanRho = n >= 2 ? pearsonFromArrays(computeAverageRanks(xs), computeAverageRanks(ys)) : null;

    const posBucket = clean.filter((c) => c.x > 0);
    const zeroBucket = clean.filter((c) => c.x <= 0);
    const positiveContinuationTaskRate = posBucket.length > 0
        ? Number((posBucket.reduce((s, c) => s + c.y, 0) / posBucket.length).toFixed(4))
        : null;
    const zeroContinuationTaskRate = zeroBucket.length > 0
        ? Number((zeroBucket.reduce((s, c) => s + c.y, 0) / zeroBucket.length).toFixed(4))
        : null;
    const directionalLift =
        positiveContinuationTaskRate !== null && zeroContinuationTaskRate !== null
            ? Number((positiveContinuationTaskRate - zeroContinuationTaskRate).toFixed(4))
            : null;

    return {
        sampleCount: n,
        pearsonR,
        spearmanRho,
        positiveBucketCount: posBucket.length,
        zeroBucketCount: zeroBucket.length,
        positiveContinuationTaskRate,
        zeroContinuationTaskRate,
        directionalLift
    };
}

/**
 * Scores $K$ bounded splice options across $M$ continuation rollouts each, computes return-weighted
 * positive local target weights ($w_k \propto \max(0, \hat{V}(o_k) - b)$), selects the top option,
 * and measures continuation-to-oracle correlation (arXiv:2611.34777).
 *
 * @param {Array<Object>} [optionsInput=[]]
 * @param {Object} [config={}]
 * @returns {Object}
 */
export function scoreSpliceOptionContinuations(optionsInput = [], config = {}) {
    const rawBaseline = Number(config.baselineValue);
    const baselineValue = Number.isFinite(rawBaseline) ? Math.max(0, Math.min(1, rawBaseline)) : 0;

    const scoredOptions = [];
    const correlationPairs = [];

    for (let idx = 0; idx < (Array.isArray(optionsInput) ? optionsInput.length : 0); idx++) {
        const opt = optionsInput[idx];
        if (!opt || typeof opt !== 'object') continue;
        const optionId = String(opt.optionId || `opt_${idx + 1}`).trim();
        const description = String(opt.description || opt.hypothesis || '').trim();
        const continuations = Array.isArray(opt.continuations) ? opt.continuations : [];

        let validCount = 0;
        let contPassCount = 0;
        let oraclePassCount = 0;
        let totalTurns = 0;
        let totalPromptTokens = 0;

        for (const c of continuations) {
            if (!c || typeof c !== 'object') continue;
            validCount += 1;
            const contPass = Boolean(c.continuationPassed ?? c.devPassed);
            const orcPass = Boolean(c.oraclePassed ?? c.taskPassed);
            if (contPass) contPassCount += 1;
            if (orcPass) oraclePassCount += 1;
            const t = Number(c.turns);
            const pt = Number(c.promptTokens);
            if (Number.isFinite(t) && t >= 0) totalTurns += t;
            if (Number.isFinite(pt) && pt >= 0) totalPromptTokens += pt;
        }

        const total = validCount;
        const continuationValue = total > 0 ? Number((contPassCount / total).toFixed(4)) : 0;
        const oraclePassRate = total > 0 ? Number((oraclePassCount / total).toFixed(4)) : 0;
        const advantage = Number(Math.max(0, continuationValue - baselineValue).toFixed(4));
        const meanTurns = total > 0 ? Number((totalTurns / total).toFixed(2)) : 0;
        const meanPromptTokens = total > 0 ? Math.round(totalPromptTokens / total) : 0;

        scoredOptions.push({
            optionId,
            description,
            continuationTotal: total,
            continuationPassCount: contPassCount,
            continuationValue,
            oraclePassCount,
            oraclePassRate,
            advantage,
            targetWeight: 0,
            meanTurns,
            meanPromptTokens
        });

        if (total > 0) {
            correlationPairs.push({
                continuationValue,
                taskPassed: oraclePassRate
            });
        }
    }

    const totalAdvantage = scoredOptions.reduce((s, o) => s + o.advantage, 0);
    let positiveOptionCount = 0;
    for (const o of scoredOptions) {
        if (o.advantage > 0) {
            positiveOptionCount += 1;
            o.targetWeight = totalAdvantage > 0 ? Number((o.advantage / totalAdvantage).toFixed(4)) : 0;
        }
    }

    const ranked = [...scoredOptions].sort((a, b) => {
        if (b.continuationValue !== a.continuationValue) return b.continuationValue - a.continuationValue;
        if (a.meanTurns !== b.meanTurns) return a.meanTurns - b.meanTurns;
        if (a.meanPromptTokens !== b.meanPromptTokens) return a.meanPromptTokens - b.meanPromptTokens;
        return a.optionId.localeCompare(b.optionId);
    });

    const bestOption = ranked.length > 0 ? ranked[0] : null;
    return {
        options: scoredOptions,
        positiveOptionCount,
        bestOptionId: bestOption ? bestOption.optionId : null,
        bestOption,
        graduatedFromAllFail: Boolean(bestOption && bestOption.oraclePassCount > 0),
        correlation: computeContinuationTaskCorrelation(correlationPairs)
    };
}

/**
 * Evaluates an agent trajectory against an exact minimum-action bound ($L^*$) and residual
 * state-criteria distance ($d_{\text{res}} = C_{\text{total}} - C_{\text{passed}}$), separating
 * optimal execution, bounded detours, premature stopping-short, and budget-exhausted wandering
 * (DetourBench, arXiv:2611.20844).
 *
 * @param {Object} [input={}]
 * @returns {Object}
 */
export function evaluateTrajectoryDetourMetrics(input = {}) {
    if (!input || typeof input !== 'object') {
        throw new Error('[DetourBench] evaluateTrajectoryDetourMetrics requires an input object.');
    }

    const rawMinBound = Number(input.minActionBound);
    const minActionBound = Number.isFinite(rawMinBound) && rawMinBound >= 1 ? Math.trunc(rawMinBound) : 1;

    const rawActual = Number(input.actualSteps ?? input.totalToolSteps);
    const actualSteps = Number.isFinite(rawActual) && rawActual >= 0 ? Math.trunc(rawActual) : 0;

    const rawFailedSteps = Number(input.failedSteps ?? input.failedToolSteps ?? 0);
    const failedSteps = Number.isFinite(rawFailedSteps) && rawFailedSteps >= 0
        ? Math.min(actualSteps, Math.trunc(rawFailedSteps))
        : 0;

    const rawCriteriaTotal = Number(input.criteriaTotal ?? 1);
    const criteriaTotal = Number.isFinite(rawCriteriaTotal) && rawCriteriaTotal >= 1
        ? Math.trunc(rawCriteriaTotal)
        : 1;

    const rawCriteriaPassed = Number(
        input.criteriaPassed !== undefined ? input.criteriaPassed : (input.strictPassed ? criteriaTotal : 0)
    );
    const criteriaPassed = Number.isFinite(rawCriteriaPassed)
        ? Math.max(0, Math.min(criteriaTotal, Math.trunc(rawCriteriaPassed)))
        : 0;

    const residualWork = criteriaTotal - criteriaPassed;
    const residualRatio = Number((residualWork / criteriaTotal).toFixed(4));
    const detourSteps = Math.max(0, actualSteps - minActionBound);
    const detourRatio = Number((actualSteps / minActionBound).toFixed(4));
    const actionOptimality = actualSteps > 0 && residualWork === 0
        ? Number(Math.min(1, minActionBound / actualSteps).toFixed(4))
        : 0;

    const rawTurns = Number(input.turnsExecuted ?? 0);
    const rawMaxTurns = Number(input.maxTurns ?? 0);
    const budgetExhausted =
        Boolean(input.aborted) ||
        (Number.isFinite(rawTurns) && Number.isFinite(rawMaxTurns) && rawMaxTurns > 0 && rawTurns >= rawMaxTurns);

    const rawOptimalSlack = Number(input.optimalDetourRatioCeiling ?? 1.25);
    const optimalSlack = Number.isFinite(rawOptimalSlack) && rawOptimalSlack >= 1 ? rawOptimalSlack : 1.25;

    let efficiencyClass;
    if (residualWork === 0) {
        efficiencyClass = detourRatio <= optimalSlack
            ? DETOUR_EFFICIENCY_CLASSES.OPTIMAL
            : DETOUR_EFFICIENCY_CLASSES.BOUNDED_DETOUR;
    } else if (!budgetExhausted) {
        efficiencyClass = DETOUR_EFFICIENCY_CLASSES.STOPPED_SHORT;
    } else {
        efficiencyClass = DETOUR_EFFICIENCY_CLASSES.WANDERING_EXHAUSTED;
    }

    return {
        taskId: input.taskId ? String(input.taskId) : null,
        minActionBound,
        actualSteps,
        detourSteps,
        detourRatio,
        failedSteps,
        actionOptimality,
        criteriaPassed,
        criteriaTotal,
        residualWork,
        residualRatio,
        efficiencyClass
    };
}

/**
 * Aggregates DetourBench minimum-action-bound & residual-work metrics across a task cohort.
 *
 * @param {Array<Object>} [items=[]]
 * @returns {Object}
 */
export function summarizeDetourCohort(items = []) {
    const evaluated = (Array.isArray(items) ? items : [])
        .filter((x) => x && typeof x === 'object')
        .map((x) => (x.efficiencyClass ? x : evaluateTrajectoryDetourMetrics(x)));

    const classCounts = Object.create(null);
    for (const cls of Object.values(DETOUR_EFFICIENCY_CLASSES)) {
        classCounts[cls] = 0;
    }

    let sumDetourRatio = 0;
    let sumOptimality = 0;
    let sumResidualWork = 0;
    let solvedCount = 0;
    let sumSolvedDetourRatio = 0;

    for (const row of evaluated) {
        if (Object.hasOwn(classCounts, row.efficiencyClass)) {
            classCounts[row.efficiencyClass] += 1;
        }
        sumDetourRatio += row.detourRatio;
        sumOptimality += row.actionOptimality;
        sumResidualWork += row.residualWork;
        if (row.residualWork === 0) {
            solvedCount += 1;
            sumSolvedDetourRatio += row.detourRatio;
        }
    }

    const n = evaluated.length;
    return {
        totalTasks: n,
        solvedCount,
        meanDetourRatio: n > 0 ? Number((sumDetourRatio / n).toFixed(4)) : 0,
        meanSolvedDetourRatio: solvedCount > 0 ? Number((sumSolvedDetourRatio / solvedCount).toFixed(4)) : null,
        meanActionOptimality: n > 0 ? Number((sumOptimality / n).toFixed(4)) : 0,
        totalResidualWork: sumResidualWork,
        classBreakdown: { ...classCounts },
        rows: evaluated
    };
}

/**
 * Evaluates structured knowledge coverage across orthogonal research/audit directions (breadth)
 * and ordered multi-hop causal/evidence chains (contiguous depth), flagging ungrounded downstream
 * leapfrog assertions (DRBench Pro, arXiv:2611.34852).
 *
 * @param {Object} [params={}]
 * @returns {Object}
 */
export function evaluateKnowledgeChainCoverage(params = {}) {
    if (!params || typeof params !== 'object') {
        throw new Error('[DRBench] evaluateKnowledgeChainCoverage requires a params object.');
    }

    const directions = Array.isArray(params.directions) ? params.directions : [];
    const rawFindings = Array.isArray(params.findings) ? params.findings : [];
    const normalizedFindings = rawFindings
        .filter((f) => f && (typeof f === 'string' || typeof f === 'object'))
        .map((f) => {
            if (typeof f === 'string') {
                return { text: f.toLowerCase(), citations: [], verified: true };
            }
            const text = String(f.text || f.claim || f.content || '').toLowerCase();
            const citations = Array.isArray(f.citations)
                ? f.citations.map((c) => String(c || '').trim()).filter(Boolean)
                : typeof f.citation === 'string' && f.citation.trim()
                    ? [f.citation.trim()]
                    : [];
            return {
                text,
                citations,
                verified: f.verified !== false
            };
        });

    const perDirection = [];
    let activeDirections = 0;
    let coveredDirections = 0;
    let totalWeight = 0;
    let weightedContiguousDepth = 0;
    let weightedRawDepth = 0;
    let leapfrogHallucinationCount = 0;

    for (let dIdx = 0; dIdx < directions.length; dIdx++) {
        const dir = directions[dIdx];
        if (!dir || typeof dir !== 'object') continue;
        const directionId = String(dir.directionId || dir.id || `dir_${dIdx + 1}`).trim();
        const chain = Array.isArray(dir.chain) ? dir.chain.filter((s) => s && typeof s === 'object') : [];
        if (chain.length === 0) continue;

        const rawW = Number(dir.weight ?? 1);
        const weight = Number.isFinite(rawW) && rawW > 0 ? rawW : 1;
        activeDirections += 1;
        totalWeight += weight;

        let chainBroken = false;
        let contiguousSteps = 0;
        let rawGroundedSteps = 0;
        let directionLeapfrogs = 0;
        const stepVerdicts = [];

        for (let sIdx = 0; sIdx < chain.length; sIdx++) {
            const step = chain[sIdx];
            const stepId = String(step.stepId || step.id || `${directionId}#${sIdx + 1}`).trim();
            const requiresEvidence = step.requiresEvidence !== false;
            const requiredTerms = Array.isArray(step.requiredTerms)
                ? step.requiredTerms.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
                : [];

            const matchedFinding = normalizedFindings.find((f) => {
                if (!f.verified) return false;
                const termMatch = typeof step.verifyFn === 'function'
                    ? Boolean(step.verifyFn(f))
                    : (requiredTerms.length > 0 && requiredTerms.every((term) => f.text.includes(term)));
                if (!termMatch) return false;
                if (requiresEvidence && f.citations.length === 0) return false;
                return true;
            });

            const textOnlyUnverified = !matchedFinding && requiredTerms.length > 0 && normalizedFindings.some((f) =>
                requiredTerms.every((term) => f.text.includes(term))
            );

            const grounded = Boolean(matchedFinding);
            if (grounded) {
                rawGroundedSteps += 1;
                if (!chainBroken) {
                    contiguousSteps += 1;
                } else {
                    directionLeapfrogs += 1;
                    leapfrogHallucinationCount += 1;
                }
            } else {
                chainBroken = true;
                if (textOnlyUnverified && sIdx > 0) {
                    directionLeapfrogs += 1;
                    leapfrogHallucinationCount += 1;
                }
            }

            stepVerdicts.push({
                stepId,
                grounded,
                ungroundedClaimOnly: Boolean(textOnlyUnverified),
                matchedCitations: matchedFinding ? matchedFinding.citations : []
            });
        }

        const rootCovered = stepVerdicts.length > 0 && stepVerdicts[0].grounded;
        if (rootCovered) coveredDirections += 1;

        const contiguousRatio = Number((contiguousSteps / chain.length).toFixed(4));
        const rawRatio = Number((rawGroundedSteps / chain.length).toFixed(4));
        weightedContiguousDepth += weight * contiguousRatio;
        weightedRawDepth += weight * rawRatio;

        perDirection.push({
            directionId,
            weight,
            chainLength: chain.length,
            rootCovered,
            contiguousSteps,
            rawGroundedSteps,
            contiguousDepthRatio: contiguousRatio,
            rawDepthRatio: rawRatio,
            leapfrogCount: directionLeapfrogs,
            steps: stepVerdicts
        });
    }

    const breadthScore = activeDirections > 0 ? Number((coveredDirections / activeDirections).toFixed(4)) : 0;
    const contiguousDepthScore = totalWeight > 0 ? Number((weightedContiguousDepth / totalWeight).toFixed(4)) : 0;
    const rawDepthScore = totalWeight > 0 ? Number((weightedRawDepth / totalWeight).toFixed(4)) : 0;
    const overallCoverageScore = (breadthScore + contiguousDepthScore) > 0
        ? Number(((2 * breadthScore * contiguousDepthScore) / (breadthScore + contiguousDepthScore)).toFixed(4))
        : 0;

    return {
        directionCount: activeDirections,
        coveredDirections,
        breadthScore,
        contiguousDepthScore,
        rawDepthScore,
        overallCoverageScore,
        leapfrogHallucinationCount,
        perDirection
    };
}
