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
    | 'MISSING_CIRCULATED_TOOL_CONTEXT'
    | 'DUPLICATE_TOOL_SEARCH_CALL_ID'
    | 'DUPLICATE_TOOL_SEARCH_RESULT';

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
    digest?: string | null;
    hits: number;
    recordedAtMs: number | null;
}

export interface ReadMemoStoredEntry {
    callSignature: string;
    preview: string;
    result: unknown;
    digest?: string | null;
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
    getFileDigest?: (relPath: string) => string | null;
    hasSeenFileDigest: (relPath: string, digest?: string | null) => boolean;
    recordFileDigest: (relPath: string, digest: string | null) => boolean;
    checkReadMemo: (callSignature: string, expectedDigest?: string | null) => ReadMemoCheckResult;
    recordReadMemo: (
        callSignature: string,
        entry?: string | { preview?: string; result?: unknown; digest?: string | null }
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
    executionId?: string;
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
    executionId?: string;
    currentDigest?: string;
    fileDigest?: string;
    digest?: string;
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
    executionId?: string;
    ok: boolean;
    rejected?: boolean;
    reason?: string;
    status?: 'COMMITTED' | 'FAILED' | 'UNKNOWN_COMMIT' | 'STALE_EXECUTION_IGNORED';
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
        clientSearchName?: string;
        clientSearchNames?: ReadonlyArray<string>;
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

export type ToolOutputDefectCode =
    | 'OUT_OF_SCOPE_QUERY'
    | 'MALFORMED_JSON_OUTPUT'
    | 'MISSING_REQUIRED_OBJECT'
    | 'MISSING_REQUIRED_FIELD'
    | 'MISSING_NUMERIC_FIELD'
    | 'NON_FINITE_NUMBER'
    | 'NON_INTEGER_NUMBER'
    | 'NUMERIC_OUT_OF_RANGE'
    | 'UNIT_MISMATCH'
    | 'INVALID_CONTRACT_REGEX'
    | 'MISSING_EVIDENCE_CITATION'
    | 'FORMULA_CONSISTENCY_MISMATCH';

export interface ToolOutputContractDefect {
    code: ToolOutputDefectCode;
    field: string | null;
    message: string;
}

export interface ToolOutputNumericRangeSpec {
    min?: number;
    max?: number;
    integer?: boolean;
    optional?: boolean;
}

export interface ToolOutputCitationSpec {
    field?: string;
    pattern?: string;
    minCount?: number;
}

export interface ToolOutputSumConsistencyRule {
    parts: ReadonlyArray<string>;
    total: string;
    tolerance?: number;
    optional?: boolean;
}

export interface ToolOutputContractSpec {
    parseJson?: boolean;
    requireJsonObject?: boolean;
    allowEmptyStrings?: boolean;
    coerceNumericStrings?: boolean;
    caseInsensitiveUnits?: boolean;
    outOfScope?: boolean;
    outOfScopeField?: string;
    refusalMessage?: string;
    requiredFields?: ReadonlyArray<string>;
    numericRanges?: Record<string, ToolOutputNumericRangeSpec>;
    expectedUnits?: Record<string, string | ReadonlyArray<string>>;
    requireCitations?: boolean | ToolOutputCitationSpec;
    sumConsistency?: ReadonlyArray<ToolOutputSumConsistencyRule>;
}

export interface ToolOutputContractValidationResult {
    valid: boolean;
    status: 'VALID' | 'OUTPUT_CONTRACT_DEFECT' | 'OUT_OF_SCOPE_REFUSED';
    defects: ToolOutputContractDefect[];
    correctivePrompt: string | null;
    refusalMessage: string | null;
}

export declare const TOOL_OUTPUT_DEFECT_CODES: {
    readonly OUT_OF_SCOPE_QUERY: 'OUT_OF_SCOPE_QUERY';
    readonly MALFORMED_JSON_OUTPUT: 'MALFORMED_JSON_OUTPUT';
    readonly MISSING_REQUIRED_OBJECT: 'MISSING_REQUIRED_OBJECT';
    readonly MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD';
    readonly MISSING_NUMERIC_FIELD: 'MISSING_NUMERIC_FIELD';
    readonly NON_FINITE_NUMBER: 'NON_FINITE_NUMBER';
    readonly NON_INTEGER_NUMBER: 'NON_INTEGER_NUMBER';
    readonly NUMERIC_OUT_OF_RANGE: 'NUMERIC_OUT_OF_RANGE';
    readonly UNIT_MISMATCH: 'UNIT_MISMATCH';
    readonly INVALID_CONTRACT_REGEX: 'INVALID_CONTRACT_REGEX';
    readonly MISSING_EVIDENCE_CITATION: 'MISSING_EVIDENCE_CITATION';
    readonly FORMULA_CONSISTENCY_MISMATCH: 'FORMULA_CONSISTENCY_MISMATCH';
};

export declare function validateToolOutputContract(
    payload: unknown,
    contract?: ToolOutputContractSpec
): ToolOutputContractValidationResult;

// ============================================================================
// Roomsmith Harvested Architectural Grounding, Diversity & Batch Gate Bricks
// ============================================================================

export type Point2DTuple = [number, number];

export declare const SPATIAL_GROUNDING_DEFAULTS: Readonly<{
    minWallRun: 0.05;
    wallProximityTol: 0.12;
    tightRoomThreshold: 4.0;
    boundaryTol: 0.01;
    collisionTol: 0.02;
}>;

export interface SpatialWallInput {
    id: string;
    name?: string;
    role?: string;
    from?: Point2DTuple;
    to?: Point2DTuple;
    p0?: Point2DTuple;
    p1?: Point2DTuple;
}

export interface SpatialRoomShapeInput {
    type: 'rectangle' | 'rectangle_with_alcove' | 'polygon';
    width?: number;
    depth?: number;
    length?: number;
    w?: number;
    d?: number;
    origin?: Point2DTuple;
    points?: ReadonlyArray<Point2DTuple>;
    vertices?: ReadonlyArray<Point2DTuple>;
    wallIds?: ReadonlyArray<string>;
    wall_ids?: ReadonlyArray<string>;
    alcoveWall?: 'north' | 'south' | 'east' | 'west' | string;
    alcove_wall?: 'north' | 'south' | 'east' | 'west' | string;
    wall?: string;
    alcoveWidth?: number;
    alcove_width?: number;
    alcoveDepth?: number;
    alcove_depth?: number;
    alcoveOffset?: number;
    alcove_offset?: number;
    offset?: number;
    alcove?: {
        wall?: string;
        start?: number;
        end?: number;
        width?: number;
        depth?: number;
        offset?: number;
    };
}

export interface SpatialOpeningInput {
    tag: string;
    type: string;
    wall: string;
    pos: number;
    width: number;
    sill?: number;
    head?: number;
    desc?: string;
}

export interface SpatialFeatureInput {
    tag: string;
    kind?: string;
    type?: string;
    wall: string;
    pos: number;
    width?: number;
    height?: number;
    z?: number;
    sill?: number;
    desc?: string;
}

export interface SpatialRoomConfigInput {
    name?: string;
    units?: string;
    ceilingHeight?: number;
    ceiling_height?: number;
    points?: ReadonlyArray<Point2DTuple>;
    vertices?: ReadonlyArray<Point2DTuple>;
    wallIds?: ReadonlyArray<string>;
    wall_ids?: ReadonlyArray<string>;
    shape?: SpatialRoomShapeInput;
    walls?: ReadonlyArray<SpatialWallInput>;
    wallNames?: Record<string, string | { name?: string; role?: string }>;
    wall_names?: Record<string, string | { name?: string; role?: string }>;
    openings?: ReadonlyArray<SpatialOpeningInput>;
    features?: ReadonlyArray<SpatialFeatureInput>;
    keyDimensions?: { across?: number; along?: number };
    key_dimensions?: { across?: number; along?: number };
    confirmed?: boolean;
    mustAppear?: ReadonlyArray<string>;
    must_appear?: ReadonlyArray<string>;
    shellNotes?: ReadonlyArray<string>;
    shell_notes?: ReadonlyArray<string>;
}

export interface CompiledSpatialWall {
    id: string;
    name: string;
    role: string;
    p0: Point2DTuple;
    p1: Point2DTuple;
    length: number;
    tangent: Point2DTuple;
    inward: Point2DTuple;
}

export interface CompiledSpatialOpening {
    tag: string;
    type: string;
    wall: string;
    pos: number;
    width: number;
    sill: number;
    head: number;
    desc: string;
}

export interface CompiledSpatialFeature {
    tag: string;
    kind: string;
    wall: string;
    pos: number;
    width: number;
    height: number;
    z: number;
    desc: string;
}

export interface SpatialRoomModel {
    name: string;
    units: string;
    ceilingHeight: number;
    winding: 'ccw' | 'cw';
    area: number;
    bbox: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
    };
    narrowDim: number;
    longDim: number;
    confirmed: boolean;
    mustAppear: string[];
    shellNotes: string[];
    walls: CompiledSpatialWall[];
    openings: CompiledSpatialOpening[];
    features: CompiledSpatialFeature[];
    solidWallIds: string[];
}

export interface ProjectPlanPointToSvgOptions {
    scale?: number;
    marginLeft?: number;
    marginTop?: number;
}

export interface SvgProjectedPoint {
    x: number;
    y: number;
}

export type SpatialContainmentDefectCode =
    | 'OUTSIDE_ROOM_POLYGON'
    | 'ITEM_COLLISION'
    | 'OPENING_BLOCKED';

export interface SpatialLayoutItemInput {
    label: string;
    id?: string;
    x: number;
    y: number;
    w: number;
    d: number;
    z?: number;
    h?: number;
    rotationDeg?: number;
    rotation_deg?: number;
    inside?: boolean;
    allowFloorOverlay?: boolean;
    allow_floor_overlay?: boolean;
    kind?: string;
}

export interface AuditSpatialLayoutContainmentOptions {
    minWallRun?: number;
    min_wall_run?: number;
    wallProximityTol?: number;
    wall_proximity_tol?: number;
    boundaryTol?: number;
    boundary_tol?: number;
    collisionTol?: number;
    collision_tol?: number;
}

export interface SpatialContainmentDefect {
    code: SpatialContainmentDefectCode;
    item: string;
    detail: string;
}

export interface SpatialWallAttribution {
    label: string;
    wallId: string;
    wallUStart: number;
    run: number;
    interiorLeftOffset: number;
    interiorRightOffset: number;
    z: number;
    h: number;
}

export interface SpatialLayoutContainmentAuditResult {
    valid: boolean;
    defects: SpatialContainmentDefect[];
    wallAttributions: SpatialWallAttribution[];
}

export type SpatialContainmentAuditResult = SpatialLayoutContainmentAuditResult;

export interface SpatialCameraViewConfig {
    id: string;
    from: Point2DTuple;
    lookAt?: Point2DTuple;
    look_at?: Point2DTuple;
    camera?: string;
    scene?: string;
}

export interface CompileSpatialCameraPromptOptions {
    tightRoomThreshold?: number;
    tight_room_threshold?: number;
}

export interface SpatialCameraPromptResult {
    viewId: string;
    prompt: string;
    shellBlock: string;
    solidClause: string;
    scaleBlock: string;
    orientationBlock: string;
    mustAppearBlock: string;
    sides: {
        LEFT: string[];
        AHEAD: string[];
        RIGHT: string[];
        BEHIND: string[];
    };
    visibleWindowTags: string[];
    isTightRoom: boolean;
    sceneConflicts: string[];
}

export declare const DEFAULT_STRUCTURAL_DESIGN_AXES: readonly [
    'plan',
    'ceiling',
    'floor',
    'seating',
    'storage',
    'lighting',
    'programme'
];

export interface StructuralDesignCandidateInput {
    id: string;
    name?: string;
    budgetTier?: string;
    budget_tier?: string;
    axes?: Record<string, string>;
}

export interface EvaluateStructuralAxesDiversityOptions {
    axes?: ReadonlyArray<string>;
    minDifferingAxes?: number;
    min_differing_axes?: number;
    similarityThreshold?: number;
    similarity_threshold?: number;
    requiredBudgetTiers?: ReadonlyArray<string>;
    required_budget_tiers?: ReadonlyArray<string>;
}

export interface StructuralAxesPairResult {
    a: string;
    b: string;
    differingAxes: string[];
    sharedAxes: string[];
    diffCount: number;
    distinct: boolean;
}

export interface StructuralAxesNearDuplicate {
    a: string;
    b: string;
    diffCount: number;
    sharedAxes: string[];
}

export interface StructuralMissingAxisEntry {
    id: string;
    axis: string;
}

export interface StructuralAxesDiversityResult {
    valid: boolean;
    axes: string[];
    minDifferingAxes: number;
    candidateCount: number;
    pairResults: StructuralAxesPairResult[];
    nearDuplicates: StructuralAxesNearDuplicate[];
    missingAxes: StructuralMissingAxisEntry[];
    missingBudgetTiers: string[];
    summary: string;
}

export type BatchRenderGateCode =
    | 'ROOM_MODEL_UNAPPROVED'
    | 'PILOT_UNAPPROVED'
    | 'SPEND_GATE_UNAPPROVED'
    | 'SPEND_CEILING_EXCEEDED'
    | 'CONSECUTIVE_FAILURES_ABORT'
    | 'MISSING_VIEW_CAMERA'
    | 'MISSING_ORIENTATION_VECTORS'
    | 'MISSING_REFERENCE_DRAWING'
    | 'SHELL_DRAWING_FALLBACK'
    | 'MISSING_REFERENCE_PHOTO'
    | 'UNCONFIRMED_DIMENSIONS';

export type BatchRenderApprovalGateName =
    | 'brief'
    | 'room-model'
    | 'direction-set'
    | 'pilot'
    | 'spend'
    | 'report';

export declare const BATCH_RENDER_GATE_CODES: Readonly<{
    ROOM_MODEL_UNAPPROVED: 'ROOM_MODEL_UNAPPROVED';
    PILOT_UNAPPROVED: 'PILOT_UNAPPROVED';
    SPEND_GATE_UNAPPROVED: 'SPEND_GATE_UNAPPROVED';
    SPEND_CEILING_EXCEEDED: 'SPEND_CEILING_EXCEEDED';
    CONSECUTIVE_FAILURES_ABORT: 'CONSECUTIVE_FAILURES_ABORT';
    MISSING_VIEW_CAMERA: 'MISSING_VIEW_CAMERA';
    MISSING_ORIENTATION_VECTORS: 'MISSING_ORIENTATION_VECTORS';
    MISSING_REFERENCE_DRAWING: 'MISSING_REFERENCE_DRAWING';
    SHELL_DRAWING_FALLBACK: 'SHELL_DRAWING_FALLBACK';
    MISSING_REFERENCE_PHOTO: 'MISSING_REFERENCE_PHOTO';
    UNCONFIRMED_DIMENSIONS: 'UNCONFIRMED_DIMENSIONS';
}>;

export declare const VALID_BATCH_RENDER_GATES: readonly [
    'brief',
    'room-model',
    'direction-set',
    'pilot',
    'spend',
    'report'
];

export interface RenderBatchDirectionSpec {
    id: string;
    thesis?: string;
    render?: Record<string, string>;
}

export interface RenderBatchViewSpec {
    id: string;
    camera?: string;
    from?: Point2DTuple | null;
    lookAt?: Point2DTuple | null;
    look_at?: Point2DTuple | null;
    drawings?: ReadonlyArray<string>;
    photos?: ReadonlyArray<string>;
}

export interface RenderBatchDryRunSpec {
    directions: ReadonlyArray<RenderBatchDirectionSpec>;
    views: ReadonlyArray<RenderBatchViewSpec>;
    availableDrawings?: ReadonlyArray<string>;
    available_drawings?: ReadonlyArray<string>;
    availablePhotos?: ReadonlyArray<string>;
    available_photos?: ReadonlyArray<string>;
    roomConfirmed?: boolean;
    room_confirmed?: boolean;
    backend?: string;
    freeBackendIds?: ReadonlyArray<string>;
    free_backend_ids?: ReadonlyArray<string>;
    freeQuotaPerWindow?: number;
    free_quota_per_window?: number;
    paidUsdPerImage?: number;
    paid_usd_per_image?: number;
    maxSpendUsd?: number | null;
    max_spend_usd?: number | null;
    spentUsd?: number;
    spent_usd?: number;
}

export interface RenderBatchDiagnosticItem {
    code: BatchRenderGateCode;
    message: string;
}

export interface RenderBatchViewReport {
    directionId: string;
    viewId: string;
    ready: boolean;
    errors: RenderBatchDiagnosticItem[];
    warnings: RenderBatchDiagnosticItem[];
    resolvedRefs: string[];
}

export interface RenderBatchForecast {
    backend: string;
    isFree: boolean;
    totalImages: number;
    windowsNeeded: number;
    quotaPauses: number;
    estimatedCostUsd: number;
    exceedsCeiling: boolean;
}

export interface RenderBatchDryRunResult {
    valid: boolean;
    totalViews: number;
    readyViews: number;
    errorCount: number;
    warningCount: number;
    viewReports: RenderBatchViewReport[];
    forecast: RenderBatchForecast;
}

export interface GateApprovalMetadata {
    approved?: boolean;
    by?: string;
    note?: string;
}

export interface PilotSpendBatchGateOptions {
    defaultBackend?: string;
    default_backend?: string;
    fallbackBackend?: string | null;
    fallback_backend?: string | null;
    freeBackends?: ReadonlyArray<string>;
    free_backends?: ReadonlyArray<string>;
    maxSpendUsd?: number | null;
    max_spend_usd?: number | null;
    initialSpentUsd?: number;
    initial_spent_usd?: number;
    maxConsecutiveFailures?: number;
    max_consecutive_failures?: number;
    pilotDirectionId?: string | null;
    pilot_direction_id?: string | null;
    initialApprovals?: Record<string, boolean | GateApprovalMetadata>;
    initial_approvals?: Record<string, boolean | GateApprovalMetadata>;
}

export interface BatchTodoTaskInput {
    directionId?: string;
    direction_id?: string;
    viewId?: string;
    view_id?: string;
    completed?: boolean;
}

export interface NormalizedBatchTodoTask {
    directionId: string;
    viewId: string;
    completed: boolean;
}

export interface BatchOutcomeInput {
    directionId?: string;
    direction_id?: string;
    viewId?: string;
    view_id?: string;
    ok: boolean;
    costUsd?: number;
    cost_usd?: number;
    backend?: string;
}

export interface PilotSpendBatchGateState {
    approvals: Record<string, { approved: true; by: string; note: string }>;
    spentUsd: number;
    maxSpendUsd: number | null;
    remainingBudgetUsd: number | null;
    consecutiveFailures: number;
    maxConsecutiveFailures: number;
    defaultBackend: string;
    fallbackBackend: string | null;
    freeBackends: string[];
    pilotDirectionId: string | null;
    ledger: Array<{
        directionId: string;
        viewId: string;
        ok: boolean;
        costUsd: number;
        backend: string;
    }>;
    auditLog: Array<
        | { action: 'approve'; gate: BatchRenderApprovalGateName; by: string; note: string }
        | { action: 'revoke'; gate: BatchRenderApprovalGateName; reason: string }
    >;
}

export interface PilotSpendBatchGate {
    approveGate: (
        gate: BatchRenderApprovalGateName | string,
        meta?: GateApprovalMetadata | string
    ) => { ok: true; gate: BatchRenderApprovalGateName; approved: true; by: string; note: string };
    revokeGate: (
        gate: BatchRenderApprovalGateName | string,
        reason?: string | { reason?: string }
    ) => { ok: true; gate: BatchRenderApprovalGateName; approved: false; reason: string };
    isApproved: (gate: BatchRenderApprovalGateName | string) => boolean;
    resolveBackend: (requested?: string | null) => {
        ok: boolean;
        backend: string | null;
        source: 'requested' | 'default';
        code: BatchRenderGateCode | null;
        reason: string | null;
    };
    resolveFallback: (currentBackend?: string | null) => {
        ok: boolean;
        backend: string | null;
        code: BatchRenderGateCode | null;
        reason: string | null;
    };
    planBatchTodo: (tasks: ReadonlyArray<BatchTodoTaskInput>) => {
        ok: boolean;
        code: BatchRenderGateCode | null;
        allowedTasks: NormalizedBatchTodoTask[];
        blockedReason: string | null;
        pilotRestricted: boolean;
    };
    recordOutcome: (outcome: BatchOutcomeInput) => {
        ok: boolean;
        spentUsd: number;
        remainingBudgetUsd: number | null;
        consecutiveFailures: number;
        haltedCode: BatchRenderGateCode | null;
    };
    getState: () => PilotSpendBatchGateState;
}

export declare function compileSpatialRoomModel(config: SpatialRoomConfigInput): SpatialRoomModel;

export declare function projectPlanPointToSvg(
    roomModel: SpatialRoomModel | { bbox: { minX: number; minY: number; maxX: number; maxY: number } },
    point: Point2DTuple,
    options?: ProjectPlanPointToSvgOptions
): SvgProjectedPoint;

export declare function auditSpatialLayoutContainment(
    roomModel: SpatialRoomModel,
    items: ReadonlyArray<SpatialLayoutItemInput>,
    options?: AuditSpatialLayoutContainmentOptions
): SpatialLayoutContainmentAuditResult;

export declare function compileSpatialCameraPrompt(
    roomModel: SpatialRoomModel,
    viewConfig: SpatialCameraViewConfig,
    options?: CompileSpatialCameraPromptOptions
): SpatialCameraPromptResult;

export declare function evaluateStructuralAxesDiversity(
    candidates: ReadonlyArray<StructuralDesignCandidateInput>,
    options?: EvaluateStructuralAxesDiversityOptions
): StructuralAxesDiversityResult;

export declare function validateRenderBatchDryRun(
    spec: RenderBatchDryRunSpec
): RenderBatchDryRunResult;

export declare function createPilotSpendBatchGate(
    options?: PilotSpendBatchGateOptions
): PilotSpendBatchGate;

export type SnapshotUpdateRunner = 'vitest' | 'jest' | 'pytest' | 'bun';

export interface AllowedScopedSnapshotUpdate {
    fileSubstring?: string;
    file_substring?: string;
    filter: string;
}

export interface EvaluateSnapshotUpdateOptions {
    shell?: string | null;
    allowedScopedUpdates?: ReadonlyArray<AllowedScopedSnapshotUpdate> | null;
    allowed_scoped_updates?: ReadonlyArray<AllowedScopedSnapshotUpdate> | null;
}

export interface SnapshotUpdateEvaluationResult {
    allowed: boolean;
    code: 'SNAPSHOT_FILTERED_UPDATE' | null;
    runner: SnapshotUpdateRunner | null;
    filter: string | null;
    files: string[];
    reason: string | null;
    correctivePrompt: string | null;
}

export declare function evaluateSnapshotUpdateCommand(
    command: string,
    options?: EvaluateSnapshotUpdateOptions | null
): SnapshotUpdateEvaluationResult;

export interface InspectRecursiveDeleteSymlinksOptions {
    cwd?: string | null;
    shell?: string | null;
    maxDepth?: number;
    max_depth?: number;
    maxEntries?: number;
    max_entries?: number;
}

export interface RecursiveDeleteSymlinkInspectionResult {
    safe: boolean;
    code: 'RECURSIVE_DELETE_THROUGH_SYMLINK' | null;
    targetsChecked: string[];
    linksFound: string[];
    truncatedScan: boolean;
    reason: string | null;
    correctivePrompt: string | null;
}

export declare function inspectRecursiveDeleteSymlinks(
    commandOrPaths: string | Iterable<string>,
    options?: InspectRecursiveDeleteSymlinksOptions | null
): RecursiveDeleteSymlinkInspectionResult;

export interface DeterministicStepMeterOptions {
    stepLimit?: number;
    step_limit?: number;
    outputLimit?: number;
    output_limit?: number;
    coordinateLimit?: number;
    coordinate_limit?: number;
}

export interface StepLimitDiagnostic {
    code: 'E_STEP_LIMIT';
    limit: number;
    attempted: number;
    context: unknown;
    message: string;
}

export interface DrawingLimitDiagnostic {
    code: 'E_DRAWING_LIMIT';
    limit: number;
    attempted: number;
    context: unknown;
    message: string;
}

export interface OutOfRangeCoordinateDiagnostic {
    code: 'E_OUT_OF_RANGE';
    limit: number;
    value: unknown;
    context: unknown;
    message: string;
}

export type DeterministicStepMeterDiagnostic =
    | StepLimitDiagnostic
    | DrawingLimitDiagnostic
    | OutOfRangeCoordinateDiagnostic;

export type ChargeStepsResult =
    | {
        ok: true;
        diagnostic: null;
        remainingSteps: number;
    }
    | {
        ok: false;
        diagnostic: StepLimitDiagnostic;
    };

export type ChargeOutputResult =
    | {
        ok: true;
        diagnostic: null;
        remainingOutput: number;
    }
    | {
        ok: false;
        diagnostic: DrawingLimitDiagnostic;
    };

export type CheckCoordinateResult =
    | {
        ok: true;
        diagnostic: null;
    }
    | {
        ok: false;
        diagnostic: OutOfRangeCoordinateDiagnostic;
    };

export interface DeterministicStepMeterSnapshot {
    ok: boolean;
    stepsUsed: number;
    stepLimit: number;
    outputUsed: number;
    outputLimit: number;
    coordinateLimit: number;
    diagnostics: DeterministicStepMeterDiagnostic[];
}

export interface DeterministicStepMeter {
    chargeSteps: (count?: number, context?: unknown) => ChargeStepsResult;
    chargeOutput: (cost?: number, context?: unknown) => ChargeOutputResult;
    checkCoordinate: (value: unknown, context?: unknown) => CheckCoordinateResult;
    snapshot: () => DeterministicStepMeterSnapshot;
}

export declare function createDeterministicStepMeter(
    options?: DeterministicStepMeterOptions | null
): DeterministicStepMeter;

export type Matrix4x4RowMajor = readonly [
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number]
];

export type Vec3Tuple = readonly [number, number, number];

export interface SpatialCaptureDefaults {
    readonly settleSeconds: number;
    readonly maxFrameGapSeconds: number;
    readonly maxLinearSpeedMps: number;
    readonly maxAngularSpeedDps: number;
    readonly minSampleIntervalSeconds: number;
    readonly minTranslationDeltaM: number;
    readonly minRotationDeltaDeg: number;
    readonly heartbeatIntervalSeconds: number;
    readonly heartbeatMinTranslationDeltaM: number;
    readonly heartbeatMinRotationDeltaDeg: number;
    readonly maxFrames: number;
    readonly nominalSceneDepthM: number;
    readonly coachBlurPx: number;
    readonly dropBlurPx: number;
    readonly orthonormalTolerance: number;
    readonly finalRowTolerance: number;
}

export declare const SPATIAL_CAPTURE_DEFAULTS: SpatialCaptureDefaults;

export type InputSuitabilityIssueCode =
    | 'extreme_viewpoint'
    | 'watermark_or_label'
    | 'tight_space'
    | 'low_quality'
    | 'non_scene'
    | 'people_present'
    | 'other';

export declare const INPUT_SUITABILITY_ISSUE_CODES: readonly InputSuitabilityIssueCode[];

export interface PinholeIntrinsics {
    fxPx?: number;
    fyPx?: number;
    cxPx?: number;
    cyPx?: number;
    fx_px?: number;
    fy_px?: number;
    cx_px?: number;
    cy_px?: number;
}

export interface ProjectedWorldPixelResult {
    inFront: boolean;
    cameraPoint: [number, number, number];
    pixel: [number, number] | null;
}

export interface CameraTrajectoryIssue {
    code: string;
    message: string;
    frameIndex: number;
}

export interface ValidateCameraTrajectoryOptions {
    expectedCount?: number;
    timestampsSeconds?: readonly number[];
    orthonormalTolerance?: number;
    finalRowTolerance?: number;
    maxIssuesPerCode?: number;
    maxLinearSpeedMps?: number;
    maxAngularSpeedDps?: number;
    poseConvention?: 'camera_from_world' | 'world_from_camera';
}

export interface ValidateCameraTrajectoryResult {
    ok: boolean;
    frameCount: number;
    issues: CameraTrajectoryIssue[];
}

export interface MotionBlurEstimateParams {
    fxPx?: number;
    fx_px?: number;
    angularSpeedRadS?: number;
    angular_speed_rad_s?: number;
    lateralSpeedMS?: number;
    lateral_speed_m_s?: number;
    exposureSeconds?: number;
    exposure_s?: number;
    sceneDepthM?: number;
    scene_depth_m?: number;
    coachThresholdPx?: number;
    dropThresholdPx?: number;
}

export interface MotionBlurEstimateResult {
    blurPx: number;
    rotationalBlurPx: number;
    translationalBlurPx: number;
    shouldCoach: boolean;
    shouldDrop: boolean;
}

export interface TrackingSettleGatePolicy {
    settleSeconds?: number;
    maxFrameGapSeconds?: number;
    maxLinearSpeedMps?: number;
    maxAngularSpeedDps?: number;
}

export interface TrackingSettleFrameInput {
    timestampS?: number;
    timestamp?: number;
    trackingNormal: boolean;
    position?: Vec3Tuple | null;
    rotationMatrix?: readonly (readonly number[])[] | null;
}

export interface TrackingSettleObservation {
    settled: boolean;
    reason: string;
    continuousNormalSeconds: number;
    linearSpeedMps: number;
    angularSpeedDps: number;
}

export interface TrackingSettleGate {
    observe: (frame: TrackingSettleFrameInput) => TrackingSettleObservation;
    reset: () => void;
    snapshot: () => {
        normalStartTs: number | null;
        lastTs: number | null;
        discontinuityCount: number;
        settleSeconds: number;
        maxFrameGapSeconds: number;
        maxLinearSpeedMps: number;
        maxAngularSpeedDps: number;
    };
}

export interface ContinuousScanSamplerPolicy {
    minSampleIntervalSeconds?: number;
    minTranslationDeltaM?: number;
    minRotationDeltaDeg?: number;
    heartbeatIntervalSeconds?: number;
    heartbeatMinTranslationDeltaM?: number;
    heartbeatMinRotationDeltaDeg?: number;
    maxFrames?: number;
}

export interface ContinuousScanCandidate {
    timestampS?: number;
    timestamp?: number;
    trackingNormal?: boolean;
    position: Vec3Tuple;
    forwardVector?: Vec3Tuple;
    rotationMatrix?: readonly (readonly number[])[] | null;
}

export interface ContinuousScanDecision {
    accept: boolean;
    reason: string;
    poseDeltaM: number;
    poseDeltaDeg: number;
    frameCount: number;
    totalFrames: number;
    atLimit: boolean;
    approachingLimit: boolean;
}

export interface ContinuousScanSamplerStats {
    frameCount: number;
    priorFrameCount: number;
    totalFrames: number;
    maxFrames: number;
    pathLengthM: number;
    durationSeconds: number;
}

export interface ContinuousScanSampler {
    evaluate: (candidate: ContinuousScanCandidate) => ContinuousScanDecision;
    reset: (priorCount?: number) => void;
    getStats: () => ContinuousScanSamplerStats;
}

export interface InputSuitabilityIssue {
    code: InputSuitabilityIssueCode;
    severity: 'error' | 'warning';
    message: string;
}

export interface InputSuitabilityFixOption {
    id: string;
    issueCode: InputSuitabilityIssueCode;
    label: string;
    description: string;
}

export interface InputSuitabilitySignals {
    inputKind?: 'image' | 'panorama' | 'text' | string;
    input_kind?: string;
    extremeViewpoint?: boolean;
    hasWatermarkOrLabel?: boolean;
    isTightSpace?: boolean;
    lowQuality?: boolean;
    blurPx?: number;
    isNonScene?: boolean;
    peoplePresent?: boolean;
    extraIssues?: ReadonlyArray<{ code?: string; severity?: 'error' | 'warning'; message?: string }>;
}

export interface InputSuitabilityPolicy {
    skip?: boolean;
    errorOnFail?: boolean;
    error_on_fail?: boolean;
    maxBlurPx?: number;
}

export interface InputSuitabilityResult {
    ok: boolean;
    statusCode: 200 | 422;
    code: 'VALIDATION_FAILED' | null;
    skipped: boolean;
    mode: 'skip' | 'advisory' | 'strict';
    passed: boolean;
    issues: InputSuitabilityIssue[];
    warnings: InputSuitabilityIssue[];
    fixOptions: InputSuitabilityFixOption[];
}

export declare function arkitWorldFromCameraToOpenCv(
    arkitWorldFromCamera: Matrix4x4RowMajor
): [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number]
];

export declare function openCvPointToYUpWorld(point3: Vec3Tuple): [number, number, number];

export declare function openCvCameraFromWorldToYUpViewer(
    cameraFromSplat: Matrix4x4RowMajor
): [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number]
];

export declare function projectWorldPointToPixel(
    pointWorld: Vec3Tuple,
    cameraFromWorld: Matrix4x4RowMajor,
    intrinsics: PinholeIntrinsics
): ProjectedWorldPixelResult;

export declare function validateCameraTrajectory(
    matrices: ReadonlyArray<Matrix4x4RowMajor>,
    options?: ValidateCameraTrajectoryOptions | null
): ValidateCameraTrajectoryResult;

export declare function estimateMotionBlurPixels(
    params: MotionBlurEstimateParams
): MotionBlurEstimateResult;

export declare function createTrackingSettleGate(
    policy?: TrackingSettleGatePolicy | null
): TrackingSettleGate;

export declare function createContinuousScanSampler(
    policy?: ContinuousScanSamplerPolicy | null
): ContinuousScanSampler;

export declare function evaluateInputSuitabilityGate(
    signals?: InputSuitabilitySignals | null,
    policy?: InputSuitabilityPolicy | null
): InputSuitabilityResult;
