/**
 * @krusch/toolkit — Root Barrel TypeScript Declarations (`INV-LEGO-11`)
 *
 * Re-exports every symbol exported by `lib/index.js` plus the Wave-2
 * `edge`, `webhooks`, and `cli` runtime bricks, with `.js` relative specifiers
 * for strict `moduleResolution: "NodeNext"` compatibility.
 */

// Shared Envelopes (INV-LEGO-01)
export type {
    OkEnvelope,
    ErrorDetail,
    ErrorEnvelope,
    LegoEnvelope
} from './envelopes.js';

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
export type {
    LLMProvider,
    ThinkingLevel,
    LLMChatMessage,
    LLMConfig,
    LlmConfig,
    ChatOptions,
    LlmChatOptions,
    ChatFullResponse,
    ResolvedModelConfig
} from './llm.js';

// JSON Parsing
export { parseAIJson, safeParseJson } from './json-parse.js';

// Configuration
export {
    loadJsonConfig,
    createConfig,
    loadProjectConfig,
    envOr,
    envInt,
    envBool,
    validateRequired,
    selectPreferredNicEndpoint
} from './config.js';
export type { CreateConfigOptions } from './config.js';

// SQLite Database (Singleton WAL + Crash Recovery)
export {
    initDb,
    getDb,
    run,
    query,
    queryOne,
    exec,
    transaction,
    prepare,
    closeDb
} from './db.js';
export type {
    SqliteRunResult,
    SqliteStatement,
    SqliteDatabaseInstance,
    InitDbOptions
} from './db.js';

// Image Generation
export { createImageGenerator } from './imagen.js';

// Scheduling
export { createScheduler } from './scheduler.js';

// Authentication
export { createAuth } from './auth.js';
export type { AuthConfig, AuthUser, AuthHelper } from './auth.js';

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
export type {
    BrowserControlLease,
    InputRedactor,
    InputRedactorState,
    RecordPageVideoOptions,
    RecordPageVideoResult,
    ResponsiveBreakpoint,
    ScrollKeyframe
} from './browser.js';

// Multimodal Vision (Gemini 4 Argon ready)
export { callGeminiMedia, callGeminiMediaJson } from './vision.js';

// DBOS Swarm & Queue client
export { createDbosClient, DbosClient } from './dbos.js';
export type { DbosJobParams } from './dbos.js';

// Structured JSON Logger
export { setupLogging } from './log.js';
export type { SetupLoggingOptions, Logger } from './log.js';

// Scaffolder templates
export { scaffoldProject } from './scaffold.js';
export type { ScaffoldProjectOptions, ScaffoldProjectResultData } from './scaffold.js';

// Calculation Utilities
export {
    applyWaste,
    round2,
    contractorCost,
    customerPrice,
    calcDualPricing,
    findCatalogPrice,
    confidenceEnvelope
} from './calculator.js';
export type {
    DualPricingResult,
    ConfidenceFactorRange,
    ConfidenceEnvelopeResult
} from './calculator.js';

// Stage-Aware Context Pruning & Knowledge Boundary Routing
export {
    prunePreRetrieval,
    prunePostRetrieval,
    prunePreSynthesis,
    createContextPruner,
    shouldActivateMemory,
    createKnowledgeBoundaryRouter
} from './prune.js';

// Specification-First Convergence & Test-Driven Reasoning Engine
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

// Knowledge Invalidation & Artifact-Anchored Verification EA-Graph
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
export type {
    MergeConflictReason,
    KnowledgeTriple,
    PredicateShapeConstraint,
    ShapeAwareThreeWayMergeResult
} from './memory-invalidation.js';

// SKILLER & Executable Code Knowledge
export {
    extractSkillFromTrajectory,
    evaluateSkillTransfer,
    stageSkillForMonorepo,
    createExecutableSkillContract,
    routeDiverseSkills
} from './skiller.js';

// Trajectory Guard, Multi-Agent Mind Virus Shield & PIG Engine
export {
    createTrajectoryGuard,
    scoreTrajectoryProgress,
    evaluateFutileReasoning,
    sanitizeAgentMessage,
    checkGoalDrift,
    calculateIntelligenceEntropy,
    createPigEngine,
    evaluateMultiAgentResilience
} from './trajectory-guard.js';

// Hierarchical Spatial Knowledge Graph
export { SpatialKnowledgeGraph, SpatialNode, InfrastructureEdge } from './spatial-kg.js';

// Evidence-Backed Video Question Answering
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
export type {
    HydraWebhookVerifyOptions,
    HydraWebhookVerifiedData,
    BuildHydraContextStringOptions,
    HydraDbClientOptions,
    HydraMemoryInput,
    HydraAppKnowledgeInput,
    HydraQueryOptions,
    HydraFeedbackOptions
} from './hydradb.js';

// KruschGit REST & AST Dependency Graph Client (@krusch/toolkit/krusch-git)
export {
    KruschGitClient,
    createKruschGitClient,
    DEFAULT_KRUSCH_GIT_URL
} from './krusch-git.js';
export type {
    KruschGitClientOptions,
    KruschGitSearchCodeOptions,
    KruschGitSearchSymbolsOptions,
    KruschGitDependencyGraphOptions,
    KruschGitSymbolGraphResult
} from './krusch-git.js';

// Hydra-0: Action Flow for Generalist World Modeling & Control
export {
    HydraWorldModelEngine,
    ActionFlowVector,
    ActionFlowSequence,
    createHydraEngine
} from './hydra-action-flow.js';

// SparsePR: Training-Free Block-Sparse Video Attention & Partitioning
export {
    SparsePROptimizer,
    VideoTokenBlock,
    createSparsePROptimizer
} from './sparse-pr.js';

// PhysCaP: Physics-Informed Spatial Grounding & Code-as-Policy
export {
    PhysicsConstraintEvaluator,
    PhysCaPPolicyGenerator,
    PHYSICAL_CODES_AND_LIMITS,
    createPhysCaPGenerator
} from './physcap-policy.js';

// Matterport Spatial Importer & Digital Twin Fusion Engine
export {
    MatterportImporter,
    MatterportSweepStation,
    MatterportMeshMetadata,
    createMatterportImporter
} from './matterport-importer.js';

// SKILL.state: Scalable Long-Horizon Agent Skills & Bounded State Manager
export { createSkillStateManager, calculateSkillStateSavings } from './skill-state.js';
export type { SkillStateSavingsResult } from './skill-state.js';

// Second Thought: Parallel Auxiliary Reasoning during Tool Execution
export { createSecondThoughtEngine } from './second-thought.js';

// Persistent Q4 KV Cache Manager & Policy-Driven Runtime Layer
export {
    createKvCacheManager,
    calculateKvCacheMetrics,
    calculateGvaFootprint,
    createGvaAllocator
} from './kv-cache-manager.js';

// Diverse Hypothesis Deliberation (DHD) & Trajectory Value Engine
export { extractTrajectoryValue, evaluateDHDConsensus } from './dhd-deliberation.js';

// ModularRSI & Continual RSI via Self-Improvement Memory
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
export type {
    RsiModuleName,
    SimTransferMode,
    SimContextMode,
    SpliceTriggerReason,
    DetourEfficiencyClass,
    SimAttemptRecord,
    SimProblemEntry,
    SimJsonRecord,
    SimFoldedAttemptSummary,
    SimPruneLessonsResult,
    SelfImprovementMemory,
    SoftHurtDecision,
    CriterionVerdictInput,
    CriterionRegretEntry,
    PairedCriterionRegretResult,
    TaskScoreInput,
    SoftHurtGateOptions,
    SoftHurtGateResult,
    RejectionLedgerEntry,
    RejectionLedgerJson,
    RejectionLedger,
    RolloutGroupSummary,
    AllFailRolloutGroupsResult,
    TrajectoryTurnInput,
    SplicePointLocalizationResult,
    ContinuationTaskCorrelationResult,
    SpliceOptionContinuationInput,
    ScoredSpliceOption,
    ScoreSpliceOptionsResult,
    DetourTrajectoryMetricsInput,
    DetourTrajectoryMetricsResult,
    DetourCohortSummaryResult,
    KnowledgeChainStepSpec,
    KnowledgeDirectionSpec,
    KnowledgeChainCoverageResult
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
export type {
    ArchitecturalSheetClassification,
    BlueprintCropClassification,
    CalibrationFitResult,
    CalibrationProfile,
    CalibrationRow,
    CompiledDecisionGraph,
    DecideOptions,
    DecideResult,
    DecisionGraphCondition,
    DecisionGraphNodeSpec,
    DecisionGraphRunOptions,
    DecisionGraphRunResult,
    DecisionGraphSpec,
    EscalatePolicy,
    EscalationRecord,
    EscalationStep,
    EscalationStepContext,
    EscalationStepHandler,
    JobsitePhotoClassification,
    LowConfidencePolicy,
    SystemOneImageInput,
    SystemOneOptions,
    SystemOneQuestion,
    SystemOneResult,
    ThinkingBudgetGate,
    ThinkingBudgetGateOptions,
    ThinkingBudgetGateResult
} from './decide.js';

// Beyond Parameters: Virtual Logical Depth (VLD) Scaling Laws & Fixed-Point Engine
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
export type {
    EmbeddingModelProfile,
    EmbeddingMode,
    EmbeddingDomain,
    FormatEmbeddingInputOptions,
    EmbedOptions,
    ChunkTextOptions,
    ScopedEmbeddingsClient
} from './embeddings.js';

// Canonical Coding-Agent Harness Engineering Primitives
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
export type {
    CoChangeRule,
    CoChangeViolation,
    CompiledSafeGlob
} from './git-alignment.js';

// Source-Preserving Episodic Retrieval & Append-Only Memory Primitives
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
export type {
    TokenWithOffset,
    ConversationTurnInput,
    SerializedConversationTurn,
    ConversationWindow,
    RagBaselineFinding,
    RagBaselineAuditResult,
    NormalizedAppendOnlyWriteOp,
    MutationStreamAuditResult,
    RerankedWindow,
    ReaderEvidenceEntry,
    AssembledReaderEvidence,
    RawRagRetrieveResult,
    RawRagIndexOptions,
    RawRagIndex,
    HeterogeneousRecallEntry,
    FuseHeterogeneousRecallOptions,
    FusedRecallFact,
    FusedHeterogeneousRecallResult,
    ShownRecallItem,
    RecallDeltaSnapshot,
    RecallProviderOutcome,
    ComputeRecallDeltaOptions,
    RecallDeltaResult,
    CorpusInformationIndex,
    CorpusInformationIndexOptions,
    InformationTheoreticCandidateInput,
    InformationTheoreticBreakdown,
    InformationTheoreticRerankedCandidate,
    InformationTheoreticRerankOptions,
    DocumentFrequencyIndex,
    DocumentFrequencyLookup,
    PremiseGateOptions,
    PremiseGateResult,
    EpistemicPostprocInput,
    EpistemicPostprocOptions,
    EpistemicPostprocResult,
    ChannelLedgerCharge,
    ChannelLedgerEntry,
    ChannelLedgerSnapshot,
    ChannelLedger,
    ChannelLedgerOptions,
    DisplaceEvidenceOptions,
    DisplaceEvidenceResult,
    ConstraintRelaxationEvaluators,
    ConstraintRelaxationOptions,
    ConstraintRelaxationResult,
    DualDateFactRecord,
    DualDateRenderOptions,
    DualDateRenderResult,
    GovernedTopicDagOptions,
    GovernedTopicSnapshotEntry,
    GovernedTopicDagSnapshot,
    GovernedTopicDag,
    EntityMergeProposalOptions,
    EntityMergeProposal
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
export type {
    NextFunction,
    HttpLoggerLike,
    BoundedJsonBodyOptions,
    HealthCheckResult,
    HealthCheckFn,
    ExpressBricksOptions,
    ExpressBricks,
    ApiRouteContext,
    ApiRouteHandler,
    CreateApiServerOptions,
    CleanupFn,
    GracefulShutdownOptions,
    GracefulShutdownHandle,
    ClosableServerLike,
    ReadinessProbeResult,
    ReadinessProbeSpec,
    CompositeReadinessOptions,
    CompositeReadinessData
} from './http.js';

// Lego Server-Sent Events (SSE) & AbortController Streaming Bricks (@krusch/toolkit/streaming)
export { sseResponse, streamChat } from './streaming.js';
export type {
    SseResponseOptions,
    SseStreamHandle,
    CustomStreamChatFn,
    StreamChatOptions,
    StreamChatResult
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
export type {
    McpToolAnnotations,
    McpInputSchema,
    McpToolInput,
    McpToolDefinition,
    McpTextContent,
    McpToolResult,
    ToolArgsValidationResult,
    McpToolHandler,
    RegisterMcpHandlersOptions,
    CreateMcpServerOptions,
    DisconnectedMcpServerHandle,
    DefineReadinessMcpToolOptions,
    McpToolPackInput,
    NormalizedMcpToolPack,
    PackChangeEvent,
    CreatePackAwareMcpRegistryOptions,
    EnablePackSuccessResult,
    UnknownPackResult,
    EnablePackResult,
    DisablePackSuccessResult,
    DisablePackResult,
    CoreToolBudgetReport,
    PackAwareMcpRegistryState,
    PackAwareMcpRegistry,
    PackAwareMcpServerHandle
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
export type {
    PgConnectionConfig,
    PgQueryResult,
    PgQueryableClient,
    PgPoolOptions,
    PgPoolWrapper,
    SqlMigration,
    PgVectorSearchOptions,
    SafeReadOnlySqlOptions,
    ExecuteReadOnlySqlOptions,
    ExecuteReadOnlySqlData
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
export type {
    LegoRuntime,
    LegoBrick,
    ProjectArchetypeRenderOptions,
    ProjectArchetype,
    BoilerplateFinding,
    BoilerplateAuditData,
    LegoCoverageFileEntry,
    ScoreLegoBrickCoverageOptions,
    BoilerplateFileFinding,
    LegoBrickCoverageData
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
export type {
    EdgeHeadersInput,
    EdgeJsonResponseOptions,
    EdgeErrorResponseOptions,
    ReadBoundedEdgeJsonOptions,
    ReadBoundedEdgeJsonResult,
    EdgeSseDoneObject,
    EdgeSseErrorObject,
    EdgeSseHandle,
    EdgeSseOptions,
    EdgeKvListKey,
    EdgeKvListResult,
    EdgeKvNamespaceLike,
    CreateEdgeKvJsonStoreOptions,
    EdgeKvPutOptions,
    EdgeKvListOptions,
    EdgeKvJsonStore,
    EdgeHealthCheckContext,
    EdgeHealthCheckFn,
    EdgeRouteContext,
    EdgeRouteHandler,
    EdgeRouteSpec,
    EdgeRouteEntry,
    CreateEdgeRouterOptions,
    EdgeRouter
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
export type {
    WebhookRawBytes,
    SignWebhookHmacOptions,
    VerifySlackSignatureOptions,
    SlackVerifiedData,
    VerifyGithubSignatureOptions,
    GithubVerifiedData,
    VerifyStripeSignatureOptions,
    StripeVerifiedData,
    VerifyBearerTokenOptions,
    BearerVerifiedData
} from './webhooks.js';

// Lego Single-Instance Lockfile, Daemon Signal & CLI Envelope Bricks (@krusch/toolkit/cli)
export {
    withSingleInstanceLock,
    attachDaemonSignals,
    appendJsonlRecord,
    defineCli
} from './cli.js';
export type {
    SingleInstanceLockContext,
    SingleInstanceLockOptions,
    SingleInstanceLockData,
    SingleInstanceLockHeldDetails,
    AttachDaemonSignalsOptions,
    DaemonSignalsHandle,
    AppendJsonlResult,
    CliOptionSpec,
    CliIoStreams,
    CliCommandContext,
    CliCommandHandler,
    CliCommandSpec,
    CliCommandEntry,
    DefineCliConfig,
    CliRunResult,
    CliRunner
} from './cli.js';

// Lego Zero-Native-Addon node:sqlite, FTS5 Escaping & Hybrid RRF Bricks (@krusch/toolkit/sqlite)
export {
    DatabaseSync,
    isSqliteCorruptionError,
    openSqliteDb,
    escapeFts5Query,
    fuseRrfResults
} from './sqlite.js';
export type {
    NodeSqliteRunResult,
    NodeSqliteStatementLike,
    NodeSqliteOpenOptions,
    NodeSqliteDatabaseLike,
    SqliteSynchronousMode,
    OpenSqliteDbOptions,
    SqliteRunOutcome,
    SqliteHealthOkData,
    SqliteHealthErrorDetails,
    SqliteDbHandle,
    EscapeFts5QueryOptions,
    FuseRrfOptions,
    RrfScoredItem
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
export type {
    IpClassificationOptions,
    DnsLookupEntry,
    DnsLookupResult,
    DnsLookupFn,
    ValidateOutboundUrlOptions,
    ValidatedOutboundUrlData,
    SsrfErrorDetails,
    SafeFetchOptions,
    SafeFetchData,
    CreateRateLimiterOptions,
    RateLimitAllowedData,
    RateLimitErrorDetails,
    RateLimitHeaders,
    RateLimitConsumeResult,
    RateLimitNextFn,
    RateLimitMiddlewareOptions,
    RateLimitMiddleware,
    RateLimitEdgeCheckOptions,
    RateLimitEdgeAllowedResult,
    RateLimitEdgeBlockedResult,
    RateLimitEdgeCheckResult,
    RateLimiter,
    RateLimitRefundResult,
    TieredRateLimitTierConfig,
    CreateTieredRateLimiterOptions,
    TieredRateLimitConsumeResult,
    TieredRateLimiter,
    ScrubMarkers,
    ScrubTextOptions,
    ScrubDataOptions,
    ReadableResponseInput,
    SecretEnvFieldDescriptor,
    ExtractSecretEnvOptions,
    CreateSecretValueMaskerOptions,
    SecretValueMasker,
    NarrowedCapabilityAuthorityResult,
    MintCapabilityTokenOptions,
    VerifyCapabilityTokenOptions,
    VerifiedCapabilityTokenResult,
    ModelRequestContext,
    BuildModelAttributionHeadersOptions,
    AssertSafeOutboundTextOptions,
    SafeOutboundTextData,
    SanitizeOutboundProseOptions
} from './security.js';

// Lego Cross-Repo Rule-of-3 Scout Engine (@krusch/toolkit/lego-scout)
export {
    CANDIDATE_PATTERN_SIGNATURES,
    formatPortableProjectPath,
    scoutHomelabLegoCandidates
} from './lego-scout.js';
export type {
    CandidatePatternRuntime,
    CandidatePatternCategory,
    CandidateClusterStatus,
    CandidatePatternSignature,
    ScoutHomelabOptions,
    AdoptionFindingSummary,
    CandidateClusterSummary,
    LegoScoutData
} from './lego-scout.js';

// Wave 4 Schema Contract Validation & MCP JSON Schema Compiler (@krusch/toolkit/schema)
export {
    s,
    toJsonSchema,
    validateSchema,
    validatePayload,
    createSchemaMiddleware
} from './schema.js';
export type {
    SchemaStringFormat,
    SchemaPrimitive,
    SchemaIssue,
    SchemaValidationErrorDetails,
    SafeParseSuccess,
    SafeParseFailure,
    SafeParseResult,
    JsonSchemaObject,
    SchemaParseOptions,
    SchemaNode,
    ZodLikeIssue,
    ZodLikeSchema,
    SchemaInput,
    InferSchema,
    InferObjectShape,
    StringSchemaOptions,
    NumberSchemaOptions,
    IntegerSchemaOptions,
    BooleanSchemaOptions,
    LiteralSchemaOptions,
    EnumSchemaOptions,
    ArraySchemaOptions,
    ObjectSchemaOptions,
    RecordSchemaOptions,
    UnionSchemaOptions,
    AnySchemaOptions,
    SchemaBuilderNamespace,
    ValidateSchemaOptions,
    SchemaMiddlewareSource,
    SchemaMiddlewareOptions,
    SchemaMiddlewareNext,
    SchemaMiddlewareHandler
} from './schema.js';

// Wave 4 Byte-Bounded Multipart Upload & Magic-Byte MIME Guard (@krusch/toolkit/upload)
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
export type {
    SniffedMimeType,
    SanitizeFilenameOptions,
    VerifyUploadMimeOptions,
    VerifiedUploadMimeData,
    UploadErrorDetails,
    ParsedUploadFile,
    ParsedMultipartData,
    MultipartBufferInput,
    MultipartInput,
    ParseBoundedMultipartOptions,
    SafeZipLimits,
    SafeZipIssueCode,
    SafeZipIssue,
    SafeZipEntry,
    SafeZipSkippedEntry,
    SafeZipInspectionData,
    InspectSafeZipOptions,
    JpegCaptureExif,
    ReadJpegCaptureExifOptions
} from './upload.js';

// Wave 4 Multi-Tier LLM Cascade, Single-Flight Circuit Breaker & Burst Probe (@krusch/toolkit/cascade)
export {
    DEFAULT_FLEET_CASCADE_TIERS,
    THREE_CHAIR_BANDIT_TIERS,
    createTierCircuitBreaker,
    selectCascadeTier,
    probeBurstEndpoint,
    executeWithCascadeFallback
} from './cascade.js';
export type {
    CascadeProvider,
    CascadeTierId,
    CascadeTierDescriptor,
    ResolvedCascadeTier,
    CircuitState,
    CreateTierCircuitBreakerOptions,
    CircuitBreakerGateResult,
    CircuitBreakerTierState,
    TierCircuitBreaker,
    SelectCascadeTierOptions,
    CascadeSelectionReason,
    SelectCascadeTierData,
    SelectCascadeTierErrorDetails,
    ProbeBurstEndpointOptions,
    ProbeBurstEndpointData,
    ProbeBurstErrorDetails,
    CascadeAttemptContext,
    CascadeExecutorFn,
    CascadeSkippedAttempt,
    CascadeExecutedAttempt,
    CascadeAttemptRecord,
    ExecuteWithCascadeOptions,
    ExecuteWithCascadeData,
    ExecuteWithCascadeErrorDetails
} from './cascade.js';

// Wave 4 Isomorphic WAV, Whisper STT & Speech Synthesis Modality (@krusch/toolkit/audio)
export {
    encodeWavPcm16,
    parseWavHeader,
    transcribeWhisperAudio,
    synthesizeSpeechAudio
} from './audio.js';
export type {
    EncodeWavPcm16Options,
    WavHeaderData,
    ParseWavHeaderOptions,
    WhisperSegment,
    WhisperTranscriptionData,
    TranscribeWhisperAudioOptions,
    TtsResponseFormat,
    SynthesizeSpeechData,
    SynthesizeSpeechAudioOptions
} from './audio.js';

// Wave 6 Isomorphic Safe YAML 1.2 Core & Authority-Pack Loader (@krusch/toolkit/yaml)
export {
    DEFAULT_YAML_LIMITS,
    parseSafeYaml,
    stringifySafeYaml,
    validateYamlConfig,
    loadSafeYamlPack
} from './yaml.js';
export type {
    YamlByteInput,
    YamlLimits,
    ParseSafeYamlOptions,
    ParsedSafeYamlData,
    StringifySafeYamlOptions,
    StringifySafeYamlData,
    ValidateYamlConfigOptions,
    ValidateYamlConfigData,
    LoadSafeYamlPackOptions,
    LoadedSafeYamlPackData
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
export type {
    ScaleTier,
    ModelScaleHints,
    InferredModelScaleMetadata,
    ResolveScaleProfileOptions,
    ScaleProfile,
    ToolSchemaSavings,
    GeminiToolRetrievalMode,
    AutoPinnedToolNamesResult,
    DeriveToolShortDescriptionOptions,
    GeminiRemoteMcpServerConfig,
    GeminiFunctionDeclarationEntry,
    GeminiServerToolSearchEntry,
    GeminiClientToolSearchEntry,
    GeminiToolSearchEntry,
    GeminiMcpServerToolEntry,
    GeminiInteractionsToolEntry,
    GeminiClientToolSearchCallInput,
    GeminiClientToolSearchResultStep,
    BuildGeminiInteractionsToolsOptions,
    GeminiInteractionsToolCompilation,
    StatelessToolHistoryDefectCode,
    StatelessToolHistoryDefect,
    StatelessToolHistoryValidationResult,
    ToolBudgetGateOptions,
    ToolBudgetGate,
    DeltaContextTrackerOptions,
    DeltaChunkCandidate,
    DeltaFilterResult,
    DeltaContextMetrics,
    DeltaContextTracker,
    GeminiFunctionCallingConfig,
    GeminiToolConfig,
    BuildSafeGeminiToolConfigOptions,
    OutputDefectCode,
    OutputDefect,
    InspectOutputDefectsInput,
    InspectOutputDefectsResult,
    DetectDatasetSchemaHazardsInput,
    DatasetSchemaHazardsResult,
    FormatTimeoutOptions,
    TimeoutWithPartialStdoutResult,
    AsyncPartialStdoutContext,
    RunAsyncWithPartialStdoutOptions,
    RunAsyncWithPartialStdoutSuccess,
    MutationStallState,
    EvaluateMutationStallGuardOptions,
    MutationStallGuardResult,
    SourceDriftStatus,
    DriftedSourceFile,
    EvaluateSourceFingerprintDriftOptions,
    SourceFingerprintDriftResult,
    InfallibleAssertionLanguage,
    InfallibleAssertionKind,
    InfallibleAssertionFinding,
    AuditInfallibleAssertionsOptions,
    InfallibleAssertionsAuditResult,
    AuditedFileInput,
    GroundedHarnessLoopOptions,
    CompilePromptOptions,
    CompilePromptData,
    EvaluateTurnInput,
    EvaluateTurnData,
    InterceptDecision,
    InterceptToolOptions,
    InterceptToolCallData,
    RecordToolOutcomeOptions,
    RecordToolOutcomeData,
    VerifyStopAction,
    VerifyStopTurnState,
    VerifyStopData,
    GroundedHarnessStats,
    GroundedHarnessLoop,
    OneShotSoftRefusalGateOptions,
    OneShotSoftRefusalInput,
    OneShotSoftRefusalAction,
    OneShotSoftRefusalResult,
    OneShotSoftRefusalMetrics,
    OneShotSoftRefusalGate,
    JoinFanoutAggregateSpec,
    JoinFanoutTableSpec,
    JoinFanoutColumnProfile,
    JoinFanoutTableProfile,
    DetectJoinFanoutRiskInput,
    JoinFanoutWarning,
    DetectJoinFanoutRiskResult,
    ReactLoopDisciplineOptions,
    ReactLoopCallAction,
    ReactLoopBeforeCallResult,
    ReactLoopRecordedObservation,
    ReactLoopValidateAnswerInput,
    ReactLoopValidateAnswerResult,
    ReactLoopNoToolTurnResult,
    ReactLoopDisciplineState,
    ReactLoopDiscipline,
    IncomingMidTurnMessage,
    LiveTurnDescriptor,
    MidTurnRoutingPreferences,
    MidTurnRouteAction,
    MidTurnRouteDecision,
    PeerWakeGuardOptions,
    PeerWakeCheckResult,
    PeerWakeGuard,
    RedactedBoundedSummaryResult,
    SandboxLoadDefaults,
    SandboxLoadSample,
    ExtractedLoadSampleResult,
    FormatSandboxLoadAlertOptions,
    ScriptForbiddenPatternRule,
    ScriptReadRequirementRule,
    LintAgentScriptPreflightOptions,
    ScriptPreflightFinding,
    ScriptPreflightResult,
    PerfBudgetUnit,
    PerfTolerance,
    PerfSampleSummary,
    PerfHostSnapshot,
    PerfHostReport,
    PerfMetricBudgetSpec,
    PerfInvariantSpec,
    PerfBudgetConfig,
    PerfMetricVerdict,
    PerfRegressionVerdict,
    PerfBaselineBundle,
    EvaluatePerfBudgetGateInput,
    PerfMetricGateEntry,
    PerfInvariantGateEntry,
    PerfBudgetGateReport,
    ToolOutputDefectCode,
    ToolOutputContractDefect,
    ToolOutputNumericRangeSpec,
    ToolOutputCitationSpec,
    ToolOutputSumConsistencyRule,
    ToolOutputContractSpec,
    ToolOutputContractValidationResult,
    SnapshotUpdateRunner,
    AllowedScopedSnapshotUpdate,
    EvaluateSnapshotUpdateOptions,
    SnapshotUpdateEvaluationResult,
    InspectRecursiveDeleteSymlinksOptions,
    RecursiveDeleteSymlinkInspectionResult,
    DeterministicStepMeterOptions,
    StepLimitDiagnostic,
    DrawingLimitDiagnostic,
    OutOfRangeCoordinateDiagnostic,
    DeterministicStepMeterDiagnostic,
    ChargeStepsResult,
    ChargeOutputResult,
    CheckCoordinateResult,
    DeterministicStepMeterSnapshot,
    DeterministicStepMeter,
    Point2DTuple,
    SpatialWallInput,
    SpatialRoomShapeInput,
    SpatialOpeningInput,
    SpatialFeatureInput,
    SpatialRoomConfigInput,
    CompiledSpatialWall,
    CompiledSpatialOpening,
    CompiledSpatialFeature,
    SpatialRoomModel,
    ProjectPlanPointToSvgOptions,
    SvgProjectedPoint,
    SpatialContainmentDefectCode,
    SpatialLayoutItemInput,
    AuditSpatialLayoutContainmentOptions,
    SpatialContainmentDefect,
    SpatialWallAttribution,
    SpatialLayoutContainmentAuditResult,
    SpatialContainmentAuditResult,
    SpatialCameraViewConfig,
    CompileSpatialCameraPromptOptions,
    SpatialCameraPromptResult,
    StructuralDesignCandidateInput,
    EvaluateStructuralAxesDiversityOptions,
    StructuralAxesPairResult,
    StructuralAxesNearDuplicate,
    StructuralMissingAxisEntry,
    StructuralAxesDiversityResult,
    BatchRenderGateCode,
    BatchRenderApprovalGateName,
    RenderBatchDirectionSpec,
    RenderBatchViewSpec,
    RenderBatchDryRunSpec,
    RenderBatchDiagnosticItem,
    RenderBatchViewReport,
    RenderBatchForecast,
    RenderBatchDryRunResult,
    GateApprovalMetadata,
    PilotSpendBatchGateOptions,
    BatchTodoTaskInput,
    NormalizedBatchTodoTask,
    BatchOutcomeInput,
    PilotSpendBatchGateState,
    PilotSpendBatchGate,
    Matrix4x4RowMajor,
    Vec3Tuple,
    SpatialCaptureDefaults,
    InputSuitabilityIssueCode,
    PinholeIntrinsics,
    ProjectedWorldPixelResult,
    CameraTrajectoryIssue,
    ValidateCameraTrajectoryOptions,
    ValidateCameraTrajectoryResult,
    MotionBlurEstimateParams,
    MotionBlurEstimateResult,
    TrackingSettleGatePolicy,
    TrackingSettleFrameInput,
    TrackingSettleObservation,
    TrackingSettleGate,
    ContinuousScanSamplerPolicy,
    ContinuousScanCandidate,
    ContinuousScanDecision,
    ContinuousScanSamplerStats,
    ContinuousScanSampler,
    InputSuitabilityIssue,
    InputSuitabilityFixOption,
    InputSuitabilitySignals,
    InputSuitabilityPolicy,
    InputSuitabilityResult
} from './grounded-harness.js';

// Shrink-Only Import-Layer & Runtime Cycle Ratchet (@krusch/toolkit/ast)
export {
    extractRuntimeImports,
    findRuntimeCycleGroups,
    evaluateLayerRules,
    evaluateImportRatchet,
    scanDirectoryImportGraph
} from './ast.js';
export type {
    RuntimeImportSpecifier,
    ExtractRuntimeImportsOptions,
    DependencyGraphInput,
    LayerNodeMatcher,
    ImportLayerRule,
    ImportRatchetBaseline,
    EvaluateImportRatchetInput,
    ImportRatchetReport,
    ScanDirectoryImportGraphOptions,
    ScannedImportGraph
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
export type {
    DefaultIdempotencyOptions,
    IdempotencyErrorDetails,
    NormalizeIdempotencyKeyOptions,
    NormalizedIdempotencyKeyData,
    ComputePayloadFingerprintOptions,
    PayloadFingerprintData,
    CreateIdempotencyStoreOptions,
    IdempotencyStoreBeginOptions,
    IdempotencyAcquiredData,
    IdempotencyReplayData,
    IdempotencyBeginData,
    IdempotencyStoreCommitOptions,
    IdempotencyCommitData,
    IdempotencyStoreReleaseOptions,
    IdempotencyReleaseData,
    IdempotencyInFlightRecord,
    IdempotencyCompletedRecord,
    IdempotencyRecordSnapshot,
    IdempotencyStore,
    WithIdempotencyOptions,
    IdempotencyHandlerContext,
    IdempotencyHandlerFn,
    WithIdempotencyData,
    IdempotencyNextFn,
    IdempotencyRequestContext,
    CreateIdempotencyMiddlewareOptions,
    IdempotencyMiddleware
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
export type {
    AuditOutcome,
    AuditEntryInput,
    AuditAppendRecord,
    AuditEntry,
    CanonicalizeAuditPayloadOptions,
    CanonicalizeAuditPayloadData,
    ComputeAuditEntryHashOptions,
    ComputeAuditEntryHashData,
    VerifyAuditChainOptions,
    VerifyAuditChainData,
    AuditAppendOptions,
    AuditAppendData,
    AuditQueryFilters,
    AuditQueryData,
    AuditTailSnapshot,
    CreateAuditLogOptions,
    AuditLogHandle
} from './audit-log.js';

// Wave 7 Deny-by-Default RBAC Policy Evaluator & Multi-Tenant IDOR Guard (@krusch/toolkit/rbac)
export {
    matchPermissionPattern,
    createRbacPolicy,
    assertTenantOwnership,
    evaluateAccess,
    createRbacGuard
} from './rbac.js';
export type {
    RbacErrorCode,
    RbacRoleDefinition,
    RbacPolicyDefinition,
    CreateRbacPolicyOptions,
    CompiledRbacRolePermissions,
    RbacSubject,
    RbacErrorDetails,
    AssertTenantOwnershipOptions,
    TenantOwnershipData,
    EvaluateAccessOptions,
    AccessGrantData,
    RbacPolicy,
    RbacPermissionInput,
    RbacAuditEvent,
    CreateRbacGuardOptions,
    RbacGuardNext,
    RbacGuardMiddleware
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
export type {
    PaginationDirection,
    PaginationLimits,
    ClampPageLimitOptions,
    EncodeCursorOptions,
    EncodedCursorData,
    DecodeCursorOptions,
    DecodedCursorData,
    KeysetCursorPayload,
    BuildKeysetPageOptions,
    KeysetPageInfo,
    KeysetPageData,
    PaginateItemsOptions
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
export type {
    TreeSitterGrammarName,
    InitTreeSitterOptions,
    TreeSitterInitData,
    TreeSitterSyntaxError,
    TreeSitterSymbol,
    TreeSitterImport,
    TreeSitterAnalysisData,
    AnalyzeTreeSitterOptions,
    ChunkedTreeSitterSymbol,
    ChunkedTreeSitterImport,
    ExtractedTreeSitterChunkResult,
    PolicyBindingRuleMode,
    PolicyBindingRule,
    AuditPolicyBindingsOptions,
    PolicyBindingViolation,
    PolicyTestSkipFinding,
    AuditPolicyBindingsData
} from './treesitter.js';

// Disjoint Parallel Subagent File-Lease Wave Solver & Node 22 --permission Sandbox (@krusch/toolkit/parallel-planner)
export {
    DEFAULT_CHOKE_POINT_FILES,
    normalizeRelativeCodePath,
    planDisjointTaskWaves,
    runNodePermissionSandbox
} from './parallel-planner.js';
export type {
    ParallelTaskInput,
    DependencyEdgeInput,
    PlanDisjointTaskWavesOptions,
    TaskFileLease,
    ExecutionWave,
    TaskConeCollision,
    DisjointWavePlanData,
    NodePermissionSandboxOptions,
    NodePermissionSandboxData
} from './parallel-planner.js';

// Polyglot 10-Language Brownfield Hazard Scanner & GitHub Repo Normalizer (@krusch/toolkit/polyglot-audit)
export {
    normalizeGitHubRepoInput,
    auditPolyglotSource,
    auditPolyglotRepository,
    extractPolyglotDependencyEdges
} from './polyglot-audit.js';
export type {
    NormalizedGitHubRepoInput,
    NormalizeGitHubRepoOptions,
    PolyglotHazardFinding,
    AuditPolyglotRepositoryOptions,
    PolyglotRepositoryAuditData,
    PolyglotScannedFileInput,
    PolyglotDependencyEdge
} from './polyglot-audit.js';

// Fail-Closed Cross-Family Reviewer Verdict Parser (@krusch/toolkit/evaluator)
export {
    parseReviewerVerdictPayload
} from './evaluator.js';
export type {
    ReviewerVerdictResult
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
export type {
    BrickSafetyFinding,
    BrickSafetyData,
    BrickBlueprint,
    BrickPositiveCheck,
    BrickFaultCheck,
    BrickCheckOutcome,
    BrickRepairHint,
    BrickVerificationGates,
    BrickVerificationData,
    BrickLineage,
    BrickAttestation,
    SealedBrickBundle,
    BrickGrantScope,
    BrickReceiveMode,
    BrickOrg,
    BrickMember,
    BrickGrant,
    BrickRecipientSuggestion,
    BrickExchangeStore,
    BrickStackSlug,
    BrickTimeSeriesContract,
    BrickOntologyMetadata,
    BrickOntologyStackDefinition,
    BrickOntologyPortDefinition,
    BrickOntologyChannelDefinition,
    BrickOntologyMoeProfileDefinition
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
export type {
    EasiLocalNavigatorTier,
    EasiMcpToolResult,
    EasiMcpCallerFn,
    EasiCallOptions,
    EasiClientOptions,
    EasiClient,
    EasiPixelFrame,
    EasiSafeWebElement,
    EasiDomElementDigest,
    EasiCompactUiState,
    EasiNavigatorDecision,
    StepSmallModelNavigatorOptions,
    EasiEditorTailSnapshot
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
export type {
    WatchdogOptions,
    WatchdogChannel,
    WatchdogReason,
    InferenceWatchdogState,
    InferenceWatchdog,
    RejectedFieldRecovery,
    RecoverRejectedFieldOptions,
    AntigravityUsageWindow,
    ParsedAntigravityUsageOutput,
    ReadAntigravityUsageOptions,
    AntigravityUsageProbeResult
} from './inference-guard.js';


