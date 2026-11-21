/**
 * @module @krusch/toolkit/brick-exchange/ontology-taxonomy
 * @description Zero-cycle leaf module defining the 4-Axis Brick Ontology Registries
 * (Stacks, Data Ports, Communication Channels, and 3-Chair MoE Specialist Profiles),
 * cross-stack `@krusch/toolkit` <-> `krusch_toolkit` catalog equivalence resolution,
 * port-namespace isolation helpers, and fail-closed ontology metadata normalization (`INV-LEGO-36`).
 *
 * Copyright (c) 2026 kruschdev
 *
 * Leaf-module invariant (`ARCH-01`): imports ONLY from `../http.js`, `../catalog.js`,
 * `../tool-graph.js`, and `./source-lexer.js` (zero imports from `./ontology.js`,
 * `./seal-and-policy.js`, `./store-and-matcher.js`, or `./repo-vendor.js`).
 */

import { okEnvelope, errorEnvelope } from '../http.js';
import { RUNTIME_BRICKS, PROJECT_ARCHETYPES } from '../catalog.js';
import { CANONICAL_SHARED_TYPES } from '../tool-graph.js';
import {
    FORBIDDEN_KEYS,
    isPlainObject,
    hasForbiddenKeyRecursive,
    deepFreezePlain,
    canonicalBrickJson,
    isWebStandardPureSource,
} from './source-lexer.js';

export { CANONICAL_SHARED_TYPES, isWebStandardPureSource };

const TOOL_GRAPH_SHARED_PORT_SET = new Set(CANONICAL_SHARED_TYPES);
const SAFE_PORT_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_SUPERSEDES_RE = /^(?:brick:)?(?:([a-z0-9][a-z0-9-_]{1,63})@)?([0-9a-f]{64})$/i;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})[T\s]/;

/**
 * Axis 1: Canonical Software Runtime Stacks (`INV-LEGO-36`).
 */
export const ONTOLOGY_STACKS = deepFreezePlain({
    'node-esm': {
        id: 'node-esm',
        name: 'Node.js 22+ ESM',
        runtimeFamily: 'js',
        catalogRuntime: 'node',
        requiresWebStandardPurity: false,
        supportsNodeBuiltins: true,
        adapterFileName: 'binding.js',
        projectArchetypes: ['node-api-sqlite', 'node-rag-pgvector', 'mcp-stdio-server'],
        summary: 'Native Node.js 22+ ECMAScript module runtime with capability-port support.',
    },
    'typescript-node': {
        id: 'typescript-node',
        name: 'TypeScript on Node.js 22+',
        runtimeFamily: 'js',
        catalogRuntime: 'node',
        requiresWebStandardPurity: false,
        supportsNodeBuiltins: true,
        adapterFileName: 'binding.ts',
        projectArchetypes: ['node-ts-service'],
        summary: 'Type-checked TypeScript runtime targeting Node.js 22+ native type stripping or tsc.',
    },
    'python-fastapi': {
        id: 'python-fastapi',
        name: 'Python 3.11+ FastAPI',
        runtimeFamily: 'python',
        catalogRuntime: 'python',
        requiresWebStandardPurity: false,
        supportsNodeBuiltins: false,
        adapterFileName: 'binding_adapter.py',
        projectArchetypes: ['python-fastapi-service'],
        summary: 'Python 3.11+ FastAPI/Pydantic service bridging bricks across hexagonal HTTP/MCP contracts.',
    },
    'react-vite': {
        id: 'react-vite',
        name: 'React + Vite Browser UI',
        runtimeFamily: 'js',
        catalogRuntime: 'react',
        requiresWebStandardPurity: true,
        supportsNodeBuiltins: false,
        adapterFileName: 'binding.js',
        projectArchetypes: ['fullstack-react-vite'],
        summary: 'Browser-pure React and Vite client runtime requiring zero Node host imports.',
    },
    'cloudflare-edge': {
        id: 'cloudflare-edge',
        name: 'Cloudflare Workers Edge',
        runtimeFamily: 'js',
        catalogRuntime: 'edge',
        requiresWebStandardPurity: true,
        supportsNodeBuiltins: false,
        adapterFileName: 'binding.js',
        projectArchetypes: ['cloudflare-worker'],
        summary: 'Web-Standards WinterCG isolate runtime requiring strict zero-node:* purity.',
    },
});

/**
 * Cross-stack runtime brick equivalence map linking Node (`@krusch/toolkit/*`),
 * Python (`krusch_toolkit.*`), React (`@krusch/toolkit/react`), and Edge (`@krusch/toolkit/edge`)
 * catalog bricks (`INV-LEGO-36`).
 */
export const CROSS_STACK_BRICK_EQUIVALENTS = deepFreezePlain({
    http: {
        id: 'http',
        capability: 'http-router-envelopes',
        node: 'http',
        python: 'fastapi_app',
        react: 'react',
        edge: 'edge',
        imports: {
            node: '@krusch/toolkit/http',
            python: 'krusch_toolkit.fastapi_app',
            react: '@krusch/toolkit/react',
            edge: '@krusch/toolkit/edge',
        },
        summary: 'INV-LEGO-01 envelopes, bounded JSON body parsing, /health + /doctor, and CORS across runtimes.',
    },
    streaming: {
        id: 'streaming',
        capability: 'sse-streaming',
        node: 'streaming',
        python: 'fastapi_app',
        react: 'react',
        edge: 'edge',
        imports: {
            node: '@krusch/toolkit/streaming',
            python: 'krusch_toolkit.fastapi_app',
            react: '@krusch/toolkit/react',
            edge: '@krusch/toolkit/edge',
        },
        summary: 'AbortController-managed Server-Sent Events (SSE) framing and heartbeat streams.',
    },
    mcp: {
        id: 'mcp',
        capability: 'mcp-tool-dispatch',
        node: 'mcp',
        python: 'python_mcp',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/mcp',
            python: 'krusch_toolkit.mcp',
        },
        summary: 'INV-STACK-03 4-boolean MCP tool annotations, argument validation, and envelope dispatch.',
    },
    pg: {
        id: 'pg',
        capability: 'postgres-pgvector',
        node: 'pg',
        python: 'python_pg',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/pg',
            python: 'krusch_toolkit.pg',
        },
        summary: 'PostgreSQL connection pooling, transactional SQL migrations, and 1024d pgvector cosine search.',
    },
    security: {
        id: 'security',
        capability: 'ssrf-outbound-guard',
        node: 'security',
        python: 'python_security',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/security',
            python: 'krusch_toolkit.security',
        },
        summary: 'DNS-rebinding-safe SSRF IP/URL validation, secret/IP redaction, and rate limiting.',
    },
    webhooks: {
        id: 'webhooks',
        capability: 'webhook-hmac-verification',
        node: 'webhooks',
        python: 'python_security',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/webhooks',
            python: 'krusch_toolkit.security',
        },
        summary: 'Constant-time HMAC-SHA256 webhook signature verification and replay-window enforcement.',
    },
    schema: {
        id: 'schema',
        capability: 'schema-validation',
        node: 'schema',
        python: 'python_schema',
        react: 'schema',
        edge: 'schema',
        imports: {
            node: '@krusch/toolkit/schema',
            python: 'krusch_toolkit.schema',
            react: '@krusch/toolkit/schema',
            edge: '@krusch/toolkit/schema',
        },
        summary: 'Prototype-safe JSON Schema, s.*, Zod, and Pydantic v2 payload validation.',
    },
    upload: {
        id: 'upload',
        capability: 'bounded-multipart-upload',
        node: 'upload',
        python: 'python_upload',
        react: null,
        edge: 'upload',
        imports: {
            node: '@krusch/toolkit/upload',
            python: 'krusch_toolkit.upload',
            edge: '@krusch/toolkit/upload',
        },
        summary: 'Pre-buffer byte-bounded multipart upload parsing, filename sanitization, and MIME magic sniffing.',
    },
    yaml: {
        id: 'yaml',
        capability: 'safe-yaml-loader',
        node: 'yaml',
        python: 'python_yaml',
        react: 'yaml',
        edge: 'yaml',
        imports: {
            node: '@krusch/toolkit/yaml',
            python: 'krusch_toolkit.yaml_loader',
            react: '@krusch/toolkit/yaml',
            edge: '@krusch/toolkit/yaml',
        },
        summary: 'YAML 1.2 Core schema safe loader blocking custom tags, alias bombs, and Norway booleans.',
    },
    db: {
        id: 'db',
        capability: 'sqlite-wal-engine',
        node: 'db',
        python: 'python_db_async',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/db',
            python: 'krusch_toolkit.db_async',
        },
        summary: 'Crash-safe SQLite WAL and managed SQLAlchemy engine pools with busy_timeout and foreign_keys.',
    },
    sqlite: {
        id: 'sqlite',
        capability: 'sqlite-fts5-rrf',
        node: 'sqlite',
        python: 'python_db_async',
        react: null,
        edge: null,
        imports: {
            node: '@krusch/toolkit/sqlite',
            python: 'krusch_toolkit.db_async',
        },
        summary: 'Zero-addon Node 22 node:sqlite WAL + FTS5 + RRF paired with Python async SQLite WAL engines.',
    },
    http_client: {
        id: 'http_client',
        capability: 'resilient-outbound-http',
        node: 'security',
        python: 'python_http_client',
        react: 'react',
        edge: null,
        imports: {
            node: '@krusch/toolkit/security',
            python: 'krusch_toolkit.http_client',
            react: '@krusch/toolkit/react',
        },
        summary: 'SSRF-guarded safeFetch / async_request_json with circuit breakers and AbortController timeouts.',
    },
    ui_shell: {
        id: 'ui_shell',
        capability: 'sovereign-ui-shell',
        node: null,
        python: 'python_streamlit_ui',
        react: 'react',
        edge: null,
        imports: {
            python: 'krusch_toolkit.streamlit_ui',
            react: '@krusch/toolkit/react',
        },
        summary: 'Air-gapped Streamlit sovereign RAG shell paired with React AppShell and StreamingChatPanel.',
    },
});

const CATALOG_BRICK_BY_ID = new Map(RUNTIME_BRICKS.map((b) => [b.id, b]));
const CATALOG_BRICK_BY_IMPORT = new Map(RUNTIME_BRICKS.map((b) => [b.importPath, b]));

function summarizeArchetype(arch) {
    return {
        id: arch.id,
        title: arch.title,
        runtime: arch.runtime,
        description: arch.description,
        bricks: Array.isArray(arch.bricks) ? [...arch.bricks] : [],
    };
}

/**
 * Resolve cross-stack `@krusch/toolkit` (JS/TS/React/Edge) and `krusch_toolkit` (Python)
 * catalog brick and blueprint equivalents (`INV-LEGO-36`).
 *
 * @param {string | null} [brickIdOrRuntime=null] - Brick ID, import path, catalog runtime (`node`|`python`|`react`|`edge`), ontology stack slug, or `null`/`'*'`
 * @returns {ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>}
 */
export function resolveCrossStackCatalogEquivalents(brickIdOrRuntime = null) {
    const tool = 'brick-exchange.ontology.catalog';

    if (
        brickIdOrRuntime !== null &&
        brickIdOrRuntime !== undefined &&
        typeof brickIdOrRuntime !== 'string'
    ) {
        return errorEnvelope(
            'INVALID_CATALOG_QUERY',
            'brickIdOrRuntime must be a string or null',
            null,
            tool
        );
    }

    const query = typeof brickIdOrRuntime === 'string' ? brickIdOrRuntime.trim() : '';
    if (FORBIDDEN_KEYS.has(query)) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${query}" rejected`,
            { key: query },
            tool
        );
    }

    const allArchetypes = Object.values(PROJECT_ARCHETYPES).map(summarizeArchetype);

    if (!query || query === '*') {
        const runtimeCounts = { node: 0, python: 0, react: 0, edge: 0 };
        for (const brick of RUNTIME_BRICKS) {
            if (Object.hasOwn(runtimeCounts, brick.runtime)) {
                runtimeCounts[brick.runtime] += 1;
            }
        }
        return okEnvelope(
            tool,
            `Resolved cross-stack catalog coverage across ${RUNTIME_BRICKS.length} runtime bricks and ${allArchetypes.length} blueprints`,
            {
                totalRuntimeBricks: RUNTIME_BRICKS.length,
                runtimeCounts,
                equivalents: CROSS_STACK_BRICK_EQUIVALENTS,
                archetypes: allArchetypes,
            }
        );
    }

    const matchedStack = Object.hasOwn(ONTOLOGY_STACKS, query) ? ONTOLOGY_STACKS[query] : null;
    const runtimeKey = matchedStack
        ? matchedStack.catalogRuntime
        : ['node', 'python', 'react', 'edge'].includes(query)
          ? query
          : null;

    if (runtimeKey) {
        const runtimeBricks = RUNTIME_BRICKS.filter((b) => b.runtime === runtimeKey);
        const archetypes = matchedStack
            ? matchedStack.projectArchetypes
                  .map((id) =>
                      Object.hasOwn(PROJECT_ARCHETYPES, id)
                          ? summarizeArchetype(PROJECT_ARCHETYPES[id])
                          : null
                  )
                  .filter(Boolean)
            : allArchetypes.filter((a) => a.runtime === runtimeKey);
        const equivalents = Object.values(CROSS_STACK_BRICK_EQUIVALENTS).filter(
            (eq) => eq[runtimeKey] !== null && eq[runtimeKey] !== undefined
        );

        return okEnvelope(
            tool,
            `Resolved ${runtimeBricks.length} catalog brick(s) and ${archetypes.length} blueprint(s) for "${query}"`,
            {
                query,
                runtime: runtimeKey,
                stack: matchedStack,
                bricks: runtimeBricks,
                archetypes,
                equivalents,
            }
        );
    }

    const catalogBrick =
        CATALOG_BRICK_BY_ID.get(query) || CATALOG_BRICK_BY_IMPORT.get(query) || null;
    const resolvedId = catalogBrick ? catalogBrick.id : query;

    let equivalenceEntry = Object.hasOwn(CROSS_STACK_BRICK_EQUIVALENTS, resolvedId)
        ? CROSS_STACK_BRICK_EQUIVALENTS[resolvedId]
        : null;

    if (!equivalenceEntry) {
        equivalenceEntry =
            Object.values(CROSS_STACK_BRICK_EQUIVALENTS).find(
                (eq) =>
                    eq.node === resolvedId ||
                    eq.python === resolvedId ||
                    eq.react === resolvedId ||
                    eq.edge === resolvedId ||
                    Object.values(eq.imports).includes(query)
            ) || null;
    }

    if (!catalogBrick && !equivalenceEntry) {
        return errorEnvelope(
            'UNKNOWN_CATALOG_TARGET',
            `Unknown runtime, ontology stack, or catalog brick "${query}"`,
            { query },
            tool
        );
    }

    const hydratedByRuntime = {
        node: equivalenceEntry?.node ? CATALOG_BRICK_BY_ID.get(equivalenceEntry.node) || null : null,
        python: equivalenceEntry?.python ? CATALOG_BRICK_BY_ID.get(equivalenceEntry.python) || null : null,
        react: equivalenceEntry?.react ? CATALOG_BRICK_BY_ID.get(equivalenceEntry.react) || null : null,
        edge: equivalenceEntry?.edge ? CATALOG_BRICK_BY_ID.get(equivalenceEntry.edge) || null : null,
    };

    if (catalogBrick && !hydratedByRuntime[catalogBrick.runtime]) {
        hydratedByRuntime[catalogBrick.runtime] = catalogBrick;
    }

    const matchingArchetypes = allArchetypes.filter((arch) =>
        arch.bricks.some(
            (bId) =>
                bId === resolvedId ||
                bId === equivalenceEntry?.node ||
                bId === equivalenceEntry?.python ||
                bId === equivalenceEntry?.react ||
                bId === equivalenceEntry?.edge
        )
    );

    return okEnvelope(
        tool,
        `Resolved cross-stack equivalents for "${resolvedId}"`,
        {
            query,
            brickId: resolvedId,
            brick: catalogBrick,
            equivalence: equivalenceEntry,
            byRuntime: hydratedByRuntime,
            archetypes: matchingArchetypes,
        }
    );
}

/**
 * Axis 2: Canonical Schema-Typed Data Ports and Field-Alias Synonym Rings (`INV-LEGO-36`, `BUG-01`).
 */
export const ONTOLOGY_DATA_PORTS = deepFreezePlain({
    timeseries_window: {
        id: 'timeseries_window',
        shared: true,
        category: 'telemetry',
        requiredFields: ['ts', 'val'],
        fieldAliases: {
            ts: ['ts', 'timestamp', 'ts_ms', 'unix_ts', 'recorded_at', 'time', 'time_ms', 'event_ts'],
            val: ['val', 'value', 'reading', 'measurement', 'metric_value', 'sample_value'],
        },
        summary: 'Ordered numeric or nullable sensor/metric readings keyed by epoch timestamp and value.',
    },
    ledger_event: {
        id: 'ledger_event',
        shared: true,
        category: 'finance',
        requiredFields: ['gross', 'currency'],
        fieldAliases: {
            gross: [
                'gross',
                'gross_cents',
                'amount',
                'amount_cents',
                'amount_minor',
                'total_cents',
                'subtotal_cents',
            ],
            currency: ['currency', 'currency_code', 'iso_currency'],
            orgId: [
                'orgId',
                'org_id',
                'tenantId',
                'tenant_id',
                'company_id',
                'workspace_id',
                'account_id',
            ],
        },
        summary: 'Minor-unit integer financial ledger event carrying gross amount, ISO currency, and optional tenant scope.',
    },
    webhook_envelope: {
        id: 'webhook_envelope',
        shared: true,
        category: 'channel',
        requiredFields: ['eventId', 'signature', 'rawBody'],
        fieldAliases: {
            eventId: ['eventId', 'event_id', 'delivery_id', 'webhook_id', 'id'],
            signature: ['signature', 'sig', 'x_signature', 'hmac_signature'],
            rawBody: ['rawBody', 'raw_body', 'body', 'payload_raw'],
            timestamp: [
                'timestamp',
                'ts',
                'ts_ms',
                'recorded_at',
                'unix_ts',
                'created_at_ms',
                'sent_at',
            ],
        },
        summary: 'Signed inbound webhook delivery envelope with raw unparsed payload and replay timestamp.',
    },
    audit_record: {
        id: 'audit_record',
        shared: true,
        category: 'compliance',
        requiredFields: ['actor', 'action', 'resource'],
        fieldAliases: {
            actor: ['actor', 'actor_id', 'user_id', 'subject_id', 'principal'],
            action: ['action', 'event_action', 'event_type', 'operation', 'verb'],
            resource: ['resource', 'resource_id', 'target_id', 'target'],
            tenantId: ['tenantId', 'tenant_id', 'orgId', 'org_id', 'company_id', 'workspace_id'],
        },
        summary: 'Immutable compliance audit event attributing an action by an actor against a resource.',
    },
    identity_claims: {
        id: 'identity_claims',
        shared: true,
        category: 'auth',
        requiredFields: ['subjectId', 'tenantId'],
        fieldAliases: {
            subjectId: ['subjectId', 'subject_id', 'sub', 'user_id', 'principal_id', 'member_id'],
            tenantId: ['tenantId', 'tenant_id', 'orgId', 'org_id', 'workspace_id', 'company_id'],
            roles: ['roles', 'role_list', 'granted_roles', 'scopes'],
        },
        summary: 'Verified principal identity claims scoped to a subject, tenant, and RBAC role set.',
    },
    document_page: {
        id: 'document_page',
        shared: true,
        category: 'knowledge',
        requiredFields: ['docId', 'pageNumber', 'text'],
        fieldAliases: {
            docId: ['docId', 'doc_id', 'file_path', 'source_id'],
            pageNumber: ['pageNumber', 'page_number', 'page_idx', 'page'],
            text: ['text', 'content', 'page_text', 'body_markdown', 'body'],
        },
        summary: 'Bounded document page slice carrying document identifier, page number, and extracted text.',
    },
});

/**
 * Axis 3: Canonical Communication and Ingestion Channels (`INV-LEGO-36`).
 */
export const ONTOLOGY_CHANNELS = deepFreezePlain({
    'webhook:github': {
        id: 'webhook:github',
        transport: 'https-webhook',
        inboundPorts: ['webhook_envelope', 'repo_path', 'commit_sha'],
        outboundPorts: ['audit_record', 'repo_path', 'commit_sha'],
        requiredSecurityBricks: ['@krusch/toolkit/webhooks'],
        verifierImport: '@krusch/toolkit/webhooks',
        verifierExport: 'verifyGithubSignature',
        mcpServer: null,
        mcpVerbs: [],
        requiresHmacVerification: true,
        requiresReplayWindow: true,
        requiresPiiScrub: true,
        scopedIdNamespace: 'github',
        summary: 'GitHub HMAC-SHA256 webhook ingestion channel verified via verifyGithubSignature.',
    },
    'webhook:slack': {
        id: 'webhook:slack',
        transport: 'https-webhook',
        inboundPorts: ['webhook_envelope', 'channel_name'],
        outboundPorts: ['audit_record', 'channel_name'],
        requiredSecurityBricks: ['@krusch/toolkit/webhooks'],
        verifierImport: '@krusch/toolkit/webhooks',
        verifierExport: 'verifySlackSignature',
        mcpServer: null,
        mcpVerbs: [],
        requiresHmacVerification: true,
        requiresReplayWindow: true,
        requiresPiiScrub: true,
        scopedIdNamespace: 'slack',
        summary: 'Slack v0 signing-secret webhook ingestion channel verified via verifySlackSignature.',
    },
    'webhook:stripe': {
        id: 'webhook:stripe',
        transport: 'https-webhook',
        inboundPorts: ['webhook_envelope'],
        outboundPorts: ['ledger_event', 'audit_record'],
        requiredSecurityBricks: ['@krusch/toolkit/webhooks'],
        verifierImport: '@krusch/toolkit/webhooks',
        verifierExport: 'verifyStripeSignature',
        mcpServer: null,
        mcpVerbs: [],
        requiresHmacVerification: true,
        requiresReplayWindow: true,
        requiresPiiScrub: true,
        scopedIdNamespace: 'stripe',
        summary: 'Stripe v1 HMAC-signed financial webhook channel verified via verifyStripeSignature.',
    },
    'workspace:gmail': {
        id: 'workspace:gmail',
        transport: 'workspace-api',
        inboundPorts: ['identity_claims', 'email_address'],
        outboundPorts: ['document_page', 'audit_record', 'email_address'],
        requiredSecurityBricks: ['@krusch/toolkit/security'],
        verifierImport: '@krusch/toolkit/security',
        verifierExport: 'scrubSensitiveData',
        mcpServer: 'g-krusch',
        mcpVerbs: ['search_gmail_messages', 'compose_gmail_message'],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: true,
        scopedIdNamespace: 'gmail',
        summary: 'Workspace Gmail channel (g-krusch) with mandatory PII/token scrubbing.',
    },
    'workspace:drive': {
        id: 'workspace:drive',
        transport: 'workspace-api',
        inboundPorts: ['identity_claims', 'file_path'],
        outboundPorts: ['document_page', 'file_path'],
        requiredSecurityBricks: ['@krusch/toolkit/security'],
        verifierImport: '@krusch/toolkit/security',
        verifierExport: 'scrubSensitiveData',
        mcpServer: 'g-krusch',
        mcpVerbs: [
            'search_drive_rag',
            'read_drive_file',
            'write_drive_file',
            'list_drive_workspace',
            'sync_drive_rag',
        ],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: true,
        scopedIdNamespace: 'drive',
        summary: 'Workspace Drive RAG and document storage channel (g-krusch) producing bounded document pages.',
    },
    'workspace:calendar': {
        id: 'workspace:calendar',
        transport: 'workspace-api',
        inboundPorts: ['identity_claims', 'email_address'],
        outboundPorts: ['timeseries_window', 'audit_record'],
        requiredSecurityBricks: ['@krusch/toolkit/security'],
        verifierImport: '@krusch/toolkit/security',
        verifierExport: 'scrubSensitiveData',
        mcpServer: 'g-krusch',
        mcpVerbs: ['list_calendar_events', 'create_calendar_event'],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: true,
        scopedIdNamespace: 'calendar',
        summary: 'Workspace Calendar scheduling channel (g-krusch) with tenant-scoped event claims.',
    },
    'mcp:stdio': {
        id: 'mcp:stdio',
        transport: 'stdio-jsonrpc',
        inboundPorts: ['identity_claims'],
        outboundPorts: ['document_page', 'audit_record'],
        requiredSecurityBricks: ['@krusch/toolkit/mcp'],
        verifierImport: '@krusch/toolkit/mcp',
        verifierExport: 'validateToolArgs',
        mcpServer: 'krusch-stack',
        mcpVerbs: ['defineMcpTool', 'createMcpServer'],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: true,
        scopedIdNamespace: 'mcp',
        summary: 'Model Context Protocol stdio JSON-RPC tool transport.',
    },
    'http:sse': {
        id: 'http:sse',
        transport: 'http-sse',
        inboundPorts: ['identity_claims'],
        outboundPorts: ['timeseries_window', 'document_page'],
        requiredSecurityBricks: ['@krusch/toolkit/streaming'],
        verifierImport: '@krusch/toolkit/streaming',
        verifierExport: 'sseResponse',
        mcpServer: null,
        mcpVerbs: [],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: false,
        scopedIdNamespace: 'sse',
        summary: 'AbortController-governed Server-Sent Events streaming channel.',
    },
    'telemetry:timeseries': {
        id: 'telemetry:timeseries',
        transport: 'telemetry-stream',
        inboundPorts: ['timeseries_window'],
        outboundPorts: ['timeseries_window', 'audit_record'],
        requiredSecurityBricks: [],
        verifierImport: null,
        verifierExport: null,
        mcpServer: null,
        mcpVerbs: [],
        requiresHmacVerification: false,
        requiresReplayWindow: false,
        requiresPiiScrub: false,
        scopedIdNamespace: 'telemetry',
        summary: 'High-cadence numeric sensor and infrastructure metric stream.',
    },
});

const THREE_CHAIR_MODELS = {
    L1_THIRD_CHAIR_FAST: 'gemma4:e2b',
    L2_SECOND_CHAIR_CODER: 'qwen3-coder-30b-moe:latest',
    L2_FIRST_CHAIR_INKLING: 'inkling-2-mini:ud-iq4_xs-dspark',
};

const TIMESERIES_NUMERICAL_INVARIANTS = {
    cadenceMs: 60_000,
    requireMonotonicTimestamps: true,
    preserveNegativeValues: true,
    nanInfPolicy: 'reject',
    anomalyMethod: 'iqr_zscore',
};

const FINANCIAL_NUMERICAL_INVARIANTS = {
    integerMinorUnitsOnly: true,
    rejectFloatCurrency: true,
    preserveNegativeValues: true,
    nanInfPolicy: 'reject',
    anomalyMethod: 'exact_balance',
};

const ADAPTER_NUMERICAL_INVARIANTS = {
    preserveNegativeValues: true,
    nanInfPolicy: 'reject',
    anomalyMethod: 'schema_contract',
};

const CHANNEL_SECURITY_NUMERICAL_INVARIANTS = {
    requireReplayWindow: true,
    nanInfPolicy: 'reject',
    anomalyMethod: 'hmac_replay_guard',
};

/**
 * Axis 4: MoE and Numerical Specialist Profiles Mapped to `@krusch/toolkit/cascade`
 * and 3-Chair Bandit Tiers (`INV-LEGO-36`, `BUG-01`).
 */
export const ONTOLOGY_MOE_PROFILES = deepFreezePlain({
    'timeseries-cadence-moe': {
        id: 'timeseries-cadence-moe',
        domain: 'telemetry',
        category: 'telemetry',
        recommendedCascadeTier: 'L2_HEAVY_MOE',
        specialistModel: 'qwen3-coder-30b-moe:latest',
        fallbackChain: ['TIER_0_DETERMINISTIC', 'L1_FAST', 'L2_HEAVY_MOE'],
        threeChairModels: THREE_CHAIR_MODELS,
        numericalInvariants: TIMESERIES_NUMERICAL_INVARIANTS,
        invariants: TIMESERIES_NUMERICAL_INVARIANTS,
        summary:
            'Time-series cadence gap, monotonic timestamp, and signed sensor value specialist routed to 30B MoE when deterministic alias rules need repair.',
    },
    'financial-integer-ledger': {
        id: 'financial-integer-ledger',
        domain: 'finance',
        category: 'finance',
        recommendedCascadeTier: 'L2_HEAVY_MOE',
        specialistModel: 'qwen3-coder-30b-moe:latest',
        fallbackChain: ['TIER_0_DETERMINISTIC', 'L2_HEAVY_MOE', 'L3_FRONTIER_ARGON'],
        threeChairModels: THREE_CHAIR_MODELS,
        numericalInvariants: FINANCIAL_NUMERICAL_INVARIANTS,
        invariants: FINANCIAL_NUMERICAL_INVARIANTS,
        summary: 'Minor-unit integer financial reconciliation profile forbidding IEEE-754 float rounding drift.',
    },
    'cross-stack-schema-adapter': {
        id: 'cross-stack-schema-adapter',
        domain: 'interoperability',
        category: 'interoperability',
        recommendedCascadeTier: 'TIER_0_DETERMINISTIC',
        specialistModel: 'gemma4:e4b',
        fallbackChain: ['TIER_0_DETERMINISTIC', 'L1_FAST', 'L2_HEAVY_MOE'],
        threeChairModels: THREE_CHAIR_MODELS,
        numericalInvariants: ADAPTER_NUMERICAL_INVARIANTS,
        invariants: ADAPTER_NUMERICAL_INVARIANTS,
        summary:
            'Zero-LLM synonym-ring field adapter escalating to L1 gemma4:e4b and L2 qwen3-coder-30b-moe only on unmapped schema mismatches.',
    },
    'channel-security-normalizer': {
        id: 'channel-security-normalizer',
        domain: 'security',
        category: 'security',
        recommendedCascadeTier: 'L1_FAST',
        specialistModel: 'gemma4:e4b',
        fallbackChain: ['TIER_0_DETERMINISTIC', 'L1_FAST', 'L2_HEAVY_MOE'],
        threeChairModels: THREE_CHAIR_MODELS,
        numericalInvariants: CHANNEL_SECURITY_NUMERICAL_INVARIANTS,
        invariants: CHANNEL_SECURITY_NUMERICAL_INVARIANTS,
        summary: 'Webhook HMAC, SSRF, and replay-window normalization profile.',
    },
});

function isCanonicalSharedPortName(bareName) {
    return Object.hasOwn(ONTOLOGY_DATA_PORTS, bareName) || TOOL_GRAPH_SHARED_PORT_SET.has(bareName);
}

/**
 * Normalize a port string into `{ id, namespace, bareName, shared }`.
 * Canonical ports registered in `ONTOLOGY_DATA_PORTS` or `CANONICAL_SHARED_TYPES` (`@krusch/toolkit/tool-graph`),
 * or explicitly prefixed with `canonical:`, resolve to `{ shared: true, namespace: 'canonical' }`;
 * `<ns>:<type>` (or `<ns>.<type>`) ports resolve to `{ shared: false, namespace: '<ns>', bareName: '<type>' }`.
 *
 * @param {unknown} rawPort
 * @returns {Readonly<{ id: string, namespace: string, bareName: string, shared: boolean }> | null}
 */
export function parsePortReference(rawPort) {
    if (isPlainObject(rawPort) && typeof rawPort.id === 'string') {
        return parsePortReference(rawPort.id);
    }
    if (typeof rawPort !== 'string') {
        return null;
    }
    const trimmed = rawPort.trim();
    if (trimmed.length === 0 || FORBIDDEN_KEYS.has(trimmed)) {
        return null;
    }

    const separator = trimmed.includes(':') ? ':' : trimmed.includes('.') ? '.' : null;

    if (separator !== null) {
        const parts = trimmed.split(separator);
        if (parts.length !== 2) {
            return null;
        }
        const rawNs = parts[0].trim().toLowerCase();
        const rawBare = parts[1].trim();
        if (
            !SAFE_PORT_SEGMENT_RE.test(rawNs) ||
            !SAFE_PORT_SEGMENT_RE.test(rawBare) ||
            FORBIDDEN_KEYS.has(rawNs) ||
            FORBIDDEN_KEYS.has(rawBare)
        ) {
            return null;
        }
        if (rawNs === 'canonical') {
            const canonicalId = isCanonicalSharedPortName(rawBare)
                ? rawBare
                : `canonical:${rawBare}`;
            return Object.freeze({
                id: canonicalId,
                namespace: 'canonical',
                bareName: rawBare,
                shared: true,
            });
        }
        return Object.freeze({
            id: `${rawNs}:${rawBare}`,
            namespace: rawNs,
            bareName: rawBare,
            shared: false,
        });
    }

    if (!SAFE_PORT_SEGMENT_RE.test(trimmed) || FORBIDDEN_KEYS.has(trimmed)) {
        return null;
    }
    if (isCanonicalSharedPortName(trimmed)) {
        return Object.freeze({
            id: trimmed,
            namespace: 'canonical',
            bareName: trimmed,
            shared: true,
        });
    }
    return Object.freeze({
        id: trimmed,
        namespace: 'unscoped',
        bareName: trimmed,
        shared: false,
    });
}

/**
 * Determine whether `producedPort` can safely satisfy `consumedPort` without crossing
 * incompatible opaque ID namespaces (`slack:channel_id` !== `discord:channel_id`).
 *
 * @param {string | object} producedPort
 * @param {string | object} consumedPort
 * @returns {boolean}
 */
export function arePortsCompatible(producedPort, consumedPort) {
    const prod = parsePortReference(producedPort);
    const cons = parsePortReference(consumedPort);
    if (!prod || !cons) {
        return false;
    }
    if (
        prod.shared &&
        cons.shared &&
        prod.namespace === 'canonical' &&
        cons.namespace === 'canonical'
    ) {
        return prod.bareName === cons.bareName;
    }
    if (!prod.shared && (prod.namespace === 'unscoped' || cons.namespace === 'unscoped')) {
        return false;
    }
    if (!cons.shared && (prod.namespace === 'unscoped' || cons.namespace === 'unscoped')) {
        return false;
    }
    return prod.namespace === cons.namespace && prod.bareName === cons.bareName;
}

function isValidCalendarYmd(year, month, day) {
    const utcMs = Date.UTC(year, month - 1, day);
    const dt = new Date(utcMs);
    return (
        dt.getUTCFullYear() === year &&
        dt.getUTCMonth() + 1 === month &&
        dt.getUTCDate() === day
    );
}

/**
 * Normalize a calendar date (`YYYY-MM-DD`) or ISO-8601 timestamp string into a validated
 * UTC `YYYY-MM-DD` string, returning `null` on malformed or out-of-range dates.
 *
 * @param {unknown} rawDate
 * @returns {string | null}
 */
export function normalizeIsoDateString(rawDate) {
    if (typeof rawDate !== 'string') {
        return null;
    }
    const trimmed = rawDate.trim();
    if (trimmed.length === 0) {
        return null;
    }
    const dateMatch = ISO_DATE_ONLY_RE.exec(trimmed);
    if (dateMatch) {
        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);
        return isValidCalendarYmd(year, month, day) ? trimmed : null;
    }
    const dtPrefix = ISO_DATETIME_PREFIX_RE.exec(trimmed);
    if (!dtPrefix) {
        return null;
    }
    if (!isValidCalendarYmd(Number(dtPrefix[1]), Number(dtPrefix[2]), Number(dtPrefix[3]))) {
        return null;
    }
    const parsedMs = Date.parse(trimmed);
    if (!Number.isFinite(parsedMs)) {
        return null;
    }
    return new Date(parsedMs).toISOString().slice(0, 10);
}

/**
 * Extract raw ontology metadata from a candidate or sealed brick bundle (`SEC-08`, `SEC-04`).
 * Fails closed by returning a `TAMPERED_ONTOLOGY` error envelope when a sealed bundle carries
 * an unattested, stripped, or mismatched top-level `bundle.ontology`.
 *
 * @param {unknown} bundle
 * @param {unknown} [explicitOntology=null]
 * @returns {Record<string, unknown>}
 */
export function extractRawOntologyFromBundle(bundle, explicitOntology = null) {
    const tool = 'brick-exchange.ontology';
    const isSealedBundle =
        bundle?.format === 'krusch-sealed-brick/v1' || isPlainObject(bundle?.attestation);

    if (isSealedBundle && isPlainObject(bundle)) {
        const hasTopOntology = Object.hasOwn(bundle, 'ontology') && bundle.ontology !== undefined;
        const hasSignedBlueprintOntology = isPlainObject(bundle.blueprint?.ontology);

        if (hasTopOntology && (!isPlainObject(bundle.ontology) || !hasSignedBlueprintOntology)) {
            return errorEnvelope(
                'TAMPERED_ONTOLOGY',
                'Unsigned top-level bundle.ontology is not attested by Ed25519-sealed blueprint.ontology',
                { field: 'ontology' },
                tool
            );
        }
        if (!hasTopOntology && hasSignedBlueprintOntology) {
            return errorEnvelope(
                'TAMPERED_ONTOLOGY',
                'Top-level bundle.ontology was stripped from an ontology-attested sealed brick',
                { field: 'ontology' },
                tool
            );
        }
        if (
            hasTopOntology &&
            hasSignedBlueprintOntology &&
            canonicalBrickJson(bundle.ontology) !== canonicalBrickJson(bundle.blueprint.ontology)
        ) {
            return errorEnvelope(
                'TAMPERED_ONTOLOGY',
                'Top-level bundle.ontology does not match Ed25519-sealed blueprint.ontology',
                { field: 'ontology' },
                tool
            );
        }

        if (isPlainObject(explicitOntology)) {
            return explicitOntology;
        }
        return hasSignedBlueprintOntology ? bundle.blueprint.ontology : {};
    }

    if (isPlainObject(explicitOntology)) {
        return explicitOntology;
    }
    if (isPlainObject(bundle?.blueprint?.ontology)) {
        return bundle.blueprint.ontology;
    }
    if (isPlainObject(bundle?.ontology)) {
        return bundle.ontology;
    }
    if (bundle?.blueprint?.ontology !== undefined && bundle?.blueprint?.ontology !== null) {
        return /** @type {any} */ (bundle.blueprint.ontology);
    }
    if (bundle?.ontology !== undefined && bundle?.ontology !== null) {
        return /** @type {any} */ (bundle.ontology);
    }
    return {};
}

/**
 * Validate and normalize 4-axis ontology metadata for a candidate or sealed brick (`INV-LEGO-36`, `SEC-08`).
 *
 * @param {object} [rawOntology={}]
 * @param {{ source?: string, blueprint?: object }} [options={}]
 * @returns {ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>}
 */
export function normalizeBrickOntologyMetadata(rawOntology = {}, options = {}) {
    const tool = 'brick-exchange.ontology.normalize';

    if (
        rawOntology === 'TAMPERED_ONTOLOGY' ||
        (isPlainObject(rawOntology) &&
            rawOntology.ok === false &&
            rawOntology.error?.code === 'TAMPERED_ONTOLOGY')
    ) {
        return errorEnvelope(
            'TAMPERED_ONTOLOGY',
            rawOntology?.error?.message ||
                'Unsigned or mismatched top-level bundle.ontology detected on sealed brick bundle',
            rawOntology?.error?.details ?? { field: 'ontology' },
            tool
        );
    }

    if (!isPlainObject(rawOntology)) {
        return errorEnvelope(
            'INVALID_ONTOLOGY_METADATA',
            'Ontology metadata must be a plain object',
            null,
            tool
        );
    }

    const forbiddenInOntology = hasForbiddenKeyRecursive(rawOntology, 24);
    if (forbiddenInOntology) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenInOntology}" rejected`,
            { key: forbiddenInOntology },
            tool
        );
    }

    const opts = isPlainObject(options) ? options : {};
    const forbiddenInOpts = hasForbiddenKeyRecursive(opts, 24);
    if (forbiddenInOpts) {
        return errorEnvelope(
            'ONTOLOGY_FORBIDDEN_KEY',
            `Forbidden prototype-pollution key "${forbiddenInOpts}" rejected in options`,
            { key: forbiddenInOpts },
            tool
        );
    }

    const source = typeof opts.source === 'string' ? opts.source : '';
    const webStandardPurity = isWebStandardPureSource(source);

    let normalizedStacks = [];
    if (rawOntology.stacks === undefined || rawOntology.stacks === null) {
        normalizedStacks = webStandardPurity.pure
            ? ['node-esm', 'typescript-node', 'react-vite', 'cloudflare-edge']
            : ['node-esm', 'typescript-node'];
    } else if (!Array.isArray(rawOntology.stacks) || rawOntology.stacks.length === 0) {
        return errorEnvelope(
            'INVALID_ONTOLOGY_STACKS',
            'ontology.stacks must be a non-empty array of canonical stack slugs when provided',
            null,
            tool
        );
    } else {
        const seen = new Set();
        for (const item of rawOntology.stacks) {
            const slug = typeof item === 'string' ? item.trim() : '';
            if (!slug || FORBIDDEN_KEYS.has(slug) || !Object.hasOwn(ONTOLOGY_STACKS, slug)) {
                return errorEnvelope(
                    'UNKNOWN_ONTOLOGY_STACK',
                    `Unknown ontology stack "${String(item)}"`,
                    { stack: item, supportedStacks: Object.keys(ONTOLOGY_STACKS) },
                    tool
                );
            }
            if (!seen.has(slug)) {
                seen.add(slug);
                normalizedStacks.push(slug);
            }
        }

        if (typeof source === 'string' && source.trim().length > 0 && !webStandardPurity.pure) {
            const impureWebStacks = normalizedStacks.filter(
                (slug) => ONTOLOGY_STACKS[slug]?.requiresWebStandardPurity === true
            );
            if (impureWebStacks.length > 0) {
                return errorEnvelope(
                    'STACK_RUNTIME_INCOMPATIBLE',
                    `Brick source uses host-coupled APIs incompatible with explicitly requested Web-Standard stack(s) [${impureWebStacks.join(', ')}]`,
                    {
                        stacks: impureWebStacks,
                        violations: webStandardPurity.violations,
                    },
                    tool
                );
            }
        }
    }

    const parsePortList = (list, fieldName) => {
        if (list === undefined || list === null) return { ok: true, ports: [] };
        if (!Array.isArray(list)) {
            return {
                ok: false,
                err: errorEnvelope(
                    'INVALID_ONTOLOGY_PORT',
                    `ontology.${fieldName} must be an array of port strings`,
                    { field: fieldName },
                    tool
                ),
            };
        }
        const out = [];
        const seen = new Set();
        for (const rawItem of list) {
            const parsed = parsePortReference(rawItem);
            if (!parsed) {
                return {
                    ok: false,
                    err: errorEnvelope(
                        'INVALID_ONTOLOGY_PORT',
                        `Invalid port reference "${String(rawItem)}" in ontology.${fieldName}`,
                        { field: fieldName, port: rawItem },
                        tool
                    ),
                };
            }
            if (!seen.has(parsed.id)) {
                seen.add(parsed.id);
                out.push(parsed.id);
            }
        }
        return { ok: true, ports: out };
    };

    const consumesRes = parsePortList(rawOntology.consumesPorts, 'consumesPorts');
    if (!consumesRes.ok) return consumesRes.err;

    const producesRes = parsePortList(rawOntology.producesPorts, 'producesPorts');
    if (!producesRes.ok) return producesRes.err;

    const normalizedChannels = [];
    if (rawOntology.channels !== undefined && rawOntology.channels !== null) {
        if (!Array.isArray(rawOntology.channels)) {
            return errorEnvelope(
                'INVALID_ONTOLOGY_CHANNELS',
                'ontology.channels must be an array of canonical channel IDs',
                null,
                tool
            );
        }
        const seen = new Set();
        for (const rawCh of rawOntology.channels) {
            const ch = typeof rawCh === 'string' ? rawCh.trim() : '';
            if (!ch || FORBIDDEN_KEYS.has(ch) || !Object.hasOwn(ONTOLOGY_CHANNELS, ch)) {
                return errorEnvelope(
                    'UNKNOWN_ONTOLOGY_CHANNEL',
                    `Unknown ontology channel "${String(rawCh)}"`,
                    { channel: rawCh, supportedChannels: Object.keys(ONTOLOGY_CHANNELS) },
                    tool
                );
            }
            if (!seen.has(ch)) {
                seen.add(ch);
                normalizedChannels.push(ch);
            }
        }
    }

    let moeProfile = null;
    if (
        rawOntology.moeProfile !== undefined &&
        rawOntology.moeProfile !== null &&
        rawOntology.moeProfile !== ''
    ) {
        const rawMoe =
            typeof rawOntology.moeProfile === 'string' ? rawOntology.moeProfile.trim() : '';
        if (!rawMoe || FORBIDDEN_KEYS.has(rawMoe) || !Object.hasOwn(ONTOLOGY_MOE_PROFILES, rawMoe)) {
            return errorEnvelope(
                'UNKNOWN_MOE_PROFILE',
                `Unknown ontology MoE profile "${String(rawOntology.moeProfile)}"`,
                {
                    moeProfile: rawOntology.moeProfile,
                    supportedProfiles: Object.keys(ONTOLOGY_MOE_PROFILES),
                },
                tool
            );
        }
        moeProfile = rawMoe;
    }

    const supersedes = [];
    if (rawOntology.supersedes !== undefined && rawOntology.supersedes !== null) {
        if (!Array.isArray(rawOntology.supersedes)) {
            return errorEnvelope(
                'INVALID_SUPERSEDES_REF',
                'ontology.supersedes must be an array of 64-hex sourceHash or brickId@sourceHash references',
                null,
                tool
            );
        }
        const seen = new Set();
        for (const item of rawOntology.supersedes) {
            const rawStr = typeof item === 'string' ? item.trim() : '';
            const m = SAFE_SUPERSEDES_RE.exec(rawStr);
            if (!m) {
                return errorEnvelope(
                    'INVALID_SUPERSEDES_REF',
                    `Invalid supersedes reference "${String(item)}"; expected 64-hex sourceHash or brickId@sourceHash`,
                    { reference: item },
                    tool
                );
            }
            const normalizedRef = m[1] ? `${m[1]}@${m[2].toLowerCase()}` : m[2].toLowerCase();
            if (!seen.has(normalizedRef)) {
                seen.add(normalizedRef);
                supersedes.push(normalizedRef);
            }
        }
    }

    let validFrom = null;
    if (
        rawOntology.validFrom !== undefined &&
        rawOntology.validFrom !== null &&
        rawOntology.validFrom !== ''
    ) {
        validFrom = normalizeIsoDateString(rawOntology.validFrom);
        if (!validFrom) {
            return errorEnvelope(
                'INVALID_ONTOLOGY_DATE',
                `Invalid validFrom date "${String(rawOntology.validFrom)}"`,
                { field: 'validFrom', value: rawOntology.validFrom },
                tool
            );
        }
    }

    let retiredAt = null;
    if (
        rawOntology.retiredAt !== undefined &&
        rawOntology.retiredAt !== null &&
        rawOntology.retiredAt !== ''
    ) {
        retiredAt = normalizeIsoDateString(rawOntology.retiredAt);
        if (!retiredAt) {
            return errorEnvelope(
                'INVALID_ONTOLOGY_DATE',
                `Invalid retiredAt date "${String(rawOntology.retiredAt)}"`,
                { field: 'retiredAt', value: rawOntology.retiredAt },
                tool
            );
        }
    }

    let timeSeriesContract = null;
    if (rawOntology.timeSeriesContract !== undefined && rawOntology.timeSeriesContract !== null) {
        if (!isPlainObject(rawOntology.timeSeriesContract)) {
            return errorEnvelope(
                'INVALID_TIMESERIES_CONTRACT',
                'ontology.timeSeriesContract must be a plain object',
                null,
                tool
            );
        }
        const rawTs = rawOntology.timeSeriesContract;
        let cadenceMs = null;
        if (rawTs.cadenceMs !== undefined && rawTs.cadenceMs !== null) {
            if (
                typeof rawTs.cadenceMs !== 'number' ||
                !Number.isFinite(rawTs.cadenceMs) ||
                rawTs.cadenceMs <= 0
            ) {
                return errorEnvelope(
                    'INVALID_TIMESERIES_CONTRACT',
                    'timeSeriesContract.cadenceMs must be a positive finite number',
                    { cadenceMs: rawTs.cadenceMs },
                    tool
                );
            }
            cadenceMs = rawTs.cadenceMs;
        }
        const nanInfPolicy =
            rawTs.nanInfPolicy === undefined ? 'reject' : String(rawTs.nanInfPolicy).trim();
        if (nanInfPolicy !== 'reject' && nanInfPolicy !== 'impute_null') {
            return errorEnvelope(
                'INVALID_TIMESERIES_CONTRACT',
                `Unsupported timeSeriesContract.nanInfPolicy "${nanInfPolicy}"`,
                { nanInfPolicy },
                tool
            );
        }
        timeSeriesContract = deepFreezePlain({
            ...(cadenceMs !== null ? { cadenceMs } : {}),
            requireMonotonicTimestamps: Boolean(rawTs.requireMonotonicTimestamps),
            preserveNegativeValues:
                rawTs.preserveNegativeValues === undefined
                    ? true
                    : Boolean(rawTs.preserveNegativeValues),
            nanInfPolicy,
        });
    }

    const ontology = deepFreezePlain({
        stacks: normalizedStacks,
        consumesPorts: consumesRes.ports,
        producesPorts: producesRes.ports,
        channels: normalizedChannels,
        moeProfile,
        supersedes,
        validFrom,
        retiredAt,
        timeSeriesContract,
    });

    return okEnvelope(tool, 'Normalized 4-axis brick ontology metadata', {
        ontology,
        webStandardPurity,
    });
}
