import type { OkEnvelope } from './envelopes.js';

export type ScaleTier = 'SMALL_MODEL' | 'MID_MODEL' | 'FRONTIER_REASONING';

export declare const SCALE_TIERS: {
    readonly SMALL_MODEL: 'SMALL_MODEL';
    readonly MID_MODEL: 'MID_MODEL';
    readonly FRONTIER_REASONING: 'FRONTIER_REASONING';
};

export interface ModelScaleHints {
    activeParamsB?: number | null;
    totalParamsB?: number | null;
    isMoe?: boolean;
    isNativeReasoningModel?: boolean;
    thinkingEnabled?: boolean;
    thinkingLevel?: string;
    reasoningEffort?: string;
}

export interface InferredModelScaleMetadata {
    normalizedModel: string;
    activeParamsB: number | null;
    totalParamsB: number | null;
    isMoe: boolean;
    isNativeReasoningModel: boolean;
    thinkingEnabled: boolean;
}

export interface ResolveScaleProfileOptions extends ModelScaleHints {
    model?: string;
    explicitTier?: ScaleTier | string;
    preferThinkingStepForSmallActive?: boolean;
}

export interface ScaleProfile {
    readonly tier: ScaleTier;
    readonly model: string;
    readonly inferredActiveParamsB: number | null;
    readonly inferredTotalParamsB: number | null;
    readonly isMoe: boolean;
    readonly thinkingEnabled: boolean;
    readonly injectPlanBindStep: boolean;
    readonly rescueSerializedToolCalls: boolean;
    readonly softHoldPlaceholdersAndDates: boolean;
    readonly maxMechanicalVerifyNudges: number;
    readonly enforceZeroMutationImperativeNudge: false;
    readonly enforceTwoPhaseAnalyticalNudge: false;
    readonly maxReadStreak: 0;
    readonly rationale: string;
}

export interface ToolAnnotationsLike {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export interface ToolDefinitionLike {
    name?: string;
    title?: string;
    component?: string;
    category?: string;
    description?: string;
    annotations?: ToolAnnotationsLike;
    inputSchema?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
    function?: {
        name?: string;
        description?: string;
        parameters?: Record<string, unknown>;
    };
    handler?: (args: Record<string, unknown>) => unknown | Promise<unknown>;
    execute?: (args: Record<string, unknown>) => unknown | Promise<unknown>;
    [key: string]: unknown;
}

export interface ToolSchemaSavings {
    rawToolCount: number;
    exposedToolCount: number;
    rawSchemaTokens: number;
    exposedSchemaTokens: number;
    savedSchemaTokens: number;
    reductionPct: number;
}

export type ToolDispatcherFn = (
    toolName: string,
    args: Record<string, unknown>
) => unknown | Promise<unknown>;

export interface DeferredToolBridgeInstance {
    shouldDefer: boolean;
    getExposedTools: () => ToolDefinitionLike[];
    search: (query: string, limit?: number) => Record<string, unknown>;
    describe: (toolName: string) => Record<string, unknown>;
    call: (toolName: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    estimateSchemaSavings: () => {
        fullBytes: number;
        exposedBytes: number;
        reductionRatio: number;
    };
}

export interface ToolBudgetGateOptions {
    tools?: ReadonlyArray<ToolDefinitionLike>;
    pinnedToolNames?: ReadonlyArray<string>;
    referenceTexts?: ReadonlyArray<string>;
    systemPrompt?: string;
    deferThreshold?: number;
    forceDefer?: boolean;
    searchTopK?: number;
    dispatcher?: ToolDispatcherFn;
}

export type GeminiToolRetrievalMode = 'server' | 'client' | 'static';

export interface AutoPinnedToolNamesResult {
    pinnedToolNames: string[];
    autoPinnedToolNames: string[];
}

export interface DeriveToolShortDescriptionOptions {
    maxChars?: number;
    prefixComponent?: boolean;
}

export interface GeminiRemoteMcpServerConfig {
    name: string;
    url: string;
    deferLoading?: boolean;
    defer_loading?: boolean;
}

export interface GeminiFunctionDeclarationEntry {
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    defer_loading?: boolean;
    short_description?: string;
}

export interface GeminiServerToolSearchEntry {
    type: 'tool_search';
    execution?: 'server';
    name?: never;
    description?: never;
    parameters?: never;
}

export interface GeminiClientToolSearchEntry {
    type: 'tool_search';
    execution: 'client';
    name: string;
    description: string;
    parameters: Record<string, unknown>;
}

export type GeminiToolSearchEntry =
    | GeminiServerToolSearchEntry
    | GeminiClientToolSearchEntry;

export interface GeminiMcpServerToolEntry {
    type: 'mcp_server';
    name: string;
    url: string;
    defer_loading?: boolean;
}

export type GeminiInteractionsToolEntry =
    | GeminiFunctionDeclarationEntry
    | GeminiToolSearchEntry
    | GeminiMcpServerToolEntry;

export interface GeminiClientToolSearchCallInput {
    id?: string;
    call_id?: string;
    callId?: string;
    type?: string;
    name?: string;
    arguments?: Record<string, unknown>;
    args?: Record<string, unknown>;
    query?: string;
    namespace?: string;
    component?: string;
    limit?: number;
    includePinned?: boolean;
}

export interface GeminiClientToolSearchResultStep {
    type: 'function_result';
    name: string;
    call_id: string;
    result: Array<GeminiFunctionDeclarationEntry | { type: 'text'; text: string }>;
}

export interface BuildGeminiInteractionsToolsOptions {
    mode?: 'server' | 'client';
    model?: string;
    strictModelCheck?: boolean;
    pinnedToolNames?: ReadonlyArray<string>;
    referenceTexts?: ReadonlyArray<string>;
    systemPrompt?: string;
    deferThreshold?: number;
    forceDefer?: boolean;
    mcpServers?: ReadonlyArray<GeminiRemoteMcpServerConfig>;
    clientSearchName?: string;
    clientSearchDescription?: string;
    searchTopK?: number;
    includeShortDescription?: boolean;
    maxShortDescriptionChars?: number;
    prefixComponent?: boolean;
}

export interface GeminiInteractionsToolCompilation {
    mode: GeminiToolRetrievalMode;
    deferred: boolean;
    modelSupported: boolean;
    tools: GeminiInteractionsToolEntry[];
    pinnedToolNames: string[];
    autoPinnedToolNames: string[];
    eagerToolNames: string[];
    deferredToolNames: string[];
    deferredMcpServerNames: string[];
    systemInstructionHint: string;
    resolveClientSearchResult: (
        callStepOrArgs?: GeminiClientToolSearchCallInput
    ) => GeminiClientToolSearchResultStep;
}

export type StatelessToolHistoryDefectCode =
    | 'MISSING_THOUGHT_SIGNATURE'
    | 'ORPHANED_TOOL_SEARCH_RESULT'
    | 'MISSING_TOOL_SEARCH_RESULT'
    | 'MISSING_CIRCULATED_TOOL_CONTEXT';

export interface StatelessToolHistoryDefect {
    code: StatelessToolHistoryDefectCode;
    stepIndex: number;
    stepType: string;
    toolName: string | null;
    detail: string;
}

export interface StatelessToolHistoryValidationResult {
    valid: boolean;
    loadedToolNames: string[];
    defects: StatelessToolHistoryDefect[];
}

export interface ToolBudgetGate {
    deferred: boolean;
    exposedTools: ToolDefinitionLike[];
    pinnedToolNames: string[];
    autoPinnedToolNames: string[];
    savings: ToolSchemaSavings;
    bridge: DeferredToolBridgeInstance | null;
    invokeMetaTool: (
        name: string,
        args?: Record<string, unknown>,
        overrideDispatcher?: ToolDispatcherFn
    ) => Promise<Record<string, unknown>>;
    toGeminiInteractionsTools: (
        geminiOptions?: BuildGeminiInteractionsToolsOptions
    ) => GeminiInteractionsToolCompilation;
}

export interface DeltaContextTrackerOptions {
    initialChunkIds?: ReadonlyArray<string>;
    initialFileDigests?: Record<string, string>;
}

export interface DeltaChunkCandidate {
    chunkId?: string;
    windowId?: string;
    entryId?: string;
    id?: string | number;
    contentHash?: string;
    text?: string;
    content?: string;
    [key: string]: unknown;
}

export interface DeltaFilterResult<TChunk = DeltaChunkCandidate | string> {
    deltaChunks: TChunk[];
    suppressedCount: number;
    acceptedCount: number;
    totalCandidates: number;
    turn0DuplicatesSuppressed: number;
}

export interface ReadMemoCheckResult {
    hit: boolean;
    callSignature: string;
    preview: string | null;
    result: unknown;
    hits: number;
    recordedAtMs: number | null;
}

export interface ReadMemoStoredEntry {
    callSignature: string;
    preview: string;
    result: unknown;
    hits: number;
    recordedAtMs: number;
}

export interface DeltaContextMetrics {
    seenChunkCount: number;
    seenFileDigestCount: number;
    memoizedSignatureCount: number;
    turn0SeededChunks: number;
    turn0DuplicatesSuppressed: number;
    deltaChunksAccepted: number;
    digestShortCircuits: number;
    memoizedReadHits: number;
}

export interface DeltaContextTracker {
    seedTurnZero: (seed?: {
        chunkIds?: ReadonlyArray<string>;
        fileDigests?: Record<string, string>;
    }) => {
        seededChunkCount: number;
        seededFileCount: number;
    };
    filterDeltaChunks: <TChunk = DeltaChunkCandidate | string>(
        chunks?: ReadonlyArray<TChunk>,
        options?: { recordSeen?: boolean }
    ) => DeltaFilterResult<TChunk>;
    hasSeenFileDigest: (relPath: string, digest?: string | null) => boolean;
    recordFileDigest: (relPath: string, digest: string | null) => boolean;
    checkReadMemo: (callSignature: string) => ReadMemoCheckResult;
    recordReadMemo: (
        callSignature: string,
        entry?: string | { preview?: string; result?: unknown }
    ) => ReadMemoStoredEntry | null;
    clearReadMemo: () => void;
    getMetrics: () => DeltaContextMetrics;
}

export interface GroundedDocObject {
    relPath?: string;
    path?: string;
    title?: string;
    id?: string;
    text?: string;
    content?: string;
    sha256?: string;
    [key: string]: unknown;
}

export type GroundedDocInput = string | GroundedDocObject;

export interface PolicyFloorRuleInput {
    id: string;
    category?: string;
    description: string;
    targetTools?: ReadonlyArray<string>;
    pattern: RegExp | string;
    match: ReadonlyArray<string>;
    not_match: ReadonlyArray<string>;
}

export interface GeminiFunctionCallingConfig {
    mode: 'NONE' | 'AUTO' | 'ANY' | string;
    allowedFunctionNames?: string[];
    [key: string]: unknown;
}

export interface GeminiToolConfig {
    functionCallingConfig?: GeminiFunctionCallingConfig;
    [key: string]: unknown;
}

export interface BuildSafeGeminiToolConfigOptions {
    tools?: ReadonlyArray<ToolDefinitionLike> | Record<string, unknown> | null;
    toolConfig?: GeminiToolConfig | null;
    disableAutoToolConfigNone?: boolean;
}

export type OutputDefectCode =
    | 'TRUNCATED_OUTPUT'
    | 'SERIALIZED_TOOL_CALL_IN_TEXT'
    | 'EMPTY_OR_NULL_BAILOUT'
    | 'RAW_DATAFRAME_OR_NUMPY_REPR';

export interface OutputDefect {
    code: OutputDefectCode;
    message: string;
}

export interface InspectOutputDefectsInput {
    candidateAnswer?: unknown;
    hasFinalAnswer?: boolean;
    assistantText?: string;
    content?: string;
    text?: string;
    finalText?: string;
    finishReason?: string | null;
    stopReason?: string | null;
    finish_reason?: string | null;
    stop_reason?: string | null;
    truncatedToolCalls?: boolean;
    toolCalls?: ReadonlyArray<Record<string, unknown>>;
    tool_calls?: ReadonlyArray<Record<string, unknown>>;
    expectNonEmptyAnswer?: boolean;
    enableOutputDefectGate?: boolean;
    enable_output_defect_gate?: boolean;
}

export interface InspectOutputDefectsResult {
    hasDefect: boolean;
    defects: OutputDefect[];
    primaryDefect: OutputDefect | null;
    correctivePrompt: string | null;
    rescuedToolCalls: RescuedToolCall[];
}

export interface DetectDatasetSchemaHazardsInput {
    headers?: ReadonlyArray<string>;
    csvRows?: ReadonlyArray<ReadonlyArray<unknown> | Record<string, unknown>>;
    jsonRecords?: ReadonlyArray<Record<string, unknown>>;
}

export interface DatasetSchemaHazardsResult {
    hasLiteralNaHazard: boolean;
    naHazardColumns: string[];
    nullFields: string[];
    emptyArrayFields: string[];
    wildcardCandidateFields: string[];
    hazardWarnings: string[];
}

export interface FormatTimeoutOptions {
    timeoutMs?: number;
    timeoutSeconds?: number;
    stdout?: string;
    stderr?: string;
    maxStdoutChars?: number;
    label?: string;
}

export interface TimeoutWithPartialStdoutResult {
    ok: false;
    timedOut: true;
    stdout: string;
    stderr: string;
    hasFinalAnswer: false;
    finalAnswer: null;
    error: string;
    formattedObservation: string;
}

export interface AsyncPartialStdoutContext {
    signal: AbortSignal;
    onStdout: (chunk: string) => void;
    onStderr: (chunk: string) => void;
}

export interface RunAsyncWithPartialStdoutOptions {
    timeoutMs?: number;
    maxStdoutChars?: number;
    label?: string;
}

export interface RunAsyncWithPartialStdoutSuccess {
    ok: boolean;
    timedOut: false;
    stdout: string;
    stderr: string;
    [key: string]: unknown;
}

export interface MutationStallState {
    stalledStreak: number;
    bestPassedCases: number | null;
    mutationsSinceLastEval: number;
    stalledHolds: number;
}

export interface EvaluateMutationStallGuardOptions {
    priorState?: Partial<MutationStallState> | null;
    isMutating?: boolean;
    passedCases?: number;
    totalCases?: number;
    verificationPassed?: boolean;
    maxStalledMutations?: number;
}

export interface MutationStallGuardResult {
    stalled: boolean;
    stalledStreak: number;
    bestPassedCases: number | null;
    mutationsSinceLastEval: number;
    maxStalledMutations: number;
    reason: 'STALLED_MUTATION_LOOP' | null;
    correctivePrompt: string | null;
    nextState: MutationStallState;
}

export type SourceDriftStatus = 'MODIFIED_UPSTREAM' | 'DELETED_UPSTREAM';

export interface DriftedSourceFile {
    path: string;
    expectedSha256: string;
    actualSha256: string | null;
    status: SourceDriftStatus;
}

export interface EvaluateSourceFingerprintDriftOptions {
    baselineDigests?: Record<string, string | null | undefined>;
    currentDigests?: Record<string, string | null | undefined> | null;
    workspaceDir?: string | null;
    sessionMutatedPaths?: Iterable<string>;
}

export interface SourceFingerprintDriftResult {
    drifted: boolean;
    driftedFiles: DriftedSourceFile[];
    checkedCount: number;
    reason: 'STALE_GROUNDING_DRIFT' | null;
    correctivePrompt: string | null;
}

export type InfallibleAssertionLanguage = 'rust' | 'javascript';

export type InfallibleAssertionKind =
    | 'unimplemented!'
    | 'todo!'
    | 'unwrap'
    | 'expect'
    | 'panic!'
    | 'process.exit';

export interface InfallibleAssertionFinding {
    line: number;
    column: number;
    kind: InfallibleAssertionKind;
    snippet: string;
    filePath: string;
    fix: string;
}

export interface AuditInfallibleAssertionsOptions {
    code?: string;
    filePath?: string;
    language?: string;
    requireFallibleContract?: boolean;
}

export interface InfallibleAssertionsAuditResult {
    passed: boolean;
    language: InfallibleAssertionLanguage;
    fallibleContractDetected: boolean;
    findings: InfallibleAssertionFinding[];
    reason: 'UNEXPLAINED_INFALLIBLE_ASSERTION' | null;
    correctivePrompt: string | null;
}

export interface AuditedFileInput {
    code?: string;
    content?: string;
    filePath?: string;
    path?: string;
    language?: string;
    requireFallibleContract?: boolean;
}

export interface GroundedHarnessLoopOptions extends ResolveScaleProfileOptions {
    maxDuplicateWrites?: number;
    maxStalledMutations?: number;
    verificationCommand?: string | null;
    maxVerifyRetries?: number;
    maxDefectRetries?: number;
    enableOutputDefectGate?: boolean;
    toolConfig?: GeminiToolConfig | null;
    disableAutoToolConfigNone?: boolean;
    baseSystemPrompt?: string;
    standingInvariants?: ReadonlyArray<string>;
    schemaSummaryText?: string;
    docs?: ReadonlyArray<GroundedDocInput>;
    fileDigests?: Record<string, string>;
    tools?: ReadonlyArray<ToolDefinitionLike>;
    pinnedToolNames?: ReadonlyArray<string>;
    referenceTexts?: ReadonlyArray<string>;
    deferThreshold?: number;
    forceDefer?: boolean;
    searchTopK?: number;
    dispatcher?: ToolDispatcherFn;
    protectedPaths?: ReadonlyArray<string>;
    extraFloorRules?: ReadonlyArray<PolicyFloorRuleInput>;
    maxDocEvidenceTokens?: number;
    topKChunks?: number;
}

export interface CompilePromptOptions {
    topKChunks?: number;
    maxDocEvidenceTokens?: number;
    extraContext?: string;
    history?: ReadonlyArray<Record<string, unknown>>;
    toolConfig?: GeminiToolConfig | null;
    disableAutoToolConfigNone?: boolean;
}

export interface RetrievedGroundedChunk {
    chunkId: string;
    windowId: string;
    text: string;
    tokenCount: number;
}

export interface CompilePromptTokenStats {
    systemPrefixTokens: number;
    docEvidenceTokens: number;
    goalTokens: number;
    totalPromptTokens: number;
    exposedToolSchemaTokens: number;
    savedToolSchemaTokens: number;
}

export interface CompilePromptData {
    goal: string;
    scaleProfile: ScaleProfile;
    scaleDirective: string;
    prefixHash: string;
    geminiToolConfig: GeminiToolConfig | null;
    compiledSystemPrompt: string;
    compiledContextBlock: string;
    messages: Array<Record<string, unknown>>;
    exposedTools: ToolDefinitionLike[];
    toolSavings: ToolSchemaSavings;
    retrievedChunks: RetrievedGroundedChunk[];
    seenChunkIds: string[];
    tokenStats: CompilePromptTokenStats;
    cachedIndexReused: boolean;
    llmIngestionCalls: 0;
}

export interface RescuedToolCall {
    name: string;
    args: Record<string, unknown>;
}

export interface TruncationGuardVerdict {
    poisoned: boolean;
    safeToExecuteTools: boolean;
    reason: string | null;
    truncatedCallIds: string[];
    recoveryPrompt: string | null;
}

export interface EvaluateTurnInput {
    finishReason?: string | null;
    stopReason?: string | null;
    finish_reason?: string | null;
    stop_reason?: string | null;
    truncatedToolCalls?: boolean;
    toolCalls?: ReadonlyArray<Record<string, unknown>>;
    tool_calls?: ReadonlyArray<Record<string, unknown>>;
    content?: string;
    assistantText?: string;
    text?: string;
    [key: string]: unknown;
}

export interface EvaluateTurnData<TChunk = DeltaChunkCandidate | string> {
    poisoned: boolean;
    safeToExecuteTools: boolean;
    truncation: TruncationGuardVerdict;
    deltaChunks: TChunk[];
    suppressedChunkCount: number;
    acceptedChunkCount: number;
    serializedToolCallsDetected: boolean;
    rescuedToolCalls: RescuedToolCall[];
    deltaMetrics: DeltaContextMetrics;
}

export type InterceptDecision =
    | 'ALLOW'
    | 'BLOCK_POLICY_FLOOR'
    | 'SECRET_LEAK_BLOCKED'
    | 'BLOCK_DUPLICATE_WRITE'
    | 'HOLD_UNKNOWN_COMMIT'
    | 'HOLD_STALLED_MUTATION'
    | 'SOFT_HOLD_PLACEHOLDER_OR_DATE'
    | 'BLOCK_SPIN_LOOP'
    | 'MEMOIZED_PRIOR_READ'
    | 'TURN0_DIGEST_SHORT_CIRCUIT';

export interface InterceptIssue {
    code: string;
    field?: string | null;
    message: string;
}

export interface InterceptToolOptions {
    isMutating?: boolean;
    maxDuplicateWrites?: number;
    allowStalledMutation?: boolean;
    blockSpinLoop?: boolean;
    allowPlaceholders?: boolean;
    allowSecretScanBypass?: boolean;
    currentDigest?: string;
    fileDigest?: string;
    digest?: string;
}

export interface InterceptToolCallData {
    allowed: boolean;
    decision: InterceptDecision;
    code: string;
    ruleId: string | null;
    reason: string;
    correctivePrompt?: string | null;
    stalledStreak?: number;
    bestPassedCases?: number | null;
    callSignature: string;
    toolName: string;
    isMutating: boolean;
    maxReadStreak: 0;
    issues: InterceptIssue[];
    cachedPreview?: string | null;
    cachedResult?: unknown;
    targetPath?: string;
}

export interface RecordToolOutcomeOptions {
    ok?: boolean;
    preview?: string;
    result?: unknown;
    isMutating?: boolean;
    pendingDiffsDelta?: number;
    verificationPassed?: boolean;
    passedCases?: number;
    totalCases?: number;
    resetMutationStall?: boolean;
    targetPath?: string;
    timedOut?: boolean;
    unknownCommit?: boolean;
    reconciledOutcome?: 'ALREADY_APPLIED' | 'NOT_APPLIED' | 'INCONCLUSIVE';
    reconciledCallSignature?: string;
    readConsistency?: 'strong' | 'linearizable' | 'primary' | 'eventual';
    authoritativeRead?: boolean;
    partialStdout?: string;
    stdout?: string;
    stderr?: string;
    timeoutMs?: number;
    timeoutSeconds?: number;
    maxStdoutChars?: number;
    label?: string;
}

export interface RecordToolOutcomeData {
    callSignature: string;
    ok: boolean;
    status?: 'COMMITTED' | 'FAILED' | 'UNKNOWN_COMMIT';
    unknownCommit?: boolean;
    isMutating: boolean;
    timedOut?: boolean;
    hasFinalAnswer?: false;
    finalAnswer?: null;
    preservedStdout?: string;
    formattedObservation?: string;
    error?: string;
    committedReads: number;
    committedMutations: number;
    pendingDiffsCount: number;
    latestVerificationPassed: boolean;
    stalledStreak?: number;
    bestPassedCases?: number | null;
}

export type VerifyStopAction =
    | 'ALLOW_STOP'
    | 'CONTINUE_NORMAL'
    | 'FORCE_VERIFY'
    | 'ABORT_UNVERIFIED'
    | 'FORCE_REVERIFY_STALE_SOURCE'
    | 'REJECT_UNEXPLAINED_PANIC'
    | 'RESCUE_SERIALIZED_TOOL_CALL'
    | 'REJECT_OUTPUT_DEFECT'
    | 'RESCUE_UNCOMMITTED_DRAFT';

export interface VerifyStopTurnState {
    stopRequested?: boolean;
    toolCalls?: ReadonlyArray<Record<string, unknown>>;
    tool_calls?: ReadonlyArray<Record<string, unknown>>;
    candidateAnswer?: unknown;
    hasFinalAnswer?: boolean;
    assistantText?: string;
    content?: string;
    text?: string;
    finalText?: string;
    finishReason?: string | null;
    stopReason?: string | null;
    finish_reason?: string | null;
    stop_reason?: string | null;
    truncatedToolCalls?: boolean;
    expectNonEmptyAnswer?: boolean;
    enableOutputDefectGate?: boolean;
    maxDefectRetries?: number;
    pendingDiffsCount?: number;
    latestVerificationPassed?: boolean;
    verificationCommand?: string | null;
    maxVerifyRetries?: number;
    currentFileDigests?: Record<string, string | null | undefined> | null;
    workspaceDir?: string | null;
    sessionMutatedPaths?: Iterable<string>;
    auditedFiles?: ReadonlyArray<AuditedFileInput>;
    isPolicyAbstention?: boolean;
    policyAbstention?: boolean;
    hasUncommittedDraft?: boolean;
    committedMutations?: number;
}

export interface VerifyStopData {
    allowStop: boolean;
    action: VerifyStopAction;
    defectCode?: OutputDefectCode | null;
    defects?: OutputDefect[];
    driftedFiles?: DriftedSourceFile[];
    infallibleFindings?: InfallibleAssertionFinding[];
    reason: string;
    correctivePrompt: string | null;
    rescuedToolCalls: RescuedToolCall[];
    isPolicyAbstention?: boolean;
    pendingDiffsCount: number;
    latestVerificationPassed: boolean;
    verifyNudgesUsed: number;
}

export interface GroundedHarnessStats {
    scaleTier: ScaleTier;
    model: string;
    schemaSavings: ToolSchemaSavings;
    deltaMetrics: DeltaContextMetrics;
    committedReads: number;
    committedMutations: number;
    spinLoopsBlocked: number;
    outputDefectsCaught: number;
    timeoutsWithPartialStdout: number;
    duplicateWritesBlocked: number;
    unknownCommits: number;
    unknownCommitHolds: number;
    stalledMutationHolds: number;
    staleGroundingBlocks: number;
    infallibleAuditBlocks: number;
    policyFloorBlocks: number;
    secretLeaksBlocked: number;
    softHoldsTriggered: number;
    truncationRecoveries: number;
    verifyNudgesUsed: number;
    pendingDiffsCount: number;
    latestVerificationPassed: boolean;
}

export interface GroundedHarnessLoop {
    readonly scaleProfile: ScaleProfile;
    readonly toolGate: ToolBudgetGate;
    readonly deltaTracker: DeltaContextTracker;
    compilePrompt: (
        goal?: string,
        compileOpts?: CompilePromptOptions
    ) => Promise<OkEnvelope<CompilePromptData>>;
    evaluateTurn: <TChunk = DeltaChunkCandidate | string>(
        turnResponse?: EvaluateTurnInput,
        candidateChunks?: ReadonlyArray<TChunk>
    ) => OkEnvelope<EvaluateTurnData<TChunk>>;
    interceptToolCall: (
        toolName: string,
        args?: Record<string, unknown>,
        opts?: InterceptToolOptions
    ) => OkEnvelope<InterceptToolCallData>;
    recordToolOutcome: (
        callSignature: string,
        outcome?: RecordToolOutcomeOptions
    ) => OkEnvelope<RecordToolOutcomeData>;
    verifyStop: (turnState?: VerifyStopTurnState) => OkEnvelope<VerifyStopData>;
    getStats: () => GroundedHarnessStats;
}

export declare function inferModelScaleMetadata(
    modelId?: string,
    hints?: ModelScaleHints
): InferredModelScaleMetadata;

export declare function resolveScaleProfile(
    options?: ResolveScaleProfileOptions
): ScaleProfile;

export declare function buildScaleAwareDirective(
    profile?: Partial<ScaleProfile> | null
): string;

export declare const GEMINI_TOOL_RETRIEVAL_MODELS: readonly string[];

export declare function isGeminiToolRetrievalSupported(
    modelId?: string
): boolean;

export declare function resolveAutoPinnedToolNames(
    tools?: ReadonlyArray<ToolDefinitionLike>,
    options?: {
        pinnedToolNames?: ReadonlyArray<string>;
        referenceTexts?: ReadonlyArray<string>;
        systemPrompt?: string;
    }
): AutoPinnedToolNamesResult;

export declare function deriveToolShortDescription(
    tool?: ToolDefinitionLike,
    options?: DeriveToolShortDescriptionOptions
): string;

export declare function buildGeminiInteractionsTools(
    tools?: ReadonlyArray<ToolDefinitionLike>,
    options?: BuildGeminiInteractionsToolsOptions
): GeminiInteractionsToolCompilation;

export declare function validateGeminiStatelessToolHistory(
    steps?: ReadonlyArray<Record<string, unknown>>,
    options?: {
        deferredToolNames?: ReadonlyArray<string>;
        deferredMcpServerNames?: ReadonlyArray<string>;
        requireFunctionCallSignature?: boolean;
    }
): StatelessToolHistoryValidationResult;

export declare function measureToolSchemaSavings(
    allTools?: ReadonlyArray<ToolDefinitionLike>,
    exposedTools?: ReadonlyArray<ToolDefinitionLike>
): ToolSchemaSavings;

export declare function createToolBudgetGate(
    options?: ToolBudgetGateOptions
): ToolBudgetGate;

export declare function createDeltaContextTracker(
    options?: DeltaContextTrackerOptions
): DeltaContextTracker;

export declare function buildSafeGeminiToolConfig(
    options?: BuildSafeGeminiToolConfigOptions
): GeminiToolConfig | null;

export declare function normalizeCodeSnippetForHash(
    source?: string,
    keyHint?: string
): string;

export declare function inspectOutputDefects(
    input?: InspectOutputDefectsInput
): InspectOutputDefectsResult;

export declare function detectDatasetSchemaHazards(
    input?: DetectDatasetSchemaHazardsInput
): DatasetSchemaHazardsResult;

export declare function formatTimeoutWithPartialStdout(
    options?: FormatTimeoutOptions
): TimeoutWithPartialStdoutResult;

export declare function runAsyncWithPartialStdout<
    TResult extends Record<string, unknown> = Record<string, unknown>
>(
    runnerFn: (ctx: AsyncPartialStdoutContext) => TResult | Promise<TResult>,
    options?: RunAsyncWithPartialStdoutOptions
): Promise<TimeoutWithPartialStdoutResult | (RunAsyncWithPartialStdoutSuccess & Partial<TResult>)>;

export declare function evaluateMutationStallGuard(
    options?: EvaluateMutationStallGuardOptions
): MutationStallGuardResult;

export declare function evaluateSourceFingerprintDrift(
    options?: EvaluateSourceFingerprintDriftOptions
): SourceFingerprintDriftResult;

export declare function auditInfallibleAssertions(
    options?: AuditInfallibleAssertionsOptions
): InfallibleAssertionsAuditResult;

export declare function createGroundedHarnessLoop(
    options?: GroundedHarnessLoopOptions
): GroundedHarnessLoop;

export interface OneShotSoftRefusalGateOptions {
    maxTracked?: number;
    resubmitInstruction?: string;
}

export interface OneShotSoftRefusalInput {
    payload?: unknown;
    fingerprint?: string | null;
    findings?: ReadonlyArray<string>;
    evidence?: unknown;
    isLastTurn?: boolean;
    reason?: string;
}

export type OneShotSoftRefusalAction =
    | 'ALLOW'
    | 'ALLOW_LAST_TURN'
    | 'ALLOW_RESUBMIT'
    | 'SOFT_REFUSE_ONCE';

export interface OneShotSoftRefusalResult {
    allow: boolean;
    action: OneShotSoftRefusalAction;
    alreadyReviewed: boolean;
    isLastTurn: boolean;
    fingerprint: string;
    findings: string[];
    evidence: unknown;
    message: string | null;
}

export interface OneShotSoftRefusalMetrics {
    trackedFingerprints: number;
    refusalsIssued: number;
    resubmitsAccepted: number;
    lastTurnBypasses: number;
}

export interface OneShotSoftRefusalGate {
    evaluate: (input?: OneShotSoftRefusalInput) => OneShotSoftRefusalResult;
    hasReviewed: (
        payloadOrFingerprint: unknown,
        explicitFingerprint?: string | null,
        findings?: ReadonlyArray<string> | null
    ) => boolean;
    reset: () => void;
    getMetrics: () => OneShotSoftRefusalMetrics;
}

export interface JoinFanoutAggregateSpec {
    fn: 'SUM' | 'AVG' | 'COUNT' | string;
    table: string;
    alias?: string;
    column?: string;
    distinct?: boolean;
    isWindow?: boolean;
}

export interface JoinFanoutTableSpec {
    table: string;
    alias?: string;
    selfJoin?: boolean;
    joinColumns: ReadonlyArray<string>;
}

export interface JoinFanoutColumnProfile {
    isUnique?: boolean;
    distinctRatio?: number | null;
}

export interface JoinFanoutTableProfile {
    pk?: ReadonlyArray<string>;
    unique?: ReadonlyArray<string>;
    columns?: Record<string, JoinFanoutColumnProfile>;
}

export interface DetectJoinFanoutRiskInput {
    aggregates?: ReadonlyArray<JoinFanoutAggregateSpec>;
    joinedTables?: ReadonlyArray<JoinFanoutTableSpec>;
    keyProfiles?: Record<string, JoinFanoutTableProfile>;
    groupByColumns?: ReadonlyArray<string>;
    narrowedTables?: ReadonlyArray<string>;
}

export interface JoinFanoutWarning {
    aggregate: string;
    fanoutTable: string;
    joinColumn: string;
    distinctRatio: number;
    message: string;
}

export interface DetectJoinFanoutRiskResult {
    hasFanoutRisk: boolean;
    warnings: JoinFanoutWarning[];
}

export interface ReactLoopDisciplineOptions {
    maxToolCalls?: number;
    terminalToolNames?: ReadonlyArray<string>;
    lookupToolNames?: ReadonlyArray<string>;
    maxConsecutiveNudges?: number;
    requireLookupForProseAnswer?: boolean;
    maxObservationChars?: number;
}

export type ReactLoopCallAction = 'EXECUTE' | 'SHORT_CIRCUIT_DUPLICATE' | 'BUDGET_EXHAUSTED';

export interface ReactLoopBeforeCallResult {
    allow: boolean;
    action: ReactLoopCallAction;
    duplicate: boolean;
    callSignature: string;
    priorTurn: number | null;
    priorObservation: string | null;
    toolCallsUsed: number;
    budgetRemaining: number;
    isLastTurn: boolean;
    message: string | null;
}

export interface ReactLoopRecordedObservation {
    callSignature: string;
    observation: string;
    truncated: boolean;
    omittedChars: number;
}

export interface ReactLoopValidateAnswerInput {
    text?: string;
    hasExecutablePayload?: boolean;
}

export interface ReactLoopValidateAnswerResult {
    allow: boolean;
    action: 'ACCEPT_ANSWER' | 'REJECT_EMPTY_ANSWER' | 'REJECT_UNGROUNDED_PROSE';
    reason: string | null;
}

export interface ReactLoopNoToolTurnResult {
    allowNudge: boolean;
    action: 'NUDGE_TOOL_CALL' | 'REFUSE_NO_TOOL_CALL';
    consecutiveNudges: number;
    maxConsecutiveNudges: number;
}

export interface ReactLoopDisciplineState {
    maxToolCalls: number;
    toolCallsUsed: number;
    budgetRemaining: number;
    isLastTurn: boolean;
    duplicateCallsBlocked: number;
    consecutiveNudges: number;
    maxConsecutiveNudges: number;
    lookupPerformed: boolean;
    executedLookups: string[];
    cachedObservations: number;
}

export interface ReactLoopDiscipline {
    beforeToolCall: (toolName: string, args?: Record<string, unknown>) => ReactLoopBeforeCallResult;
    recordToolObservation: (
        toolName: string,
        args?: Record<string, unknown>,
        observationText?: unknown,
        options?: { ok?: boolean; cacheable?: boolean }
    ) => ReactLoopRecordedObservation;
    selectExposedTools: <TTool extends ToolDefinitionLike = ToolDefinitionLike>(
        allTools?: ReadonlyArray<TTool>
    ) => TTool[];
    validateTerminalAnswer: (input?: ReactLoopValidateAnswerInput) => ReactLoopValidateAnswerResult;
    recordNoToolTurn: () => ReactLoopNoToolTurnResult;
    reset: () => void;
    getState: () => ReactLoopDisciplineState;
}

export declare function createOneShotSoftRefusalGate(
    options?: OneShotSoftRefusalGateOptions
): OneShotSoftRefusalGate;

export declare function detectJoinFanoutRisk(
    input?: DetectJoinFanoutRiskInput
): DetectJoinFanoutRiskResult;

export declare function createReactLoopDiscipline(
    options?: ReactLoopDisciplineOptions
): ReactLoopDiscipline;

export interface IncomingMidTurnMessage {
    origin?: string;
    text?: string;
    actorId?: string;
    selfHandle?: string;
    modelAccount?: string;
    dedupKey?: string;
    bot?: boolean;
    explicitSteer?: boolean;
    interruptOnly?: boolean;
    abortTree?: boolean;
}

export interface LiveTurnDescriptor {
    kind?: 'run' | 'descendants';
    origin?: string;
    actorId?: string;
    actorIds?: ReadonlyArray<string>;
    modelAccount?: string;
    dedupKey?: string | null;
    bot?: boolean;
}

export interface MidTurnRoutingPreferences {
    midTurn?: 'steer' | 'queue';
}

export type MidTurnRouteAction =
    | 'abort_tree'
    | 'abort_turn'
    | 'steer'
    | 'queue_turn'
    | 'drop_duplicate';

export interface MidTurnRouteDecision {
    action: MidTurnRouteAction;
    keepChildrenRunning: boolean;
    reason: string;
}

export interface PeerWakeGuardOptions {
    maxConsecutiveWakes?: number;
}

export interface PeerWakeCheckResult {
    allowed: boolean;
    count: number;
    maxConsecutiveWakes: number;
    remaining: number;
    code: 'OK' | 'PEER_WAKE_LIMIT_EXCEEDED';
}

export interface PeerWakeGuard {
    readonly maxConsecutiveWakes: number;
    recordPeerWake: (targetId: string) => PeerWakeCheckResult;
    recordHumanTurn: (targetId: string) => void;
    getCount: (targetId: string) => number;
    reset: (targetId?: string) => void;
}

export interface RedactedBoundedSummaryResult {
    text: string;
    truncated: boolean;
    originalLength: number;
    omittedChars: number;
    masked: boolean;
}

export declare function routeMidTurnMessage(
    incoming?: IncomingMidTurnMessage,
    liveTurn?: LiveTurnDescriptor | null,
    prefs?: MidTurnRoutingPreferences
): MidTurnRouteDecision;

export declare function createPeerWakeGuard(options?: PeerWakeGuardOptions): PeerWakeGuard;

export declare function redactAndBoundSummary(
    text: unknown,
    masker?: ((s: string) => string) | null,
    maxChars?: number
): RedactedBoundedSummaryResult;

export interface SandboxLoadDefaults {
    readonly marker: string;
    readonly ioSatFull60: number;
    readonly memWarnPct: number;
    readonly diskWarnPct: number;
    readonly loadWarnPerCore: number;
}

export interface SandboxLoadSample {
    sampledAt: number;
    ioFull60: number | null;
    load1: number;
    memUsedMb: number;
    memTotalMb: number;
    memUsedPct: number;
    diskUsedGb: number;
    diskTotalGb: number;
    diskUsedPct: number;
}

export interface ExtractedLoadSampleResult {
    stdout: string;
    sample?: SandboxLoadSample;
    commandMs?: number;
}

export interface FormatSandboxLoadAlertOptions {
    shared?: boolean;
    cpuCores?: number;
    ioSatFull60?: number;
    memWarnPct?: number;
    diskWarnPct?: number;
    loadWarnPerCore?: number;
    label?: string;
}

export declare const SANDBOX_LOAD_DEFAULTS: SandboxLoadDefaults;

export declare function shellQuoteSingle(value: unknown): string;

export declare function wrapCommandWithLoadProbe(
    command: string,
    options?: { marker?: string }
): string;

export declare function extractLoadSample(
    stdout: string,
    options?: { nowMs?: number; marker?: string }
): ExtractedLoadSampleResult;

export declare function formatSandboxLoadAlert(
    sample: SandboxLoadSample | null | undefined,
    options?: FormatSandboxLoadAlertOptions
): string | null;

export interface ScriptForbiddenPatternRule {
    id?: string;
    pattern: RegExp;
    severity?: 'error' | 'warning';
    message?: string;
}

export interface ScriptReadRequirementRule {
    id?: string;
    callPattern: RegExp;
    requiresRead: (reads: Record<string, unknown>) => boolean;
    unlessPattern?: RegExp;
    message?: string | ((line: number) => string);
}

export interface LintAgentScriptPreflightOptions {
    allowedImports?: ReadonlyArray<string | RegExp>;
    checkDefaultForbidden?: boolean;
    forbiddenPatterns?: ReadonlyArray<ScriptForbiddenPatternRule>;
    requiredExportPattern?: RegExp;
    requiredExportMessage?: string;
    requiredImportFrom?: string;
    requiredImportSymbol?: string;
    allowedKinds?: ReadonlyArray<string>;
    kitNamespaces?: Record<string, ReadonlyArray<string> | Record<string, unknown>>;
    kitModule?: string;
    requireKitImport?: boolean;
    skipArrayPrototype?: boolean;
    referenceHint?: string;
    validCommands?: ReadonlyArray<string>;
    commandCallPattern?: RegExp;
    reads?: Record<string, unknown>;
    readRequirements?: ReadonlyArray<ScriptReadRequirementRule>;
}

export interface ScriptPreflightFinding {
    line: number;
    rule: 'source' | 'shape' | 'kit' | 'command' | 'reads';
    severity: 'error' | 'warning';
    message: string;
    namespace?: string;
    member?: string;
    command?: string;
    requirementId?: string | null;
    suggestions?: string[];
}

export interface ScriptPreflightResult {
    ok: boolean;
    errors: ScriptPreflightFinding[];
    warnings: ScriptPreflightFinding[];
    findings: ScriptPreflightFinding[];
    summary: string;
}

export declare function suggestClosestNames(
    want: string,
    candidates: Iterable<string>,
    options?: { limit?: number }
): string[];

export declare function lintAgentScriptPreflight(
    source: string,
    options?: LintAgentScriptPreflightOptions
): ScriptPreflightResult;

export type PerfBudgetUnit = 'ms' | 'us' | 'ns' | 'frameMs' | 'MB' | 'KB' | 'count' | 'ratio';

export interface PerfTolerance {
    readonly rel: { readonly p50: number; readonly p95: number };
    readonly absFloor: number;
}

export interface PerfSampleSummary {
    p50: number;
    p95: number;
    n: number;
}

export interface PerfHostSnapshot {
    cpu?: string;
    cores?: number;
    memoryGB?: number;
    freeMemoryGB?: number;
    loadAvg1m?: number;
    platform?: string;
    runtime?: string;
    hardwareClass?: string;
}

export interface PerfHostReport {
    cpu: string;
    cores: number;
    memoryGB: number;
    freeMemoryGB: number;
    loadAvg1m: number;
    platform: string;
    runtime: string;
    hardwareClass: string;
    noisy: boolean;
    noisyReasons: string[];
}

export interface PerfMetricBudgetSpec {
    label?: string;
    unit: PerfBudgetUnit;
    p50: number;
    p95: number;
    status?: 'active' | 'pending';
    ciBudgetFactor?: 1;
    tolerance?: PerfTolerance;
}

export interface PerfInvariantSpec {
    label?: string;
    max: number;
}

export interface PerfBudgetConfig {
    regression?: {
        minRuns?: number;
        defaults?: Partial<Record<PerfBudgetUnit, PerfTolerance>>;
    };
    metrics: Record<string, PerfMetricBudgetSpec>;
    invariants?: Record<string, PerfInvariantSpec>;
}

export type PerfMetricVerdict = 'PASS' | 'FAIL' | 'PENDING' | 'NOT-RUN';
export type PerfRegressionVerdict = 'OK' | 'REGRESSED' | 'IMPROVED' | 'NO-BASELINE';

export interface PerfBaselineBundle {
    hardwareClass?: string;
    metrics: Record<string, PerfSampleSummary>;
}

export interface EvaluatePerfBudgetGateInput {
    budgets: PerfBudgetConfig;
    runs?: Record<string, ReadonlyArray<PerfSampleSummary> | ReadonlyArray<number> | PerfSampleSummary>;
    baseline?: PerfBaselineBundle | null;
    mode?: 'absolute' | 'relative';
    host?: PerfHostSnapshot | PerfHostReport | null;
    budgetFactor?: number;
    knownBudgetFailures?: ReadonlyArray<string>;
    ignoreKnownFailures?: boolean;
    invariants?: Record<string, number>;
    useDefaultTolerances?: boolean;
}

export interface PerfMetricGateEntry {
    metric: string;
    unit: PerfBudgetUnit;
    current: PerfSampleSummary | null;
    budget: { p50: number; p95: number };
    verdict: PerfMetricVerdict;
    regression: PerfRegressionVerdict;
    baseline: PerfSampleSummary | null;
    knownFailure?: boolean;
    blocking: boolean;
}

export interface PerfInvariantGateEntry {
    id: string;
    label?: string;
    value: number | null;
    max: number;
    verdict: 'PASS' | 'FAIL' | 'NOT-RUN';
    blocking: boolean;
}

export interface PerfBudgetGateReport {
    ok: boolean;
    blocking: boolean;
    mode: 'absolute' | 'relative';
    noisy: boolean;
    hardware: PerfHostReport;
    baselineSkippedReason: string | null;
    metrics: Record<string, PerfMetricGateEntry>;
    invariants: Record<string, PerfInvariantGateEntry>;
    staleKnownFailures: string[];
    failures: string[];
}

export declare const PERF_TIMING_UNITS: readonly PerfBudgetUnit[];
export declare const PERF_STRUCTURAL_UNITS: readonly PerfBudgetUnit[];
export declare const PERF_BUDGET_DEFAULTS: {
    readonly noisyLoadRatio: number;
    readonly noisyMinFreeMemGB: number;
    readonly tolerances: Readonly<Record<PerfBudgetUnit, PerfTolerance>>;
};

export declare function computeNearestRankPercentile(
    values: readonly number[],
    p: number
): number | null;

export declare function summarizePerfSamples(
    values: readonly number[],
    digits?: number
): PerfSampleSummary | null;

export declare function combinePerfRuns(
    perRun: ReadonlyArray<PerfSampleSummary>,
    digits?: number
): PerfSampleSummary | null;

export declare function detectNoisyPerfHost(
    snapshot?: PerfHostSnapshot | null,
    options?: { noisyLoadRatio?: number; noisyMinFreeMemGB?: number; runnerPrefix?: string }
): PerfHostReport;

export declare function evaluatePerfRegression(
    current: PerfSampleSummary,
    baseline: PerfSampleSummary | null | undefined,
    tolerance: PerfTolerance
): PerfRegressionVerdict;

export declare function evaluatePerfBudgetGate(
    input: EvaluatePerfBudgetGateInput
): PerfBudgetGateReport;
