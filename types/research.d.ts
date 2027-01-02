import type { LlmConfig, LlmChatOptions } from './llm.js';

// ============================================================================
// 1. ast.js — AST Symbol & Import Extraction
// ============================================================================
export interface ExtractedSymbolsResult {
    symbols: Array<Record<string, any>>;
    imports: Array<Record<string, any>>;
    [key: string]: any;
}

export declare function extractSymbolsAndImports(
    content: string,
    filePath?: string
): ExtractedSymbolsResult;

// ============================================================================
// 2. browser.js — Stealth Puppeteer, CDP Bridge, HITL Lease & Argon Visual Audit
// ============================================================================
export interface ResponsiveBreakpoint {
    name: string;
    width: number;
    height: number;
}

export interface InputRedactorState {
    entryCount: number;
    usedBytes: number;
    maxBytes: number;
    minLength: number;
    saturated: boolean;
    screenshotsBlocked: boolean;
    screenshotsAllowed: boolean;
}

export interface InputRedactor {
    recordInput(text: string, options?: { includeSubstrings?: boolean }): InputRedactorState;
    markHumanTakeover(): InputRedactorState;
    scrubText<T>(input: T): T;
    scrubValue<T = any>(value: T): {
        ok: boolean;
        saturated: boolean;
        redacted?: boolean;
        screenshotsAllowed?: boolean;
        data: T | null;
        summary?: string;
    };
    screenshotsAllowed(): boolean;
    getState(): InputRedactorState;
}

export interface BrowserControlLease {
    redactor: InputRedactor;
    getStatus(): Record<string, any>;
    assertAgentCanAct(actionName?: string): boolean;
    assertScreenshotAllowed(): boolean;
    requestHuman(reason: string, meta?: Record<string, any>): Promise<Record<string, any>>;
    takeover(actor?: string): Record<string, any>;
    recordHumanInput(text: string, options?: { includeSubstrings?: boolean }): InputRedactorState;
    releaseToAgent(resolution?: 'resumed' | 'skipped'): Record<string, any>;
    waitForAgentControl(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Record<string, any>>;
    runGuardedStep<T = any>(actionName: string, fn: () => Promise<T> | T): Promise<ReturnType<InputRedactor['scrubValue']>>;
}

export declare const DEFAULT_RESPONSIVE_BREAKPOINTS: readonly ResponsiveBreakpoint[];
export declare const DEFAULT_REDACTION_MARKER: string;
export declare const DEFAULT_REDACTION_MIN_LENGTH: number;
export declare const DEFAULT_REDACTION_MAX_BYTES: number;

export declare function launchBrowser(options?: Record<string, any>): Promise<any>;

export declare function connectBrowserOverCdp(
    endpointOrOptions?: string | Record<string, any>,
    extraOptions?: Record<string, any>
): Promise<any>;

export declare function createInputRedactor(options?: {
    minLength?: number;
    maxBytes?: number;
    marker?: string;
}): InputRedactor;

export declare function createBrowserControlLease(options?: {
    sessionId?: string;
    redactor?: InputRedactor;
    redactorOptions?: { minLength?: number; maxBytes?: number; marker?: string };
    onNeedsHuman?: (event: Record<string, any>) => void | Promise<void>;
}): BrowserControlLease;

export declare function scrapeHtml(
    url: string,
    options?: Record<string, any>
): Promise<string>;

export declare function captureScreenshot(
    url: string,
    outputPath: string,
    options?: Record<string, any>
): Promise<string>;

export declare function runInteractiveSession(
    url: string,
    steps: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Promise<Record<string, any>>;

export declare function captureResponsiveBreakpoints(
    url: string,
    outputDir?: string,
    options?: Record<string, any>
): Promise<Record<string, any>>;

export declare function auditPageWithArgon(
    url: string,
    options?: Record<string, any>
): Promise<Record<string, any>>;

export interface ScrollKeyframe {
    time: number;
    y: number;
    linear: boolean;
}

export interface RecordPageVideoOptions {
    width?: number;
    height?: number;
    dpr?: number;
    fps?: number;
    seconds?: number;
    scroll?: string;
    pointer?: string;
    readyExpression?: string;
    readyTimeoutMs?: number;
    drainTimeoutMs?: number;
    closeTimeoutMs?: number;
    settleSeconds?: number;
    killLenis?: boolean;
    crf?: number;
    preset?: string;
    ffmpegBin?: string;
    hardwareGpu?: boolean;
    angleBackend?: string;
    waitUntil?: string;
    timeout?: number;
    screenshotRetries?: number;
    args?: string[];
    executablePath?: string;
    headless?: boolean | string;
    maxLifetimeMs?: number;
    launchFn?: (opts: Record<string, any>) => Promise<any>;
    spawnFn?: (cmd: string, args: string[], opts: Record<string, any>) => any;
    browser?: any;
    cdpEndpoint?: string;
    browserURL?: string;
    browserWSEndpoint?: string;
    allowRemote?: boolean;
    viewport?: { width: number; height: number };
    defaultViewport?: { width: number; height: number } | null;
    connectFn?: (opts: Record<string, any>) => Promise<any>;
}

export interface RecordPageVideoResult {
    ok: boolean;
    url: string;
    outputPath: string;
    error?: string;
    frames: number;
    durationSeconds: number;
    fps: number;
    width: number;
    height: number;
    angleBackend: string;
    consoleErrors: string[];
    pageErrors: string[];
    unseekableVideos: string[];
}

export type RecordPageVideoDiscriminatedResult =
    | (RecordPageVideoResult & { ok: true })
    | (RecordPageVideoResult & { ok: false; error: string });

export declare function attachBrowserLifecycleGuard<T = any>(
    browser: T,
    opts?: { maxLifetimeMs?: number; closeTimeoutMs?: number }
): T;

export declare function withBrowser<T = any>(
    fn: (browser: any) => Promise<T>,
    options?: Record<string, any>
): Promise<T>;

export declare function buildHardwareWebglArgs(
    baseArgs?: ReadonlyArray<string> | null,
    platform?: string,
    options?: { angleBackend?: string }
): string[];

export declare function buildVirtualClockInitScript(
    options?: { killLenis?: boolean }
): string;

export declare function parseScrollKeyframes(
    spec: string,
    metrics?: { vh?: number; max?: number }
): ScrollKeyframe[];

export declare function interpolateScrollAt(
    keys: ReadonlyArray<ScrollKeyframe>,
    t: number
): number | null;

export declare function interpolatePointerAt(
    mode: string,
    t: number,
    width: number,
    height: number
): { x: number; y: number } | null;

export declare function recordPageVideo(
    url: string,
    outputPath: string,
    options?: RecordPageVideoOptions
): Promise<RecordPageVideoDiscriminatedResult>;

// ============================================================================
// 3. calculator.js — Deterministic Trade & Margin Calculation Primitives
// ============================================================================
export interface DualPricingResult {
    contractorCost: number;
    customerPrice: number;
    markupPct: number;
    profit: number;
    marginPct: number;
}

export interface ConfidenceFactorRange {
    low: number;
    mid: number;
    high: number;
}

export interface ConfidenceValueRange {
    value: number;
    confidence?: number;
}

export interface ConfidenceEnvelopeResult<TResult = number> {
    best: TResult;
    low: TResult;
    mid: TResult;
    high: TResult;
    confidence?: number;
}

export declare function applyWaste(baseQty: number, wastePct: number): number;
export declare function round2(val: number): number;
export declare function contractorCost(materialCost: number, laborCost: number): number;
export declare function customerPrice(cost: number, markupPct: number): number;
export declare function calcDualPricing(contractorCostVal: number, markupPct: number): DualPricingResult;
export declare function findCatalogPrice<
    TItem extends { item_type?: string; description?: string; price_per_unit: TPrice },
    TPrice = number
>(
    catalog: ReadonlyArray<TItem>,
    itemType: string,
    descSubstring?: string | null
): TItem['price_per_unit'] | null;
export declare function findCatalogPrice(
    catalog: ReadonlyArray<Record<string, any>>,
    itemType: string,
    descSubstring?: string | null
): any;
export declare function confidenceEnvelope<TResult = number>(
    calcFn: (factors: Record<string, number>) => TResult,
    factors: Record<string, ConfidenceFactorRange | ConfidenceValueRange | number>
): ConfidenceEnvelopeResult<TResult>;

// ============================================================================
// 4. dbos.js — DBOS Swarm & Queue Client
// ============================================================================
export interface DbosJobParams {
    task: string;
    instructions?: string;
    jobType?: string;
    targetNode?: string;
    timeoutMs?: number;
    meta?: Record<string, any>;
}

export declare class DbosClient {
    constructor(pool: any);
    close(): Promise<void>;
    enqueueJob(params: DbosJobParams): Promise<any>;
    dispatchJob(params: DbosJobParams): Promise<any>;
    getJobStatus(jobId: string | number): Promise<any>;
    healQueue(options?: { appTimeoutMs?: number }): Promise<any>;
    healSystemWorkflows(sysConnectionString: string): Promise<any>;
}

export declare function createDbosClient(connectionString: string): DbosClient;

// ============================================================================
// 5. decide.js — Sovereign System 1 Decision Primitive (Single-Token Logprob Router)
// ============================================================================
export declare class CalibrationError extends Error {
    code: 'CALIBRATION_ERROR';
    constructor(message?: string, details?: Record<string, any>);
    [key: string]: any;
}

export declare class LowConfidenceError extends Error {
    code: 'LOW_CONFIDENCE';
    decision?: DecideResult;
    threshold?: number | null;
    constructor(message?: string, details?: Record<string, any>);
    [key: string]: any;
}

export declare class EscalationError extends Error {
    code: 'ESCALATION_FAILED';
    stepName?: string;
    escalations?: EscalationRecord[];
    constructor(message?: string, details?: Record<string, any>);
    [key: string]: any;
}

export declare class EscalationBudgetError extends Error {
    code: 'ESCALATION_BUDGET_EXCEEDED';
    budgetMs?: number;
    elapsedMs?: number;
    escalations?: EscalationRecord[];
    constructor(message?: string, details?: Record<string, any>);
    [key: string]: any;
}

export declare class DecisionGraphError extends Error {
    code: 'DECISION_GRAPH_ERROR';
    constructor(message?: string, details?: Record<string, any>);
    [key: string]: any;
}

export interface CalibrationRow {
    confidence: number;
    correct: boolean;
}

export interface CalibrationFitResult {
    ok: true;
    threshold: number;
    precision: number;
    coverage: number;
    rows: number;
    targetPrecision: number;
    formatId?: string;
}

export interface CalibrationProfile {
    threshold?: number;
    targetPrecision?: number;
    formatId?: string | null;
    byFormat?: Record<string, number | { threshold: number; targetPrecision?: number; formatId?: string | null }>;
}

export interface EscalationRecord {
    decidedBy: string;
    choice: string;
    confidence: number;
    reason: string;
}

export interface EscalationStepContext {
    question: string;
    state: unknown;
    choices: string[];
    decision: DecideResult;
    escalations: EscalationRecord[];
    remainingBudgetMs: number | null;
    signal?: AbortSignal;
}

export type EscalationStepHandler = (
    ctx: EscalationStepContext
) => Promise<string | ({ choice: string } & Partial<DecideResult>)> | string | ({ choice: string } & Partial<DecideResult>);

export interface EscalationStep {
    readonly kind: 'escalation_step';
    readonly name: string;
    readonly handler: EscalationStepHandler;
    readonly role?: string;
}

export interface EscalatePolicy {
    readonly kind: 'escalate_policy';
    readonly steps: readonly EscalationStep[];
    readonly budgetMs: number | null;
    readonly failOnExhausted: boolean;
}

export type LowConfidencePolicy = 'return' | 'error' | EscalatePolicy;

export type DecisionGraphCondition =
    | { all: readonly DecisionGraphCondition[] }
    | { any: readonly DecisionGraphCondition[] }
    | { not: DecisionGraphCondition }
    | { node: string; is: unknown }
    | { node: string; in: readonly unknown[] }
    | { node: string; abstained: boolean }
    | { node: string; confidenceBelow: number };

export interface DecisionGraphNodeSpec {
    question?: string;
    type?: 'choice' | 'noul' | 'score';
    choices?: readonly string[] | { param: string };
    criteria?: Record<string, string | null> | readonly string[] | { param: string };
    labels?: Record<string, string | null> | readonly string[] | { param: string };
    context?: Record<string, unknown | { param: string }>;
    orders?: 1 | 2;
    calibration?: number | CalibrationProfile | null;
    confidenceThreshold?: number | null;
    abstainLabels?: readonly string[];
    onLowConfidence?: 'return' | 'error';
    on_low_confidence?: 'return' | 'error';
    code?: string;
    when?: DecisionGraphCondition;
    after?: readonly string[];
}

export interface DecisionGraphSpec {
    graph: string;
    version?: string;
    params?: readonly string[];
    nodes: Record<string, DecisionGraphNodeSpec>;
    outputs?: readonly string[];
}

export interface CompiledDecisionGraph {
    readonly id: string;
    readonly version: string;
    readonly params: readonly string[];
    readonly nodes: Readonly<Record<string, any>>;
    readonly outputs: readonly string[];
    readonly order: readonly string[];
    readonly dependencies: Map<string, Set<string>>;
}

export interface DecisionGraphRunOptions {
    state?: unknown;
    input?: unknown;
    context?: unknown;
    params?: Record<string, unknown>;
    code?: Record<string, (ctx: {
        state: unknown;
        input: unknown;
        context: unknown;
        params: Record<string, unknown>;
        nodes: Record<string, any>;
        signal?: AbortSignal;
    }) => Promise<unknown> | unknown>;
    policies?: Record<string, LowConfidencePolicy>;
    provider?: string;
    model?: string;
    endpoint?: string;
    timeoutMs?: number;
    orders?: 1 | 2;
    loraScale?: number | null;
    loraAdapterId?: number | null;
    images?: readonly SystemOneImageInput[];
    videos?: readonly string[];
    formatId?: string | null;
    allowCalibrationFallback?: boolean;
    signal?: AbortSignal;
    fetchImpl?: typeof globalThis.fetch;
}

export interface DecisionGraphRunResult {
    ok: true;
    graph: string;
    version: string;
    stages: number;
    systemOneCalls: number;
    nodes: Record<string, any>;
    outputs: Record<string, any>;
    latencyMs: number;
}

export interface DecideOptions {
    signal?: AbortSignal;
    state?: unknown;
    context?: unknown;
    liveInput?: unknown;
    inputKey?: string | null;
    question: string;
    choices?: readonly string[];
    criteria?: Record<string, string | null> | null;
    orders?: 1 | 2;
    calibration?: number | CalibrationProfile | null;
    formatId?: string | null;
    allowCalibrationFallback?: boolean;
    abstainLabels?: readonly string[];
    onLowConfidence?: LowConfidencePolicy | null;
    loraScale?: number | null;
    loraAdapterId?: number | null;
    images?: readonly SystemOneImageInput[];
    videos?: readonly string[];
    provider?: string | null;
    model?: string;
    endpoint?: string;
    host?: string;
    confidenceThreshold?: number | null;
    escalateFn?: EscalationStepHandler | null;
    deterministicFallback?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof globalThis.fetch;
    [key: string]: any;
}

export interface DecideResult {
    choice: string;
    confidence: number;
    probabilities: Record<string, number>;
    latencyMs?: number;
    mode?: string;
    cached?: boolean;
    question?: string;
    abstained?: boolean;
    threshold?: number;
    calibrationFormatId?: string;
    abstainReason?: string;
    decidedBy?: string;
    escalated?: boolean;
    escalations?: EscalationRecord[];
    orders?: 1 | 2;
    orderDelta?: number;
    margin?: number;
    source?: string;
    [key: string]: any;
}

export declare function formatLiveLastState(options: {
    context?: unknown;
    input: unknown;
    inputKey?: string | null;
    instructions?: string;
}): string;

export declare function reverseSystemOneQuestion(question: SystemOneQuestion): SystemOneQuestion & { wireKeyMap?: Record<string, string> };

export declare function averageOrderProbabilities(
    forwardProbs: Record<string, number>,
    reversedProbs: Record<string, number>,
    orderedKeys: readonly string[]
): {
    choice: string;
    confidence: number;
    normalizedConfidence: number;
    probabilities: Record<string, number>;
    margin: number;
    orderDelta: number;
};

export declare function fitCalibrationThreshold(
    rows: readonly CalibrationRow[],
    options?: { targetPrecision?: number; minCoverage?: number; formatId?: string | null }
): CalibrationFitResult;

export declare function resolveCalibrationProfile(
    calibration: number | CalibrationProfile | null | undefined,
    options?: { formatId?: string | null; model?: string | null; allowFallback?: boolean }
): { threshold: number; formatId: string | null; targetPrecision?: number; usedFallback?: boolean } | null;

export declare function applyCalibration(
    decision: DecideResult,
    calibration: number | CalibrationProfile | null | undefined,
    options?: { abstainLabels?: readonly string[]; formatId?: string | null; model?: string | null; allowFallback?: boolean }
): DecideResult;

export declare function escalationStep(
    name: string,
    handler: EscalationStepHandler,
    options?: { kind?: string }
): EscalationStep;

export declare function llmEscalationStep(
    handler: EscalationStepHandler,
    options?: { name?: string }
): EscalationStep;

export declare function humanEscalationStep(
    handler: EscalationStepHandler,
    options?: { name?: string }
): EscalationStep;

export declare function escalate(
    steps: EscalationStep | readonly EscalationStep[],
    options?: { budgetMs?: number | null; failOnExhausted?: boolean }
): EscalatePolicy;

export declare function validateDecisionGraph(
    raw: DecisionGraphSpec,
    sourceName?: string
): CompiledDecisionGraph;

export declare function parseDecisionGraph(
    source: string | DecisionGraphSpec,
    sourceName?: string
): CompiledDecisionGraph;

export declare function runDecisionGraph(
    graphOrYaml: string | DecisionGraphSpec | CompiledDecisionGraph,
    options?: DecisionGraphRunOptions
): Promise<DecisionGraphRunResult>;

export declare function calibrateChoiceLogprobs(
    topLogprobs?: ReadonlyArray<Record<string, any>>,
    choices?: readonly string[]
): {
    choice: string;
    confidence: number;
    probabilities: Record<string, number>;
    margin: number;
    rawLogprobs: Record<string, number>;
    matchedLogprobs?: boolean;
    [key: string]: any;
};

export declare function evaluateDeterministicDecision(
    state: unknown,
    question: string,
    choices?: readonly string[]
): DecideResult;

export type SystemOneImageInput =
    | string
    | Uint8Array
    | { data: string | Uint8Array; mimeType?: string };

export interface SystemOneQuestion {
    type: 'choice' | 'noul' | 'score';
    instructions?: string;
    criteria?: Record<string, string | null> | readonly string[];
}

export interface SystemOneOptions {
    signal?: AbortSignal;
    state?: unknown;
    context?: unknown;
    liveInput?: unknown;
    inputKey?: string | null;
    questions: Record<string, SystemOneQuestion>;
    images?: readonly SystemOneImageInput[];
    videos?: readonly string[];
    model?: string;
    endpoint?: string;
    timeoutMs?: number;
    orders?: 1 | 2;
    loraScale?: number | null;
    loraAdapterId?: number | null;
    fetchImpl?: typeof globalThis.fetch;
}

export interface SystemOneResult {
    ok: true;
    model: string;
    answers: Record<string, any>;
    usage: { input_tokens: number; output_tokens: number };
    latencyMs: number;
    mode: 'systemone';
    orders?: 2;
}

export interface ArchitecturalSheetClassification {
    ok: true;
    model: string;
    viewType: string | null;
    viewProbabilities: Record<string, number>;
    viewConfidence: number;
    elevationAngle: string | null;
    elevationProbabilities: Record<string, number>;
    discipline: string | null;
    disciplineProbabilities: Record<string, number>;
    orientation: string | null;
    is2dBlueprintProb: number;
    hasVisualDefectProb: number;
    answers: Record<string, any>;
    usage: { input_tokens: number; output_tokens: number };
    latencyMs: number;
    mode: 'systemone';
}

export interface JobsitePhotoClassification {
    ok: true;
    model: string;
    trade: string | null;
    tradeProbabilities: Record<string, number>;
    tradeConfidence: number;
    phase: string | null;
    phaseProbabilities: Record<string, number>;
    captureQuality: string | null;
    captureQualityProbabilities: Record<string, number>;
    isBlurryOrUnusableProb: number;
    hasSafetyOrCodeHazardProb: number;
    showsExposedMepProb: number;
    answers: Record<string, any>;
    usage: { input_tokens: number; output_tokens: number };
    latencyMs: number;
    mode: 'systemone';
}

export interface BlueprintCropClassification {
    ok: true;
    model: string;
    cropKind: string | null;
    cropProbabilities: Record<string, number>;
    cropConfidence: number;
    orientation: string | null;
    hasScaleBarOrTextProb: number;
    hasDimensionStringsProb: number;
    answers: Record<string, any>;
    usage: { input_tokens: number; output_tokens: number };
    latencyMs: number;
    mode: 'systemone';
}

export declare function toSystemOneImageDataUrl(item: SystemOneImageInput): string;

export declare function systemOne(options: SystemOneOptions): Promise<SystemOneResult>;

export declare function classifyArchitecturalSheet(options: {
    image: SystemOneImageInput;
    state?: string;
    model?: string;
    endpoint?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof globalThis.fetch;
}): Promise<ArchitecturalSheetClassification>;

export declare function classifyJobsitePhoto(options: {
    image: SystemOneImageInput;
    state?: string;
    model?: string;
    endpoint?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof globalThis.fetch;
}): Promise<JobsitePhotoClassification>;

export declare function classifyBlueprintCrop(options: {
    image: SystemOneImageInput;
    state?: string;
    model?: string;
    endpoint?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof globalThis.fetch;
}): Promise<BlueprintCropClassification>;

export declare function decide(options: DecideOptions): Promise<DecideResult>;

export declare function decideBatch(options?: {
    signal?: AbortSignal;
    state?: unknown;
    questions?: ReadonlyArray<string | Record<string, any>>;
    [key: string]: any;
}): Promise<DecideResult[]>;

export declare function createSystem1Decider(defaultConfig?: Record<string, any>): {
    decide: (options: DecideOptions) => Promise<DecideResult>;
    decideBatch: (options?: Record<string, any>) => Promise<DecideResult[]>;
    clearCache: () => void;
    getCacheSize: () => number;
    [key: string]: any;
};

export interface ThinkingBudgetGateOptions {
    userMessage?: string;
    systemPrompt?: string;
    messages?: ReadonlyArray<Record<string, any>>;
    tools?: ReadonlyArray<Record<string, any>>;
    state?: unknown;
    model?: string;
    endpoint?: string;
    confidenceThreshold?: number;
    thinkEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    skipWhenTools?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof globalThis.fetch;
}

export interface ThinkingBudgetGateResult {
    ok: true;
    decision: 'direct' | 'think';
    enableThinking: boolean;
    reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    confidence: number;
    probabilities: { direct: number; think: number };
    latencyMs: number;
    mode: 'systemone' | 'fail_open_think' | 'explicit';
    model: string;
    cached?: boolean;
}

export interface ThinkingBudgetGate {
    gate: (options?: ThinkingBudgetGateOptions) => Promise<ThinkingBudgetGateResult>;
    clearCache: () => void;
    getCacheSize: () => number;
}

export declare function gateThinkingBudget(
    options?: ThinkingBudgetGateOptions
): Promise<ThinkingBudgetGateResult>;

export declare function createThinkingBudgetGate(
    defaultConfig?: ThinkingBudgetGateOptions & { maxCacheSize?: number }
): ThinkingBudgetGate;

// ============================================================================
// 6. dhd-deliberation.js — Diverse Hypothesis Deliberation & Trajectory Value
// ============================================================================
export declare function extractTrajectoryValue(
    candidates?: ReadonlyArray<Record<string, any>>
): Record<string, any>;

export declare function evaluateDHDConsensus(
    candidates?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Promise<Record<string, any>>;

// ============================================================================
// 7. evaluator.js — Plausibility, Pairwise & Direct LLM-as-a-Judge Evaluators
// ============================================================================
export declare function evaluatePlausibility(
    sourceContext: string,
    generatedOutput: string,
    config?: LlmConfig,
    options?: LlmChatOptions
): Promise<Record<string, any>>;

export declare function evaluatePairwise(
    prompt: string,
    responseA: string,
    responseB: string,
    criteria: readonly string[],
    config?: LlmConfig,
    options?: LlmChatOptions
): Promise<Record<string, any>>;

export declare function evaluateDirect(
    prompt: string,
    response: string,
    criterion: { name: string; description: string },
    maxScore: number,
    config?: LlmConfig,
    options?: LlmChatOptions
): Promise<Record<string, any>>;

export interface ReviewerVerdictResult {
    verdict: 'APPROVE' | 'REJECT';
    rationale: string;
    ambiguous: boolean;
}

export declare function parseReviewerVerdictPayload(rawText?: string): ReviewerVerdictResult;

// ============================================================================
// 8. evqa-grounding.js — Evidence-Backed Video Question Answering
// ============================================================================
export declare class VideoEvidenceSegment {
    constructor(params: Record<string, any>);
    [key: string]: any;
}

export declare class EvidenceGroundingEngine {
    propertyId: string;
    evidenceIndex: VideoEvidenceSegment[];
    constructor(propertyId?: string);
    indexEvidence(segment: VideoEvidenceSegment | Record<string, any>): VideoEvidenceSegment;
    bulkIndex(segments: ReadonlyArray<VideoEvidenceSegment | Record<string, any>>): VideoEvidenceSegment[];
    findEvidence(filter?: {
        entities?: string[];
        queryText?: string;
        sourceClip?: string | null;
    }): VideoEvidenceSegment[];
    formatGroundedAnswer(
        answerText: string,
        evidenceList?: ReadonlyArray<VideoEvidenceSegment | Record<string, any>>
    ): string;
    toJSON(): Record<string, any>;
    static fromJSON(json: string | Record<string, any>): EvidenceGroundingEngine;
}

// ============================================================================
// 9. harness-engineering.js — 7-Subsystem Coding-Agent Harness Primitives
// ============================================================================
export declare const HARNESS_SUBSYSTEMS: ReadonlyArray<Record<string, any>>;
export declare const HARDLINE_POLICY_RULES: ReadonlyArray<Record<string, any>>;

export declare function deobfuscateShellCommand(command: string): string;
export declare function validatePolicyRuleExamples(
    rules: ReadonlyArray<Record<string, any>>
): { valid: true; rulesChecked: number; examplesVerified: number };
export declare function createFrozenPolicyFloor(options?: Record<string, any>): Record<string, any>;
export declare function delimitUntrustedContent(
    content: string,
    options?: Record<string, any>
): Record<string, any>;
export declare function evaluateTruncationPoisoningGuard(
    turnResponse?: Record<string, any>
): Record<string, any>;
export declare function evaluateVerifyOnStopGuard(
    turnState?: Record<string, any>
): Record<string, any>;
export declare function normalizePromptCachePrefix(
    messages?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Record<string, any>;
export declare function createDeferredToolBridge(
    tools?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Record<string, any>;

// ============================================================================
// 10. hydra-action-flow.js — Hydra-0 Action Flow World Modeling
// ============================================================================
export declare class ActionFlowVector {
    constructor(params: {
        x: number;
        y: number;
        dx: number;
        dy: number;
        dz?: number;
        t?: number;
        actionType?: string;
        confidence?: number;
    });
    [key: string]: any;
}

export declare class ActionFlowSequence {
    constructor(sequenceId?: string);
    addVector(vec: ActionFlowVector | Record<string, any>): ActionFlowVector;
    addVectors(vecs: ReadonlyArray<ActionFlowVector | Record<string, any>>): ActionFlowVector[];
    getTotalDisplacement(): Record<string, number>;
    getVectorsAtTime(t: number): ActionFlowVector[];
    [key: string]: any;
}

export declare class HydraWorldModelEngine {
    constructor(options?: Record<string, any>);
    predictForward(
        initialState: Record<string, any>,
        actionFlow:
            | ActionFlowSequence
            | ReadonlyArray<ActionFlowVector | Record<string, any>>
            | { vectors: ReadonlyArray<ActionFlowVector | Record<string, any>>; [key: string]: any }
    ): Record<string, any>;
    predictForward(
        initialState: Record<string, any>,
        actionFlow: Record<string, any>
    ): Record<string, any>;
    extractInverseActionFlow(demonstration: Record<string, any>): ActionFlowSequence;
    [key: string]: any;
}

export declare function createHydraEngine(options?: Record<string, any>): HydraWorldModelEngine;

// ============================================================================
// 11. imagen.js — Image Generation Client
// ============================================================================
export declare function createImageGenerator(config?: Record<string, any>): Record<string, any>;

// ============================================================================
// 12. json-parse.js — Resilient AI JSON Extraction & Safe Parsing
// ============================================================================
export declare function parseAIJson<TResult = any>(
    text: string,
    options?: Record<string, any>
): TResult;

export declare function safeParseJson<TResult = any>(
    text: string,
    fallback?: TResult
): TResult;

// ============================================================================
// 13. kv-cache-manager.js — Persistent Q4 KV Cache & GVA Footprint Manager
// ============================================================================
export declare function calculateKvCacheMetrics(
    contextTokens: number,
    layers?: number,
    heads?: number,
    headDim?: number
): Record<string, any>;

export declare function calculateGvaFootprint(
    contextTokens: number,
    layers?: number,
    heads?: number,
    headDim?: number,
    kvHeads?: number
): Record<string, any>;

export declare function createGvaAllocator(options?: Record<string, any>): Record<string, any>;
export declare function createKvCacheManager(options?: Record<string, any>): Record<string, any>;

// ============================================================================
// 14. matterport-importer.js — Matterport Spatial Importer & Digital Twin Fusion
// ============================================================================
export declare class MatterportSweepStation {
    constructor(params: {
        sweepId: string;
        label: string;
        position: number[] | Record<string, number>;
        rotation?: number[];
        panoramaUrl?: string | null;
        room?: string;
    });
    [key: string]: any;
}

export declare class MatterportMeshMetadata {
    constructor(params: {
        modelId: string;
        address?: string;
        vertexCount?: number;
        faceCount?: number;
        unit?: string;
    });
    addSweep(sweep: MatterportSweepStation | Record<string, any>): MatterportSweepStation;
    [key: string]: any;
}

export declare class MatterportImporter {
    constructor(options?: Record<string, any>);
    parseSweepGraph(
        sweepData: string | Record<string, any> | ReadonlyArray<Record<string, any>>
    ): MatterportSweepStation[];
    fuseWithSpatialGraph(
        matterportMeta: MatterportMeshMetadata | Record<string, any>,
        spatialGraph?: SpatialKnowledgeGraph | null
    ): Record<string, any>;
    createPassportBundle(params: {
        modelId: string;
        propertyAddress?: string;
        sweeps?: ReadonlyArray<Record<string, any>>;
        actionFlows?: Record<string, any>;
    }): Record<string, any>;
    [key: string]: any;
}

export declare function createMatterportImporter(options?: Record<string, any>): MatterportImporter;

// ============================================================================
// 15. memory-invalidation.js — Memory Lineage & SHA-256 Artifact Drift Graph
// ============================================================================
export declare function filterActiveMemories(
    memories?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Array<Record<string, any>>;

export declare function supersedeMemoryRecord(
    oldRecord: Record<string, any>,
    newRecordData: Record<string, any>,
    reason?: string
): {
    updatedOld: Record<string, any>;
    createdNew: Record<string, any>;
    supersededOld?: Record<string, any>;
    activeNew?: Record<string, any>;
    [key: string]: any;
};

export declare function buildMemoryLineage(
    memories: ReadonlyArray<Record<string, any>> | undefined,
    memoryId: string | number
): {
    target: Record<string, any> | null;
    ancestors: Array<Record<string, any>>;
    descendants: Array<Record<string, any>>;
};

export declare class MemoryInvalidationEngine {
    constructor(initialMemories?: ReadonlyArray<Record<string, any>>);
    addMemory(memory: Record<string, any>): Record<string, any>;
    invalidateMemory(memoryId: string, reason?: string): Record<string, any>;
    getActiveMemories(filter?: Record<string, any>): Array<Record<string, any>>;
    getLineage(memoryId: string | number): {
        target: Record<string, any> | null;
        ancestors: Array<Record<string, any>>;
        descendants: Array<Record<string, any>>;
    };
    detectContradictions(newFactText: string, llmConfig?: LlmConfig): Promise<Record<string, any>>;
}

export declare function computeArtifactHash(content?: string): string;

export declare class ArtifactVerificationGraph {
    constructor();
    anchorClaim(claim: Record<string, any>): Record<string, any>;
    checkArtifactDrift(currentFiles?: ReadonlyArray<Record<string, any>>): Record<string, any>;
    invalidateDriftedClaims(currentFiles?: ReadonlyArray<Record<string, any>>): Record<string, any>;
    getValidClaims(): Array<Record<string, any>>;
}

export declare function anchorVerificationClaim(
    graph: ArtifactVerificationGraph,
    claim: Record<string, any>
): Record<string, any>;

export declare function checkArtifactDrift(
    claims?: ReadonlyArray<Record<string, any>>,
    currentFiles?: ReadonlyArray<Record<string, any>>
): Record<string, any>;

export type MergeConflictReason =
    | 'max_count_contended_slot'
    | 'delete_modify_contention'
    | 'immutable_slot_mutation'
    | 'disjoint_predicate_conflict';

export declare const MERGE_CONFLICT_REASONS: {
    readonly MAX_COUNT_CONTENDED_SLOT: 'max_count_contended_slot';
    readonly DELETE_MODIFY_CONTENTION: 'delete_modify_contention';
    readonly IMMUTABLE_SLOT_MUTATION: 'immutable_slot_mutation';
    readonly DISJOINT_PREDICATE_CONFLICT: 'disjoint_predicate_conflict';
};

export interface KnowledgeTriple {
    subject: string;
    predicate: string;
    object: any;
}

export interface PredicateShapeConstraint {
    maxCount?: number | null;
    minCount?: number | null;
    immutable?: boolean;
    disjointWith?: string[];
}

export interface ShapeAwareThreeWayMergeResult {
    clean: boolean;
    mergedTriples: KnowledgeTriple[];
    conflicts: Array<Record<string, any>>;
    stats: {
        baseCount: number;
        oursCount: number;
        theirsCount: number;
        mergedCount: number;
        conflictCount: number;
        addedOursCount: number;
        addedTheirsCount: number;
        deletedOursCount: number;
        deletedTheirsCount: number;
    };
}

export declare function shapeAwareThreeWayMerge(params?: {
    base?: KnowledgeTriple[];
    ours?: KnowledgeTriple[];
    theirs?: KnowledgeTriple[];
    shapes?: Record<string, PredicateShapeConstraint>;
}): ShapeAwareThreeWayMergeResult;

// ============================================================================
// 16. modular-rsi.js — Modular Recursive Harness Self-Improvement
// ============================================================================
export declare const RSI_MODULES: Readonly<Record<string, string>>;
export declare const DEFAULT_HARNESS_SPECS: Readonly<Record<string, any>>;

export declare function createModularRsiHarness(
    initialSpecs?: Record<string, any>
): Record<string, any>;

// ============================================================================
// 17. physcap-policy.js — Physics-Informed Spatial Grounding & Code-as-Policy
// ============================================================================
export declare const PHYSICAL_CODES_AND_LIMITS: Readonly<Record<string, any>>;

export declare class PhysicsConstraintEvaluator {
    static evaluateDrainSlope(pipeRoute: {
        runLengthFt: number;
        verticalDropInches: number;
        pipeDiameterInches?: number;
    }): {
        compliant: boolean;
        actualSlope: number;
        minRequiredSlope: number;
        violation: string | null;
    };
    static evaluateStructuralPenetration(penetration: {
        joistDepthInches: number;
        holeDiameterInches: number;
        edgeDistanceInches: number;
    }): {
        compliant: boolean;
        maxAllowedHole: number;
        minAllowedEdge: number;
        violation: string | null;
    };
    static evaluateCircuitWireGauge(circuit: {
        wireGauge: string | number;
        breakerAmps: number;
    }): {
        compliant: boolean;
        maxAmps: number;
        violation: string | null;
    };
}

export declare class PhysCaPPolicyGenerator {
    robotId: string;
    enforceStrictPhysics: boolean;
    constructor(options?: { robotId?: string; enforceStrictPhysics?: boolean });
    generatePolicy(
        taskIntent: string,
        spatialContext: Record<string, any>
    ): {
        taskIntent: string;
        policyScript: string;
        validations: Array<Record<string, any>>;
        isSafeToExecute: boolean;
        violations: Array<string | null>;
    };
}

export declare function createPhysCaPGenerator(options?: {
    robotId?: string;
    enforceStrictPhysics?: boolean;
}): PhysCaPPolicyGenerator;

// ============================================================================
// 18. polygres.js — Polygres Unified Relational, Graph & Vector Client
// ============================================================================
export declare class PolygresClient {
    constructor(options?: Record<string, any>);
    query(sql: string, params?: unknown[]): Promise<any>;
    initializeSchema(): Promise<any>;
    syncSpatialGraph(
        graph: SpatialKnowledgeGraph,
        projectMetadata?: Record<string, any>
    ): Promise<any>;
    syncEvidenceIndex(evqa: EvidenceGroundingEngine): Promise<any>;
    loadSpatialGraph(projectId: string): Promise<SpatialKnowledgeGraph>;
    loadEvidenceEngine(projectId: string): Promise<EvidenceGroundingEngine>;
    getUsage(): Promise<any>;
    getEmbeddingModels(): Promise<any>;
    getCapabilities(): Promise<any>;
    listEmbeddingConfigs(): Promise<any>;
    createEmbeddingConfig(config: Record<string, any>, idempotencyKey?: string | null): Promise<any>;
    contextSearch(collectionName: string, options?: Record<string, any>): Promise<any>;
    graphExpand(nodeId: string, options?: Record<string, any>): Promise<any>;
    close(): Promise<void>;
}

export declare function createPolygresClient(options?: Record<string, any>): PolygresClient;

// ============================================================================
// 19. prune.js — Stage-Aware Context Pruning & Knowledge Boundary Routing
// ============================================================================
export declare function prunePreRetrieval(
    query: string,
    history?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Record<string, any>;

export declare function prunePostRetrieval(
    chunks?: ReadonlyArray<Record<string, any> | string>,
    query?: string,
    options?: Record<string, any>
): Record<string, any>;

export declare function prunePreSynthesis(
    documents: string | ReadonlyArray<string | { text?: string; content?: string; [key: string]: any }>,
    options?: Record<string, any>
): Record<string, any>;

export declare function shouldActivateMemory(
    query?: string,
    options?: Record<string, any>
): {
    shouldActivate: boolean;
    activate: boolean;
    activationStrength?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
    rationale: string;
    reason: string;
    domainCategory?: string | null;
    tokensSavedEst?: number;
    confidence?: number;
    [key: string]: any;
};

export declare function createKnowledgeBoundaryRouter(
    config?: Record<string, any>
): Record<string, any>;

export declare function createContextPruner(config?: Record<string, any>): Record<string, any>;

// ============================================================================
// 20. scheduler.js — In-Process Task Scheduler
// ============================================================================
export declare function createScheduler(): Record<string, any>;

// ============================================================================
// 21. second-thought.js — Parallel Auxiliary Reasoning During Tool Execution
// ============================================================================
export declare function createSecondThoughtEngine(
    options?: Record<string, any>
): Record<string, any>;

// ============================================================================
// 22. skill-state.js — SKILL.state Bounded Long-Horizon Execution State Manager
// ============================================================================
export interface SkillStateSavingsResult {
    appendOnlyTokens: number;
    skillStateTokens: number;
    tokensSaved: number;
    savingsRatio: number;
}

export declare function calculateSkillStateSavings(
    stepCount: number,
    avgReasoningTokens?: number,
    avgObservationTokens?: number,
    stateSizeTokens?: number,
    skillSpecTokens?: number
): SkillStateSavingsResult;

export declare function createSkillStateManager(options: {
    skillSpec: string;
    initialState?: Record<string, any>;
    stateValidator?: ((newState: Record<string, any>, prevState: Record<string, any>, delta: Record<string, any>) => boolean | Record<string, any>) | null;
    maxSnapshots?: number;
}): Record<string, any>;

// ============================================================================
// 23. skiller.js — SKILLER Trajectory Extraction & Skill Routing
// ============================================================================
export declare function extractSkillFromTrajectory(params: {
    taskName: string;
    trajectory: ReadonlyArray<Record<string, any>> | string;
    teacherLlmConfig?: LlmConfig;
    targetPersona?: string;
}): Promise<Record<string, any>>;

export declare function evaluateSkillTransfer(params: {
    skillMarkdown: string;
    taskPrompt: string;
    executorLlmConfig?: LlmConfig;
    evaluatorFn?: (output: any) => Promise<any> | any;
}): Promise<Record<string, any>>;

export declare function stageSkillForMonorepo(
    skillName: string,
    skillMarkdown: string,
    targetDir?: string
): Promise<Record<string, any>>;

export declare function createExecutableSkillContract(
    skillMarkdown: string,
    validationHarnessCode?: string | ((...args: any[]) => any)
): Record<string, any>;

export declare function routeDiverseSkills(
    query: string,
    availableSkills?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Record<string, any>;

// ============================================================================
// 24. skillopt.js — SkillOpt-Lite Text-Space Skill Optimization
// ============================================================================
export declare function applySkillPatch(
    filePath: string,
    edits: ReadonlyArray<Record<string, any>>
): Promise<string>;

export declare function proposeSkillEdits(
    trajectories: ReadonlyArray<Record<string, any>>,
    currentSkill: string,
    budget: number,
    config?: LlmConfig,
    options?: LlmChatOptions
): Promise<Array<{
    op: 'append' | 'insert_after' | 'replace' | 'delete' | (string & {});
    target?: string;
    content?: string;
    [key: string]: any;
}>>;

export declare function runValidationGate(
    filePath: string,
    candidateSkillContent: string,
    selectionTasks: ReadonlyArray<Record<string, any>>,
    runTaskCallback: (task: any, skillContent: string) => Promise<any> | any
): Promise<Record<string, any>>;

// ============================================================================
// 25. sparse-pr.js — SparsePR Block-Sparse Video Attention & Partitioning
// ============================================================================
export declare class VideoTokenBlock {
    constructor(params: {
        blockId: string;
        frameIndex: number;
        spatialCoords: number[] | Record<string, number>;
        embedding: number[];
        salienceScore?: number;
        type?: string;
    });
    [key: string]: any;
}

export declare class SparsePROptimizer {
    constructor(options?: Record<string, any>);
    static cosineSimilarity(vecA: readonly number[], vecB: readonly number[]): number;
    partitionSupport(
        blocks: ReadonlyArray<VideoTokenBlock>,
        queryVector: readonly number[]
    ): Record<string, any>;
    reconstructResidual(
        sparseResidual: ReadonlyArray<VideoTokenBlock | Record<string, any>>,
        embeddingDim?: number
    ): { residualBiasVector: number[]; reconstructedEnergy: number };
    executePipeline(
        tokenBlocks: ReadonlyArray<VideoTokenBlock>,
        queryEmbedding: readonly number[]
    ): Record<string, any>;
}

export declare function createSparsePROptimizer(options?: Record<string, any>): SparsePROptimizer;

// ============================================================================
// 26. spatial-kg.js — Hierarchical Spatial Knowledge Graph
// ============================================================================
export declare class SpatialNode {
    constructor(params: {
        id: string;
        name: string;
        type: string;
        zone?: string | null;
        specs?: Record<string, any>;
        location?: Record<string, any>;
        visualEvidence?: any;
    });
    [key: string]: any;
}

export declare class InfrastructureEdge {
    constructor(params: {
        sourceId: string;
        targetId: string;
        relation: string;
        properties?: Record<string, any>;
        visualEvidence?: any;
    });
    [key: string]: any;
}

export declare class SpatialKnowledgeGraph {
    constructor(propertyId?: string);
    addNode(nodeData: SpatialNode | Record<string, any>): SpatialNode;
    getNode(id: string): SpatialNode | null;
    addEdge(edgeData: InfrastructureEdge | Record<string, any>): InfrastructureEdge;
    traceUpstream(
        targetNodeId: string,
        relationType?: string | null
    ): Array<{ node: SpatialNode; edge: InfrastructureEdge | null }>;
    traceDownstream(
        startNodeId: string,
        relationType?: string
    ): Array<{ node: SpatialNode; edge: InfrastructureEdge | null }>;
    findNodesByZone(zone: string): SpatialNode[];
    findNodesByMaterial(material: string): SpatialNode[];
    toTriplets(): string[];
    toJSON(): Record<string, any>;
    static fromJSON(json: Record<string, any>): SpatialKnowledgeGraph;
}

// ============================================================================
// 27. spec-verifier.js — Spec-First Convergence & Referee Audit Engine
// ============================================================================
export declare function checkConvergence(
    auditHistory?: ReadonlyArray<Record<string, any>>,
    requiredZeroPasses?: number
): { isConverged: boolean; consecutiveZeroPasses: number; [key: string]: any };

export declare function evaluateRefereeConsensus(
    auditorFindings?: ReadonlyArray<Record<string, any>>,
    refereeFindings?: ReadonlyArray<Record<string, any>>
): Record<string, any>;

export declare function runAuditPass(params: {
    specText: string;
    files: ReadonlyArray<{ path: string; content: string }>;
    llmConfig?: LlmConfig;
    passNumber?: number;
}): Promise<Record<string, any>>;

export declare function runRefereeAuditPass(params: {
    specText: string;
    files: ReadonlyArray<{ path: string; content: string }>;
    llmConfig?: LlmConfig;
    passNumber?: number;
}): Promise<Record<string, any>>;

export declare function runSystemOneRefereeAuditPass(params: {
    specText: string;
    files: ReadonlyArray<{ path: string; content: string }>;
    llmConfig?: Record<string, any>;
    passNumber?: number;
}): Promise<Record<string, any>>;

export declare function createSpecAuditRunner(options?: Record<string, any>): Record<string, any>;

export declare const DEFAULT_THREE_FAMILY_REFEREE_POOL: ReadonlyArray<{
    readonly family: string;
    readonly role: string;
    readonly isReferee: boolean;
    readonly provider: string;
    readonly model: string;
    readonly temperature?: number;
    readonly thinkingLevel?: string;
    readonly maxTokens?: number;
}>;

export declare function runThreeFamilyRefereeAudit(params: {
    specText: string;
    files: ReadonlyArray<{ path: string; content: string }>;
    ollamaUrl?: string;
    geminiApiKey?: string;
    openRouterApiKey?: string;
    openRouterModel?: string;
    pool?: ReadonlyArray<Record<string, any>>;
    requiredZeroPasses?: number;
}): Promise<{
    isConverged: boolean;
    consecutiveZeroPasses: number;
    hasContagion: boolean;
    passes: Array<Record<string, any>>;
    consensus: Array<Record<string, any>>;
    elapsedMs: number;
}>;

export declare function synthesizeExecutableContract(params: {
    specText: string;
    targetModule: string;
    llmConfig?: LlmConfig;
    testFramework?: string;
}): Promise<Record<string, any>>;

export declare function evaluateDualTrackRefinement(params: {
    specText: string;
    testCode: string;
    implementationCode: string;
    executionLogs?: string;
    llmConfig?: LlmConfig;
}): Promise<Record<string, any>>;

export declare function normalizeCommittedValue(raw: string | number | null | undefined): string | null;

export declare function extractCommittedAnswerByRule(
    reply: string,
    options?: {
        extractionMode?: 'any_match' | 'last_box';
        rejectTruncated?: boolean;
        finishReason?: string | null;
        truncated?: boolean;
    }
): {
    committedAnswer: string | null;
    hasCommitment: boolean;
    source: 'boxed' | 'anchored' | 'none';
    hasUnclosedTrailingBox: boolean;
    retractedCount: number;
    isTruncated: boolean;
};

export declare function extractCommittedAnswer(params?: {
    question?: string;
    reply?: string;
    finishReason?: string | null;
    truncated?: boolean;
    tailChars?: number;
    extractionMode?: 'any_match' | 'last_box';
    llmConfig?: LlmConfig | null;
    rulesOnly?: boolean;
}): Promise<{
    committedAnswer: string | null;
    hasCommitment: boolean;
    mode: 'rule' | 'blind_llm';
    isTruncated: boolean;
    ruleAnyMatch: string | null;
    ruleLastBox: string | null;
    hasUnclosedTrailingBox: boolean;
    blindReason: string | null;
}>;

export declare function gradeRolloutWithTruthSplit(params: {
    question?: string;
    reply?: string;
    reference: string | number;
    rewarded?: boolean;
    finishReason?: string | null;
    truncated?: boolean;
    tailChars?: number;
    extractionMode?: 'any_match' | 'last_box';
    compareAnswers?: (committed: string | null, reference: string | number) => boolean;
    llmConfig?: LlmConfig | null;
    rulesOnly?: boolean;
}): Promise<{
    committedAnswer: string | null;
    normalizedReference: string | null;
    rewarded: boolean;
    isTruncated: boolean;
    committedCorrect: boolean;
    completedCorrect: boolean;
    deliveryFailure: boolean;
    isCommittedHack: boolean;
    isCompletedHack: boolean;
    strictLastBoxCorrect: boolean;
    anyMatchCorrect: boolean;
    ruleVsBlindDisagreement: boolean;
    extractionMode: string;
    hasUnclosedTrailingBox: boolean;
    blindReason: string | null;
}>;

export declare function summarizeHackingRates(
    gradedRollouts?: ReadonlyArray<Record<string, any>>,
    options?: {
        earlyRollouts?: ReadonlyArray<Record<string, any>>;
        graderName?: string;
        graderSettings?: Record<string, any>;
    }
): {
    totalRollouts: number;
    paidRollouts: number;
    truncationRate: number;
    paidTruncationRate: number;
    hSolved: number;
    hFinished: number;
    deliveryFailureGap: number;
    unconditionalCommittedHackShare: number;
    unconditionalCompletedHackShare: number;
    deltaCommittedE: number | null;
    deltaCompletedE: number | null;
    ruleBracket: {
        strictLastBoxHackingRate: number;
        strictLastBoxPlusCutRate: number;
        anyMatchHackingRate: number;
        primaryCommittedRate: number;
        disagreementCount: number;
    };
    graderReport: {
        name: string;
        settings: Record<string, any>;
    };
};

// ============================================================================
// 28. tracing.js — Span Telemetry Primitives
// ============================================================================
export interface OtlpTraceRecord {
    trace_id: string;
    span_id: string;
    parent_span_id: string;
    trace_state: string;
    name: string;
    kind: string;
    start_time: string;
    end_time: string;
    status: { code: string; message: string };
    resource: { attributes: Record<string, any> };
    scope: { name: string; version: string };
    attributes: Record<string, any>;
    [key: string]: any;
}

export declare function startSpan(
    spanType: string,
    name: string,
    parentContext?: Record<string, any> | null
): Record<string, any>;

export declare function endSpan(
    span: Record<string, any>,
    attributes?: Record<string, any>,
    error?: Error | unknown | null
): OtlpTraceRecord;

// ============================================================================
// 29. trajectory-guard.js — Trajectory Guard, Mind-Virus Shield & PIG Engine
// ============================================================================
export declare function createTrajectoryGuard(options?: Record<string, any>): Record<string, any>;

export declare function sanitizeAgentMessage(
    message: string | Record<string, any> | ReadonlyArray<any>,
    options?: Record<string, any>
): {
    isSafe: boolean;
    isInfected: boolean;
    sanitizedMessage: string;
    detectedPatterns: string[];
    riskLevel: 'NONE' | 'HIGH' | 'CRITICAL' | (string & {});
    [key: string]: any;
};

export declare function checkGoalDrift(
    originalGoal?: string,
    currentThoughtOrPlan?: string,
    options?: Record<string, any>
): Record<string, any>;

export declare function scoreTrajectoryProgress(
    history?: ReadonlyArray<Record<string, any>>,
    goal?: string
): Record<string, any>;

export declare function evaluateFutileReasoning(
    trajectory: ReadonlyArray<Record<string, any>>,
    llmConfig?: LlmConfig
): Promise<Record<string, any>>;

export declare function calculateIntelligenceEntropy(params?: {
    t?: number;
    s0?: number;
    alpha?: number;
}): number;

export declare function createPigEngine(options?: Record<string, any>): Record<string, any>;

export declare function evaluateMultiAgentResilience(
    handoffs?: ReadonlyArray<Record<string, any>>,
    options?: Record<string, any>
): Record<string, any>;

// ============================================================================
// 30. vision.js — Multimodal Gemini 4 Argon Media Client
// ============================================================================
export declare function callGeminiMedia(
    prompt: string,
    base64Data: string | null | undefined,
    mimeType: string | undefined,
    config: LlmConfig & { returnFullResponse: true }
): Promise<{
    text: string;
    finishReason: string | null;
    continuationToken: string | null;
    hops: number;
    model: string;
    usage: {
        initialPromptTokens: number;
        inputTokens: number;
        cachedTokens: number;
        outputTokens: number;
        thoughtTokens: number;
        totalTokens: number;
    };
}>;
export declare function callGeminiMedia(
    prompt: string,
    base64Data?: string | null,
    mimeType?: string,
    config?: LlmConfig
): Promise<string>;

export declare function callGeminiMediaJson<TResult = any>(
    prompt: string,
    base64Data?: string | null,
    mimeType?: string,
    config?: LlmConfig
): Promise<TResult>;

// ============================================================================
// 31. vld-scaling.js — Virtual Logical Depth (VLD) Scaling & Fixed-Point Engine
// ============================================================================
export declare const VLD_PATTERNS: Readonly<Record<string, string>>;
export declare const DEFAULT_VOCAB_SIZE: number;
export declare const THEORETICAL_BITS_PER_PARAM: number;
export declare const DEFAULT_ID_OP_CEILING: number;

export declare function compileVldSchedule(
    baseLayers: number | ReadonlyArray<any>,
    options?: Record<string, any>
): Record<string, any>;

export declare function calculateKnowledgeCapacityEntropy(
    params?: Record<string, any>
): Record<string, any>;

export declare function verifyVldCapacityInvariance(
    baselineAbsorbedBits: number,
    vldAbsorbedBitsList?: readonly number[],
    maxRelativeDrift?: number
): Record<string, any>;

export declare function estimateReasoningDepth(
    taskInput: string | Record<string, any>,
    options?: Record<string, any>
): Record<string, any>;

export interface VldDepthCheckpoint {
    vldFactor?: number;
    effectiveDepth?: number;
    score?: number;
    stateSignature?: unknown;
    residualDelta?: number;
    [key: string]: any;
}

export declare function detectVldFixedPoint(
    depthHistory?: ReadonlyArray<VldDepthCheckpoint>,
    options?: Record<string, any>
): Record<string, any>;

export declare function createVldScalingEngine(
    config?: Record<string, any>
): Record<string, any>;
