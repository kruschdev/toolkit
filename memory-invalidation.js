/**
 * @module memory-invalidation
 * @description Knowledge Invalidation & Temporal Fact Superseding Engine based on:
 * "MobileMem: Learning from a Year of Mobile Experiences" (arXiv: 2608.13606).
 *
 * Provides first-class support for:
 * 1. Tracking memory lifecycle states (ACTIVE, SUPERSEDED, INVALIDATED).
 * 2. Fact superseding and lineage traversal (handling changed hardware specs, updated credentials, revised policies).
 * 3. Temporal recency and contradiction filtering so agents never retrieve stale, invalidated knowledge.
 * 4. Semantic contradiction detection before recording new memories.
 */

import crypto from 'crypto';
import { chatJson } from './llm.js';

/**
 * Filter an arbitrary list of memory records to return only valid, non-superseded, non-invalidated records.
 *
 * @param {Array<object>} memories - List of memory objects from pgvector, SQLite, or in-memory arrays.
 * @param {object} [options={}] - Filtering options.
 * @param {boolean} [options.strictLineage=true] - If true, discards any record whose ID is marked as superseded by a newer record.
 * @param {boolean} [options.dedupByEntity=false] - If true, keeps only the most recent active memory for each entity/key.
 * @returns {Array<object>} Filtered list of active, authoritative memories.
 */
export function filterActiveMemories(memories = [], options = {}) {
    if (!Array.isArray(memories)) return [];

    const strictLineage = options.strictLineage !== false;
    const dedupByEntity = !!options.dedupByEntity;

    const normId = (id) => {
        if (id === null || id === undefined) return null;
        const s = String(id);
        return s === '' ? null : s;
    };

    // 1. Identify all IDs that have been explicitly superseded or invalidated
    const supersededIds = new Set();
    const invalidatedIds = new Set();

    for (const mem of memories) {
        const memId = normId(mem.id);
        const addSupersededRef = (rawRef) => {
            const ref = normId(rawRef);
            if (ref !== null && ref !== memId) {
                supersededIds.add(ref);
            }
        };
        addSupersededRef(mem.supersedesId);
        addSupersededRef(mem.supersedes_id);
        if (Array.isArray(mem.supersedesIds)) {
            mem.supersedesIds.forEach(addSupersededRef);
        }
        if (Array.isArray(mem.supersedes_ids)) {
            mem.supersedes_ids.forEach(addSupersededRef);
        }
        if (mem.status === 'SUPERSEDED' && memId !== null) {
            supersededIds.add(memId);
        }
        if (mem.status === 'INVALIDATED' && memId !== null) {
            invalidatedIds.add(memId);
        }
    }

    // 2. Filter candidate pool
    let activeCandidates = memories.filter(mem => {
        const memId = normId(mem.id);
        if (mem.status === 'INVALIDATED' || mem.status === 'SUPERSEDED') return false;
        if (strictLineage && supersededIds.has(memId)) return false;
        if (invalidatedIds.has(memId)) return false;
        return true;
    });

    // 3. Optional entity-level deduplication (keeping newest timestamp)
    if (dedupByEntity) {
        const entityMap = new Map();
        for (const mem of activeCandidates) {
            const key = mem.entity || mem.key || mem.id;
            const existing = entityMap.get(key);
            if (!existing) {
                entityMap.set(key, mem);
            } else {
                const existingTs = existing.timestamp !== undefined && existing.timestamp !== null && existing.timestamp !== ''
                    ? existing.timestamp
                    : (existing.created_at !== undefined && existing.created_at !== null && existing.created_at !== ''
                        ? existing.created_at
                        : 0);
                const memTs = mem.timestamp !== undefined && mem.timestamp !== null && mem.timestamp !== ''
                    ? mem.timestamp
                    : (mem.created_at !== undefined && mem.created_at !== null && mem.created_at !== ''
                        ? mem.created_at
                        : 0);
                const parsedExisting = new Date(existingTs).getTime();
                const parsedMem = new Date(memTs).getTime();
                const existingTime = Number.isFinite(parsedExisting) ? parsedExisting : 0;
                const memTime = Number.isFinite(parsedMem) ? parsedMem : 0;
                if (memTime > existingTime) {
                    entityMap.set(key, mem);
                }
            }
        }
        activeCandidates = Array.from(entityMap.values());
    }

    return activeCandidates;
}

/**
 * Marks an old memory record as superseded by a new memory record, creating a verifiable lineage link.
 *
 * @param {object} oldRecord - The original memory record.
 * @param {object} newRecordData - Data for the replacement record.
 * @param {string} [reason="Updated with newer facts"] - Rationale for superseding.
 * @returns {{ updatedOld: object, createdNew: object }}
 */
export function supersedeMemoryRecord(oldRecord, newRecordData, reason = "Updated with newer facts") {
    const timestamp = new Date().toISOString();
    const updatedOld = {
        ...oldRecord,
        status: 'SUPERSEDED',
        supersededBy: newRecordData.id || `mem_${Date.now()}`,
        invalidationReason: reason,
        updated_at: timestamp
    };

    const createdNew = {
        ...newRecordData,
        id: newRecordData.id || updatedOld.supersededBy,
        supersedesId: oldRecord.id,
        status: 'ACTIVE',
        timestamp: newRecordData.timestamp || timestamp,
        created_at: newRecordData.created_at || timestamp
    };

    return { updatedOld, createdNew };
}

/**
 * Builds the complete lineage history for a given memory ID across ancestral and child records.
 *
 * @param {Array<object>} memories - Pool of all memories.
 * @param {string|number} memoryId - The memory ID to trace.
 * @returns {{ target: object|null, ancestors: Array<object>, descendants: Array<object> }}
 */
export function buildMemoryLineage(memories = [], memoryId) {
    const idMap = new Map(memories.map(m => [String(m.id), m]));
    const target = idMap.get(String(memoryId)) || null;

    if (!target) {
        return { target: null, ancestors: [], descendants: [] };
    }

    // Traverse ancestors (who did this memory supersede?)
    const ancestors = [];
    const visitedAncestors = new Set([String(target.id)]);
    let currentAncestorId = target.supersedesId ?? target.supersedes_id;
    while (currentAncestorId != null && currentAncestorId !== '' && !visitedAncestors.has(String(currentAncestorId)) && idMap.has(String(currentAncestorId))) {
        const key = String(currentAncestorId);
        visitedAncestors.add(key);
        const anc = idMap.get(key);
        ancestors.push(anc);
        currentAncestorId = anc.supersedesId ?? anc.supersedes_id;
    }

    // Traverse descendants (who superseded this memory?)
    const descendants = [];
    const visitedDescendants = new Set([String(target.id)]);
    let currentDescendantId = target.supersededBy ?? target.superseded_by;
    while (currentDescendantId != null && currentDescendantId !== '' && !visitedDescendants.has(String(currentDescendantId)) && idMap.has(String(currentDescendantId))) {
        const key = String(currentDescendantId);
        visitedDescendants.add(key);
        const desc = idMap.get(key);
        descendants.push(desc);
        currentDescendantId = desc.supersededBy ?? desc.superseded_by;
    }

    return { target, ancestors, descendants };
}

/**
 * Stateful Invalidation Engine managing local memory states with temporal and semantic validation.
 */
export class MemoryInvalidationEngine {
    constructor(initialMemories = []) {
        this.memories = new Map();
        const normalizeRef = (ref, selfId) => {
            if (ref === null || ref === undefined || ref === '') return null;
            const s = String(ref);
            return s === selfId ? null : s;
        };
        const normalizeRefList = (list, selfId) => {
            if (!Array.isArray(list)) return undefined;
            return list
                .map((ref) => normalizeRef(ref, selfId))
                .filter((ref) => ref !== null);
        };
        for (const mem of initialMemories) {
            const id = String(mem.id !== undefined && mem.id !== null && mem.id !== ''
                ? mem.id
                : `mem_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
            const hasTimestamp = mem.timestamp !== undefined && mem.timestamp !== null && mem.timestamp !== '';
            const hasCreatedAt = mem.created_at !== undefined && mem.created_at !== null && mem.created_at !== '';
            const timestamp = hasTimestamp ? mem.timestamp : (hasCreatedAt ? mem.created_at : null);
            const created_at = hasCreatedAt ? mem.created_at : (hasTimestamp ? mem.timestamp : null);

            const normSupersedesId = normalizeRef(mem.supersedesId, id);
            const normSupersedesSnake = normalizeRef(mem.supersedes_id, id);
            const normSupersedesIds = normalizeRefList(mem.supersedesIds, id);
            const normSupersedesIdsSnake = normalizeRefList(mem.supersedes_ids, id);
            const effectiveSupersedesId = normSupersedesId ?? normSupersedesSnake ?? null;

            const normalizedEntry = {
                entity: null,
                key: null,
                content: "",
                category: "general",
                status: 'ACTIVE',
                supersededBy: null,
                invalidationReason: null,
                metadata: {},
                ...mem,
                id,
                tags: Array.isArray(mem.tags) ? mem.tags : [],
                supersedesId: effectiveSupersedesId,
                timestamp,
                created_at
            };
            if (Object.prototype.hasOwnProperty.call(mem, 'supersedes_id')) {
                normalizedEntry.supersedes_id = normSupersedesSnake;
            }
            if (normSupersedesIds !== undefined) {
                normalizedEntry.supersedesIds = normSupersedesIds;
            }
            if (normSupersedesIdsSnake !== undefined) {
                normalizedEntry.supersedes_ids = normSupersedesIdsSnake;
            }
            this.memories.set(id, normalizedEntry);
        }
    }

    /**
     * Store or register a memory. If supersedesId is provided, the previous memory is automatically marked SUPERSEDED.
     */
    addMemory(memory) {
        const id = String(memory.id !== undefined && memory.id !== null && memory.id !== ''
            ? memory.id
            : `mem_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
        const timestamp = memory.timestamp || new Date().toISOString();
        const rawSupersedesId = memory.supersedesId !== null && memory.supersedesId !== undefined && memory.supersedesId !== ''
            ? String(memory.supersedesId)
            : null;
        const supersedesId = rawSupersedesId === id ? null : rawSupersedesId;

        const record = {
            id,
            entity: memory.entity || null,
            key: memory.key || null,
            content: memory.content || "",
            category: memory.category || "general",
            tags: Array.isArray(memory.tags) ? memory.tags : [],
            status: memory.status || 'ACTIVE',
            supersedesId,
            supersededBy: null,
            invalidationReason: null,
            timestamp,
            created_at: memory.created_at || timestamp,
            metadata: memory.metadata || {}
        };

        // If this supersedes an existing record, update the old one
        if (record.supersedesId && this.memories.has(record.supersedesId)) {
            const old = this.memories.get(record.supersedesId);
            old.status = 'SUPERSEDED';
            old.supersededBy = id;
            old.invalidationReason = memory.invalidationReason || `Superseded by memory ${id}`;
            old.updated_at = timestamp;
        }

        this.memories.set(id, record);
        return record;
    }

    /**
     * Explicitly invalidate a memory (e.g. decommissioned host, retracted policy).
     */
    invalidateMemory(memoryId, reason = "Explicitly invalidated") {
        const id = String(memoryId);
        if (!this.memories.has(id)) {
            throw new Error(`Memory with ID ${memoryId} not found.`);
        }
        const mem = this.memories.get(id);
        mem.status = 'INVALIDATED';
        mem.invalidationReason = reason;
        mem.updated_at = new Date().toISOString();
        return mem;
    }

    /**
     * Returns all active, authoritative memories filtered by optional criteria.
     */
    getActiveMemories(filter = {}) {
        const all = Array.from(this.memories.values());
        let filtered = filterActiveMemories(all, { dedupByEntity: false });

        if (filter.category) {
            filtered = filtered.filter(m => m.category === filter.category);
        }
        if (filter.entity) {
            filtered = filtered.filter(m => m.entity === filter.entity || m.key === filter.entity);
        }
        if (filter.tag) {
            filtered = filtered.filter(m => Array.isArray(m.tags) && m.tags.includes(filter.tag));
        }

        if (filter.dedupByEntity) {
            filtered = filterActiveMemories(filtered, { strictLineage: false, dedupByEntity: true });
        }

        return filtered;
    }

    /**
     * Retrieve lineage for an ID.
     */
    getLineage(memoryId) {
        return buildMemoryLineage(Array.from(this.memories.values()), memoryId);
    }

    /**
     * Uses an LLM to evaluate whether a new incoming fact contradicts or supersedes any existing active memories.
     *
     * @param {string} newFactText - The new observation or fact text.
     * @param {object} [llmConfig={}] - LLM configuration for analysis.
     * @returns {Promise<{ hasContradiction: boolean, conflictingMemoryIds: Array<string>, suggestedAction: 'SUPERSEDE'|'APPEND'|'REJECT', rationale: string }>}
     */
    async detectContradictions(newFactText, llmConfig = {}) {
        const activeMemories = this.getActiveMemories();
        if (activeMemories.length === 0) {
            return {
                hasContradiction: false,
                conflictingMemoryIds: [],
                suggestedAction: 'APPEND',
                rationale: "No existing memories to conflict with."
            };
        }

        const systemPrompt = `You are an AI Memory Auditor (MobileMem arXiv: 2608.13606).
Your job is to compare a NEW INCOMING FACT against EXISTING ACTIVE MEMORIES.
Determine whether the new fact directly contradicts, updates, or supersedes any of the existing memories.

Rules:
1. If the new fact updates a state (e.g. node hardware upgraded, service migrated to new port, password rotated), identify the conflicting memory IDs and specify "SUPERSEDE".
2. If the new fact is complementary/additive, specify "APPEND" with empty conflicting IDs.
3. If the new fact is invalid or hallucinated, specify "REJECT".

Respond in JSON format:
{
  "hasContradiction": boolean,
  "conflictingMemoryIds": ["id1", "id2"],
  "suggestedAction": "SUPERSEDE" | "APPEND" | "REJECT",
  "rationale": "Brief 1-2 sentence explanation"
}`;

        const memoriesContext = activeMemories.map(m => `[ID: ${m.id}] (Entity: ${m.entity || 'N/A'}, Category: ${m.category}): ${m.content}`).join('\n');
        const userMessage = `## EXISTING ACTIVE MEMORIES
${memoriesContext}

## NEW INCOMING FACT
${newFactText}`;

        const result = await chatJson(systemPrompt, userMessage, { ...llmConfig, temperature: 0.1 });

        return {
            hasContradiction: !!result?.hasContradiction,
            conflictingMemoryIds: Array.isArray(result?.conflictingMemoryIds) ? result.conflictingMemoryIds : [],
            suggestedAction: result?.suggestedAction || 'APPEND',
            rationale: result?.rationale || "Analysis completed."
        };
    }
}

/**
 * Computes a deterministic SHA-256 hash of a file or code artifact string.
 *
 * @param {string} content - Raw file or code content.
 * @returns {string} Hex hash string.
 */
export function computeArtifactHash(content = "") {
    return crypto.createHash('sha256').update(typeof content === 'string' ? content : JSON.stringify(content)).digest('hex');
}

/**
 * Artifact-Anchored Verification Memory (EA-Graph) based on:
 * "EA-Graph: Artifact-Anchored Verification Memory for Coding Agents under Upstream Drift" (arXiv: 2608.04278).
 *
 * Anchors verification assertions, test results, and spec compliance claims directly to source file content hashes.
 * Automatically invalidates dependent verification claims when upstream files experience drift.
 */
export class ArtifactVerificationGraph {
    constructor() {
        this.claims = new Map(); // claimId -> { claimId, statement, status, fileAnchors: [{ path, hash, symbol }], timestamp, metadata }
    }

    /**
     * Anchors a verification claim to one or more source code artifacts.
     *
     * @param {object} claim
     * @param {string} claim.claimId - Unique claim identifier.
     * @param {string} claim.statement - Verification claim statement (e.g. "auth middleware satisfies JWT spec").
     * @param {Array<{path: string, content?: string, hash?: string, symbol?: string}>} claim.fileAnchors - Dependent file artifacts.
     * @param {object} [claim.metadata={}] - Optional metadata (e.g. testPassNumber, toolName).
     * @returns {object} The registered claim record.
     */
    anchorClaim(claim) {
        const claimId = String(claim.claimId || `claim_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`);
        const anchors = (claim.fileAnchors || []).map(a => ({
            path: a.path,
            hash: a.hash || (typeof a.content === 'string' ? computeArtifactHash(a.content) : ''),
            symbol: a.symbol || null
        }));

        const record = {
            claimId,
            statement: claim.statement || "",
            status: 'VALID', // 'VALID' | 'STALE_DRIFT' | 'INVALIDATED'
            fileAnchors: anchors,
            driftReason: null,
            timestamp: new Date().toISOString(),
            metadata: claim.metadata || {}
        };

        this.claims.set(claimId, record);
        return record;
    }

    /**
     * Checks current files against anchored claims to identify upstream drift.
     *
     * @param {Array<{path: string, content: string}>} currentFiles - List of current active files.
     * @returns {{ hasDrift: boolean, driftedClaimIds: Array<string>, details: Array<{claimId: string, driftedFile: string, expectedHash: string, currentHash: string}> }}
     */
    checkArtifactDrift(currentFiles = []) {
        const currentHashMap = new Map();
        for (const file of currentFiles) {
            currentHashMap.set(file.path, computeArtifactHash(file.content));
        }

        const driftedClaims = [];
        const details = [];

        for (const [claimId, claim] of this.claims.entries()) {
            if (claim.status === 'INVALIDATED') continue;

            for (const anchor of claim.fileAnchors) {
                if (currentHashMap.has(anchor.path)) {
                    const currentHash = currentHashMap.get(anchor.path);
                    if (anchor.hash && currentHash !== anchor.hash) {
                        driftedClaims.push(claimId);
                        details.push({
                            claimId,
                            driftedFile: anchor.path,
                            expectedHash: anchor.hash.slice(0, 10),
                            currentHash: currentHash.slice(0, 10)
                        });
                        break; // Claim is already drifted
                    }
                }
            }
        }

        return {
            hasDrift: driftedClaims.length > 0,
            driftedClaimIds: [...new Set(driftedClaims)],
            details
        };
    }

    /**
     * Automatically invalidates all claims affected by upstream file drift.
     *
     * @param {Array<{path: string, content: string}>} currentFiles - Current active files.
     * @returns {{ invalidatedCount: number, invalidatedClaims: Array<object> }}
     */
    invalidateDriftedClaims(currentFiles = []) {
        const drift = this.checkArtifactDrift(currentFiles);
        const invalidatedClaims = [];

        for (const claimId of drift.driftedClaimIds) {
            const claim = this.claims.get(claimId);
            if (claim && claim.status === 'VALID') {
                claim.status = 'STALE_DRIFT';
                const fileDetail = drift.details.find(d => d.claimId === claimId);
                claim.driftReason = fileDetail 
                    ? `Upstream source file "${fileDetail.driftedFile}" mutated (hash mismatch)`
                    : "Upstream code artifacts modified";
                claim.invalidatedAt = new Date().toISOString();
                invalidatedClaims.push(claim);
            }
        }

        return {
            invalidatedCount: invalidatedClaims.length,
            invalidatedClaims
        };
    }

    /**
     * Returns all currently valid claims whose code dependencies have not drifted.
     */
    getValidClaims() {
        return Array.from(this.claims.values()).filter(c => c.status === 'VALID');
    }
}

/**
 * Functional helper: Anchors a single verification claim into an EA-Graph.
 */
export function anchorVerificationClaim(graph, claim) {
    if (!graph || typeof graph.anchorClaim !== 'function') {
        throw new Error("A valid ArtifactVerificationGraph instance is required.");
    }
    return graph.anchorClaim(claim);
}

/**
 * Functional helper: Checks artifact drift for a list of claims.
 */
export function checkArtifactDrift(claims = [], currentFiles = []) {
    const graph = new ArtifactVerificationGraph();
    for (const c of claims) graph.anchorClaim(c);
    return graph.checkArtifactDrift(currentFiles);
}

/**
 * Conflict reason taxonomy for Shape-Aware Three-Way Knowledge Graph Merge (arXiv:2611.34870).
 */
export const MERGE_CONFLICT_REASONS = Object.freeze({
    MAX_COUNT_CONTENDED_SLOT: 'max_count_contended_slot',
    DELETE_MODIFY_CONTENTION: 'delete_modify_contention',
    IMMUTABLE_SLOT_MUTATION: 'immutable_slot_mutation',
    DISJOINT_PREDICATE_CONFLICT: 'disjoint_predicate_conflict'
});

function stableSerializeValue(val) {
    if (val === null) return 'null';
    if (val === undefined) return 'undefined';
    if (typeof val !== 'object') return `${typeof val}:${JSON.stringify(val)}`;
    if (Array.isArray(val)) return `arr:[${val.map(stableSerializeValue).join(',')}]`;
    const keys = Object.keys(val).sort();
    return `obj:{${keys.map((k) => `${JSON.stringify(k)}:${stableSerializeValue(val[k])}`).join(',')}}`;
}

function normalizeTripleList(triples = []) {
    const map = Object.create(null);
    for (const raw of Array.isArray(triples) ? triples : []) {
        if (!raw || typeof raw !== 'object') continue;
        const subject = String(raw.subject ?? '').trim();
        const predicate = String(raw.predicate ?? '').trim();
        if (!subject || !predicate || raw.object === undefined) continue;
        const valKey = stableSerializeValue(raw.object);
        const key = `${JSON.stringify(subject)}|${JSON.stringify(predicate)}|${valKey}`;
        if (!Object.hasOwn(map, key)) {
            map[key] = {
                subject,
                predicate,
                object: typeof raw.object === 'object' && raw.object !== null
                    ? JSON.parse(JSON.stringify(raw.object))
                    : raw.object,
                valKey
            };
        }
    }
    return map;
}

/**
 * Shape-Aware Three-Way Merge for Knowledge Graphs & Entity Triples (arXiv:2611.34870):
 * "The schema defines the conflict."
 *
 * - Unbounded predicates (`maxCount` omitted/null) union concurrent additions and honor uncontested
 *   deletions with zero lost or fabricated triples.
 * - Bounded functional/cardinality-constrained predicates (`maxCount >= 1`), required slots (`minCount >= 1`),
 *   immutable anchors (`immutable: true`), and mutually exclusive predicates (`disjointWith: [...]`)
 *   surface exact true-positive conflicts without silently overwriting or fabricating multi-valued slots.
 *
 * @param {Object} [params={}]
 * @param {Array<{subject: string, predicate: string, object: any}>} [params.base=[]]
 * @param {Array<{subject: string, predicate: string, object: any}>} [params.ours=[]]
 * @param {Array<{subject: string, predicate: string, object: any}>} [params.theirs=[]]
 * @param {Record<string, {maxCount?: number|null, minCount?: number|null, immutable?: boolean, disjointWith?: string[]}>} [params.shapes={}]
 * @returns {Object}
 */
export function shapeAwareThreeWayMerge(params = {}) {
    if (!params || typeof params !== 'object') {
        throw new Error('[shapeAwareThreeWayMerge] params object is required.');
    }

    const baseMap = normalizeTripleList(params.base);
    const oursMap = normalizeTripleList(params.ours);
    const theirsMap = normalizeTripleList(params.theirs);

    const shapes = Object.create(null);
    if (params.shapes && typeof params.shapes === 'object' && !Array.isArray(params.shapes)) {
        for (const [pred, spec] of Object.entries(params.shapes)) {
            if (spec && typeof spec === 'object') {
                shapes[pred] = {
                    maxCount: Number.isInteger(spec.maxCount) && spec.maxCount >= 1 ? spec.maxCount : null,
                    minCount: Number.isInteger(spec.minCount) && spec.minCount >= 1 ? spec.minCount : null,
                    immutable: spec.immutable === true,
                    disjointWith: Array.isArray(spec.disjointWith)
                        ? spec.disjointWith.map((p) => String(p).trim()).filter(Boolean)
                        : []
                };
            }
        }
    }

    const addedOurs = Object.create(null);
    const deletedOurs = Object.create(null);
    const addedTheirs = Object.create(null);
    const deletedTheirs = Object.create(null);

    for (const k of Object.keys(oursMap)) {
        if (!Object.hasOwn(baseMap, k)) addedOurs[k] = oursMap[k];
    }
    for (const k of Object.keys(baseMap)) {
        if (!Object.hasOwn(oursMap, k)) deletedOurs[k] = baseMap[k];
    }
    for (const k of Object.keys(theirsMap)) {
        if (!Object.hasOwn(baseMap, k)) addedTheirs[k] = theirsMap[k];
    }
    for (const k of Object.keys(baseMap)) {
        if (!Object.hasOwn(theirsMap, k)) deletedTheirs[k] = baseMap[k];
    }

    // Candidate set-algebraic merge M_0 = (B \ (D_O U D_T)) U A_O U A_T
    const candidateMap = Object.create(null);
    for (const k of Object.keys(baseMap)) {
        if (!Object.hasOwn(deletedOurs, k) && !Object.hasOwn(deletedTheirs, k)) {
            candidateMap[k] = baseMap[k];
        }
    }
    for (const k of Object.keys(addedOurs)) candidateMap[k] = addedOurs[k];
    for (const k of Object.keys(addedTheirs)) candidateMap[k] = addedTheirs[k];

    // Group triples by (subject, predicate) across base, ours, theirs, and candidateMap
    const slotIds = new Set();
    const collectSlots = (m) => {
        for (const t of Object.values(m)) {
            slotIds.add(`${JSON.stringify(t.subject)}|${JSON.stringify(t.predicate)}`);
        }
    };
    collectSlots(baseMap);
    collectSlots(oursMap);
    collectSlots(theirsMap);

    const groupBySlot = (m) => {
        const grouped = Object.create(null);
        for (const [tKey, t] of Object.entries(m)) {
            const sKey = `${JSON.stringify(t.subject)}|${JSON.stringify(t.predicate)}`;
            if (!Object.hasOwn(grouped, sKey)) grouped[sKey] = [];
            grouped[sKey].push({ tKey, ...t });
        }
        return grouped;
    };

    const baseSlots = groupBySlot(baseMap);
    const oursSlots = groupBySlot(oursMap);
    const theirsSlots = groupBySlot(theirsMap);
    const candSlots = groupBySlot(candidateMap);

    const conflicts = [];
    const withheldTripleKeys = new Set();

    for (const sKey of [...slotIds].sort()) {
        const sample =
            (baseSlots[sKey] && baseSlots[sKey][0]) ||
            (oursSlots[sKey] && oursSlots[sKey][0]) ||
            (theirsSlots[sKey] && theirsSlots[sKey][0]);
        if (!sample) continue;

        const { subject, predicate } = sample;
        const shape = Object.hasOwn(shapes, predicate) ? shapes[predicate] : null;
        if (!shape) continue;

        const bList = baseSlots[sKey] || [];
        const oList = oursSlots[sKey] || [];
        const tList = theirsSlots[sKey] || [];
        const cList = candSlots[sKey] || [];

        const bKeys = new Set(bList.map((x) => x.valKey));
        const oKeys = new Set(oList.map((x) => x.valKey));
        const tKeys = new Set(tList.map((x) => x.valKey));
        const sameKeySets = (a, b) => a.size === b.size && [...a].every((v) => b.has(v));

        const oursChanged = !sameKeySets(bKeys, oKeys);
        const theirsChanged = !sameKeySets(bKeys, tKeys);

        // 1. Immutable slot guard
        if (shape.immutable && bList.length > 0 && (oursChanged || theirsChanged)) {
            for (const item of cList) withheldTripleKeys.add(item.tKey);
            for (const item of bList) candidateMap[item.tKey] = baseMap[item.tKey];
            for (const item of cList) {
                if (!bKeys.has(item.valKey)) withheldTripleKeys.add(item.tKey);
                else withheldTripleKeys.delete(item.tKey);
            }
            conflicts.push({
                subject,
                predicate,
                reason: MERGE_CONFLICT_REASONS.IMMUTABLE_SLOT_MUTATION,
                baseValues: bList.map((x) => x.object),
                oursValues: oList.map((x) => x.object),
                theirsValues: tList.map((x) => x.object)
            });
            continue;
        }

        // 2. Contended maxCount slot (e.g. functional single-valued slot where ours != theirs)
        if (shape.maxCount !== null && cList.length > shape.maxCount) {
            for (const item of cList) {
                if (!bKeys.has(item.valKey)) {
                    withheldTripleKeys.add(item.tKey);
                }
            }
            // Restore base value(s) when contended edits cannot both occupy the slot
            for (const item of bList) {
                candidateMap[item.tKey] = baseMap[item.tKey];
                withheldTripleKeys.delete(item.tKey);
            }
            conflicts.push({
                subject,
                predicate,
                reason: MERGE_CONFLICT_REASONS.MAX_COUNT_CONTENDED_SLOT,
                maxCount: shape.maxCount,
                baseValues: bList.map((x) => x.object),
                oursValues: oList.map((x) => x.object),
                theirsValues: tList.map((x) => x.object)
            });
            continue;
        }

        // 3. Delete-vs-keep / delete-vs-modify violating minCount (or asymmetric delete vs modify)
        const asymmetricDelete =
            (oList.length === 0 && tList.length > 0 && bList.length > 0 && (theirsChanged || (shape.minCount && shape.minCount >= 1))) ||
            (tList.length === 0 && oList.length > 0 && bList.length > 0 && (oursChanged || (shape.minCount && shape.minCount >= 1)));

        if (asymmetricDelete || (shape.minCount !== null && cList.length < shape.minCount && bList.length >= shape.minCount)) {
            for (const item of cList) withheldTripleKeys.add(item.tKey);
            for (const item of bList) {
                candidateMap[item.tKey] = baseMap[item.tKey];
                withheldTripleKeys.delete(item.tKey);
            }
            conflicts.push({
                subject,
                predicate,
                reason: MERGE_CONFLICT_REASONS.DELETE_MODIFY_CONTENTION,
                minCount: shape.minCount,
                baseValues: bList.map((x) => x.object),
                oursValues: oList.map((x) => x.object),
                theirsValues: tList.map((x) => x.object)
            });
        }
    }

    // 4. Disjoint predicate check across surviving candidate triples
    const activeBySubjPred = Object.create(null);
    for (const [tKey, t] of Object.entries(candidateMap)) {
        if (withheldTripleKeys.has(tKey)) continue;
        const spKey = `${JSON.stringify(t.subject)}|${JSON.stringify(t.predicate)}`;
        if (!Object.hasOwn(activeBySubjPred, spKey)) activeBySubjPred[spKey] = [];
        activeBySubjPred[spKey].push({ tKey, ...t });
    }

    const seenDisjointPairs = new Set();
    for (const [spKey, list] of Object.entries(activeBySubjPred)) {
        if (list.length === 0) continue;
        const { subject, predicate } = list[0];
        const shape = Object.hasOwn(shapes, predicate) ? shapes[predicate] : null;
        if (!shape || shape.disjointWith.length === 0) continue;

        for (const otherPred of shape.disjointWith) {
            const otherSpKey = `${JSON.stringify(subject)}|${JSON.stringify(otherPred)}`;
            const otherList = Object.hasOwn(activeBySubjPred, otherSpKey) ? activeBySubjPred[otherSpKey] : [];
            if (otherList.length === 0) continue;

            for (const a of list) {
                const matchOther = otherList.find((b) => b.valKey === a.valKey);
                if (matchOther) {
                    const pairKey = [predicate, otherPred].sort().join('||') + `|${JSON.stringify(subject)}|${a.valKey}`;
                    if (seenDisjointPairs.has(pairKey)) continue;
                    seenDisjointPairs.add(pairKey);
                    withheldTripleKeys.add(a.tKey);
                    withheldTripleKeys.add(matchOther.tKey);
                    conflicts.push({
                        subject,
                        predicate,
                        disjointPredicate: otherPred,
                        reason: MERGE_CONFLICT_REASONS.DISJOINT_PREDICATE_CONFLICT,
                        contendedValue: a.object
                    });
                }
            }
        }
    }

    const mergedTriples = Object.entries(candidateMap)
        .filter(([tKey]) => !withheldTripleKeys.has(tKey))
        .map(([, t]) => ({
            subject: t.subject,
            predicate: t.predicate,
            object: t.object
        }))
        .sort((a, b) =>
            a.subject.localeCompare(b.subject) ||
            a.predicate.localeCompare(b.predicate) ||
            stableSerializeValue(a.object).localeCompare(stableSerializeValue(b.object))
        );

    return {
        clean: conflicts.length === 0,
        mergedTriples,
        conflicts,
        stats: {
            baseCount: Object.keys(baseMap).length,
            oursCount: Object.keys(oursMap).length,
            theirsCount: Object.keys(theirsMap).length,
            mergedCount: mergedTriples.length,
            conflictCount: conflicts.length,
            addedOursCount: Object.keys(addedOurs).length,
            addedTheirsCount: Object.keys(addedTheirs).length,
            deletedOursCount: Object.keys(deletedOurs).length,
            deletedTheirsCount: Object.keys(deletedTheirs).length
        }
    };
}


