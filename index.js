/**
 * @krusch/toolkit — Shared utilities for homelab projects
 *
 * Barrel export for core modules used by heyjb and pocketlawyer.
 *
 * Usage:
 *   import { chat, chatJson, parseAIJson, initDb, query } from '@krusch/toolkit';
 */

// LLM Client
export {
    chat,
    chatJson,
    resolveModelConfig,
    isGemini4Model,
    normalizeThinkingLevel,
    resolveMaxOutputTokens,
    resolveGeminiToolConfig,
    buildGeminiPayload,
    extractGeminiTextParts,
    scoreThreeChairDifficulty,
    createThreeChairCascadeRouter
} from './llm.js';

// JSON Parsing
export { parseAIJson, safeParseJson } from './json-parse.js';

// Configuration
export { loadJsonConfig, createConfig, loadProjectConfig, envOr, envInt, envBool, validateRequired, selectPreferredNicEndpoint } from './config.js';

// Database
export { initDb, getDb, run, query, queryOne, exec, transaction, prepare, closeDb } from './db.js';

// Image Generation
export { createImageGenerator } from './imagen.js';

// Scheduling
export { createScheduler } from './scheduler.js';

// Authentication
export { createAuth } from './auth.js';

// SkillOpt-Lite Text-Space Optimization
export { applySkillPatch, proposeSkillEdits, runValidationGate } from './skillopt.js';

// Browser Automation & Chrome + Gemini 4 Argon Visual Audit Bridge
export {
    scrapeHtml,
    captureScreenshot,
    runInteractiveSession,
    attachBrowserLifecycleGuard,
    launchBrowser,
    withBrowser,
    connectBrowserOverCdp,
    createInputRedactor,
    createBrowserControlLease,
    DEFAULT_RESPONSIVE_BREAKPOINTS,
    DEFAULT_REDACTION_MARKER,
    DEFAULT_REDACTION_MIN_LENGTH,
    DEFAULT_REDACTION_MAX_BYTES,
    captureResponsiveBreakpoints,
    auditPageWithArgon,
    buildHardwareWebglArgs,
    buildVirtualClockInitScript,
    parseScrollKeyframes,
    interpolateScrollAt,
    interpolatePointerAt,
    recordPageVideo
} from './browser.js';

// Multimodal Vision (Gemini 4 Argon ready)
export { callGeminiMedia, callGeminiMediaJson } from './vision.js';

// DBOS Swarm & Queue client
export { createDbosClient, DbosClient } from './dbos.js';

// Structured JSON Logger
export { setupLogging } from './log.js';

// Scaffolder templates
export { scaffoldProject } from './scaffold.js';

// Calculation Utilities
export { applyWaste, round2, contractorCost, customerPrice, calcDualPricing, findCatalogPrice, confidenceEnvelope } from './calculator.js';

// Stage-Aware Context Pruning & Knowledge Boundary Routing (arXiv: 2608.08389 / arXiv: 2608.23982)
export { prunePreRetrieval, prunePostRetrieval, prunePreSynthesis, createContextPruner, shouldActivateMemory, createKnowledgeBoundaryRouter } from './prune.js';

// Specification-First Convergence & Test-Driven Reasoning Engine (arXiv: 2608.12440 / 2608.03744 / 2608.16742)
export {
    checkConvergence,
    runAuditPass,
    runRefereeAuditPass,
    runSystemOneRefereeAuditPass,
    evaluateRefereeConsensus,
    createSpecAuditRunner,
    DEFAULT_THREE_FAMILY_REFEREE_POOL,
    runThreeFamilyRefereeAudit,
    synthesizeExecutableContract,
    evaluateDualTrackRefinement,
    normalizeCommittedValue,
    extractCommittedAnswerByRule,
    extractCommittedAnswer,
    gradeRolloutWithTruthSplit,
    summarizeHackingRates
} from './spec-verifier.js';

// Knowledge Invalidation, Shape-Aware 3-Way KG Merge & Artifact-Anchored Verification EA-Graph (MobileMem 2608.13606 / EA-Graph 2608.04278 / arXiv:2611.34870)
export {
    MemoryInvalidationEngine,
    filterActiveMemories,
    supersedeMemoryRecord,
    buildMemoryLineage,
    ArtifactVerificationGraph,
    anchorVerificationClaim,
    checkArtifactDrift,
    computeArtifactHash,
    MERGE_CONFLICT_REASONS,
    shapeAwareThreeWayMerge
} from './memory-invalidation.js';

// SKILLER & Executable Code Knowledge (arXiv: 2608.10538 / arXiv: 2608.16295 / arXiv: 2609.05824)
export { extractSkillFromTrajectory, evaluateSkillTransfer, stageSkillForMonorepo, createExecutableSkillContract, routeDiverseSkills } from './skiller.js';

// Trajectory Guard, Multi-Agent Mind Virus Shield & PIG Engine (Gambit 2608.08020 / CaRL 2607.29211 / Mind Viruses 2608.10218 / PIG Engine 2606.08162 / Emergence World 2609.17320)
export { createTrajectoryGuard, scoreTrajectoryProgress, evaluateFutileReasoning, sanitizeAgentMessage, checkGoalDrift, calculateIntelligenceEntropy, createPigEngine, evaluateMultiAgentResilience } from './trajectory-guard.js';

// Hierarchical Spatial Knowledge Graph (AVA-Encoder - arXiv: 2608.12313)
export { SpatialKnowledgeGraph, SpatialNode, InfrastructureEdge } from './spatial-kg.js';

// Evidence-Backed Video Question Answering (E-VQA Grounding - arXiv: 2607.11862)
export { EvidenceGroundingEngine, VideoEvidenceSegment } from './evqa-grounding.js';

// Polygres Unified Relational, Graph & Vector Client
export { PolygresClient, createPolygresClient } from './polygres.js';

// HydraDB v2 Sub-Second Context & Temporal Knowledge Graph Client
export {
    HydraDbClient,
    createHydraDbClient,
    verifyHydraWebhookSignature,
    buildHydraContextString,
    DEFAULT_HYDRADB_BASE_URL,
    HYDRADB_API_VERSION,
    RETRYABLE_HYDRADB_STATUS_CODES
} from './hydradb.js';

// KruschGit REST & AST Dependency Graph Client (@krusch/toolkit/krusch-git)
export {
    KruschGitClient,
    createKruschGitClient,
    DEFAULT_KRUSCH_GIT_URL
} from './krusch-git.js';

// Hydra-0: Action Flow for Generalist World Modeling & Control (arXiv: 2608.18077)
export { HydraWorldModelEngine, ActionFlowVector, ActionFlowSequence, createHydraEngine } from './hydra-action-flow.js';

// SparsePR: Training-Free Block-Sparse Video Attention & Partitioning (arXiv: 2608.18484)
export { SparsePROptimizer, VideoTokenBlock, createSparsePROptimizer } from './sparse-pr.js';

// PhysCaP: Physics-Informed Spatial Grounding & Code-as-Policy (arXiv: 2608.21031)
export { PhysicsConstraintEvaluator, PhysCaPPolicyGenerator, PHYSICAL_CODES_AND_LIMITS, createPhysCaPGenerator } from './physcap-policy.js';

// Matterport Spatial Importer & Digital Twin Fusion Engine
export { MatterportImporter, MatterportSweepStation, MatterportMeshMetadata, createMatterportImporter } from './matterport-importer.js';

// SKILL.state: Scalable Long-Horizon Agent Skills & Bounded State Manager (arXiv: 2608.26263)
export { createSkillStateManager, calculateSkillStateSavings } from './skill-state.js';

// Second Thought: Parallel Auxiliary Reasoning during Tool Execution (arXiv: 2608.13667)
export { createSecondThoughtEngine } from './second-thought.js';

// Persistent Q4 KV Cache Manager & Policy-Driven Runtime Layer (arXiv: 2603.04428 & CacheScout & GVA arXiv: 2609.13285)
export { createKvCacheManager, calculateKvCacheMetrics, calculateGvaFootprint, createGvaAllocator } from './kv-cache-manager.js';

// Diverse Hypothesis Deliberation (DHD) & Trajectory Value Engine (arXiv: 2608.14375 & arXiv: 2608.25937)
export { extractTrajectoryValue, evaluateDHDConsensus } from './dhd-deliberation.js';

// ModularRSI, Continual RSI (SIM) & GUARD Regret-Guided Stabilization (arXiv: 2609.14857 / 2611.18856 / 2611.23476)
export {
    createModularRsiHarness,
    createSelfImprovementMemory,
    computePairedCriterionRegret,
    evaluateSoftHurtGate,
    createRejectionLedger,
    tagAllFailRolloutGroups,
    localizeTrajectorySplicePoint,
    computeContinuationTaskCorrelation,
    scoreSpliceOptionContinuations,
    evaluateTrajectoryDetourMetrics,
    summarizeDetourCohort,
    evaluateKnowledgeChainCoverage,
    RSI_MODULES,
    DEFAULT_HARNESS_SPECS,
    SIM_TRANSFER_MODES,
    SIM_CONTEXT_MODES,
    SPLICE_TRIGGER_REASONS,
    DETOUR_EFFICIENCY_CLASSES,
    SIM_GUIDANCE_RULES,
    SOFT_HURT_DECISIONS,
    GUARD_DEFAULTS
} from './modular-rsi.js';

// Sovereign System 1 Decision Primitive (Single-Token Logit / Logprob Router)
export {
    CalibrationError,
    DecisionGraphError,
    EscalationBudgetError,
    EscalationError,
    LowConfidenceError,
    applyCalibration,
    averageOrderProbabilities,
    calibrateChoiceLogprobs,
    classifyArchitecturalSheet,
    classifyBlueprintCrop,
    classifyJobsitePhoto,
    createSystem1Decider,
    createThinkingBudgetGate,
    decide,
    decideBatch,
    escalate,
    escalationStep,
    evaluateDeterministicDecision,
    fitCalibrationThreshold,
    formatLiveLastState,
    gateThinkingBudget,
    humanEscalationStep,
    llmEscalationStep,
    parseDecisionGraph,
    resolveCalibrationProfile,
    reverseSystemOneQuestion,
    runDecisionGraph,
    systemOne,
    toSystemOneImageDataUrl,
    validateDecisionGraph
} from './decide.js';

// Beyond Parameters: Virtual Logical Depth (VLD) Scaling Laws & Fixed-Point Engine (arXiv: 2506.18233v3)
export {
    VLD_PATTERNS,
    compileVldSchedule,
    calculateKnowledgeCapacityEntropy,
    verifyVldCapacityInvariance,
    estimateReasoningDepth,
    detectVldFixedPoint,
    createVldScalingEngine
} from './vld-scaling.js';

// Unified Sovereign Embedding Client (@krusch/toolkit/embeddings)
export {
    DEFAULT_EMBED_HOST,
    DEFAULT_EMBED_MODEL,
    DEFAULT_EMBED_DIMS,
    MODEL_PROFILES,
    resolveEmbeddingProfile,
    formatEmbeddingInput,
    l2Normalize,
    isZeroVector,
    cosineSimilarity,
    calibrateQuerySimilarity,
    calculateCentroid,
    validateVectorDimension,
    generateDeterministicVector,
    chunkTextForEmbedding,
    clearToolkitEmbeddingCache,
    embed,
    embedBatch,
    embedChunkedCentroid,
    createEmbeddings
} from './embeddings.js';

// Canonical Coding-Agent Harness Engineering Primitives (arXiv: 2609.00006)
export {
    HARNESS_SUBSYSTEMS,
    HARDLINE_POLICY_RULES,
    deobfuscateShellCommand,
    validatePolicyRuleExamples,
    createFrozenPolicyFloor,
    delimitUntrustedContent,
    evaluateTruncationPoisoningGuard,
    evaluateVerifyOnStopGuard,
    normalizePromptCachePrefix,
    createDeferredToolBridge
} from './harness-engineering.js';

// Zero-LLM Git Diff, Co-Change Companion Gate & Causal Commit Rationale Primitives
export {
    DEFAULT_COCHANGE_RULES,
    normalizeDiffRelativePath,
    extractDiffTouchedFiles,
    parseDiffOldHunks,
    compileSafeCoChangeGlob,
    evaluateCoChangeRules,
    extractCommitCausalRationale
} from './git-alignment.js';

// Source-Preserving Episodic Retrieval & Append-Only Memory Primitives (arXiv: 2610.30755)
export {
    RAW_RAG_DEFAULTS,
    RAG_BASELINE_CONSTRAINTS,
    QWEN_RERANKER_TEMPLATE,
    LEGAL_BOILERPLATE_STOPWORDS,
    tokenizeWithOffsets,
    estimateTokenCount,
    serializeConversationTurn,
    chunkConversationWindows,
    auditRagBaselineConfig,
    normalizeAppendOnlyWriteOp,
    auditMutationStream,
    buildQwenRerankerPrompt,
    scoreDeterministicCrossEncoder,
    shouldNarrowCandidateSubSpan,
    rerankCandidateWindows,
    assembleReaderEvidence,
    evaluateCoverageAndUtilization,
    evaluateConditionalPathRetention,
    createRawRagIndex,
    escapeUntrustedPromptText,
    quoteUntrustedBlock,
    fuseHeterogeneousRecall,
    computeRecallDelta,
    buildCorpusInformationIndex,
    rerankWithInformationTheoreticRelevance,
    KITE_CANONICAL_REFUSAL,
    KITE_POSTPROC_RULES,
    KITE_DEFAULT_RELAX_ORDER,
    stemLexicalTokens,
    buildDocumentFrequencyIndex,
    evaluatePremiseGate,
    applyEpistemicPostproc,
    createChannelLedger,
    displaceEvidenceTokenNeutral,
    hasRelativeTimePhrase,
    executeConstraintRelaxation,
    renderDualDateFact,
    normalizeVocabCode,
    createGovernedTopicDag,
    proposeEntityMerges
} from './raw-rag.js';

// Lego Backend HTTP, Bounded Body & Graceful Shutdown Bricks (@krusch/toolkit/http)
export {
    okEnvelope,
    errorEnvelope,
    asyncHandler,
    createCorsHeaders,
    readBoundedJsonBody,
    createExpressBricks,
    createApiServer,
    attachGracefulShutdown,
    READINESS_PROBE_FORBIDDEN,
    createCompositeReadinessCheck
} from './http.js';

// Lego Server-Sent Events (SSE) & AbortController Streaming Bricks (@krusch/toolkit/streaming)
export {
    sseResponse,
    streamChat
} from './streaming.js';

// Lego MCP Server & 4-Boolean Annotation Bricks (@krusch/toolkit/mcp)
export {
    DEFAULT_CORE_TOOL_BUDGET,
    DEFAULT_ENABLE_PACK_TOOL,
    defineMcpTool,
    defineReadinessMcpTool,
    okMcpResult,
    errorMcpResult,
    validateToolArgs,
    registerMcpHandlers,
    createMcpServer,
    createPackAwareMcpRegistry,
    registerPackAwareMcpHandlers
} from './mcp-server.js';

// Lego PostgreSQL + pgvector Pool, Migrations & Cosine Search Bricks (@krusch/toolkit/pg)
export {
    DEFAULT_ALLOWED_PG_FUNCTIONS,
    assertSafePgIdentifier,
    assertSafeReadOnlySql,
    buildPgConnectionString,
    createPgPool,
    runSqlMigrations,
    pgVectorSearch,
    executeReadOnlySql
} from './pg.js';

// Lego Runtime Catalog, Zero-LLM Archetype Blueprints & Boilerplate Auditor (@krusch/toolkit/catalog)
export {
    RUNTIME_BRICKS,
    PROJECT_ARCHETYPES,
    listLegoBricks,
    getLegoBrick,
    listArchetypes,
    getArchetype,
    auditBoilerplateText,
    scoreLegoBrickCoverage
} from './catalog.js';

// Lego Web-Standards Edge Router, SSE & KV Store Bricks (@krusch/toolkit/edge)
export {
    edgeOkEnvelope,
    edgeErrorEnvelope,
    edgeCorsHeaders,
    edgeJsonResponse,
    edgeOkResponse,
    edgeErrorResponse,
    readBoundedEdgeJson,
    edgeSseResponse,
    createEdgeKvJsonStore,
    createEdgeRouter
} from './edge.js';

// Lego Constant-Time Webhook HMAC & Bearer Verification Bricks (@krusch/toolkit/webhooks)
export {
    constantTimeEqual,
    signWebhookHmac,
    verifySlackSignature,
    verifyGithubSignature,
    verifyStripeSignature,
    verifyBearerToken
} from './webhooks.js';

// Lego Single-Instance Lockfile, Daemon Signal & CLI Envelope Bricks (@krusch/toolkit/cli)
export {
    withSingleInstanceLock,
    attachDaemonSignals,
    appendJsonlRecord,
    defineCli
} from './cli.js';

// Lego Zero-Native-Addon node:sqlite, FTS5 Escaping & Hybrid RRF Bricks (@krusch/toolkit/sqlite)
export {
    DatabaseSync,
    isSqliteCorruptionError,
    openSqliteDb,
    escapeFts5Query,
    fuseRrfResults
} from './sqlite.js';

// Lego DNS-Rebinding-Safe SSRF safeFetch, Bounded Rate Limiter & Outbound Scrubber Bricks (@krusch/toolkit/security)
export {
    isPrivateOrReservedIp,
    validateOutboundUrl,
    safeFetch,
    createRateLimiter,
    createTieredRateLimiter,
    DEFAULT_SCRUB_MARKERS,
    scrubSensitiveText,
    scrubSensitiveData,
    scrubPrivateNetworkStrings,
    readTextWithTimeout,
    readJsonWithTimeout,
    DEFAULT_NON_SECRET_ENV_KEYS,
    extractSecretEnv,
    createSecretValueMasker,
    MaskedExecutionError,
    PORTAL_ONLY_ACTIONS,
    MODEL_ATTRIBUTION_PURPOSES,
    deriveSigningKeyId,
    narrowCapabilityAuthority,
    mintCapabilityToken,
    verifyCapabilityToken,
    hashAttributionActor,
    buildModelAttributionHeaders,
    withModelRequestContext,
    getModelRequestContext,
    assertSafeOutboundText,
    sanitizeOutboundProse
} from './security.js';

// Lego Cross-Repo Rule-of-3 Scout Engine (@krusch/toolkit/lego-scout)
export {
    CANDIDATE_PATTERN_SIGNATURES,
    formatPortableProjectPath,
    scoutHomelabLegoCandidates
} from './lego-scout.js';

// Lego Composable Schema Builder, Zod Adapter & MCP JSON Schema Compiler (@krusch/toolkit/schema)
export {
    s,
    toJsonSchema,
    validateSchema,
    validatePayload,
    createSchemaMiddleware
} from './schema.js';

// Lego Byte-Bounded Multipart Upload, Filename Sanitizer & Magic-Byte MIME Guard (@krusch/toolkit/upload)
export {
    sanitizeUploadFilename,
    sniffMimeMagic,
    verifyUploadMime,
    parseBoundedMultipart,
    DEFAULT_SAFE_ZIP_LIMITS,
    CAPTURE_EXIF_HEAD_BYTES,
    inspectSafeZipArchive,
    readJpegCaptureExif
} from './upload.js';

// Lego Multi-Tier LLM Cascade, Single-Flight Circuit Breaker & Burst Probe (@krusch/toolkit/cascade)
export {
    DEFAULT_FLEET_CASCADE_TIERS,
    THREE_CHAIR_BANDIT_TIERS,
    createTierCircuitBreaker,
    selectCascadeTier,
    probeBurstEndpoint,
    executeWithCascadeFallback
} from './cascade.js';

// Lego Isomorphic WAV PCM16, Whisper STT & TTS Audio Modality Bricks (@krusch/toolkit/audio)
export {
    encodeWavPcm16,
    parseWavHeader,
    transcribeWhisperAudio,
    synthesizeSpeechAudio
} from './audio.js';

// Lego Zero-Dependency Isomorphic Safe YAML 1.2 Core & Authority-Pack Bricks (@krusch/toolkit/yaml)
export {
    DEFAULT_YAML_LIMITS,
    parseSafeYaml,
    stringifySafeYaml,
    validateYamlConfig,
    loadSafeYamlPack
} from './yaml.js';

// Turn-0 Grounded, Scale-Aware, Low-Tool-Call Harness Bricks (@krusch/toolkit/grounded-harness)
export {
    SCALE_TIERS,
    GEMINI_TOOL_RETRIEVAL_MODELS,
    inferModelScaleMetadata,
    resolveScaleProfile,
    buildScaleAwareDirective,
    measureToolSchemaSavings,
    isGeminiToolRetrievalSupported,
    resolveAutoPinnedToolNames,
    deriveToolShortDescription,
    buildGeminiInteractionsTools,
    validateGeminiStatelessToolHistory,
    createToolBudgetGate,
    createDeltaContextTracker,
    buildSafeGeminiToolConfig,
    normalizeCodeSnippetForHash,
    inspectOutputDefects,
    detectDatasetSchemaHazards,
    formatTimeoutWithPartialStdout,
    runAsyncWithPartialStdout,
    evaluateMutationStallGuard,
    evaluateSourceFingerprintDrift,
    auditInfallibleAssertions,
    createGroundedHarnessLoop,
    createOneShotSoftRefusalGate,
    detectJoinFanoutRisk,
    createReactLoopDiscipline,
    routeMidTurnMessage,
    createPeerWakeGuard,
    redactAndBoundSummary,
    SANDBOX_LOAD_DEFAULTS,
    shellQuoteSingle,
    wrapCommandWithLoadProbe,
    extractLoadSample,
    formatSandboxLoadAlert,
    suggestClosestNames,
    lintAgentScriptPreflight,
    PERF_TIMING_UNITS,
    PERF_STRUCTURAL_UNITS,
    PERF_BUDGET_DEFAULTS,
    computeNearestRankPercentile,
    summarizePerfSamples,
    combinePerfRuns,
    detectNoisyPerfHost,
    evaluatePerfRegression,
    evaluatePerfBudgetGate,
    TOOL_OUTPUT_DEFECT_CODES,
    validateToolOutputContract,
    evaluateSnapshotUpdateCommand,
    inspectRecursiveDeleteSymlinks,
    createDeterministicStepMeter,
    SPATIAL_GROUNDING_DEFAULTS,
    compileSpatialRoomModel,
    projectPlanPointToSvg,
    auditSpatialLayoutContainment,
    compileSpatialCameraPrompt,
    DEFAULT_STRUCTURAL_DESIGN_AXES,
    evaluateStructuralAxesDiversity,
    BATCH_RENDER_GATE_CODES,
    VALID_BATCH_RENDER_GATES,
    validateRenderBatchDryRun,
    createPilotSpendBatchGate,
    SPATIAL_CAPTURE_DEFAULTS,
    INPUT_SUITABILITY_ISSUE_CODES,
    arkitWorldFromCameraToOpenCv,
    openCvPointToYUpWorld,
    openCvCameraFromWorldToYUpViewer,
    projectWorldPointToPixel,
    validateCameraTrajectory,
    estimateMotionBlurPixels,
    createTrackingSettleGate,
    createContinuousScanSampler,
    evaluateInputSuitabilityGate
} from './grounded-harness.js';

// Shrink-Only Import-Layer & Runtime Cycle Ratchet (@krusch/toolkit/ast)
export {
    extractRuntimeImports,
    findRuntimeCycleGroups,
    evaluateLayerRules,
    evaluateImportRatchet,
    scanDirectoryImportGraph
} from './ast.js';

// Wave 7 Atomic Request Idempotency Lock, Payload Fingerprinting & Replay Cache (@krusch/toolkit/idempotency)
export {
    DEFAULT_IDEMPOTENCY_OPTIONS,
    normalizeIdempotencyKey,
    computePayloadFingerprint,
    createIdempotencyStore,
    withIdempotency,
    createIdempotencyMiddleware
} from './idempotency.js';

// Wave 7 Tamper-Evident SHA-256 Hash-Chained Compliance Ledger (@krusch/toolkit/audit-log)
export {
    GENESIS_AUDIT_HASH,
    canonicalizeAuditPayload,
    computeAuditEntryHash,
    verifyAuditChain,
    createAuditLog,
    resolveAuditHmacSecret
} from './audit-log.js';

// Wave 7 Deny-by-Default RBAC Policy Evaluator & Multi-Tenant IDOR Guard (@krusch/toolkit/rbac)
export {
    matchPermissionPattern,
    createRbacPolicy,
    assertTenantOwnership,
    evaluateAccess,
    createRbacGuard
} from './rbac.js';

// Wave 7 HMAC-Signed Keyset Cursor & Bounded Limit Pagination (@krusch/toolkit/pagination)
export {
    DEFAULT_PAGINATION_LIMITS,
    clampPageLimit,
    encodeCursor,
    decodeCursor,
    buildKeysetPage,
    paginateItems
} from './pagination.js';

// Portable 10-Language WebAssembly Tree-Sitter CST/AST Engine (@krusch/toolkit/treesitter)
export {
    TREE_SITTER_GRAMMAR_BY_EXTENSION,
    SUPPORTED_TREESITTER_EXTENSIONS,
    initTreeSitterRuntime,
    isTreeSitterReady,
    resolveTreeSitterLanguage,
    analyzeFileWithTreeSitter,
    extractTreeSitterSymbolsAndImports,
    auditPolicyBindingsWithTreeSitter
} from './treesitter.js';

// Disjoint Parallel Subagent File-Lease Wave Solver & Node 22 --permission Sandbox (@krusch/toolkit/parallel-planner)
export {
    DEFAULT_CHOKE_POINT_FILES,
    normalizeRelativeCodePath,
    planDisjointTaskWaves,
    runNodePermissionSandbox
} from './parallel-planner.js';

// Polyglot 10-Language Brownfield Hazard Scanner & GitHub Repo Normalizer (@krusch/toolkit/polyglot-audit)
export {
    normalizeGitHubRepoInput,
    auditPolyglotSource,
    auditPolyglotRepository,
    extractPolyglotDependencyEdges
} from './polyglot-audit.js';

// Fail-Closed Cross-Family Reviewer Verdict Parser (@krusch/toolkit/evaluator)
export {
    parseReviewerVerdictPayload
} from './evaluator.js';

// Multi-Programmer Validated Brick Exchange, Ed25519 Lineage Seal & Scoped Grants (@krusch/toolkit/brick-exchange)
export {
    DEFAULT_SANDBOX_TIMEOUT_MS,
    DEFAULT_SANDBOX_MAX_MEMORY_MB,
    MAX_BRICK_SOURCE_BYTES,
    MAX_BRICK_CHECKS,
    canonicalBrickHash,
    computeCanonicalHash,
    scanBrickSourceSafety,
    transpileBrickSourceToCjs,
    executeInBrickSandbox,
    runBrickVerificationGates,
    derivePublicKeyId,
    generateBrickSigningKeyPair,
    sealVerifiedBrick,
    verifyBrickBundle,
    canPublishBrick,
    canReceiveBrick,
    createBrickExchangeStore,
    tryBrickLocally,
    adoptBrickIntoRepo,
    auditRepoBrickLocks,
    renderBrickExchangeConsoleHtml,
    createBrickExchangeServer,
    BRICK_EXCHANGE_MCP_TOOLS,
    createBrickExchangeMcpServer,
    extractRepoAstGraph,
    analyzeBrickBlastRadius,
    planAgentFanOut,
    verifyTwoHopBlastRadius,
    sealBrick,
    runBrickRepairLoop,
    stageScoutCandidateSpecs,
    ONTOLOGY_STACKS,
    ONTOLOGY_DATA_PORTS,
    ONTOLOGY_CHANNELS,
    ONTOLOGY_MOE_PROFILES,
    CROSS_STACK_BRICK_EQUIVALENTS,
    CANONICAL_SHARED_TYPES,
    resolveCrossStackCatalogEquivalents,
    isWebStandardPureSource,
    parsePortReference,
    arePortsCompatible,
    normalizeBrickOntologyMetadata,
    checkOntologyCompatibility,
    surrogateOntologyVertexId,
    compileBrickOntologyGraph,
    syncBrickOntologyToHydra,
    traverseBrickOntology,
    applyFieldMapToSample,
    synthesizeBrickBinding
} from './brick-exchange.js';

// Sandboxed easi.run Chrome MCP Client & Small-Model Browser Policy Floor (@krusch/toolkit/easi)
export {
    DEFAULT_EASI_WATCH_BASE,
    DEFAULT_CHROME_OMNIBOX_MIN_Y,
    DEFAULT_EDITOR_TAIL_SELECTOR,
    MUTATING_EASI_TOOLS,
    DEFAULT_LOCAL_NAVIGATOR_TIERS,
    nextEasiCallId,
    normalizeEditorWhitespace,
    buildSimulatedEasiResponse,
    callEasiMcpTool,
    createEasiClient,
    extractSafeWebElements,
    resolveEasiChromeWindow,
    captureCompactUiState,
    stepSmallModelNavigator,
    executeValidatedUiDecision,
    readEditorTailDom,
    detectResumableChunkIndex,
    resolveBodyEditorClickPoint,
    streamContentEditableChunks,
    uploadFileViaChooser
} from './easi.js';

// Local Inference Runaway Watchdog, Optional-Field Retry & Official `agy` Usage Reader (@krusch/toolkit/inference-guard)
export {
    FIRST_CONTENT_TIMEOUT_MS,
    IDLE_TIMEOUT_MS,
    DEFAULT_REASONING_LIMIT_CHARS,
    WATCHDOG_DEFAULTS,
    OPTIONAL_INFERENCE_FIELDS,
    AGY_STRIPPED_ENV_KEYS,
    endsInLoop,
    createInferenceWatchdog,
    recoverRejectedOptionalField,
    parseAntigravityCliUsageOutput,
    readAntigravityUsageLimits
} from './inference-guard.js';


