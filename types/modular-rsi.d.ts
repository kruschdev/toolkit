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
    timestamp: string;
}

export interface SimProblemEntry {
    id: string;
    name: string;
    opened_round: number;
    attempts: SimAttemptRecord[];
}

export interface SimJsonRecord {
    next_id: number;
    carried_from: Record<string, any> | null;
    aliases: Record<string, string>;
    problems: SimProblemEntry[];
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
    }): {
        prompt: string;
        benchmarkShift: boolean;
        modelShift: boolean;
        summary: Record<string, any>;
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

