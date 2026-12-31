/**
 * @module @krusch/toolkit/brick-exchange/ontology
 * @description Cross-Stack, Data-Port, Communication-Channel, and MoE Specialist Ontology
 * with HydraScope Graph Compilation and Zero-Upload Hexagonal Binding Synthesis (`INV-LEGO-36`).
 *
 * Copyright (c) 2026 kruschdev
 *
 * Zero external npm dependencies; depends only on Node 22 built-in `node:crypto` and
 * cycle-free sibling `@krusch/toolkit` bricks (`./source-lexer.js`, `./ontology-taxonomy.js`,
 * `./seal-and-policy.js`, `./repo-vendor.js`).
 */

import crypto from 'node:crypto';
import { okEnvelope, errorEnvelope } from '../http.js';
import { scrubSensitiveText } from '../security.js';
import { validateSchema, toJsonSchema } from '../schema.js';
import {
    DEFAULT_FLEET_CASCADE_TIERS,
    selectCascadeTier,
    executeWithCascadeFallback,
} from '../cascade.js';
import {
    FORBIDDEN_KEYS,
    isPlainObject,
    hasForbiddenKeyRecursive,
    defineSafeProp,
    canonicalBrickHash,
} from './source-lexer.js';
import {
    CANONICAL_SHARED_TYPES,
    ONTOLOGY_STACKS,
    ONTOLOGY_DATA_PORTS,
    ONTOLOGY_CHANNELS,
    ONTOLOGY_MOE_PROFILES,
    CROSS_STACK_BRICK_EQUIVALENTS,
    resolveCrossStackCatalogEquivalents,
    isWebStandardPureSource,
    parsePortReference,
    arePortsCompatible,
    normalizeIsoDateString,
    normalizeBrickOntologyMetadata,
    extractRawOntologyFromBundle,
} from './ontology-taxonomy.js';
import { verifyBrickBundle } from './seal-and-policy.js';
import { tryBrickLocally } from './repo-vendor.js';

export {
    CANONICAL_SHARED_TYPES,
    ONTOLOGY_STACKS,
    ONTOLOGY_DATA_PORTS,
    ONTOLOGY_CHANNELS,
    ONTOLOGY_MOE_PROFILES,
    CROSS_STACK_BRICK_EQUIVALENTS,
    resolveCrossStackCatalogEquivalents,
    isWebStandardPureSource,
    parsePortReference,
    arePortsCompatible,
    normalizeIsoDateString,
    normalizeBrickOntologyMetadata,
    extractRawOntologyFromBundle,
};

const TOOL_GRAPH_SHARED_PORT_SET = new Set(CANONICAL_SHARED_TYPES);
const SAFE_CYPHER_REL_RE = /^[A-Z][A-Z0-9_]{1,47}$/;

const ALL_ONTOLOGY_CANONICAL_FIELDS = (() => {
    const fields = new Set();
    for (const desc of Object.values(ONTOLOGY_DATA_PORTS)) {
        for (const key of Object.keys(desc.fieldAliases)) {
            fields.add(key);
        }
    }
    return fields;
})();

function scrubText(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return '';
    }
    return scrubSensitiveText(value, {
        redactEmails: true,
        redactPaths: true,
        redactPrivateNetwork: true,
    });
}

function isSealedBrickBundleCandidate(entry) {
    return (
        isPlainObject(entry) &&
        (entry.format === 'krusch-sealed-brick/v1' || isPlainObject(entry.attestation))
    );
}

function isTamperedOntologySignal(raw) {
    return (
        raw === 'TAMPERED_ONTOLOGY' ||
        (isPlainObject(raw) && raw.ok === false && raw.error?.code === 'TAMPERED_ONTOLOGY')
    );
}

function validateTimeSeriesSample(sampleData, tsContract) {
    const rows = Array.isArray(sampleData)
        ? sampleData
        : isPlainObject(sampleData) && Array.isArray(sampleData.rows)
          ? sampleData.rows
          : isPlainObject(sampleData)
            ? [sampleData]
            : null;

    if (!rows) {
        return {
            ok: false,
            violation: 'INVALID_SAMPLE_SHAPE',
            message: 'Time-series sampleData must be an array of row objects or a row object',
            details: { sampleType: typeof sampleData },
        };
    }

    const tsAliases = ONTOLOGY_DATA_PORTS.timeseries_window.fieldAliases.ts;
    const valAliases = ONTOLOGY_DATA_PORTS.timeseries_window.fieldAliases.val;

    let prevTs = -Infinity;
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (!isPlainObject(row)) {
            return {
                ok: false,
                violation: 'INVALID_ROW_OBJECT',
                message: `Time-series row at index ${i} must be an object`,
                details: { rowIndex: i },
            };
        }

        let tsKey = null;
        for (const candidate of tsAliases) {
            if (Object.hasOwn(row, candidate)) {
                tsKey = candidate;
                break;
            }
        }

        if (tsContract.nanInfPolicy === 'reject') {
            for (const key of Object.keys(row)) {
                if (FORBIDDEN_KEYS.has(key)) continue;
                const val = row[key];
                if (typeof val === 'number' && !Number.isFinite(val)) {
                    return {
                        ok: false,
                        violation: 'NON_FINITE_VALUE',
                        message: `Time-series sample contains non-finite number (${String(val)}) at row ${i}.${key}`,
                        details: { rowIndex: i, field: key, value: String(val) },
                    };
                }
                if (
                    typeof val === 'string' &&
                    valAliases.includes(key) &&
                    /^[+-]?(?:NaN|Infinity)$/i.test(val.trim())
                ) {
                    return {
                        ok: false,
                        violation: 'NON_FINITE_STRING',
                        message: `Time-series sample contains "${val}" literal at row ${i}.${key}`,
                        details: { rowIndex: i, field: key, value: val },
                    };
                }
            }
        }

        if (tsContract.requireMonotonicTimestamps && tsKey !== null) {
            const rawTs = row[tsKey];
            if (typeof rawTs !== 'number' || !Number.isFinite(rawTs)) {
                return {
                    ok: false,
                    violation: 'NON_NUMERIC_TIMESTAMP',
                    message: `Time-series timestamp at row ${i}.${tsKey} must be a finite number`,
                    details: { rowIndex: i, field: tsKey },
                };
            }
            if (rawTs < prevTs) {
                return {
                    ok: false,
                    violation: 'NON_MONOTONIC_TIMESTAMP',
                    message: `Non-monotonic timestamp at row ${i}: ${rawTs} < ${prevTs}`,
                    details: {
                        rowIndex: i,
                        field: tsKey,
                        timestamp: rawTs,
                        previousTimestamp: prevTs,
                    },
                };
            }
            prevTs = rawTs;
        }
    }

    return { ok: true };
}

function resolveProfileComplexityScore(profile) {
    const rec = profile?.recommendedCascadeTier;
    if (rec === 'L3_FRONTIER_ARGON') return 0.95;
    if (rec === 'L2_FIRST_CHAIR_INKLING') return 0.75;
    if (rec === 'L2_HEAVY_MOE' || rec === 'L2_SECOND_CHAIR_CODER') return 0.6;
    return 0.25;
}

function buildCascadePlanForProfile(moeProfileId) {
    const profile =
        (moeProfileId && Object.hasOwn(ONTOLOGY_MOE_PROFILES, moeProfileId)
            ? ONTOLOGY_MOE_PROFILES[moeProfileId]
            : null) || ONTOLOGY_MOE_PROFILES['cross-stack-schema-adapter'];

    const complexityScore = resolveProfileComplexityScore(profile);

    const cascadeRes = selectCascadeTier({
        complexityScore,
        requiresTools: true,
        allowFrontier: profile.fallbackChain.includes('L3_FRONTIER_ARGON'),
        tiers: DEFAULT_FLEET_CASCADE_TIERS,
    });

    return {
        moeProfile: profile.id,
        recommendedCascadeTier: profile.recommendedCascadeTier,
        specialistModel: profile.specialistModel,
        threeChairModels: profile.threeChairModels,
        fallbackChain: [...profile.fallbackChain],
        selectedFleetTier: cascadeRes.ok ? cascadeRes.data.selectedTier.id : null,
        candidateChain: cascadeRes.ok
            ? cascadeRes.data.candidateChain.map((t) => ({
                  id: t.id,
                  model: t.defaultModel || t.model,
                  provider: t.provider,
              }))
            : [],
    };
}

/**
 * `<1ms` Zero-LLM pre-flight answerability and cross-stack compatibility gate (`INV-LEGO-36`, `SEC-04`, `SEC-08`).
 *
 * @param {object} [options={}]
 * @returns {ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>}
 */
export function checkOntologyCompatibility(options = {}) {
    const tool = 'brick-exchange.ontology.check';
    if (!isPlainObject(options)) {
        return errorEnvelope('INVALID_COMPATIBILITY_OPTIONS', 'Options must be a plain object', null, tool);
    }

    const forbiddenOpt = hasForbiddenKeyRecursive(options, 24);
    if (forbiddenOpt) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenOpt}" rejected`,
            { key: forbiddenOpt },
            tool
        );
    }

    const {
        bundle: rawBundleOption,
        ontology: explicitOntology = null,
        targetStack = 'node-esm',
        targetChannel = null,
        providedSecurityBricks = [],
        enforceChannelGuards = false,
        upstreamProducedPorts = [],
        consumedPorts = null,
        sampleData = undefined,
        localSample = undefined,
        localSampleOrSchema = undefined,
    } = options;

    const bundle =
        isPlainObject(rawBundleOption) &&
        typeof rawBundleOption.source !== 'string' &&
        isPlainObject(rawBundleOption.bundle)
            ? rawBundleOption.bundle
            : rawBundleOption;

    if (isSealedBrickBundleCandidate(rawBundleOption) || isSealedBrickBundleCandidate(bundle)) {
        const vRes = verifyBrickBundle(bundle);
        if (!vRes || !vRes.ok) {
            return errorEnvelope(
                vRes?.error?.code || 'INVALID_BRICK_BUNDLE',
                vRes?.error?.message || 'Sealed brick bundle verification failed',
                vRes?.error?.details ?? null,
                tool
            );
        }
    }

    if (!isPlainObject(bundle) || typeof bundle.source !== 'string' || bundle.source.trim().length === 0) {
        return errorEnvelope(
            'INVALID_BRICK_BUNDLE',
            'bundle must be an object containing non-empty string source',
            null,
            tool
        );
    }

    if (
        typeof targetStack !== 'string' ||
        FORBIDDEN_KEYS.has(targetStack) ||
        !Object.hasOwn(ONTOLOGY_STACKS, targetStack)
    ) {
        return errorEnvelope(
            'UNKNOWN_ONTOLOGY_STACK',
            `Unknown targetStack "${String(targetStack)}"`,
            { targetStack, supportedStacks: Object.keys(ONTOLOGY_STACKS) },
            tool
        );
    }

    const stackDesc = ONTOLOGY_STACKS[targetStack];
    const rawOntology = extractRawOntologyFromBundle(bundle, explicitOntology);
    if (isTamperedOntologySignal(rawOntology)) {
        return errorEnvelope(
            'TAMPERED_ONTOLOGY',
            rawOntology?.error?.message ||
                'Unsigned or mismatched top-level bundle.ontology detected on sealed brick bundle',
            rawOntology?.error?.details ?? { field: 'ontology' },
            tool
        );
    }

    const normRes = normalizeBrickOntologyMetadata(rawOntology, {
        source: bundle.source,
        blueprint: isPlainObject(bundle.blueprint) ? bundle.blueprint : {},
    });
    if (!normRes.ok) {
        return errorEnvelope(
            normRes.error.code,
            normRes.error.message,
            normRes.error.details ?? null,
            tool
        );
    }

    const { ontology, webStandardPurity } = normRes.data;
    if (stackDesc.requiresWebStandardPurity && !webStandardPurity.pure) {
        return errorEnvelope(
            'STACK_RUNTIME_INCOMPATIBLE',
            `Brick "${bundle.brickId || 'candidate'}" is incompatible with Web-Standard stack "${targetStack}"`,
            {
                brickId: bundle.brickId || null,
                targetStack,
                violations: webStandardPurity.violations,
            },
            tool
        );
    }

    const warnings = [];
    const bridgeMode = stackDesc.runtimeFamily === 'python' ? 'contract-adapter' : 'native';
    if (bridgeMode === 'contract-adapter') {
        warnings.push(
            `Target stack "${targetStack}" uses hexagonal contract-adapter mode (${stackDesc.adapterFileName}); invoke JS/TS brick across HTTP/MCP or sandboxed subprocess rather than in-process Python import.`
        );
    } else if (Array.isArray(rawOntology.stacks) && !ontology.stacks.includes(targetStack)) {
        warnings.push(
            `Brick ontology explicitly declared stacks [${ontology.stacks.join(', ')}]; verify local binding on "${targetStack}".`
        );
    }

    let recommendedSecurityBricks = [];
    if (targetChannel !== null && targetChannel !== undefined && targetChannel !== '') {
        if (
            typeof targetChannel !== 'string' ||
            FORBIDDEN_KEYS.has(targetChannel) ||
            !Object.hasOwn(ONTOLOGY_CHANNELS, targetChannel)
        ) {
            return errorEnvelope(
                'UNKNOWN_ONTOLOGY_CHANNEL',
                `Unknown targetChannel "${String(targetChannel)}"`,
                { targetChannel, supportedChannels: Object.keys(ONTOLOGY_CHANNELS) },
                tool
            );
        }
        const channelDesc = ONTOLOGY_CHANNELS[targetChannel];
        recommendedSecurityBricks = [...channelDesc.requiredSecurityBricks];

        const providedSet = new Set();
        if (Array.isArray(providedSecurityBricks)) {
            for (const b of providedSecurityBricks) {
                if (typeof b === 'string' && b.trim()) {
                    const clean = b.trim();
                    providedSet.add(clean);
                    if (!clean.startsWith('@krusch/toolkit/')) {
                        providedSet.add(`@krusch/toolkit/${clean}`);
                    }
                }
            }
        }

        // SEC-04: Only trust bundle.capabilities for channel guard satisfaction when
        // top-level metadata is cryptographically bound via lineage.metadataHash on a verified sealed bundle.
        const hasAttestedMetadataHash =
            isSealedBrickBundleCandidate(bundle) &&
            typeof bundle?.lineage?.metadataHash === 'string' &&
            bundle.lineage.metadataHash.length > 0;

        if (
            (!enforceChannelGuards || hasAttestedMetadataHash) &&
            Array.isArray(bundle.capabilities)
        ) {
            for (const cap of bundle.capabilities) {
                if (typeof cap === 'string' && cap.trim()) {
                    const cleanCap = cap.trim();
                    if (cleanCap.startsWith('@krusch/toolkit/')) {
                        providedSet.add(cleanCap);
                    } else if (
                        hasAttestedMetadataHash &&
                        ['webhooks', 'security', 'mcp', 'streaming', 'schema', 'rbac', 'idempotency'].includes(
                            cleanCap
                        )
                    ) {
                        providedSet.add(`@krusch/toolkit/${cleanCap}`);
                    }
                }
            }
        }

        const missingSecurityBricks = recommendedSecurityBricks.filter(
            (req) => !providedSet.has(req)
        );
        if (missingSecurityBricks.length > 0) {
            if (enforceChannelGuards === true) {
                return errorEnvelope(
                    'CHANNEL_SECURITY_GUARD_MISSING',
                    `Channel "${targetChannel}" requires security guard brick(s): ${missingSecurityBricks.join(', ')}`,
                    {
                        targetChannel,
                        missingSecurityBricks,
                        requiredSecurityBricks: recommendedSecurityBricks,
                        verifierExport: channelDesc.verifierExport || null,
                    },
                    tool
                );
            }
            warnings.push(
                `Channel "${targetChannel}" recommends security brick(s): ${missingSecurityBricks.join(', ')}`
            );
        }
    }

    const activeConsumedPorts = Array.isArray(consumedPorts)
        ? consumedPorts
        : ontology.consumesPorts;

    if (Array.isArray(upstreamProducedPorts) && upstreamProducedPorts.length > 0) {
        const parsedUpstream = [];
        for (const up of upstreamProducedPorts) {
            const parsed = parsePortReference(up);
            if (!parsed) {
                return errorEnvelope(
                    'INVALID_ONTOLOGY_PORT',
                    `Invalid upstreamProducedPorts entry "${String(up)}"`,
                    { port: up },
                    tool
                );
            }
            parsedUpstream.push(parsed);
        }

        if (Array.isArray(activeConsumedPorts) && activeConsumedPorts.length > 0) {
            for (const rawConsumed of activeConsumedPorts) {
                const parsedConsumed = parsePortReference(rawConsumed);
                if (!parsedConsumed) {
                    return errorEnvelope(
                        'INVALID_ONTOLOGY_PORT',
                        `Invalid consumed port "${String(rawConsumed)}"`,
                        { port: rawConsumed },
                        tool
                    );
                }

                const satisfied = parsedUpstream.some((prod) =>
                    arePortsCompatible(prod, parsedConsumed)
                );
                if (!satisfied) {
                    const colliding = parsedUpstream.find(
                        (prod) =>
                            prod.bareName === parsedConsumed.bareName &&
                            prod.namespace !== parsedConsumed.namespace
                    );
                    if (colliding) {
                        return errorEnvelope(
                            'PORT_NAMESPACE_COLLISION',
                            `Port namespace collision: "${colliding.id}" (namespace "${colliding.namespace}") cannot wire into "${parsedConsumed.id}" (namespace "${parsedConsumed.namespace}")`,
                            {
                                producedPort: colliding.id,
                                consumedPort: parsedConsumed.id,
                                bareName: parsedConsumed.bareName,
                                producedNamespace: colliding.namespace,
                                consumedNamespace: parsedConsumed.namespace,
                            },
                            tool
                        );
                    }
                    return errorEnvelope(
                        'PORT_CONTRACT_UNSATISFIED',
                        `Consumed port "${parsedConsumed.id}" is not satisfied by upstream ports [${parsedUpstream.map((p) => p.id).join(', ')}]`,
                        {
                            consumedPort: parsedConsumed.id,
                            upstreamProducedPorts: parsedUpstream.map((p) => p.id),
                        },
                        tool
                    );
                }
            }
        }
    }

    const effectiveSample =
        sampleData !== undefined
            ? sampleData
            : localSample !== undefined
              ? localSample
              : localSampleOrSchema;

    if (effectiveSample !== undefined && effectiveSample !== null && ontology.timeSeriesContract) {
        const tsCheck = validateTimeSeriesSample(effectiveSample, ontology.timeSeriesContract);
        if (!tsCheck.ok) {
            return errorEnvelope(
                'TIMESERIES_INVARIANT_VIOLATION',
                tsCheck.message,
                {
                    violation: tsCheck.violation,
                    ...tsCheck.details,
                },
                tool
            );
        }
    }

    const cascadePlan = buildCascadePlanForProfile(ontology.moeProfile);

    return okEnvelope(
        tool,
        `Brick "${bundle.brickId || 'candidate'}" compatible with stack "${targetStack}" (${bridgeMode})`,
        {
            compatible: true,
            targetStack,
            bridgeMode,
            targetChannel: targetChannel || null,
            ontology,
            warnings,
            recommendedSecurityBricks,
            cascadePlan,
        }
    );
}

/**
 * Compute a deterministic 48-bit safe integer vertex ID in `[1000, 281474976711655]`
 * compatible with HydraScope / HydraDB OpenCypher integer vertex addressing (`INV-LEGO-36`).
 *
 * @param {string} namespace
 * @param {string} logicalId
 * @returns {number}
 */
export function surrogateOntologyVertexId(namespace, logicalId) {
    const ns = String(namespace || 'brick-ontology');
    const id = String(logicalId || '');
    return (
        crypto
            .createHash('sha256')
            .update(`${ns}\0${id}`, 'utf8')
            .digest()
            .readUIntBE(0, 6) + 1000
    );
}

/**
 * Compile sealed brick bundles, organization stack/channel/port profiles, and `:SUPERSEDES`
 * lineage into a Zero-Leak-scrubbed HydraScope property graph (`INV-LEGO-36`, `SEC-08`).
 *
 * @param {object} [options={}]
 * @returns {ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>}
 */
export function compileBrickOntologyGraph(options = {}) {
    const tool = 'brick-exchange.ontology.graph';
    if (!isPlainObject(options)) {
        return errorEnvelope('INVALID_GRAPH_OPTIONS', 'Options must be a plain object', null, tool);
    }

    const forbiddenKey = hasForbiddenKeyRecursive(options, 24);
    if (forbiddenKey) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenKey}" rejected`,
            { key: forbiddenKey },
            tool
        );
    }

    const {
        bricks = [],
        orgProfiles = [],
        namespace = 'brick-ontology',
    } = options;

    if (!Array.isArray(bricks) || !Array.isArray(orgProfiles)) {
        return errorEnvelope(
            'INVALID_GRAPH_OPTIONS',
            'bricks and orgProfiles must be arrays',
            null,
            tool
        );
    }

    const safeNamespace = scrubText(String(namespace || 'brick-ontology').trim()) || 'brick-ontology';
    const nodeMap = new Map();
    const edgeList = [];
    const edgeDedup = new Set();

    const addNode = (node) => {
        if (!nodeMap.has(node.id)) {
            nodeMap.set(node.id, node);
        }
        return nodeMap.get(node.id);
    };

    const addEdge = (from, to, type, extra = {}) => {
        if (!SAFE_CYPHER_REL_RE.test(type)) return;
        const key = `${from}\0${type}\0${to}`;
        if (edgeDedup.has(key)) return;
        edgeDedup.add(key);
        edgeList.push({
            from,
            to,
            type,
            ...extra,
        });
    };

    for (const stack of Object.values(ONTOLOGY_STACKS)) {
        const id = `stack:${stack.id}`;
        addNode({
            id,
            surrogateId: surrogateOntologyVertexId(safeNamespace, id),
            kind: 'stack',
            slug: stack.id,
            title: scrubText(stack.name),
            summary: scrubText(stack.summary),
            runtimeFamily: stack.runtimeFamily,
            catalogRuntime: stack.catalogRuntime,
            requiresWebStandardPurity: stack.requiresWebStandardPurity,
            isCurrent: true,
            validFrom: null,
            retiredAt: null,
            supersededBy: null,
        });
    }

    const ensurePortVertex = (rawPort) => {
        const parsed = parsePortReference(rawPort);
        if (!parsed) return null;
        const id = `port:${parsed.id}`;
        if (!nodeMap.has(id)) {
            const canonicalDesc =
                parsed.shared && Object.hasOwn(ONTOLOGY_DATA_PORTS, parsed.bareName)
                    ? ONTOLOGY_DATA_PORTS[parsed.bareName]
                    : null;
            const category = canonicalDesc
                ? canonicalDesc.category
                : TOOL_GRAPH_SHARED_PORT_SET.has(parsed.bareName)
                  ? 'tool-graph-shared'
                  : 'scoped';
            addNode({
                id,
                surrogateId: surrogateOntologyVertexId(safeNamespace, id),
                kind: 'port',
                portId: parsed.id,
                namespace: parsed.namespace,
                bareName: parsed.bareName,
                shared: parsed.shared,
                category,
                title: scrubText(parsed.id),
                summary: scrubText(
                    canonicalDesc ? canonicalDesc.summary : `Port ${parsed.id} (${category})`
                ),
                isCurrent: true,
                validFrom: null,
                retiredAt: null,
                supersededBy: null,
            });
        }
        return id;
    };

    for (const port of Object.values(ONTOLOGY_DATA_PORTS)) {
        ensurePortVertex(port.id);
    }

    for (const channel of Object.values(ONTOLOGY_CHANNELS)) {
        const id = `channel:${channel.id}`;
        addNode({
            id,
            surrogateId: surrogateOntologyVertexId(safeNamespace, id),
            kind: 'channel',
            channelId: channel.id,
            transport: channel.transport,
            scopedIdNamespace: channel.scopedIdNamespace,
            verifierExport: channel.verifierExport || null,
            mcpServer: channel.mcpServer || null,
            title: scrubText(channel.id),
            summary: scrubText(channel.summary),
            isCurrent: true,
            validFrom: null,
            retiredAt: null,
            supersededBy: null,
        });
    }

    for (const profile of Object.values(ONTOLOGY_MOE_PROFILES)) {
        const id = `moe_profile:${profile.id}`;
        addNode({
            id,
            surrogateId: surrogateOntologyVertexId(safeNamespace, id),
            kind: 'moe_profile',
            profileId: profile.id,
            domain: profile.domain,
            category: profile.category,
            recommendedCascadeTier: profile.recommendedCascadeTier,
            specialistModel: scrubText(profile.specialistModel),
            title: scrubText(profile.id),
            summary: scrubText(profile.summary),
            isCurrent: true,
            validFrom: null,
            retiredAt: null,
            supersededBy: null,
        });
    }

    const brickNodes = [];
    const bySourceHash = new Map();
    const byCompositeRef = new Map();

    for (let idx = 0; idx < bricks.length; idx += 1) {
        const entry = bricks[idx];
        if (!isPlainObject(entry)) {
            return errorEnvelope(
                'INVALID_BRICK_ENTRY',
                `Brick entry at index ${idx} must be an object`,
                { index: idx },
                tool
            );
        }

        const bundle = isPlainObject(entry.bundle) ? entry.bundle : entry;

        if (isSealedBrickBundleCandidate(entry) || isSealedBrickBundleCandidate(bundle)) {
            const vRes = verifyBrickBundle(bundle);
            if (!vRes || !vRes.ok) {
                return errorEnvelope(
                    vRes?.error?.code || 'INVALID_BRICK_BUNDLE',
                    vRes?.error?.message || `Sealed brick bundle at index ${idx} failed verification`,
                    vRes?.error?.details ?? { index: idx },
                    tool
                );
            }
        }

        const brickId = typeof bundle.brickId === 'string' ? bundle.brickId.trim() : '';
        const source = typeof bundle.source === 'string' ? bundle.source : '';
        if (!brickId || FORBIDDEN_KEYS.has(brickId) || !source) {
            return errorEnvelope(
                'INVALID_BRICK_ENTRY',
                `Brick entry at index ${idx} is missing brickId or source`,
                { index: idx },
                tool
            );
        }

        const extractedRaw = extractRawOntologyFromBundle(bundle);
        if (isTamperedOntologySignal(extractedRaw)) {
            return errorEnvelope(
                'TAMPERED_ONTOLOGY',
                extractedRaw?.error?.message || `Tampered ontology metadata at brick index ${idx}`,
                extractedRaw?.error?.details ?? { index: idx },
                tool
            );
        }

        const sourceHash =
            typeof bundle.lineage?.sourceHash === 'string' &&
            /^[0-9a-f]{64}$/i.test(bundle.lineage.sourceHash)
                ? bundle.lineage.sourceHash.toLowerCase()
                : canonicalBrickHash(source);

        const mergedRawOntology = {
            ...extractedRaw,
            ...(isPlainObject(entry.ontology) ? entry.ontology : {}),
            ...(entry.validFrom !== undefined ? { validFrom: entry.validFrom } : {}),
            ...(entry.retiredAt !== undefined ? { retiredAt: entry.retiredAt } : {}),
            ...(entry.supersedes !== undefined ? { supersedes: entry.supersedes } : {}),
        };

        const normRes = normalizeBrickOntologyMetadata(mergedRawOntology, {
            source,
            blueprint: isPlainObject(bundle.blueprint) ? bundle.blueprint : {},
        });
        if (!normRes.ok) {
            return errorEnvelope(
                normRes.error.code,
                normRes.error.message,
                normRes.error.details ?? null,
                tool
            );
        }

        const { ontology } = normRes.data;
        const createdAtStr =
            typeof bundle.createdAt === 'string'
                ? bundle.createdAt
                : typeof bundle.lineage?.sealedAt === 'string'
                  ? bundle.lineage.sealedAt
                  : '';
        const createdDate = normalizeIsoDateString(createdAtStr);

        const nodeId = `brick:${brickId}@${sourceHash}`;
        if (nodeMap.has(nodeId)) {
            continue;
        }
        const brickNode = {
            id: nodeId,
            surrogateId: surrogateOntologyVertexId(safeNamespace, nodeId),
            kind: 'brick',
            brickId: scrubText(brickId),
            sourceHash,
            orgId: scrubText(String(bundle.orgId || entry.orgId || '')),
            authorId: scrubText(String(bundle.authorId || entry.authorId || '')),
            title: scrubText(String(bundle.name || bundle.blueprint?.name || brickId)),
            summary: scrubText(String(bundle.summary || bundle.blueprint?.summary || '')),
            stacks: [...ontology.stacks],
            consumesPorts: [...ontology.consumesPorts],
            producesPorts: [...ontology.producesPorts],
            channels: [...ontology.channels],
            moeProfile: ontology.moeProfile,
            supersedes: [...ontology.supersedes],
            capabilities: Array.isArray(bundle.capabilities)
                ? bundle.capabilities.map((c) => scrubText(String(c)))
                : [],
            createdDate,
            isCurrent: ontology.retiredAt === null,
            validFrom: ontology.validFrom,
            retiredAt: ontology.retiredAt,
            supersededBy: null,
        };

        addNode(brickNode);
        brickNodes.push(brickNode);
        bySourceHash.set(sourceHash, brickNode);
        byCompositeRef.set(`${brickId}@${sourceHash}`, brickNode);

        for (const stackSlug of ontology.stacks) {
            addEdge(nodeId, `stack:${stackSlug}`, 'TARGETS_STACK');
        }
        for (const portRef of ontology.consumesPorts) {
            const portVertexId = ensurePortVertex(portRef);
            if (portVertexId) addEdge(nodeId, portVertexId, 'CONSUMES_PORT');
        }
        for (const portRef of ontology.producesPorts) {
            const portVertexId = ensurePortVertex(portRef);
            if (portVertexId) addEdge(nodeId, portVertexId, 'PRODUCES_PORT');
        }
        for (const channelId of ontology.channels) {
            addEdge(nodeId, `channel:${channelId}`, 'BRIDGES_CHANNEL');
        }
        if (ontology.moeProfile) {
            addEdge(nodeId, `moe_profile:${ontology.moeProfile}`, 'ROUTES_TO_MODEL');
        }
    }

    // Resolve `:SUPERSEDES` lineage across brick versions (strict same-org & cycle-free, `SEC-08`)
    const supersedesOutMap = new Map();
    const supersededByMeta = new Map();
    const createsSupersedesCycle = (fromId, toId) => {
        if (fromId === toId) return true;
        const visited = new Set([toId]);
        const queue = [toId];
        while (queue.length > 0) {
            const cur = queue.shift();
            const nextSet = supersedesOutMap.get(cur);
            if (!nextSet) continue;
            for (const nxt of nextSet) {
                if (nxt === fromId) return true;
                if (!visited.has(nxt)) {
                    visited.add(nxt);
                    queue.push(nxt);
                }
            }
        }
        return false;
    };

    for (const newerBrick of brickNodes) {
        if (!Array.isArray(newerBrick.supersedes) || newerBrick.supersedes.length === 0) {
            continue;
        }
        for (const ref of newerBrick.supersedes) {
            const targetBrick = ref.includes('@')
                ? byCompositeRef.get(ref)
                : bySourceHash.get(ref);
            if (!targetBrick || newerBrick.id === targetBrick.id) {
                continue;
            }
            if (String(newerBrick.orgId || '') !== String(targetBrick.orgId || '')) {
                continue;
            }
            if (createsSupersedesCycle(newerBrick.id, targetBrick.id)) {
                continue;
            }
            if (!supersedesOutMap.has(newerBrick.id)) {
                supersedesOutMap.set(newerBrick.id, new Set());
            }
            supersedesOutMap.get(newerBrick.id).add(targetBrick.id);

            targetBrick.isCurrent = false;
            const candidateRetiredAt = newerBrick.validFrom || newerBrick.createdDate || null;
            const candidateMs = candidateRetiredAt ? Date.parse(candidateRetiredAt) : Number.NaN;
            const existingMs = targetBrick.retiredAt ? Date.parse(targetBrick.retiredAt) : Number.NaN;
            const isEarlierRetirement =
                candidateRetiredAt &&
                (!targetBrick.retiredAt ||
                    (Number.isFinite(candidateMs) && Number.isFinite(existingMs)
                        ? candidateMs < existingMs
                        : candidateRetiredAt < targetBrick.retiredAt));
            if (isEarlierRetirement) {
                targetBrick.retiredAt = candidateRetiredAt;
            }
            const prevSuperseded = supersededByMeta.get(targetBrick.id);
            const isBetterSuccessor = (() => {
                if (!prevSuperseded) return true;
                const hasCand = Boolean(candidateRetiredAt);
                const hasPrev = Boolean(prevSuperseded.effectiveAt);
                if (hasCand !== hasPrev) return hasCand;
                if (hasCand && hasPrev) {
                    const cmp =
                        Number.isFinite(candidateMs) && Number.isFinite(prevSuperseded.effectiveMs)
                            ? candidateMs - prevSuperseded.effectiveMs
                            : candidateRetiredAt < prevSuperseded.effectiveAt
                              ? -1
                              : candidateRetiredAt > prevSuperseded.effectiveAt
                                ? 1
                                : 0;
                    if (cmp !== 0) return cmp < 0;
                }
                return newerBrick.id < prevSuperseded.id;
            })();
            if (isBetterSuccessor) {
                supersededByMeta.set(targetBrick.id, {
                    id: newerBrick.id,
                    effectiveAt: candidateRetiredAt,
                    effectiveMs: candidateMs,
                });
                targetBrick.supersededBy = newerBrick.id;
            }
            addEdge(newerBrick.id, targetBrick.id, 'SUPERSEDES');
        }
    }

    for (let idx = 0; idx < orgProfiles.length; idx += 1) {
        const profile = orgProfiles[idx];
        if (!isPlainObject(profile) || typeof profile.orgId !== 'string' || !profile.orgId.trim()) {
            return errorEnvelope(
                'INVALID_ORG_PROFILE',
                `orgProfiles[${idx}] must provide a non-empty orgId`,
                { index: idx },
                tool
            );
        }
        const cleanOrgId = scrubText(profile.orgId.trim());
        const orgVertexId = `org:${cleanOrgId}`;
        const orgStacks = Array.isArray(profile.stacks)
            ? profile.stacks.filter((s) => typeof s === 'string' && Object.hasOwn(ONTOLOGY_STACKS, s))
            : [];
        const orgChannels = Array.isArray(profile.channels)
            ? profile.channels.filter((c) => typeof c === 'string' && Object.hasOwn(ONTOLOGY_CHANNELS, c))
            : [];
        const orgRequiredPorts = Array.isArray(profile.requiredPorts)
            ? profile.requiredPorts.map((p) => parsePortReference(p)?.id).filter(Boolean)
            : [];
        const orgAvailablePorts = Array.isArray(profile.availablePorts)
            ? profile.availablePorts.map((p) => parsePortReference(p)?.id).filter(Boolean)
            : [];

        addNode({
            id: orgVertexId,
            surrogateId: surrogateOntologyVertexId(safeNamespace, orgVertexId),
            kind: 'org',
            orgId: cleanOrgId,
            title: scrubText(String(profile.name || profile.orgId)),
            summary: scrubText(String(profile.description || profile.summary || '')),
            stacks: orgStacks,
            channels: orgChannels,
            requiredPorts: orgRequiredPorts,
            availablePorts: orgAvailablePorts,
            isCurrent: true,
            validFrom: null,
            retiredAt: null,
            supersededBy: null,
        });

        for (const st of orgStacks) {
            addEdge(orgVertexId, `stack:${st}`, 'USES_STACK');
        }
        for (const ch of orgChannels) {
            addEdge(orgVertexId, `channel:${ch}`, 'LISTENS_CHANNEL');
        }
        for (const reqP of orgRequiredPorts) {
            const pNodeId = ensurePortVertex(reqP);
            if (pNodeId) addEdge(orgVertexId, pNodeId, 'REQUIRES_PORT');
        }
    }

    const nodes = Array.from(nodeMap.values());
    const activeBrickCount = brickNodes.filter((b) => b.isCurrent !== false).length;
    const retiredBrickCount = brickNodes.length - activeBrickCount;

    const stats = {
        totalNodes: nodes.length,
        totalEdges: edgeList.length,
        brickCount: brickNodes.length,
        activeBrickCount,
        retiredBrickCount,
        orgCount: nodes.filter((n) => n.kind === 'org').length,
        stackCount: nodes.filter((n) => n.kind === 'stack').length,
        portCount: nodes.filter((n) => n.kind === 'port').length,
        channelCount: nodes.filter((n) => n.kind === 'channel').length,
        moeProfileCount: nodes.filter((n) => n.kind === 'moe_profile').length,
    };

    return okEnvelope(
        tool,
        `Compiled ontology graph "${safeNamespace}" (${nodes.length} nodes, ${edgeList.length} edges)`,
        {
            namespace: safeNamespace,
            nodes,
            edges: edgeList,
            stats,
        }
    );
}

function unwrapCompiledGraph(graphInput) {
    if (isPlainObject(graphInput?.data) && Array.isArray(graphInput.data.nodes)) {
        return graphInput.data;
    }
    if (isPlainObject(graphInput) && Array.isArray(graphInput.nodes)) {
        return graphInput;
    }
    return null;
}

/**
 * Synchronize a compiled ontology property graph into a HydraScope / HydraDB OpenCypher client,
 * degrading gracefully to embedded graph fallback when unconfigured or unreachable (`INV-LEGO-36`).
 *
 * @param {object} graphInput
 * @param {{ hydraOpenCypherClient?: any, hydraClient?: any, graphId?: string | null }} [options={}]
 * @returns {Promise<ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>>}
 */
export async function syncBrickOntologyToHydra(graphInput, options = {}) {
    const tool = 'brick-exchange.ontology.sync';
    const graph = unwrapCompiledGraph(graphInput);
    if (!graph || !Array.isArray(graph.edges)) {
        return errorEnvelope(
            'INVALID_ONTOLOGY_GRAPH',
            'Expected compiled ontology graph with nodes and edges arrays',
            null,
            tool
        );
    }

    const opts = isPlainObject(options) ? options : {};
    const client = opts.hydraOpenCypherClient || opts.hydraClient || null;
    const targetNamespace = String(opts.graphId || graph.namespace || 'brick-ontology');

    const isConfigured =
        Boolean(client) &&
        (typeof client.isConfigured !== 'function' || client.isConfigured() !== false);

    if (
        !isConfigured ||
        (typeof client.syncGraphSnapshot !== 'function' &&
            typeof client.query !== 'function' &&
            typeof client.executeCypher !== 'function')
    ) {
        return okEnvelope(
            tool,
            'Hydra OpenCypher client unconfigured; using embedded graph fallback',
            {
                liveSynced: false,
                mode: 'embedded_graph_fallback',
                namespace: targetNamespace,
                nodeCount: graph.nodes.length,
                edgeCount: graph.edges.length,
            }
        );
    }

    try {
        if (typeof client.syncGraphSnapshot === 'function') {
            const upstream = await client.syncGraphSnapshot({
                namespace: targetNamespace,
                nodes: graph.nodes,
                edges: graph.edges,
            });
            return okEnvelope(
                tool,
                `Synced ${graph.nodes.length} ontology nodes and ${graph.edges.length} edges via Hydra snapshot`,
                {
                    liveSynced: true,
                    mode: 'opencypher_snapshot',
                    namespace: targetNamespace,
                    nodeCount: graph.nodes.length,
                    edgeCount: graph.edges.length,
                    upstream: upstream ?? null,
                }
            );
        }

        const runCypher =
            typeof client.query === 'function'
                ? client.query.bind(client)
                : client.executeCypher.bind(client);

        let statementCount = 0;
        for (const node of graph.nodes) {
            await runCypher(
                'MERGE (n:Entity {id: $surrogateId, namespace: $ns, logicalId: $id, kind: $kind, title: $title, isCurrent: $isCurrent})',
                {
                    ns: targetNamespace,
                    id: node.id,
                    surrogateId: node.surrogateId,
                    kind: node.kind,
                    title: node.title || '',
                    isCurrent: node.isCurrent !== false,
                }
            );
            statementCount += 1;
        }

        const surrogateByLogical = new Map(graph.nodes.map((n) => [n.id, n.surrogateId]));
        for (const edge of graph.edges) {
            if (!SAFE_CYPHER_REL_RE.test(edge.type)) continue;
            const fromSurrogate =
                surrogateByLogical.get(edge.from) ??
                surrogateOntologyVertexId(targetNamespace, edge.from);
            const toSurrogate =
                surrogateByLogical.get(edge.to) ??
                surrogateOntologyVertexId(targetNamespace, edge.to);
            await runCypher(
                `MERGE (a:Entity {id: $fromId, namespace: $ns, logicalId: $from})-[r:${edge.type}]->(b:Entity {id: $toId, namespace: $ns, logicalId: $to})`,
                {
                    ns: targetNamespace,
                    fromId: fromSurrogate,
                    from: edge.from,
                    toId: toSurrogate,
                    to: edge.to,
                }
            );
            statementCount += 1;
        }

        return okEnvelope(
            tool,
            `Synced ${graph.nodes.length} ontology nodes and ${graph.edges.length} edges via OpenCypher MERGE`,
            {
                liveSynced: true,
                mode: 'opencypher_merge',
                namespace: targetNamespace,
                nodeCount: graph.nodes.length,
                edgeCount: graph.edges.length,
                statementCount,
            }
        );
    } catch (err) {
        return okEnvelope(
            tool,
            'Hydra OpenCypher endpoint unreachable; degraded to embedded graph fallback',
            {
                liveSynced: false,
                mode: 'embedded_graph_fallback',
                namespace: targetNamespace,
                nodeCount: graph.nodes.length,
                edgeCount: graph.edges.length,
                fallbackReason: scrubText(err instanceof Error ? err.message : 'sync_error'),
            }
        );
    }
}

function summarizeBrickVertex(node, bridgeMode) {
    return {
        id: node.id,
        brickId: node.brickId,
        sourceHash: node.sourceHash,
        title: node.title,
        summary: node.summary,
        orgId: node.orgId,
        stacks: Array.isArray(node.stacks) ? [...node.stacks] : [],
        consumesPorts: Array.isArray(node.consumesPorts) ? [...node.consumesPorts] : [],
        producesPorts: Array.isArray(node.producesPorts) ? [...node.producesPorts] : [],
        channels: Array.isArray(node.channels) ? [...node.channels] : [],
        moeProfile: node.moeProfile || null,
        validFrom: node.validFrom || null,
        retiredAt: node.retiredAt || null,
        bridgeMode,
    };
}

/**
 * Traverse a compiled ontology graph to discover 1-hop direct bricks and 2-hop port-compatible
 * pipelines while honoring `:SUPERSEDES` retirement and `asOf` temporal replay (`INV-LEGO-36`).
 *
 * Returns synchronously when no async `hydraOpenCypherClient` query is pending (also `await`-safe).
 *
 * @param {object} graphInput
 * @param {object} [options={}]
 */
export function traverseBrickOntology(graphInput, options = {}) {
    const tool = 'brick-exchange.ontology.traverse';
    const graph = unwrapCompiledGraph(graphInput);
    if (!graph || !Array.isArray(graph.edges)) {
        return errorEnvelope(
            'INVALID_ONTOLOGY_GRAPH',
            'Expected compiled ontology graph with nodes and edges arrays',
            null,
            tool
        );
    }

    if (!isPlainObject(options)) {
        return errorEnvelope('INVALID_TRAVERSE_OPTIONS', 'Options must be a plain object', null, tool);
    }

    const forbiddenOpt = hasForbiddenKeyRecursive(options, 24);
    if (forbiddenOpt) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenOpt}" rejected`,
            { key: forbiddenOpt },
            tool
        );
    }

    const {
        targetStack = null,
        targetChannel = null,
        requiredPorts = [],
        availableInputPorts = [],
        asOf = null,
        maxHops = 2,
        hydraOpenCypherClient = null,
        hydraClient = null,
    } = options;

    if (
        targetStack !== null &&
        targetStack !== undefined &&
        targetStack !== '' &&
        (typeof targetStack !== 'string' ||
            FORBIDDEN_KEYS.has(targetStack) ||
            !Object.hasOwn(ONTOLOGY_STACKS, targetStack))
    ) {
        return errorEnvelope(
            'UNKNOWN_ONTOLOGY_STACK',
            `Unknown targetStack "${String(targetStack)}"`,
            { targetStack },
            tool
        );
    }

    if (
        targetChannel !== null &&
        targetChannel !== undefined &&
        targetChannel !== '' &&
        (typeof targetChannel !== 'string' ||
            FORBIDDEN_KEYS.has(targetChannel) ||
            !Object.hasOwn(ONTOLOGY_CHANNELS, targetChannel))
    ) {
        return errorEnvelope(
            'UNKNOWN_ONTOLOGY_CHANNEL',
            `Unknown targetChannel "${String(targetChannel)}"`,
            { targetChannel },
            tool
        );
    }

    let normalizedAsOf = null;
    if (asOf !== null && asOf !== undefined && asOf !== '') {
        normalizedAsOf = normalizeIsoDateString(asOf);
        if (!normalizedAsOf) {
            return errorEnvelope(
                'INVALID_AS_OF_DATE',
                `Invalid asOf date "${String(asOf)}"; expected YYYY-MM-DD`,
                { asOf },
                tool
            );
        }
    }

    const parsedRequiredPorts = [];
    if (Array.isArray(requiredPorts)) {
        for (const rp of requiredPorts) {
            const parsed = parsePortReference(rp);
            if (!parsed) {
                return errorEnvelope(
                    'INVALID_ONTOLOGY_PORT',
                    `Invalid requiredPorts entry "${String(rp)}"`,
                    { port: rp },
                    tool
                );
            }
            parsedRequiredPorts.push(parsed);
        }
    }

    const parsedAvailablePorts = [];
    if (Array.isArray(availableInputPorts)) {
        for (const ap of availableInputPorts) {
            const parsed = parsePortReference(ap);
            if (!parsed) {
                return errorEnvelope(
                    'INVALID_ONTOLOGY_PORT',
                    `Invalid availableInputPorts entry "${String(ap)}"`,
                    { port: ap },
                    tool
                );
            }
            parsedAvailablePorts.push(parsed);
        }
    }

    const allBricks = graph.nodes.filter((n) => n && n.kind === 'brick');
    const activeBricks = [];
    const retiredSupersededBricks = [];

    for (const b of allBricks) {
        const rawValidFrom =
            typeof b.validFrom === 'string' && b.validFrom
                ? b.validFrom
                : typeof b.createdDate === 'string' && b.createdDate
                  ? b.createdDate
                  : '';
        const vFrom = rawValidFrom ? rawValidFrom.slice(0, 10) : null;
        const rAt = typeof b.retiredAt === 'string' && b.retiredAt ? b.retiredAt.slice(0, 10) : null;

        const isFutureEffective = Boolean(
            normalizedAsOf !== null && vFrom && vFrom > normalizedAsOf
        );
        if (isFutureEffective) {
            continue;
        }
        const active =
            normalizedAsOf !== null ? !rAt || rAt > normalizedAsOf : b.isCurrent !== false;

        if (active) {
            activeBricks.push(b);
        } else {
            retiredSupersededBricks.push({
                id: b.id,
                brickId: b.brickId,
                sourceHash: b.sourceHash,
                title: b.title,
                validFrom: vFrom,
                retiredAt: rAt,
                supersededBy: b.supersededBy || null,
            });
        }
    }

    const resolveStackBridgeMode = (brickNode) => {
        if (!targetStack) return 'native';
        const stacks = Array.isArray(brickNode.stacks) ? brickNode.stacks : [];
        if (stacks.includes(targetStack)) return 'native';
        if (targetStack === 'python-fastapi') return 'contract-adapter';
        return null;
    };

    const stackEligible = [];
    for (const brickNode of activeBricks) {
        const bridgeMode = resolveStackBridgeMode(brickNode);
        if (bridgeMode !== null) {
            stackEligible.push({ node: brickNode, bridgeMode });
        }
    }

    const hasChannelFilter = Boolean(targetChannel);
    const hasRequiredPortsFilter = parsedRequiredPorts.length > 0;

    const directMatches = [];
    for (const { node, bridgeMode } of stackEligible) {
        const channels = Array.isArray(node.channels) ? node.channels : [];
        const produces = Array.isArray(node.producesPorts) ? node.producesPorts : [];

        const matchedChannel = hasChannelFilter && channels.includes(targetChannel);
        const matchedRequiredPorts = parsedRequiredPorts
            .filter((reqP) => produces.some((prodP) => arePortsCompatible(prodP, reqP)))
            .map((p) => p.id);

        if (!hasChannelFilter && !hasRequiredPortsFilter) {
            directMatches.push({
                ...summarizeBrickVertex(node, bridgeMode),
                matchedChannel: false,
                matchedRequiredPorts: [],
                score: 1,
            });
            continue;
        }

        if (matchedChannel || matchedRequiredPorts.length > 0) {
            const score =
                (matchedChannel ? 2 : 0) +
                matchedRequiredPorts.length * 2 +
                (bridgeMode === 'native' ? 0.5 : 0);
            directMatches.push({
                ...summarizeBrickVertex(node, bridgeMode),
                matchedChannel,
                matchedRequiredPorts,
                score,
            });
        }
    }

    directMatches.sort((a, b) => b.score - a.score || a.brickId.localeCompare(b.brickId));

    const compositions = [];
    const effectiveMaxHops = Number.isFinite(Number(maxHops)) ? Math.trunc(Number(maxHops)) : 2;

    if (effectiveMaxHops >= 2) {
        const hasStage1EntryConstraint = hasChannelFilter || parsedAvailablePorts.length > 0;

        for (let i = 0; i < stackEligible.length; i += 1) {
            const stage1 = stackEligible[i];
            const s1Channels = Array.isArray(stage1.node.channels) ? stage1.node.channels : [];
            const s1Consumes = Array.isArray(stage1.node.consumesPorts)
                ? stage1.node.consumesPorts
                : [];
            const s1Produces = Array.isArray(stage1.node.producesPorts)
                ? stage1.node.producesPorts
                : [];

            if (s1Produces.length === 0) continue;

            if (hasStage1EntryConstraint) {
                const bridgesTargetChannel = hasChannelFilter && s1Channels.includes(targetChannel);
                const consumesAvailableInput =
                    parsedAvailablePorts.length > 0 &&
                    s1Consumes.some((cPort) =>
                        parsedAvailablePorts.some((availP) => arePortsCompatible(availP, cPort))
                    );
                if (!bridgesTargetChannel && !consumesAvailableInput) {
                    continue;
                }
            }

            for (let j = 0; j < stackEligible.length; j += 1) {
                if (i === j) continue;
                const stage2 = stackEligible[j];
                if (stage1.node.brickId === stage2.node.brickId) continue;

                const s2Consumes = Array.isArray(stage2.node.consumesPorts)
                    ? stage2.node.consumesPorts
                    : [];
                const s2Produces = Array.isArray(stage2.node.producesPorts)
                    ? stage2.node.producesPorts
                    : [];
                if (s2Consumes.length === 0) continue;

                const bridgedPorts = [];
                for (const p1 of s1Produces) {
                    for (const p2 of s2Consumes) {
                        if (arePortsCompatible(p1, p2)) {
                            const normPort = parsePortReference(p1)?.id || p1;
                            if (!bridgedPorts.includes(normPort)) {
                                bridgedPorts.push(normPort);
                            }
                        }
                    }
                }
                if (bridgedPorts.length === 0) continue;

                let satisfiedRequiredPorts = [];
                if (hasRequiredPortsFilter) {
                    satisfiedRequiredPorts = parsedRequiredPorts
                        .filter((reqP) => s2Produces.some((prodP) => arePortsCompatible(prodP, reqP)))
                        .map((p) => p.id);
                    if (satisfiedRequiredPorts.length === 0) {
                        continue;
                    }
                }

                const s1Summary = summarizeBrickVertex(stage1.node, stage1.bridgeMode);
                const s2Summary = summarizeBrickVertex(stage2.node, stage2.bridgeMode);
                compositions.push({
                    id: `${stage1.node.brickId}->${bridgedPorts[0]}->${stage2.node.brickId}`,
                    stages: [s1Summary, s2Summary],
                    stage1: s1Summary,
                    stage2: s2Summary,
                    bridgePort: bridgedPorts[0],
                    bridgePorts: bridgedPorts,
                    satisfiedRequiredPorts,
                    targetStack: targetStack || null,
                });
            }
        }
    }

    const finalizeEnvelope = (hydraBackend) =>
        okEnvelope(
            tool,
            `Traversed ${activeBricks.length} active brick(s): ${directMatches.length} direct match(es), ${compositions.length} 2-hop composition(s)`,
            {
                activeBrickCount: activeBricks.length,
                retiredBrickCount: retiredSupersededBricks.length,
                directMatches,
                compositions,
                retiredSupersededBricks,
                hydraBackend,
            }
        );

    const client = hydraOpenCypherClient || hydraClient || null;
    const isClientActive =
        Boolean(client) &&
        (typeof client.isConfigured !== 'function' || client.isConfigured() !== false) &&
        (typeof client.query === 'function' || typeof client.executeCypher === 'function');

    if (!isClientActive) {
        return finalizeEnvelope('embedded_bfs');
    }

    const runCypher =
        typeof client.query === 'function'
            ? client.query.bind(client)
            : client.executeCypher.bind(client);

    try {
        const probeResult = runCypher(
            'MATCH (b:Entity {kind: $kind, namespace: $ns}) RETURN b.id AS id LIMIT 256',
            { kind: 'brick', ns: graph.namespace || 'brick-ontology' }
        );
        if (probeResult && typeof probeResult.then === 'function') {
            return probeResult.then(
                () => finalizeEnvelope('opencypher_live'),
                () => finalizeEnvelope('embedded_bfs')
            );
        }
        return finalizeEnvelope('opencypher_live');
    } catch {
        return finalizeEnvelope('embedded_bfs');
    }
}

function normalizeComparisonToken(name) {
    return String(name || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '')
        .trim();
}

function extractTargetSchemaInfo(rawInputSchema) {
    if (!rawInputSchema || typeof rawInputSchema !== 'object') {
        return {
            itemProperties: {},
            additionalProperties: true,
            isArrayInput: false,
            integerFields: [],
            floatFields: [],
            numericFields: [],
        };
    }
    let jsonSchema = rawInputSchema;
    if (
        typeof rawInputSchema.toJsonSchema === 'function' ||
        typeof rawInputSchema.safeParse === 'function'
    ) {
        try {
            jsonSchema = toJsonSchema(rawInputSchema);
        } catch {
            jsonSchema = rawInputSchema;
        }
    }

    let itemProperties = {};
    let additionalProperties = true;
    let isArrayInput = false;

    if (jsonSchema?.type === 'array' && isPlainObject(jsonSchema.items)) {
        itemProperties = isPlainObject(jsonSchema.items.properties)
            ? jsonSchema.items.properties
            : {};
        additionalProperties = jsonSchema.items.additionalProperties !== false;
        isArrayInput = true;
    } else if (jsonSchema?.type === 'object') {
        itemProperties = isPlainObject(jsonSchema.properties) ? jsonSchema.properties : {};
        additionalProperties = jsonSchema.additionalProperties !== false;
    }

    const integerFields = [];
    const floatFields = [];
    for (const [key, desc] of Object.entries(itemProperties)) {
        if (FORBIDDEN_KEYS.has(key) || !isPlainObject(desc)) continue;
        const propType = desc.type;
        const isInt =
            propType === 'integer' ||
            (Array.isArray(propType) &&
                propType.includes('integer') &&
                !propType.includes('number'));
        const isFloat =
            propType === 'number' ||
            (Array.isArray(propType) && propType.includes('number'));
        if (isInt) {
            integerFields.push(key);
        } else if (isFloat) {
            floatFields.push(key);
        }
    }

    return {
        itemProperties,
        additionalProperties,
        isArrayInput,
        integerFields,
        floatFields,
        numericFields: [...integerFields, ...floatFields],
    };
}

function collectSampleObjects(localSample) {
    if (Array.isArray(localSample)) {
        return localSample.filter((item) => isPlainObject(item));
    }
    if (isPlainObject(localSample)) {
        return [localSample];
    }
    return [];
}

function detectHeaderUnitRow(localSample) {
    if (!Array.isArray(localSample) || localSample.length < 2) {
        return false;
    }
    const row0 = localSample[0];
    const row1 = localSample[1];
    if (!isPlainObject(row0) || !isPlainObject(row1)) {
        return false;
    }
    let sawHeaderStringVsNumber = false;
    for (const key of Object.keys(row0)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        const v0 = row0[key];
        const v1 = row1[key];
        if (
            typeof v0 === 'string' &&
            v0.trim().length > 0 &&
            Number.isNaN(Number(v0)) &&
            typeof v1 === 'number' &&
            Number.isFinite(v1)
        ) {
            sawHeaderStringVsNumber = true;
        }
    }
    return sawHeaderStringVsNumber;
}

/**
 * Normalize an explicit caller `fieldMap` passed in either `{ [canonical]: local }`
 * (`@krusch/toolkit` convention) or `{ [local]: canonical }` (`krusch-stack` convention)
 * into `{ [canonical]: local }` (`BUG-01`).
 */
function normalizeExplicitFieldMapToCanonical({
    explicitFieldMap = {},
    observedKeysSet = new Set(),
    schemaFieldsSet = new Set(),
    consumedPortCanonicalSet = new Set(),
}) {
    const resolved = {};
    if (!isPlainObject(explicitFieldMap)) {
        return resolved;
    }

    for (const rawKey of Object.keys(explicitFieldMap)) {
        const key = rawKey.trim();
        if (!key || FORBIDDEN_KEYS.has(rawKey) || FORBIDDEN_KEYS.has(key)) continue;
        const rawVal = explicitFieldMap[rawKey];
        if (typeof rawVal !== 'string') continue;
        const val = rawVal.trim();
        if (!val || FORBIDDEN_KEYS.has(val)) continue;

        if (key === val) {
            defineSafeProp(resolved, key, val);
            continue;
        }

        let canonicalKey = key;
        let localKey = val;

        if (schemaFieldsSet.has(key) && !schemaFieldsSet.has(val)) {
            canonicalKey = key;
            localKey = val;
        } else if (schemaFieldsSet.has(val) && !schemaFieldsSet.has(key)) {
            canonicalKey = val;
            localKey = key;
        } else if (observedKeysSet.has(val) && !observedKeysSet.has(key)) {
            canonicalKey = key;
            localKey = val;
        } else if (observedKeysSet.has(key) && !observedKeysSet.has(val)) {
            canonicalKey = val;
            localKey = key;
        } else if (consumedPortCanonicalSet.has(key) && !consumedPortCanonicalSet.has(val)) {
            canonicalKey = key;
            localKey = val;
        } else if (consumedPortCanonicalSet.has(val) && !consumedPortCanonicalSet.has(key)) {
            canonicalKey = val;
            localKey = key;
        } else if (ALL_ONTOLOGY_CANONICAL_FIELDS.has(key) && !ALL_ONTOLOGY_CANONICAL_FIELDS.has(val)) {
            canonicalKey = key;
            localKey = val;
        } else if (ALL_ONTOLOGY_CANONICAL_FIELDS.has(val) && !ALL_ONTOLOGY_CANONICAL_FIELDS.has(key)) {
            canonicalKey = val;
            localKey = key;
        }

        defineSafeProp(resolved, canonicalKey, localKey);
    }

    return resolved;
}

function buildLocalToCanonicalFieldMap(canonicalToLocalMap) {
    const out = {};
    if (!isPlainObject(canonicalToLocalMap)) {
        return out;
    }
    for (const [canonicalKey, localKey] of Object.entries(canonicalToLocalMap)) {
        if (FORBIDDEN_KEYS.has(canonicalKey) || FORBIDDEN_KEYS.has(localKey)) continue;
        if (typeof localKey === 'string' && localKey && !Object.hasOwn(out, localKey)) {
            defineSafeProp(out, localKey, canonicalKey);
        }
    }
    return out;
}

function inferDeterministicFieldMap({
    explicitFieldMap = {},
    localSample = undefined,
    schemaProperties = {},
    consumesPorts = [],
}) {
    const sampleObjects = collectSampleObjects(localSample);
    const observedKeys = [];
    const seenObserved = new Set();
    for (const obj of sampleObjects) {
        for (const k of Object.keys(obj)) {
            if (!FORBIDDEN_KEYS.has(k) && !seenObserved.has(k)) {
                seenObserved.add(k);
                observedKeys.push(k);
            }
        }
    }

    const schemaFieldsSet = new Set(
        Object.keys(schemaProperties).filter((k) => !FORBIDDEN_KEYS.has(k))
    );

    const orderedPortDescriptors = [];
    const addedPortIds = new Set();
    const consumedPortCanonicalSet = new Set();
    for (const portRef of consumesPorts) {
        const parsed = parsePortReference(portRef);
        if (parsed && parsed.shared && Object.hasOwn(ONTOLOGY_DATA_PORTS, parsed.bareName)) {
            addedPortIds.add(parsed.bareName);
            const desc = ONTOLOGY_DATA_PORTS[parsed.bareName];
            orderedPortDescriptors.push(desc);
            for (const f of Object.keys(desc.fieldAliases)) {
                consumedPortCanonicalSet.add(f);
            }
        }
    }
    for (const [portId, desc] of Object.entries(ONTOLOGY_DATA_PORTS)) {
        if (!addedPortIds.has(portId)) {
            orderedPortDescriptors.push(desc);
        }
    }

    const resolved = normalizeExplicitFieldMapToCanonical({
        explicitFieldMap,
        observedKeysSet: seenObserved,
        schemaFieldsSet,
        consumedPortCanonicalSet,
    });

    if (observedKeys.length === 0) {
        return resolved;
    }

    const targetFields = new Set(schemaFieldsSet);
    if (targetFields.size === 0) {
        for (const field of consumedPortCanonicalSet) {
            targetFields.add(field);
        }
    }

    const usedLocalKeys = new Set(Object.values(resolved));

    for (const canonicalField of targetFields) {
        if (Object.hasOwn(resolved, canonicalField)) continue;

        if (seenObserved.has(canonicalField) && !usedLocalKeys.has(canonicalField)) {
            defineSafeProp(resolved, canonicalField, canonicalField);
            usedLocalKeys.add(canonicalField);
            continue;
        }

        const normTarget = normalizeComparisonToken(canonicalField);
        const caseMatch = observedKeys.find(
            (k) => !usedLocalKeys.has(k) && normalizeComparisonToken(k) === normTarget
        );
        if (caseMatch) {
            defineSafeProp(resolved, canonicalField, caseMatch);
            usedLocalKeys.add(caseMatch);
            continue;
        }

        let matchedLocal = null;
        for (const desc of orderedPortDescriptors) {
            for (const [aliasCanonical, synonyms] of Object.entries(desc.fieldAliases)) {
                const ringMatchesTarget =
                    normalizeComparisonToken(aliasCanonical) === normTarget ||
                    synonyms.some((syn) => normalizeComparisonToken(syn) === normTarget);
                if (!ringMatchesTarget) continue;

                const synTokens = new Set([
                    normalizeComparisonToken(aliasCanonical),
                    ...synonyms.map((s) => normalizeComparisonToken(s)),
                ]);
                const candidateKey = observedKeys.find(
                    (k) => !usedLocalKeys.has(k) && synTokens.has(normalizeComparisonToken(k))
                );
                if (candidateKey) {
                    matchedLocal = candidateKey;
                    break;
                }
            }
            if (matchedLocal) break;
        }

        if (matchedLocal) {
            defineSafeProp(resolved, canonicalField, matchedLocal);
            usedLocalKeys.add(matchedLocal);
        }
    }

    return resolved;
}

/**
 * Transform a single local record or array of local records into the brick's canonical schema
 * using `fieldMap` (`{ canonicalField: localField }`) without mutating caller inputs (`INV-LEGO-36`).
 *
 * @param {unknown} sample
 * @param {Record<string, string>} [fieldMap={}]
 * @param {{ schemaProperties?: Record<string, any>, additionalProperties?: boolean, skipHeaderRow?: boolean }} [options={}]
 * @returns {unknown}
 */
export function applyFieldMapToSample(sample, fieldMap = {}, options = {}) {
    const safeMap = isPlainObject(fieldMap) ? fieldMap : {};
    const opts = isPlainObject(options) ? options : {};
    const schemaProperties = isPlainObject(opts.schemaProperties) ? opts.schemaProperties : {};
    const allowAdditional = opts.additionalProperties !== false;
    const skipHeaderRow = opts.skipHeaderRow === true;
    const hasSchemaKeys = Object.keys(schemaProperties).length > 0;

    const consumedSourceKeys = new Set();
    for (const [canonicalKey, sourceKey] of Object.entries(safeMap)) {
        if (FORBIDDEN_KEYS.has(canonicalKey) || FORBIDDEN_KEYS.has(sourceKey)) continue;
        consumedSourceKeys.add(sourceKey);
    }

    const transformRecord = (record, rowIndex) => {
        if (!isPlainObject(record)) return record;
        const out = {};

        for (const [canonicalKey, sourceKey] of Object.entries(safeMap)) {
            if (FORBIDDEN_KEYS.has(canonicalKey) || FORBIDDEN_KEYS.has(sourceKey)) continue;
            if (Object.hasOwn(record, sourceKey)) {
                let value = record[sourceKey];
                const propSchema = schemaProperties[canonicalKey];
                const isIntProp =
                    propSchema?.type === 'integer' ||
                    (Array.isArray(propSchema?.type) &&
                        propSchema.type.includes('integer') &&
                        !propSchema.type.includes('number'));
                const isNumProp =
                    isIntProp ||
                    propSchema?.type === 'number' ||
                    (Array.isArray(propSchema?.type) && propSchema.type.includes('number'));

                if (rowIndex === 0 && skipHeaderRow && isNumProp && typeof value === 'string') {
                    const parsedNum = Number(value);
                    value = Number.isFinite(parsedNum)
                        ? isIntProp
                            ? Math.trunc(parsedNum)
                            : parsedNum
                        : 0;
                }
                defineSafeProp(out, canonicalKey, value);
            }
        }

        for (const key of Object.keys(record)) {
            if (FORBIDDEN_KEYS.has(key)) continue;
            if (consumedSourceKeys.has(key)) continue;
            if (Object.hasOwn(out, key)) continue;
            if (!allowAdditional && hasSchemaKeys && !Object.hasOwn(schemaProperties, key)) {
                continue;
            }
            defineSafeProp(out, key, record[key]);
        }

        return out;
    };

    if (Array.isArray(sample)) {
        return sample.map((item, idx) => transformRecord(item, idx));
    }
    if (isPlainObject(sample)) {
        return transformRecord(sample, -1);
    }
    return sample;
}

function renderJsOrTsAdapterSource({
    brickId,
    sourceHash,
    targetStack,
    exportName = 'default',
    brickLanguage = 'js',
    fieldMap,
    localToCanonicalFieldMap,
    bindingConfig,
    schemaInfo,
}) {
    const isTs = targetStack === 'typescript-node';
    const integerFields = Array.isArray(schemaInfo?.integerFields) ? schemaInfo.integerFields : [];
    const numericFields = Array.isArray(schemaInfo?.numericFields) ? schemaInfo.numericFields : [];
    const allowedKeys = Object.keys(schemaInfo?.itemProperties || {});
    const stripUnknown = schemaInfo?.additionalProperties === false && allowedKeys.length > 0;
    const safeExportName =
        typeof exportName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportName.trim())
            ? exportName.trim()
            : 'default';
    const entryModuleSpec = brickLanguage === 'ts' ? './index.ts' : './index.js';

    const fieldMapJson = JSON.stringify(fieldMap, null, 2);
    const localToCanonicalJson = JSON.stringify(localToCanonicalFieldMap || {}, null, 2);
    const bindingJson = JSON.stringify(bindingConfig, null, 2);
    const intFieldsJson = JSON.stringify(integerFields);
    const numericFieldsJson = JSON.stringify(numericFields);
    const allowedKeysJson = JSON.stringify(allowedKeys);
    const exportNameJson = JSON.stringify(safeExportName);
    const entryModuleJson = JSON.stringify(entryModuleSpec);

    const header = [
        `/**`,
        ` * Generated Hexagonal Binding Adapter for sealed brick "${brickId}" (@${sourceHash.slice(0, 12)})`,
        ` * Target stack: ${targetStack}`,
        ` * Zero external dependencies; safe across Node 22, Vite, and Cloudflare Workers.`,
        ` */`,
        ``,
    ].join('\n');

    if (isTs) {
        return `${header}export const FIELD_MAP: Readonly<Record<string, string>> = Object.freeze(${fieldMapJson});
export const fieldMap: Readonly<Record<string, string>> = Object.freeze(${localToCanonicalJson});
export const binding: Readonly<Record<string, unknown>> = Object.freeze(${bindingJson});

const EXPORT_NAME: string = ${exportNameJson};
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INTEGER_HEADER_FIELDS = new Set<string>(${intFieldsJson});
const NUMERIC_HEADER_FIELDS = new Set<string>(${numericFieldsJson});
const ALLOWED_SCHEMA_KEYS = new Set<string>(${allowedKeysJson});
const STRIP_UNKNOWN_KEYS = ${stripUnknown ? 'true' : 'false'};

function coerceHeaderNumeric(rawVal: string, canonicalKey: string): number {
  const parsed = Number(rawVal);
  if (!Number.isFinite(parsed)) return 0;
  return INTEGER_HEADER_FIELDS.has(canonicalKey) ? Math.trunc(parsed) : parsed;
}

function adaptRecord(record: unknown, rowIndex: number): unknown {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }
  const src = record as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const mappedSources = new Set<string>(Object.values(FIELD_MAP));

  for (const [canonicalKey, localKey] of Object.entries(FIELD_MAP)) {
    if (FORBIDDEN_KEYS.has(canonicalKey) || FORBIDDEN_KEYS.has(localKey)) continue;
    if (Object.hasOwn(src, localKey)) {
      let val = src[localKey];
      if (rowIndex === 0 && Boolean(binding.skipHeaderRow) && NUMERIC_HEADER_FIELDS.has(canonicalKey) && typeof val === 'string') {
        val = coerceHeaderNumeric(val, canonicalKey);
      }
      Object.defineProperty(out, canonicalKey, { value: val, enumerable: true, writable: true, configurable: true });
    }
  }

  for (const key of Object.keys(src)) {
    if (FORBIDDEN_KEYS.has(key) || mappedSources.has(key) || Object.hasOwn(out, key)) continue;
    if (STRIP_UNKNOWN_KEYS && !ALLOWED_SCHEMA_KEYS.has(key)) continue;
    Object.defineProperty(out, key, { value: src[key], enumerable: true, writable: true, configurable: true });
  }

  return out;
}

function mergeBinding(extraBinding: Record<string, unknown> = {}): Record<string, unknown> {
  if (extraBinding === null || typeof extraBinding !== 'object' || Array.isArray(extraBinding)) {
    return binding as Record<string, unknown>;
  }
  const merged: Record<string, unknown> = { ...binding };
  for (const key of Object.keys(extraBinding)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(merged, key, { value: extraBinding[key], enumerable: true, writable: true, configurable: true });
  }
  return merged;
}

export function adaptInput<T = unknown>(rawInput: T): unknown {
  if (Array.isArray(rawInput)) {
    return rawInput.map((row, idx) => adaptRecord(row, idx));
  }
  return adaptRecord(rawInput, -1);
}

export function adaptBatch(rows: unknown[]): unknown[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => adaptInput(row));
}

export function invokeBoundBrick<TOut = unknown>(
  brickFn: (input: unknown, bindingConfig?: Record<string, unknown>) => TOut,
  rawInput: unknown,
  extraBinding: Record<string, unknown> = {}
): TOut {
  return brickFn(adaptInput(rawInput), mergeBinding(extraBinding));
}

export function invokeAdaptedBrick<TOut = unknown>(
  brickFnOrInput: ((input: unknown, bindingConfig?: Record<string, unknown>) => TOut) | unknown,
  maybeInput?: unknown,
  extraBinding: Record<string, unknown> = {}
): TOut | Promise<TOut> {
  if (typeof brickFnOrInput === 'function') {
    return (brickFnOrInput as (input: unknown, bindingConfig?: Record<string, unknown>) => TOut)(
      adaptInput(maybeInput),
      mergeBinding(extraBinding)
    );
  }
  // @ts-ignore - resolved when vendored alongside sealed brick entrypoint
  return import(${entryModuleJson}).then((mod: Record<string, unknown>) => {
    const fn = (EXPORT_NAME !== 'default' && typeof mod[EXPORT_NAME] === 'function'
      ? mod[EXPORT_NAME]
      : mod.default) as ((input: unknown, bindingConfig?: Record<string, unknown>) => TOut) | undefined;
    if (typeof fn !== 'function') {
      throw new TypeError(\`Sealed brick export "\${EXPORT_NAME}" is not callable\`);
    }
    const runtimeExtra =
      maybeInput !== null && typeof maybeInput === 'object' && !Array.isArray(maybeInput)
        ? (maybeInput as Record<string, unknown>)
        : {};
    return fn(adaptInput(brickFnOrInput), mergeBinding(runtimeExtra));
  });
}
`;
    }

    return `${header}export const FIELD_MAP = Object.freeze(${fieldMapJson});
export const fieldMap = Object.freeze(${localToCanonicalJson});
export const binding = Object.freeze(${bindingJson});

const EXPORT_NAME = ${exportNameJson};
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INTEGER_HEADER_FIELDS = new Set(${intFieldsJson});
const NUMERIC_HEADER_FIELDS = new Set(${numericFieldsJson});
const ALLOWED_SCHEMA_KEYS = new Set(${allowedKeysJson});
const STRIP_UNKNOWN_KEYS = ${stripUnknown ? 'true' : 'false'};

function coerceHeaderNumeric(rawVal, canonicalKey) {
  const parsed = Number(rawVal);
  if (!Number.isFinite(parsed)) return 0;
  return INTEGER_HEADER_FIELDS.has(canonicalKey) ? Math.trunc(parsed) : parsed;
}

function adaptRecord(record, rowIndex) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }
  const out = {};
  const mappedSources = new Set(Object.values(FIELD_MAP));

  for (const [canonicalKey, localKey] of Object.entries(FIELD_MAP)) {
    if (FORBIDDEN_KEYS.has(canonicalKey) || FORBIDDEN_KEYS.has(localKey)) continue;
    if (Object.hasOwn(record, localKey)) {
      let val = record[localKey];
      if (rowIndex === 0 && Boolean(binding.skipHeaderRow) && NUMERIC_HEADER_FIELDS.has(canonicalKey) && typeof val === 'string') {
        val = coerceHeaderNumeric(val, canonicalKey);
      }
      Object.defineProperty(out, canonicalKey, { value: val, enumerable: true, writable: true, configurable: true });
    }
  }

  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key) || mappedSources.has(key) || Object.hasOwn(out, key)) continue;
    if (STRIP_UNKNOWN_KEYS && !ALLOWED_SCHEMA_KEYS.has(key)) continue;
    Object.defineProperty(out, key, { value: record[key], enumerable: true, writable: true, configurable: true });
  }

  return out;
}

function mergeBinding(extraBinding = {}) {
  if (extraBinding === null || typeof extraBinding !== 'object' || Array.isArray(extraBinding)) {
    return binding;
  }
  const merged = { ...binding };
  for (const key of Object.keys(extraBinding)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(merged, key, { value: extraBinding[key], enumerable: true, writable: true, configurable: true });
  }
  return merged;
}

export function adaptInput(rawInput) {
  if (Array.isArray(rawInput)) {
    return rawInput.map((row, idx) => adaptRecord(row, idx));
  }
  return adaptRecord(rawInput, -1);
}

export function adaptBatch(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => adaptInput(row));
}

export function invokeBoundBrick(brickFn, rawInput, extraBinding = {}) {
  return brickFn(adaptInput(rawInput), mergeBinding(extraBinding));
}

export function invokeAdaptedBrick(brickFnOrInput, maybeInput = undefined, extraBinding = {}) {
  if (typeof brickFnOrInput === 'function') {
    return brickFnOrInput(adaptInput(maybeInput), mergeBinding(extraBinding));
  }
  return import(${entryModuleJson}).then((mod) => {
    const fn = EXPORT_NAME !== 'default' && typeof mod[EXPORT_NAME] === 'function' ? mod[EXPORT_NAME] : mod.default;
    if (typeof fn !== 'function') {
      throw new TypeError(\`Sealed brick export "\${EXPORT_NAME}" is not callable\`);
    }
    const runtimeExtra =
      maybeInput !== null && typeof maybeInput === 'object' && !Array.isArray(maybeInput)
        ? maybeInput
        : {};
    return fn(adaptInput(brickFnOrInput), mergeBinding(runtimeExtra));
  });
}
`;
}

function toPythonLiteral(value, indentLevel = 0, seen = new WeakSet()) {
    if (indentLevel > 24) {
        throw new RangeError('Maximum nesting depth (24) exceeded in toPythonLiteral');
    }
    if (value === null || value === undefined) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError(`Unsupported non-JSON ${typeof value} value in toPythonLiteral`);
    }
    if (typeof value === 'object') {
        if (seen.has(value)) {
            throw new TypeError('Circular reference detected in toPythonLiteral');
        }
        seen.add(value);
        try {
            const pad = '    '.repeat(indentLevel);
            const innerPad = '    '.repeat(indentLevel + 1);
            if (Array.isArray(value)) {
                if (value.length === 0) return '[]';
                const items = value.map(
                    (v) => `${innerPad}${toPythonLiteral(v, indentLevel + 1, seen)}`
                );
                return `[\n${items.join(',\n')},\n${pad}]`;
            }
            if (isPlainObject(value)) {
                const keys = Object.keys(value).filter(
                    (k) => !FORBIDDEN_KEYS.has(k) && value[k] !== undefined
                );
                if (keys.length === 0) return '{}';
                const pairs = keys.map(
                    (k) =>
                        `${innerPad}${JSON.stringify(k)}: ${toPythonLiteral(value[k], indentLevel + 1, seen)}`
                );
                return `{\n${pairs.join(',\n')},\n${pad}}`;
            }
        } finally {
            seen.delete(value);
        }
    }
    throw new TypeError('Unsupported non-plain object in toPythonLiteral');
}

function renderPythonFastApiAdapterSource({
    brickId,
    sourceHash,
    fieldMap,
    localToCanonicalFieldMap,
    bindingConfig,
    schemaInfo,
}) {
    const integerFields = Array.isArray(schemaInfo?.integerFields) ? schemaInfo.integerFields : [];
    const floatFields = Array.isArray(schemaInfo?.floatFields) ? schemaInfo.floatFields : [];
    const allowedKeys = Object.keys(schemaInfo?.itemProperties || {});
    const stripUnknown = schemaInfo?.additionalProperties === false && allowedKeys.length > 0;

    return `"""Generated Hexagonal Contract Adapter for sealed brick ${JSON.stringify(brickId)}.

Target stack: python-fastapi (Python 3.11+ pure stdlib).
Normalizes Pydantic v2 models, SQLAlchemy row mappings, or plain dicts to the sealed brick contract.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

BRICK_ID: str = ${JSON.stringify(brickId)}
SOURCE_HASH: str = ${JSON.stringify(sourceHash)}

FIELD_MAP: dict[str, str] = ${toPythonLiteral(fieldMap, 0)}
LOCAL_TO_CANONICAL_FIELD_MAP: dict[str, str] = ${toPythonLiteral(localToCanonicalFieldMap || {}, 0)}

BINDING_CONFIG: dict[str, Any] = ${toPythonLiteral(bindingConfig, 0)}

_FORBIDDEN_KEYS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})
INTEGER_HEADER_FIELDS: frozenset[str] = frozenset(${toPythonLiteral(integerFields, 0)})
FLOAT_HEADER_FIELDS: frozenset[str] = frozenset(${toPythonLiteral(floatFields, 0)})
_NUMERIC_HEADER_FIELDS: frozenset[str] = INTEGER_HEADER_FIELDS | FLOAT_HEADER_FIELDS
_ALLOWED_SCHEMA_KEYS: frozenset[str] = frozenset(${toPythonLiteral(allowedKeys, 0)})
_STRIP_UNKNOWN_KEYS: bool = ${stripUnknown ? 'True' : 'False'}


def _coerce_mapping(item: Any) -> Mapping[str, Any] | None:
    if hasattr(item, "model_dump") and callable(item.model_dump):
        dumped = item.model_dump()
        if isinstance(dumped, Mapping):
            return dumped
    if isinstance(item, Mapping):
        return item
    return None


def _coerce_header_numeric(raw_val: str, field_name: str) -> int | float:
    text = raw_val.strip()
    if not text:
        return 0
    if field_name in INTEGER_HEADER_FIELDS:
        try:
            return int(text, 10)
        except ValueError:
            try:
                parsed_int = float(text)
                return int(parsed_int) if math.isfinite(parsed_int) else 0
            except ValueError:
                return 0
    if field_name in FLOAT_HEADER_FIELDS:
        try:
            parsed_float = float(text)
            return parsed_float if math.isfinite(parsed_float) else 0
        except ValueError:
            return 0
    return 0


def _adapt_record(record: Any, row_index: int) -> Any:
    mapping = _coerce_mapping(record)
    if mapping is None:
        return record

    out: dict[str, Any] = {}
    mapped_sources = set(FIELD_MAP.values())
    skip_header = bool(BINDING_CONFIG.get("skipHeaderRow", False))

    for canonical_key, local_key in FIELD_MAP.items():
        if canonical_key in _FORBIDDEN_KEYS or local_key in _FORBIDDEN_KEYS:
            continue
        if local_key in mapping:
            val = mapping[local_key]
            if (
                row_index == 0
                and skip_header
                and canonical_key in _NUMERIC_HEADER_FIELDS
                and isinstance(val, str)
            ):
                val = _coerce_header_numeric(val, canonical_key)
            elif isinstance(val, float) and not math.isfinite(val):
                val = 0
            out[canonical_key] = val

    for key, val in mapping.items():
        if not isinstance(key, str):
            continue
        if key in _FORBIDDEN_KEYS or key in mapped_sources or key in out:
            continue
        if _STRIP_UNKNOWN_KEYS and key not in _ALLOWED_SCHEMA_KEYS:
            continue
        if (
            row_index == 0
            and skip_header
            and key in _NUMERIC_HEADER_FIELDS
            and isinstance(val, str)
        ):
            val = _coerce_header_numeric(val, key)
        elif isinstance(val, float) and not math.isfinite(val):
            val = 0
        out[key] = val

    return out


def adapt_input(raw_input: Any) -> Any:
    """Adapt a local record or sequence of records to the brick's canonical input contract."""
    if isinstance(raw_input, (list, tuple)):
        return [_adapt_record(row, idx) for idx, row in enumerate(raw_input)]
    return _adapt_record(raw_input, -1)


def build_mcp_or_http_payload(
    raw_input: Any,
    extra_binding: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a canonical JSON envelope ready for hexagonal MCP or HTTP brick invocation."""
    merged_binding: dict[str, Any] = dict(BINDING_CONFIG)
    if extra_binding is not None:
        for key, val in extra_binding.items():
            if isinstance(key, str) and key not in _FORBIDDEN_KEYS:
                merged_binding[key] = val
    return {
        "brickId": BRICK_ID,
        "sourceHash": SOURCE_HASH,
        "input": adapt_input(raw_input),
        "binding": merged_binding,
    }
`;
}

function validateJsonSerializableBinding(
    value,
    depth = 0,
    seen = new WeakSet(),
    pathStr = 'bindingOverrides'
) {
    if (value === null || value === undefined) {
        return { ok: true };
    }
    const valType = typeof value;
    if (valType === 'boolean' || valType === 'string') {
        return { ok: true };
    }
    if (valType === 'number') {
        if (!Number.isFinite(value)) {
            return {
                ok: false,
                path: pathStr,
                reason: `Non-finite number (${String(value)}) is not JSON-serializable at ${pathStr}`,
            };
        }
        return { ok: true };
    }
    if (valType === 'bigint' || valType === 'function' || valType === 'symbol') {
        return {
            ok: false,
            path: pathStr,
            reason: `Non-JSON ${valType} value rejected at ${pathStr}`,
        };
    }
    if (valType === 'object') {
        if (seen.has(value)) {
            return {
                ok: false,
                path: pathStr,
                reason: `Circular reference rejected at ${pathStr}`,
            };
        }
        if (depth > 24) {
            return {
                ok: false,
                path: pathStr,
                reason: `Maximum nesting depth (24) exceeded at ${pathStr}`,
            };
        }
        if (!Array.isArray(value) && !isPlainObject(value)) {
            return {
                ok: false,
                path: pathStr,
                reason: `Non-plain object instance rejected at ${pathStr}`,
            };
        }
        if (Object.getOwnPropertySymbols(value).length > 0) {
            return {
                ok: false,
                path: pathStr,
                reason: `Symbol-keyed properties rejected at ${pathStr}`,
            };
        }
        seen.add(value);
        try {
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i += 1) {
                    if (value[i] === undefined) {
                        return {
                            ok: false,
                            path: `${pathStr}[${i}]`,
                            reason: `Undefined array element rejected at ${pathStr}[${i}]`,
                        };
                    }
                    const nested = validateJsonSerializableBinding(
                        value[i],
                        depth + 1,
                        seen,
                        `${pathStr}[${i}]`
                    );
                    if (!nested.ok) return nested;
                }
                return { ok: true };
            }
            const ownNames = Object.getOwnPropertyNames(value);
            for (let i = 0; i < ownNames.length; i += 1) {
                const key = ownNames[i];
                if (FORBIDDEN_KEYS.has(key)) {
                    return {
                        ok: false,
                        forbiddenKey: key,
                        path: `${pathStr}.${key}`,
                        reason: `Forbidden prototype key "${key}" rejected at ${pathStr}.${key}`,
                    };
                }
                if (value[key] === undefined) continue;
                const nested = validateJsonSerializableBinding(
                    value[key],
                    depth + 1,
                    seen,
                    `${pathStr}.${key}`
                );
                if (!nested.ok) return nested;
            }
            return { ok: true };
        } finally {
            seen.delete(value);
        }
    }
    return {
        ok: false,
        path: pathStr,
        reason: `Unsupported value rejected at ${pathStr}`,
    };
}

function sanitizeBindingObject(rawObj) {
    const out = {};
    if (!isPlainObject(rawObj)) return out;
    for (const key of Object.keys(rawObj)) {
        if (FORBIDDEN_KEYS.has(key) || rawObj[key] === undefined) continue;
        defineSafeProp(out, key, rawObj[key]);
    }
    return out;
}

function buildRepairCascadeChain(
    moeProfileId,
    boundedRepairMax,
    customTiers = DEFAULT_FLEET_CASCADE_TIERS
) {
    const activeTiers =
        Array.isArray(customTiers) && customTiers.length > 0
            ? customTiers
            : DEFAULT_FLEET_CASCADE_TIERS;
    const profile =
        (moeProfileId && Object.hasOwn(ONTOLOGY_MOE_PROFILES, moeProfileId)
            ? ONTOLOGY_MOE_PROFILES[moeProfileId]
            : null) || ONTOLOGY_MOE_PROFILES['cross-stack-schema-adapter'];

    const isCustomTiers = activeTiers !== DEFAULT_FLEET_CASCADE_TIERS;
    const complexityScore = resolveProfileComplexityScore(profile);

    const sel = selectCascadeTier({
        complexityScore,
        requiresTools: true,
        allowBurst: false,
        allowFrontier:
            profile.recommendedCascadeTier === 'L3_FRONTIER_ARGON' ||
            (!isCustomTiers && profile.fallbackChain.includes('L3_FRONTIER_ARGON')),
        tiers: activeTiers,
    });

    const baseTiers =
        sel.ok && sel.data.candidateChain.length > 0
            ? sel.data.candidateChain
            : activeTiers.filter((t) => !t.isBurst && !t.isFrontier);

    const schedule = [];
    for (let idx = 0; idx < boundedRepairMax; idx += 1) {
        const tierDesc = baseTiers[Math.min(idx, baseTiers.length - 1)];
        schedule.push(
            Object.freeze({
                ...tierDesc,
                id: `${tierDesc.id}#attempt_${idx + 1}`,
                canonicalTierId: tierDesc.id,
            })
        );
    }
    return schedule;
}

function stripHeaderRowForTimeSeriesCheck(sample, skipHeaderRow) {
    if (!skipHeaderRow) return sample;
    if (Array.isArray(sample)) {
        return sample.slice(1);
    }
    if (isPlainObject(sample) && Array.isArray(sample.rows)) {
        return { ...sample, rows: sample.rows.slice(1) };
    }
    return sample;
}

/**
 * Synthesize a zero-upload cross-stack Hexagonal `binding` adapter (`binding.js`, `binding.ts`, or
 * `binding_adapter.py`), infer `$0` field-alias mappings and header-row settings from `localSample`,
 * and verify locally inside `tryBrickLocally` across all 5 stacks (including `python-fastapi`)
 * with `@krusch/toolkit/cascade` (`executeWithCascadeFallback`) MoE `repairFn` escalation (`INV-LEGO-36`, `BUG-01`, `BUG-02`).
 *
 * @param {object} [options={}]
 * @returns {Promise<ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>>}
 */
export async function synthesizeBrickBinding(options = {}) {
    const tool = 'brick-exchange.ontology.bind';
    if (!isPlainObject(options)) {
        return errorEnvelope('INVALID_BINDING_OPTIONS', 'Options must be a plain object', null, tool);
    }

    if (options.bindingOverrides !== undefined) {
        if (!isPlainObject(options.bindingOverrides)) {
            return errorEnvelope(
                'INVALID_BINDING_OVERRIDES',
                'bindingOverrides must be a plain JSON-serializable object',
                null,
                tool
            );
        }
        const bindingValid = validateJsonSerializableBinding(
            options.bindingOverrides,
            0,
            new WeakSet(),
            'bindingOverrides'
        );
        if (!bindingValid.ok) {
            if (bindingValid.forbiddenKey) {
                return errorEnvelope(
                    'ONTOLOGY_FORBIDDEN_KEY',
                    bindingValid.reason,
                    { key: bindingValid.forbiddenKey },
                    tool
                );
            }
            return errorEnvelope(
                'INVALID_BINDING_OVERRIDES',
                bindingValid.reason,
                { path: bindingValid.path },
                tool
            );
        }
    }

    const forbiddenOpt = hasForbiddenKeyRecursive(options, 24);
    if (forbiddenOpt) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenOpt}" rejected`,
            { key: forbiddenOpt },
            tool
        );
    }

    const {
        bundle,
        targetStack = 'node-esm',
        localSample = undefined,
        fieldMap = {},
        bindingOverrides = {},
        repairFn = null,
        maxRepairAttempts = 2,
        tiers = DEFAULT_FLEET_CASCADE_TIERS,
        timeoutMs,
        maxMemoryMb,
    } = options;

    if (!isPlainObject(fieldMap) || !isPlainObject(bindingOverrides)) {
        return errorEnvelope(
            'INVALID_BINDING_OPTIONS',
            'fieldMap and bindingOverrides must be plain objects',
            null,
            tool
        );
    }

    const sealCheck = verifyBrickBundle(bundle);
    if (!sealCheck || !sealCheck.ok) {
        return errorEnvelope(
            sealCheck?.error?.code || 'INVALID_BRICK_BUNDLE',
            sealCheck?.error?.message || 'Sealed brick bundle verification failed',
            sealCheck?.error?.details ?? null,
            tool
        );
    }

    const compatRes = checkOntologyCompatibility({
        bundle,
        targetStack,
    });
    if (!compatRes.ok) {
        return errorEnvelope(
            compatRes.error.code,
            compatRes.error.message,
            compatRes.error.details ?? null,
            tool
        );
    }

    const { bridgeMode, ontology } = compatRes.data;
    const stackDesc = ONTOLOGY_STACKS[targetStack];
    const adapterFileName = stackDesc.adapterFileName;

    const schemaInfo = extractTargetSchemaInfo(bundle.blueprint?.inputSchema);

    let resolvedFieldMap = inferDeterministicFieldMap({
        explicitFieldMap: fieldMap,
        localSample,
        schemaProperties: schemaInfo.itemProperties,
        consumesPorts: ontology.consumesPorts,
    });

    const rawBindingSchema = bundle.blueprint?.bindingSchema;
    let compiledBindingSchema = null;
    if (rawBindingSchema !== undefined && rawBindingSchema !== null) {
        if (
            typeof rawBindingSchema.toJsonSchema === 'function' ||
            typeof rawBindingSchema.safeParse === 'function'
        ) {
            try {
                compiledBindingSchema = toJsonSchema(rawBindingSchema);
            } catch {
                compiledBindingSchema = null;
            }
        } else if (isPlainObject(rawBindingSchema)) {
            compiledBindingSchema = rawBindingSchema;
        }
    }

    const bindingProps = isPlainObject(compiledBindingSchema?.properties)
        ? compiledBindingSchema.properties
        : null;
    const bindingForbidsAdditional =
        compiledBindingSchema?.additionalProperties === false && bindingProps !== null;

    const schemaDefaults = {};
    if (bindingProps !== null) {
        for (const [k, propSpec] of Object.entries(bindingProps)) {
            if (!FORBIDDEN_KEYS.has(k) && isPlainObject(propSpec) && propSpec.default !== undefined) {
                defineSafeProp(schemaDefaults, k, propSpec.default);
            }
        }
    }

    const inferredSkipHeader = detectHeaderUnitRow(localSample);
    const canInjectSkipHeader =
        inferredSkipHeader &&
        (!bindingForbidsAdditional || Object.hasOwn(bindingProps, 'skipHeaderRow'));

    let resolvedBinding = sanitizeBindingObject({
        ...schemaDefaults,
        ...(canInjectSkipHeader ? { skipHeaderRow: true } : {}),
        ...bindingOverrides,
    });

    const observedKeysSet = new Set();
    for (const obj of collectSampleObjects(localSample)) {
        for (const k of Object.keys(obj)) {
            if (!FORBIDDEN_KEYS.has(k)) observedKeysSet.add(k);
        }
    }
    const schemaFieldsSet = new Set(
        Object.keys(schemaInfo.itemProperties).filter((k) => !FORBIDDEN_KEYS.has(k))
    );
    const consumedPortCanonicalSet = new Set();
    for (const portRef of ontology.consumesPorts) {
        const parsed = parsePortReference(portRef);
        if (parsed && parsed.shared && Object.hasOwn(ONTOLOGY_DATA_PORTS, parsed.bareName)) {
            for (const f of Object.keys(ONTOLOGY_DATA_PORTS[parsed.bareName].fieldAliases)) {
                consumedPortCanonicalSet.add(f);
            }
        }
    }

    let cascadeTierUsed = 'TIER_0_DETERMINISTIC';
    let localVerification = null;

    if (localSample !== undefined) {
        const boundedRepairMax =
            Number.isInteger(maxRepairAttempts) && maxRepairAttempts >= 0
                ? Math.min(maxRepairAttempts, 5)
                : 2;

        let adaptedSample = applyFieldMapToSample(localSample, resolvedFieldMap, {
            schemaProperties: schemaInfo.itemProperties,
            additionalProperties: schemaInfo.additionalProperties,
            skipHeaderRow: Boolean(resolvedBinding.skipHeaderRow),
        });

        // Pre-check timeSeriesContract when no repairFn is supplied so NaN/Inf and non-monotonic
        // timestamps surface deterministic TIMESERIES_INVARIANT_VIOLATION envelopes (`BUG-02`).
        if (ontology.timeSeriesContract && typeof repairFn !== 'function') {
            const tsSample = stripHeaderRowForTimeSeriesCheck(
                adaptedSample,
                Boolean(resolvedBinding.skipHeaderRow)
            );
            const tsCompatCheck = checkOntologyCompatibility({
                bundle,
                targetStack,
                sampleData: tsSample,
            });
            if (!tsCompatCheck.ok) {
                return errorEnvelope(
                    tsCompatCheck.error.code,
                    tsCompatCheck.error.message,
                    tsCompatCheck.error.details ?? null,
                    tool
                );
            }
        }

        let tryRes = await tryBrickLocally({
            bundle,
            binding: resolvedBinding,
            sampleInput: adaptedSample,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {}),
        });

        let repairAttemptsUsed = 0;
        let cascadeAttempts = [];

        if (!tryRes.ok && typeof repairFn === 'function' && boundedRepairMax >= 1) {
            const repairChain = buildRepairCascadeChain(
                ontology.moeProfile,
                boundedRepairMax,
                tiers
            );
            let forbiddenRepairKey = null;

            const cascadeExec = await executeWithCascadeFallback(
                repairChain,
                async (tier, { signal, attemptIndex }) => {
                    const attempt = attemptIndex + 1;
                    repairAttemptsUsed = attempt;

                    const patch = await repairFn({
                        attempt,
                        tier,
                        tierId: tier.canonicalTierId || tier.id,
                        model: tier.defaultModel || tier.model || '',
                        signal,
                        error: tryRes.error,
                        currentFieldMap: { ...resolvedFieldMap },
                        currentBinding: { ...resolvedBinding },
                        localSample,
                    });

                    if (!isPlainObject(patch)) {
                        throw new Error('repairFn did not return a plain repair patch object');
                    }

                    const badKey = hasForbiddenKeyRecursive(patch, 24);
                    if (badKey) {
                        forbiddenRepairKey = badKey;
                        throw new Error(`Forbidden prototype key "${badKey}"`);
                    }

                    if (isPlainObject(patch.fieldMap)) {
                        const normalizedPatchMap = normalizeExplicitFieldMapToCanonical({
                            explicitFieldMap: patch.fieldMap,
                            observedKeysSet,
                            schemaFieldsSet,
                            consumedPortCanonicalSet,
                        });
                        const baseMap = patch.replaceFieldMap === true ? {} : resolvedFieldMap;
                        const mergedMap = {};
                        for (const [k, v] of Object.entries({
                            ...baseMap,
                            ...normalizedPatchMap,
                        })) {
                            if (
                                !FORBIDDEN_KEYS.has(k) &&
                                typeof v === 'string' &&
                                v.trim() &&
                                !FORBIDDEN_KEYS.has(v.trim())
                            ) {
                                defineSafeProp(mergedMap, k, v.trim());
                            }
                        }
                        resolvedFieldMap = mergedMap;
                    }

                    if (isPlainObject(patch.binding)) {
                        const candidateMerged =
                            patch.replaceBinding === true
                                ? patch.binding
                                : { ...resolvedBinding, ...patch.binding };
                        const patchCheck = validateJsonSerializableBinding(
                            candidateMerged,
                            0,
                            new WeakSet(),
                            'patch.binding'
                        );
                        if (!patchCheck.ok) {
                            throw new Error(patchCheck.reason);
                        }
                        resolvedBinding = sanitizeBindingObject(candidateMerged);
                    }

                    adaptedSample = applyFieldMapToSample(localSample, resolvedFieldMap, {
                        schemaProperties: schemaInfo.itemProperties,
                        additionalProperties: schemaInfo.additionalProperties,
                        skipHeaderRow: Boolean(resolvedBinding.skipHeaderRow),
                    });

                    tryRes = await tryBrickLocally({
                        bundle,
                        binding: resolvedBinding,
                        sampleInput: adaptedSample,
                        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                        ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {}),
                    });

                    if (!tryRes.ok) {
                        throw new Error(
                            tryRes.error?.message ||
                                `Verification failed on ${tier.canonicalTierId}`
                        );
                    }

                    cascadeTierUsed =
                        typeof patch.cascadeTier === 'string' && patch.cascadeTier.trim()
                            ? patch.cascadeTier.trim()
                            : tier.canonicalTierId || tier.id;

                    return {
                        tierId: cascadeTierUsed,
                        model: tier.defaultModel || tier.model || '',
                        tryRes,
                    };
                },
                {
                    perAttemptTimeoutMs: 15_000,
                    tool: 'brick-exchange.ontology.repair-cascade',
                }
            );

            if (forbiddenRepairKey) {
                return errorEnvelope(
                    'ONTOLOGY_FORBIDDEN_KEY',
                    `Forbidden key "${forbiddenRepairKey}" returned by repairFn`,
                    { key: forbiddenRepairKey },
                    tool
                );
            }

            cascadeAttempts = Array.isArray(cascadeExec.data?.attempts)
                ? cascadeExec.data.attempts
                : Array.isArray(cascadeExec.error?.details?.attempts)
                  ? cascadeExec.error.details.attempts
                  : [];
        }

        if (!tryRes.ok) {
            if (tryRes.error?.code === 'BINDING_SCHEMA_INVALID') {
                return errorEnvelope(
                    'BINDING_SCHEMA_INVALID',
                    tryRes.error.message || 'Synthesized binding failed blueprint.bindingSchema validation',
                    {
                        brickId: bundle.brickId,
                        targetStack,
                        resolvedFieldMap,
                        binding: resolvedBinding,
                        repairAttemptsUsed,
                        cascadeAttempts,
                        ...(isPlainObject(tryRes.error.details) ? tryRes.error.details : {}),
                    },
                    tool
                );
            }

            return errorEnvelope(
                'BINDING_VERIFICATION_FAILED',
                `Failed to verify synthesized binding against local sample: ${tryRes.error?.message || 'sandbox verification failed'}`,
                {
                    brickId: bundle.brickId,
                    targetStack,
                    resolvedFieldMap,
                    binding: resolvedBinding,
                    repairAttemptsUsed,
                    cascadeAttempts,
                    lastError: tryRes.error ?? null,
                },
                tool
            );
        }

        if (ontology.timeSeriesContract) {
            const tsSampleAfterVerify = stripHeaderRowForTimeSeriesCheck(
                adaptedSample,
                Boolean(resolvedBinding.skipHeaderRow)
            );
            const tsPostCompat = checkOntologyCompatibility({
                bundle,
                targetStack,
                sampleData: tsSampleAfterVerify,
            });
            if (!tsPostCompat.ok) {
                return errorEnvelope(
                    tsPostCompat.error.code,
                    tsPostCompat.error.message,
                    tsPostCompat.error.details ?? null,
                    tool
                );
            }
        }

        localVerification = {
            verified: true,
            attempts: repairAttemptsUsed + 1,
            repairAttemptsUsed,
            cascadeAttempts,
            bindingHash: tryRes.data.bindingHash,
            output: tryRes.data.output,
            durationMs: tryRes.data.durationMs,
        };
    }

    if (rawBindingSchema !== undefined && rawBindingSchema !== null) {
        const bindSchemaRes = validateSchema(rawBindingSchema, resolvedBinding, {
            stripUnknown: false,
            tool,
        });
        if (!bindSchemaRes.ok) {
            return errorEnvelope(
                'BINDING_SCHEMA_INVALID',
                `Synthesized binding failed blueprint.bindingSchema validation: ${bindSchemaRes.error.message}`,
                bindSchemaRes.error.details ?? null,
                tool
            );
        }
    }

    const localToCanonicalFieldMap = buildLocalToCanonicalFieldMap(resolvedFieldMap);

    const rawAdapterSource =
        targetStack === 'python-fastapi'
            ? renderPythonFastApiAdapterSource({
                  brickId: bundle.brickId,
                  sourceHash: bundle.lineage.sourceHash,
                  fieldMap: resolvedFieldMap,
                  localToCanonicalFieldMap,
                  bindingConfig: resolvedBinding,
                  schemaInfo,
              })
            : renderJsOrTsAdapterSource({
                  brickId: bundle.brickId,
                  sourceHash: bundle.lineage.sourceHash,
                  targetStack,
                  exportName: bundle.blueprint?.exportName || 'default',
                  brickLanguage: bundle.blueprint?.language || 'js',
                  fieldMap: resolvedFieldMap,
                  localToCanonicalFieldMap,
                  bindingConfig: resolvedBinding,
                  schemaInfo,
              });

    const adapterSource = scrubSensitiveText(rawAdapterSource, {
        redactEmails: true,
        redactPaths: true,
        redactPrivateNetwork: true,
    });
    const pythonAdapterSource =
        targetStack === 'python-fastapi'
            ? scrubSensitiveText(rawAdapterSource, {
                  redactEmails: true,
                  redactPaths: true,
                  redactPrivateNetwork: true,
              })
            : null;

    return okEnvelope(
        tool,
        `Synthesized ${adapterFileName} for "${bundle.brickId}" on stack "${targetStack}" (${cascadeTierUsed})`,
        {
            brickId: bundle.brickId,
            sourceHash: bundle.lineage.sourceHash,
            targetStack,
            bridgeMode,
            adapterFileName,
            adapterSource,
            pythonAdapterSource,
            resolvedFieldMap,
            localToCanonicalFieldMap,
            binding: resolvedBinding,
            localVerification,
            cascadeTierUsed,
        }
    );
}
