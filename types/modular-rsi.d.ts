export type RsiModuleName =
    | 'AgentLoop'
    | 'ToolUse'
    | 'ObservationManagement'
    | 'ContextManagement'
    | 'TaskCompletionDetection';

export type SimTransferMode =
    | 'cold_start'
    | 'harness_transfer'
    | 'problem_only'
    | 'full_sim';

export type SimContextMode = 'full' | 'folded' | 'rolling_summary';

export declare const RSI_MODULES: {
    readonly AGENT_LOOP: 'AgentLoop';
    readonly TOOL_USE: 'ToolUse';
    readonly OBSERVATION_MGMT: 'ObservationManagement';
    readonly CONTEXT_MGMT: 'ContextManagement';
    readonly TASK_COMPLETION: 'TaskCompletionDetection';
};

export declare const DEFAULT_HARNESS_SPECS: Readonly<Record<string, any>>;

export declare const SIM_TRANSFER_MODES: {
    readonly COLD_START: 'cold_start';
    readonly HARNESS_TRANSFER: 'harness_transfer';
    readonly PROBLEM_ONLY: 'problem_only';
    readonly FULL_SIM: 'full_sim';
};

export declare const SIM_CONTEXT_MODES: {
    readonly FULL: 'full';
    readonly FOLDED: 'folded';
    readonly ROLLING_SUMMARY: 'rolling_summary';
};

export type SpliceTriggerReason =
    | 'tool_error'
    | 'verify_failure'
    | 'premature_commit_oracle_fail'
    | 'phase_stall'
    | 'context_overflow'
    | 'none';

export declare const SPLICE_TRIGGER_REASONS: {
    readonly TOOL_ERROR: 'tool_error';
    readonly VERIFY_FAILURE: 'verify_failure';
    readonly PREMATURE_COMMIT_ORACLE_FAIL: 'premature_commit_oracle_fail';
    readonly PHASE_STALL: 'phase_stall';
    readonly CONTEXT_OVERFLOW: 'context_overflow';
    readonly NONE: 'none';
};

export type DetourEfficiencyClass =
    | 'optimal'
    | 'bounded_detour'
    | 'stopped_short'
    | 'wandering_exhausted';

export declare const DETOUR_EFFICIENCY_CLASSES: {
    readonly OPTIMAL: 'optimal';
    readonly BOUNDED_DETOUR: 'bounded_detour';
    readonly STOPPED_SHORT: 'stopped_short';
    readonly WANDERING_EXHAUSTED: 'wandering_exhausted';
};

export declare const SIM_GUIDANCE_RULES: ReadonlyArray<string>;

export type SoftHurtDecision = 'PROMOTE' | 'REPAIR_IFF' | 'REJECT';

export declare const SOFT_HURT_DECISIONS: {
    readonly PROMOTE: 'PROMOTE';
    readonly REPAIR_IFF: 'REPAIR_IFF';
    readonly REJECT: 'REJECT';
};

export declare const GUARD_DEFAULTS: {
    readonly noiseFloor: number;
    readonly maxHurt: number;
    readonly minMargin: number;
    readonly maxRepairHurt: number;
    readonly maxLedgerEntries: number;
    readonly hurtWeight: number;
    readonly helpWeight: number;
};

export type CriterionVerdictInput =
    | Record<string, boolean | number | Array<boolean | number> | { passed?: boolean | number; obey?: number }>
    | Array<{ criterionId?: string; criterion?: string; id?: string; passed?: boolean | number | Array<boolean | number>; obey?: number; verdict?: boolean | number; score?: number }>;

export interface CriterionRegretEntry {
    criterionId: string;
    prevObey: number | null;
    currObey: number;
    deltaHurt: number;
    deltaGap: number;
    priority: number;
    count: number;
    action: 'wrap_in_iff_guard' | 'add_method_and_check' | 'pin_mastered';
}

export interface PairedCriterionRegretResult {
    regressed: CriterionRegretEntry[];
    unsolvedGaps: CriterionRegretEntry[];
    masteredPinned: CriterionRegretEntry[];
    ranked: CriterionRegretEntry[];
    priorityMap: Record<string, number>;
    summary: {
        totalCriteria: number;
        regressedCount: number;
        unsolvedGapCount: number;
        masteredCount: number;
        meanObey: number;
    };
}

export type TaskScoreInput =
    | Record<string, number | number[] | { score: number | number[] }>
    | Array<{ taskId?: string; id?: string; score?: number | number[]; value?: number | number[] }>;

export interface SoftHurtGateOptions {
    noiseFloor?: number;
    maxHurt?: number;
    minMargin?: number;
    maxRepairHurt?: number;
    isRepaired?: boolean;
    requireHelpedWhenHurt?: boolean;
    minHelpedWhenHurt?: number;
}

export interface SoftHurtGateResult {
    decision: SoftHurtDecision;
    promoted: boolean;
    needsIffRepair: boolean;
    reason: string;
    sharedTaskCount: number;
    incumbentMean: number;
    candidateMean: number;
    meanGain: number;
    hurtPenalty: number;
    requiredGain: number;
    helpedIds: string[];
    hurtIds: string[];
    taskDeltas: Record<string, { incumbent: number; candidate: number; delta: number; status: 'helped' | 'hurt' | 'neutral' }>;
    config: {
        noiseFloor: number;
        maxHurt: number;
        minMargin: number;
        maxRepairHurt: number;
        isRepaired: boolean;
        requireHelpedWhenHurt: boolean;
        minHelpedWhenHurt: number;
    };
}

export interface RejectionLedgerEntry {
    fingerprint: string;
    moduleName: string;
    rootCause: string;
    patch: any;
    iffCondition: string | null;
    ruleExcerpt: string;
    decision: string;
    reason: string;
    meanGain: number | null;
    hurtPenalty: number | null;
    hurtCount: number;
    helpedCount: number;
    hurtIds: string[];
    helpedIds: string[];
    firstRound: number;
    lastRound: number;
    rejectCount: number;
    firstTimestamp: string;
    lastTimestamp: string;
}

export interface RejectionLedgerJson {
    maxEntries: number;
    entries: RejectionLedgerEntry[];
}

export interface RejectionLedger {
    computeFingerprint(candidate?: string | Record<string, any>): string;
    recordRejection(raw: Record<string, any>): {
        recorded: boolean;
        deduplicated: boolean;
        fingerprint: string;
        entry: RejectionLedgerEntry;
        activeCount: number;
    };
    hasRejected(candidateOrFingerprint: string | Record<string, any>): boolean;
    getActiveEntries(limit?: number): RejectionLedgerEntry[];
    formatForPrompt(limit?: number): string;
    toJsonl(): string;
    loadJsonl(jsonlText: string): { loaded: number; skipped: number; activeCount: number };
    getSummary(): {
        activeCount: number;
        maxEntries: number;
        totalRejections: number;
        modules: string[];
    };
    toJSON(): RejectionLedgerJson;
}

export declare function computePairedCriterionRegret(
    prevVerdicts?: CriterionVerdictInput | null,
    currVerdicts?: CriterionVerdictInput,
    options?: { rejectedCandidateVerdicts?: CriterionVerdictInput | null }
): PairedCriterionRegretResult;

export declare function evaluateSoftHurtGate(
    incumbentTaskScores: TaskScoreInput,
    candidateTaskScores: TaskScoreInput,
    options?: SoftHurtGateOptions
): SoftHurtGateResult;

export declare function createRejectionLedger(
    options?: { maxEntries?: number; initialEntries?: Array<Record<string, any>>; entries?: Array<Record<string, any>> }
): RejectionLedger;

export interface SimAttemptRecord {
    round: number;
    sample: number;
    accepted: boolean;
    backfilled: boolean;
    what: string;
    rationale: string;
    files: string[];
    predicted: string[];
    fixed: string[];
    missed: string[];
    passed: number;
    total: number;
    domain: string;
    benchmark: string | null;
    policyModel: string | null;
    moduleName: string | null;
    originAttemptId?: string;
    timestamp: string;
}

export interface SimProblemEntry {
    id: string;
    name: string;
    opened_round: number;
    last_used_round?: number;
    usage_count?: number;
    attempts: SimAttemptRecord[];
}

export interface SimJsonRecord {
    next_id: number;
    carried_from: Record<string, any> | null;
    aliases: Record<string, string>;
    problems: SimProblemEntry[];
}

export interface SimFoldedAttemptSummary {
    attemptId: string;
    problemId: string;
    rootCause: string;
    round: number;
    sample: number;
    files: string[];
    fixedCount: number;
    missedCount: number;
    passed: number;
    total: number;
    outcome: string;
    shortLesson: string;
    lastUsedRound: number;
    usageCount: number;
}

export interface SimPruneLessonsResult {
    prunedIds: string[];
    retainedIds: string[];
    prunedCount: number;
    retainedCount: number;
    currentRound: number;
    maxIdleRounds: number;
}

export interface SelfImprovementMemory {
    resolveProblemId(idOrAlias: string): string | null;
    recordAttempt(attemptInput: Record<string, any>): {
        updated: boolean;
        problemId: string | null;
        createdNewProblem: boolean;
        attempt: SimAttemptRecord | null;
    };
    mergeProblems(sourceId: string, targetId: string): {
        merged: boolean;
        targetId: string;
        aliases: Record<string, string>;
    };
    getProblem(idOrName: string): SimProblemEntry | null;
    getAttempt(attemptId: string): {
        attemptId: string;
        problemId: string;
        rootCause: string;
        attempt: SimAttemptRecord;
    } | null;
    listFoldedAttempts(): SimFoldedAttemptSummary[];
    markLessonUsed(idOrName: string, round?: number): {
        updated: boolean;
        problemId: string | null;
        lastUsedRound: number | null;
        usageCount: number;
    };
    pruneUnusedLessons(options?: {
        currentRound?: number;
        maxIdleRounds?: number;
        protectUnresolved?: boolean;
        dryRun?: boolean;
    }): SimPruneLessonsResult;
    transferTo(options?: {
        arm?: string;
        domain?: string;
        into?: string;
        mode?: SimTransferMode | string;
    }): SelfImprovementMemory;
    getSummary(): {
        problemCount: number;
        totalAttempts: number;
        aliasCount: number;
        unresolvedPredictionsCount: number;
        carriedFrom: Record<string, any> | null;
        domains: string[];
        benchmarks: string[];
        policyModels: string[];
    };
    compileOptimizerPrompt(targetContext?: {
        targetDomain?: string | null;
        targetBenchmark?: string | null;
        targetPolicyModel?: string | null;
        contextMode?: SimContextMode | string;
        maxRecentExpanded?: number;
        recencyWindow?: number;
        pruneMaxIdleRounds?: number | null;
        currentRound?: number | null;
    }): {
        prompt: string;
        contextMode: string;
        benchmarkShift: boolean;
        modelShift: boolean;
        summary: Record<string, any>;
        pruneReport?: SimPruneLessonsResult;
    };
    toJSON(): SimJsonRecord;
}

export declare function createSelfImprovementMemory(
    initialState?: Partial<SimJsonRecord> | Record<string, any>
): SelfImprovementMemory;

export declare function createModularRsiHarness(
    initialSpecs?: Record<string, any>,
    options?: {
        sim?: SelfImprovementMemory | Record<string, any>;
        rejectionLedger?: RejectionLedger | Partial<RejectionLedgerJson> | Record<string, any>;
        domain?: string;
        benchmark?: string | null;
        policyModel?: string | null;
    }
): Record<string, any>;

export interface RolloutGroupSummary {
    taskId: string;
    rolloutCount: number;
    passCount: number;
    failCount: number;
    passRate: number;
    isAllFail: boolean;
    rolloutIds: string[];
}

export interface AllFailRolloutGroupsResult {
    groups: RolloutGroupSummary[];
    allFailTaskIds: string[];
    solvedTaskIds: string[];
    partialTaskIds: string[];
    summary: {
        totalTasks: number;
        totalRollouts: number;
        allFailCount: number;
        partialCount: number;
        allPassCount: number;
    };
}

export interface TrajectoryTurnInput {
    turnNumber?: number;
    phase?: string;
    error?: string | null;
    messagesSnapshotBefore?: Array<Record<string, any>>;
    toolCalls?: Array<{
        name?: string;
        args?: Record<string, any>;
        hasError?: boolean;
        passed?: boolean;
        exitCode?: number | null;
        errorSummary?: string;
        output?: string;
        error?: string;
    }>;
}

export interface SplicePointLocalizationResult {
    spliceFound: boolean;
    reason: SpliceTriggerReason;
    spliceTurnIndex: number;
    errorTurnIndex: number;
    prefixLength: number;
    faultyTool: string | null;
    errorSummary: string;
    seedMessages: Array<Record<string, any>>;
}

export interface ContinuationTaskCorrelationResult {
    sampleCount: number;
    pearsonR: number | null;
    spearmanRho: number | null;
    positiveBucketCount: number;
    zeroBucketCount: number;
    positiveContinuationTaskRate: number | null;
    zeroContinuationTaskRate: number | null;
    directionalLift: number | null;
}

export interface SpliceOptionContinuationInput {
    optionId?: string;
    description?: string;
    hypothesis?: string;
    continuations?: Array<{
        continuationPassed?: boolean;
        devPassed?: boolean;
        oraclePassed?: boolean;
        taskPassed?: boolean;
        turns?: number;
        promptTokens?: number;
        completionTokens?: number;
    }>;
}

export interface ScoredSpliceOption {
    optionId: string;
    description: string;
    continuationTotal: number;
    continuationPassCount: number;
    continuationValue: number;
    oraclePassCount: number;
    oraclePassRate: number;
    advantage: number;
    targetWeight: number;
    meanTurns: number;
    meanPromptTokens: number;
}

export interface ScoreSpliceOptionsResult {
    options: ScoredSpliceOption[];
    positiveOptionCount: number;
    bestOptionId: string | null;
    bestOption: ScoredSpliceOption | null;
    graduatedFromAllFail: boolean;
    correlation: ContinuationTaskCorrelationResult;
}

export declare function tagAllFailRolloutGroups(
    rollouts?: Array<Record<string, any>>
): AllFailRolloutGroupsResult;

export declare function localizeTrajectorySplicePoint(
    trajectory?: {
        passed?: boolean;
        oraclePassed?: boolean;
        oracleError?: string | null;
        error?: string | null;
        errorSummary?: string | null;
        initialMessages?: Array<Record<string, any>>;
        turns?: TrajectoryTurnInput[];
    }
): SplicePointLocalizationResult;

export declare function computeContinuationTaskCorrelation(
    pairs?: Array<{ continuationValue: number; taskPassed: number | boolean }>
): ContinuationTaskCorrelationResult;

export declare function scoreSpliceOptionContinuations(
    optionsInput?: SpliceOptionContinuationInput[],
    config?: { baselineValue?: number }
): ScoreSpliceOptionsResult;

export interface DetourTrajectoryMetricsInput {
    taskId?: string | null;
    minActionBound: number;
    actualSteps?: number;
    totalToolSteps?: number;
    failedSteps?: number;
    failedToolSteps?: number;
    criteriaPassed?: number;
    criteriaTotal?: number;
    strictPassed?: boolean;
    turnsExecuted?: number;
    maxTurns?: number;
    aborted?: boolean;
    optimalDetourRatioCeiling?: number;
}

export interface DetourTrajectoryMetricsResult {
    taskId: string | null;
    minActionBound: number;
    actualSteps: number;
    detourSteps: number;
    detourRatio: number;
    failedSteps: number;
    actionOptimality: number;
    criteriaPassed: number;
    criteriaTotal: number;
    residualWork: number;
    residualRatio: number;
    efficiencyClass: DetourEfficiencyClass;
}

export interface DetourCohortSummaryResult {
    totalTasks: number;
    solvedCount: number;
    meanDetourRatio: number;
    meanSolvedDetourRatio: number | null;
    meanActionOptimality: number;
    totalResidualWork: number;
    classBreakdown: Record<DetourEfficiencyClass, number>;
    rows: DetourTrajectoryMetricsResult[];
}

export declare function evaluateTrajectoryDetourMetrics(
    input?: DetourTrajectoryMetricsInput
): DetourTrajectoryMetricsResult;

export declare function summarizeDetourCohort(
    items?: Array<DetourTrajectoryMetricsInput | DetourTrajectoryMetricsResult>
): DetourCohortSummaryResult;

export interface KnowledgeChainStepSpec {
    stepId?: string;
    id?: string;
    requiredTerms?: string[];
    requiresEvidence?: boolean;
    verifyFn?: (finding: { text: string; citations: string[]; verified: boolean }) => boolean;
}

export interface KnowledgeDirectionSpec {
    directionId?: string;
    id?: string;
    weight?: number;
    chain: KnowledgeChainStepSpec[];
}

export interface KnowledgeChainCoverageResult {
    directionCount: number;
    coveredDirections: number;
    breadthScore: number;
    contiguousDepthScore: number;
    rawDepthScore: number;
    overallCoverageScore: number;
    leapfrogHallucinationCount: number;
    perDirection: Array<Record<string, any>>;
}

export declare function evaluateKnowledgeChainCoverage(params?: {
    directions?: KnowledgeDirectionSpec[];
    findings?: Array<string | { text?: string; claim?: string; content?: string; citations?: string[]; citation?: string; verified?: boolean }>;
}): KnowledgeChainCoverageResult;



