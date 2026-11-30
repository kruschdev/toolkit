export declare const RAW_RAG_DEFAULTS: {
    readonly windowTokens: number;
    readonly overlapTokens: number;
    readonly strideTokens: number;
    readonly denseCandidateK: number;
    readonly finalRerankK: number;
    readonly maxEvidenceTokens: number;
    readonly turnExpansion: boolean;
    readonly deduplicateTurns: boolean;
    readonly chronologicalOrder: boolean;
    readonly llmIngestionCalls: 0;
};

export declare const RAG_BASELINE_CONSTRAINTS: {
    readonly minChunkTokens: number;
    readonly recommendedChunkRange: readonly [number, number];
    readonly maxRecommendedChunkTokens: number;
    readonly minRecommendedTopK: number;
    readonly optimalTopKRange: readonly [number, number];
    readonly maxDistractorSafeTopK: number;
    readonly recommendedDenseCandidateK: number;
    readonly requiresCrossEncoderRerank: boolean;
    readonly allowDestructiveOverwrite: boolean;
};

export declare const QWEN_RERANKER_TEMPLATE: {
    readonly system: string;
    readonly instruction: string;
};

export declare const LEGAL_BOILERPLATE_STOPWORDS: ReadonlySet<string>;

export interface TokenWithOffset {
    token: string;
    start: number;
    end: number;
}

export interface ConversationTurnInput {
    turnId?: string;
    id?: string | number;
    date?: string | number | null;
    sessionDate?: string | null;
    createdAt?: string | null;
    speaker?: string;
    role?: string;
    content?: string;
    text?: string;
    imageCaptions?: string[];
    imageCaption?: string;
    phase?: number | null;
    timestamp?: number | null;
    [key: string]: unknown;
}

export interface SerializedConversationTurn {
    turnIndex: number;
    turnId: string;
    date: string;
    speaker: string;
    content: string;
    imageCaptions: string[];
    phase: number | null;
    timestamp: number | null;
    serialized: string;
}

export interface ConversationWindow {
    windowId: string;
    windowIndex: number;
    text: string;
    contentHash: string;
    startToken: number;
    endToken: number;
    tokenCount: number;
    turnIndices: number[];
    turnIds: string[];
    minPhase: number | null;
    maxPhase: number | null;
    minTimestamp: number | null;
    maxTimestamp: number | null;
}

export interface RagBaselineFinding {
    code: string;
    severity: 'error' | 'warning';
    message: string;
}

export interface RagBaselineAuditResult {
    valid: boolean;
    status: 'STRONG_RAW_RAG' | 'SUBOPTIMAL' | 'WEAKENED_BASELINE';
    findings: RagBaselineFinding[];
    recommendedConfig: typeof RAW_RAG_DEFAULTS;
}

export interface NormalizedAppendOnlyWriteOp {
    action: 'ADD' | 'NONE' | 'COMPLIANCE_TOMBSTONE';
    originalAction: string;
    effectiveWrite: boolean;
    supersedesId: string | null;
    targetId: string | null;
    text: string;
    reason: string;
}

export interface MutationStreamAuditResult {
    totalDecisions: number;
    rawCounts: Record<string, number>;
    normalizedCounts: Record<string, number>;
    effectiveAddCount: number;
    effectiveMutationCount: number;
    effectiveMutationRate: number;
    noopOrMalformedMutationCount: number;
    normalizedDecisions: NormalizedAppendOnlyWriteOp[];
}

export interface RerankedWindow extends Partial<ConversationWindow> {
    windowId: string;
    text: string;
    denseScore: number;
    rerankScore: number;
    rerankMode: 'custom_fn' | 'logprobs' | 'token' | 'deterministic_cross_encoder' | (string & {});
    [key: string]: unknown;
}

export interface ReaderEvidenceEntry {
    entryId: string;
    sourceType: 'expanded_turn' | 'expanded_window_turns' | 'raw_window';
    windowId?: string;
    turnIndices: number[];
    orderKey: number;
    text: string;
    tokenCount: number;
}

export interface AssembledReaderEvidence {
    contextText: string;
    entries: ReaderEvidenceEntry[];
    tokenCount: number;
    selectedWindowCount: number;
    retainedEntryCount: number;
    turnExpansionApplied: boolean;
    budgetPolicyTriggered: 'NONE' | 'DISABLED_TURN_EXPANSION' | 'PREFIX_COMPLETE_WINDOWS';
}

export interface RawRagRetrieveResult extends AssembledReaderEvidence {
    query: string;
    selectedWindows: RerankedWindow[];
    denseCandidateCount: number;
    llmIngestionCalls: 0;
}

export interface RawRagIndexOptions {
    windowTokens?: number;
    overlapTokens?: number;
    denseCandidateK?: number;
    finalRerankK?: number;
    maxEvidenceTokens?: number;
    turnExpansion?: boolean;
    deduplicateTurns?: boolean;
    chronologicalOrder?: boolean;
    model?: string;
    dimensions?: number;
    host?: string;
    domain?: string;
    offline?: boolean;
    mock?: boolean;
    isolatePhases?: boolean;
    idPrefix?: string;
    rerankerFn?: (query: string, candidate: any) => Promise<any> | any;
    endpoint?: string;
    rerankerModel?: string;
    fetchImpl?: typeof fetch;
}

export interface RawRagIndex {
    addTurns: (newTurns?: Array<ConversationTurnInput | string>) => Promise<{
        addedTurns: number;
        totalTurns: number;
        totalWindows: number;
        llmIngestionCalls: 0;
    }>;
    applyWriteProposal: (
        proposal?: Record<string, any>,
        writeOptions?: { explicitComplianceErase?: boolean }
    ) => Promise<NormalizedAppendOnlyWriteOp>;
    retrieve: (
        query: string,
        retrieveOptions?: {
            maxPhase?: number | null;
            maxTimestamp?: number | null;
            denseCandidateK?: number;
            finalRerankK?: number;
            topK?: number;
            domain?: string;
            offline?: boolean;
            maxEvidenceTokens?: number;
            turnExpansion?: boolean;
            deduplicateTurns?: boolean;
            chronologicalOrder?: boolean;
            rerankerFn?: (query: string, candidate: any) => Promise<any> | any;
            endpoint?: string;
            rerankerModel?: string;
            fetchImpl?: typeof fetch;
        }
    ) => Promise<RawRagRetrieveResult>;
    getStats: () => {
        turnCount: number;
        windowCount: number;
        cachedVectors: number;
        sidecarRecordCount: number;
        mutationProposalCount: number;
        llmIngestionCalls: 0;
        config: Record<string, unknown>;
    };
    exportSnapshot: () => {
        serializedTurns: SerializedConversationTurn[];
        windows: ConversationWindow[];
        sidecarRecords: Array<Record<string, unknown>>;
        mutationLog: NormalizedAppendOnlyWriteOp[];
    };
}

export declare function tokenizeWithOffsets(text: string): TokenWithOffset[];

export declare function estimateTokenCount(text: string): number;

export declare function serializeConversationTurn(
    turn: ConversationTurnInput | string,
    index?: number
): SerializedConversationTurn;

export declare function chunkConversationWindows(
    turns?: Array<ConversationTurnInput | string>,
    options?: {
        windowTokens?: number;
        overlapTokens?: number;
        idPrefix?: string;
        isolatePhases?: boolean;
    }
): {
    serializedTurns: SerializedConversationTurn[];
    windows: ConversationWindow[];
    totalTokens: number;
};

export declare function auditRagBaselineConfig(config?: Record<string, unknown>): RagBaselineAuditResult;

export declare function normalizeAppendOnlyWriteOp(
    proposal?: Record<string, any>,
    existingRecords?: Array<{ id?: string; text?: string; content?: string; deleted?: boolean }>,
    options?: { explicitComplianceErase?: boolean }
): NormalizedAppendOnlyWriteOp;

export declare function auditMutationStream(
    decisions?: Array<Record<string, any>>,
    options?: { explicitComplianceErase?: boolean }
): MutationStreamAuditResult;

export declare function buildQwenRerankerPrompt(
    query: string,
    passage: string,
    options?: { instruction?: string; system?: string }
): { system: string; user: string };

export declare function shouldNarrowCandidateSubSpan(options?: {
    allowSubSpanNarrowing?: boolean;
    domain?: string;
}): boolean;

export declare function scoreDeterministicCrossEncoder(
    query: string,
    passage: string,
    denseScore?: number,
    options?: { domain?: string }
): number;

export declare function rerankCandidateWindows(
    query: string,
    candidates?: Array<{ windowId: string; text: string; denseScore?: number; [key: string]: any }>,
    options?: {
        topK?: number;
        domain?: string;
        offline?: boolean;
        rerankerFn?: (query: string, candidate: any) => Promise<any> | any;
        endpoint?: string;
        rerankerModel?: string;
        timeoutMs?: number;
        fetchImpl?: typeof fetch;
    }
): Promise<RerankedWindow[]>;

export declare function assembleReaderEvidence(
    selectedWindows?: Array<Record<string, any>>,
    turns?: Array<ConversationTurnInput | SerializedConversationTurn | string>,
    options?: {
        maxEvidenceTokens?: number;
        turnExpansion?: boolean;
        deduplicateTurns?: boolean;
        chronologicalOrder?: boolean;
    }
): AssembledReaderEvidence;

export declare function evaluateCoverageAndUtilization(
    records?: Array<{ covered: boolean; accurate: number | boolean }>
): {
    totalQuestions: number;
    coveredCount: number;
    coverage: number;
    utilization: number;
    coveredContribution: number;
    uncoveredResidual: number;
    overallAccuracy: number;
    decompositionError: number;
};

export declare function evaluateConditionalPathRetention(
    records?: Array<{ hasResult: boolean; hasPath: boolean }>
): {
    totalQuestions: number;
    resultCount: number;
    jointPathAndResultCount: number;
    resultCoverage: number;
    pathCoverage: number;
    conditionalPathGivenResult: number;
};

export declare function createRawRagIndex(options?: RawRagIndexOptions): RawRagIndex;

export interface HeterogeneousRecallEntry {
    scope?: string;
    provider?: string;
    id?: string;
    ref?: string;
    claim?: string;
    text: string;
}

export interface FuseHeterogeneousRecallOptions {
    maxChars?: number;
    labels?: ReadonlyMap<string, string> | Record<string, string> | null;
    fenceLabel?: string;
    includeAlsoSuffix?: boolean;
}

export interface FusedRecallFact {
    scope: string;
    provider: string;
    id?: string;
    text: string;
    also: string[];
}

export interface FusedHeterogeneousRecallResult {
    selected: FusedRecallFact[];
    rendered: string;
    totalChars: number;
    droppedCount: number;
}

export interface ShownRecallItem {
    scope: string;
    provider: string;
    id?: string;
    hash: string;
}

export interface RecallDeltaSnapshot {
    shown: ShownRecallItem[];
}

export interface RecallProviderOutcome {
    scope: string;
    provider?: string;
    outcome: string;
    code?: string;
}

export interface ComputeRecallDeltaOptions {
    held?:
        | ReadonlyMap<string, ReadonlyMap<string, string | { text: string }>>
        | Record<string, Record<string, string | { text: string }>>
        | null;
    outcomes?: ReadonlyArray<RecallProviderOutcome>;
    labels?: ReadonlyMap<string, string> | Record<string, string> | null;
    fenceLabel?: string;
}

export interface RecallDeltaResult {
    text: string;
    snapshot: RecallDeltaSnapshot;
    addedCount: number;
    withdrawnByScope: Record<string, number>;
    unauthorized: boolean;
}

export declare function escapeUntrustedPromptText(value: unknown): string;

export declare function quoteUntrustedBlock(value: unknown, fenceLabel?: string): string;

export declare function fuseHeterogeneousRecall(
    entries?: ReadonlyArray<HeterogeneousRecallEntry>,
    options?: FuseHeterogeneousRecallOptions
): FusedHeterogeneousRecallResult;

export declare function computeRecallDelta(
    currentFacts?: ReadonlyArray<HeterogeneousRecallEntry>,
    previousSnapshot?: RecallDeltaSnapshot | null,
    options?: ComputeRecallDeltaOptions
): RecallDeltaResult;

export interface CorpusInformationIndex {
    docCount: number;
    defaultIdf: number;
    default_idf?: number;
    idf: Map<string, number> | Record<string, number>;
}

export interface CorpusInformationIndexOptions {
    stopwords?: Set<string> | ReadonlyArray<string>;
}

export interface InformationTheoreticCandidateInput {
    text?: string;
    content?: string;
    baseScore?: number;
    base_score?: number;
    rerankScore?: number;
    rerank_score?: number;
    score?: number;
    denseScore?: number;
    dense_score?: number;
    similarity?: number;
    channelScores?: ReadonlyArray<number>;
    channel_scores?: ReadonlyArray<number>;
    [key: string]: unknown;
}

export interface InformationTheoreticBreakdown {
    corpusInfoGain: number;
    poolInfoGain: number;
    infoDensity: number;
    signalConsensus: number;
    denseSurprisal: number;
}

export interface InformationTheoreticRerankedCandidate extends InformationTheoreticCandidateInput {
    infoRelevanceScore: number;
    blendedScore: number;
    infoBreakdown: InformationTheoreticBreakdown;
}

export interface InformationTheoreticRerankOptions {
    corpusIndex?: CorpusInformationIndex;
    infoWeight?: number;
    topK?: number;
    /** Optional head-precision + dense-tail cutoff: top `headLimit` slots use Memanto blendedScore, remaining tail preserves baseline dense/hybrid order. */
    headLimit?: number;
    stopwords?: Set<string> | ReadonlyArray<string>;
}

export declare function buildCorpusInformationIndex(
    documents?: ReadonlyArray<string | { text?: string; content?: string }>,
    options?: CorpusInformationIndexOptions
): CorpusInformationIndex;

export declare function rerankWithInformationTheoreticRelevance<T extends InformationTheoreticCandidateInput>(
    query: string,
    candidates?: ReadonlyArray<T>,
    options?: InformationTheoreticRerankOptions
): Array<T & InformationTheoreticRerankedCandidate>;

// ===========================================================================
// Harvested KITE Patterns (memoket/memoket-kite, Apache-2.0, arXiv:2610.41521)
// ===========================================================================

export declare const KITE_CANONICAL_REFUSAL: 'No information';

export declare const KITE_POSTPROC_RULES: readonly ['premise', 'hedge'];

export declare const KITE_DEFAULT_RELAX_ORDER: readonly [
    'grep',
    'event',
    'obj',
    'kind',
    'place',
    'who',
    'entities',
    'time',
    'topics'
];

export interface DocumentFrequencyIndex {
    docCount: number;
    byToken: Record<string, number>;
}

export type DocumentFrequencyLookup =
    | DocumentFrequencyIndex
    | { by_token: Record<string, number | ReadonlySet<unknown> | ReadonlyArray<unknown>> }
    | ReadonlyMap<string, number | ReadonlySet<unknown> | ReadonlyArray<unknown>>
    | Record<string, number | ReadonlySet<unknown> | ReadonlyArray<unknown>>;

export interface PremiseGateOptions {
    intent?: string;
    advicePattern?: RegExp;
}

export interface PremiseGateResult {
    subjects: string[];
    absentSubjects: string[];
    premiseRisk: boolean;
    stoodDownReason: string | null;
}

export interface EpistemicPostprocInput {
    question: string;
    answer: string;
    premiseGate?: Partial<PremiseGateResult> | null;
    allowRefusal?: boolean;
    advicePattern?: RegExp;
}

export interface EpistemicPostprocOptions {
    rules?: ReadonlyArray<string> | string;
    canonicalRefusal?: string;
}

export interface EpistemicPostprocResult {
    answer: string;
    prePostprocAnswer: string;
    refusedByPostproc: boolean;
    fired: Array<Record<string, unknown>>;
}

export interface ChannelLedgerCharge {
    compact?: number;
    real?: number;
    count?: number;
}

export interface ChannelLedgerEntry {
    compact: number;
    real: number;
    n: number;
}

export interface ChannelLedgerSnapshot {
    channels: Record<string, ChannelLedgerEntry>;
    readerCalls: Array<{ site: string; promptTokens: number }>;
    compactTotal: number;
    realTotal: number;
    callTotal: number;
    promptTokensMax: number;
    notes: Record<string, unknown>;
}

export interface ChannelLedger {
    charge: (channel: string, entry?: ChannelLedgerCharge) => void;
    recordCall: (site: string, promptText?: string) => number;
    note: (key: string, value: unknown) => void;
    snapshot: () => ChannelLedgerSnapshot;
    reset: () => void;
}

export interface ChannelLedgerOptions {
    tokenCounter?: (text: string) => number;
    subsetChannels?: ReadonlyArray<string> | ReadonlySet<string>;
}

export interface DisplaceEvidenceOptions {
    tokenCap?: number;
    strictSwap?: boolean;
    enforceHardCap?: boolean;
    maxIncoming?: number;
    rowOverheadTokens?: number;
    chronologicalOrder?: boolean;
    tokenCounter?: (row: Record<string, unknown>) => number;
}

export interface DisplaceEvidenceResult<T extends Record<string, unknown> = Record<string, unknown>> {
    rows: T[];
    addedRows: T[];
    droppedRows: T[];
    addedIds: string[];
    droppedIds: string[];
    incomingTokens: number;
    freedTokens: number;
    totalTokens: number;
}

export interface ConstraintRelaxationEvaluators {
    match: (constraints: Record<string, unknown>) => ReadonlyArray<string> | ReadonlySet<string>;
    hasPostings?: (key: string, value: unknown) => boolean;
    relaxStep?: (constraints: Record<string, unknown>, key: string) => Record<string, unknown> | null;
}

export interface ConstraintRelaxationOptions {
    minHits?: number;
    relaxOrder?: ReadonlyArray<string>;
    postingKeys?: ReadonlyArray<string>;
    pinnedKeys?: ReadonlyArray<string>;
    contentKeys?: ReadonlyArray<string>;
    requireContentAnchor?: boolean;
}

export interface ConstraintRelaxationResult {
    ids: string[];
    activeConstraints: Record<string, unknown>;
    prunedValues: Record<string, unknown[]>;
    relaxedKeys: string[];
    exhausted: boolean;
    trace: Array<Record<string, unknown>>;
}

export interface DualDateFactRecord {
    id?: string;
    text?: string;
    content?: string;
    eventDate?: string;
    sessionDate?: string;
    speaker?: string;
    src?: string | ReadonlyArray<string>;
}

export interface DualDateRenderOptions {
    dualDate?: boolean;
    annotateAll?: boolean;
    speakerLabel?: boolean;
    maxSpeakerChars?: number;
}

export interface DualDateRenderResult {
    rendered: string;
    dualDateApplied: boolean;
    hasRelativePhrase: boolean;
    effectiveDate: string;
}

export interface GovernedTopicDagOptions {
    admissionK?: number;
    promoteUnits?: number;
    promoteBuckets?: number;
    poolMax?: number;
}

export interface GovernedTopicSnapshotEntry {
    code: string;
    status: 'candidate' | 'canonical' | 'deprecated';
    parents: string[];
    aliases: string[];
    born: string;
    usage: Record<string, string>;
}

export interface GovernedTopicDagSnapshot {
    topics: Record<string, GovernedTopicSnapshotEntry>;
    aliases: Record<string, string>;
    oplog: string[];
}

export interface GovernedTopicDag {
    defineRoot: (code: string) => string;
    resolveTopic: (surface: string) => string | null;
    proposeTopic: (code: string, parent: string, unitId: string, bucket?: string) => string | null;
    aliasTopic: (surface: string, targetCode: string) => void;
    downset: (
        code: string,
        options?: { maxDepth?: number; maxWidth?: number; includeCandidates?: boolean }
    ) => string[];
    runPromotionPass: () => string[];
    hasConsolidationPressure: (poolMax?: number) => boolean;
    proposeTopicMerges: (options?: { minShared?: number }) => Array<[string, string]>;
    mergeTopics: (losers: ReadonlyArray<string>, winner: string) => Record<string, string>;
    checkInvariants: () => string[];
    renderTree: (options?: { maxLines?: number; includeCandidates?: boolean }) => string;
    snapshot: () => GovernedTopicDagSnapshot;
}

export interface EntityMergeProposalOptions {
    minLen?: number;
    minContainLen?: number;
    minHammingLen?: number;
}

export interface EntityMergeProposal {
    pair: [string, string];
    reason: 'containment' | 'hamming_1';
}

export declare function stemLexicalTokens(text: string): string[];

export declare function buildDocumentFrequencyIndex(
    documents?: ReadonlyArray<string | { text?: string; content?: string }>
): DocumentFrequencyIndex;

export declare function evaluatePremiseGate(
    question: string,
    dfIndex: DocumentFrequencyLookup,
    options?: PremiseGateOptions
): PremiseGateResult;

export declare function applyEpistemicPostproc(
    input: EpistemicPostprocInput,
    options?: EpistemicPostprocOptions
): EpistemicPostprocResult;

export declare function createChannelLedger(options?: ChannelLedgerOptions): ChannelLedger;

export declare function displaceEvidenceTokenNeutral<T extends Record<string, unknown> = Record<string, unknown>>(
    existingRows?: ReadonlyArray<T>,
    incomingRows?: ReadonlyArray<T>,
    options?: DisplaceEvidenceOptions
): DisplaceEvidenceResult<T>;

export declare function hasRelativeTimePhrase(text: string): boolean;

export declare function executeConstraintRelaxation(
    queryConstraints: Record<string, unknown>,
    evaluators: ConstraintRelaxationEvaluators,
    options?: ConstraintRelaxationOptions
): ConstraintRelaxationResult;

export declare function renderDualDateFact(
    record: DualDateFactRecord,
    options?: DualDateRenderOptions
): DualDateRenderResult;

export declare function normalizeVocabCode(value: unknown): string;

export declare function createGovernedTopicDag(options?: GovernedTopicDagOptions): GovernedTopicDag;

export declare function proposeEntityMerges(
    entityCodes?: ReadonlyArray<string>,
    options?: EntityMergeProposalOptions
): EntityMergeProposal[];
