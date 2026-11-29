import type { spawn } from 'node:child_process';

export declare const FIRST_CONTENT_TIMEOUT_MS: 300000;
export declare const IDLE_TIMEOUT_MS: 120000;
export declare const DEFAULT_REASONING_LIMIT_CHARS: number;

export interface WatchdogOptions {
    windowChars?: number;
    checkEveryChars?: number;
    minUnit?: number;
    maxUnit?: number;
    minRepeats?: number;
    minSpan?: number;
    probeChars?: number;
    reasoningLimitChars?: number;
}

export declare const WATCHDOG_DEFAULTS: Readonly<Required<WatchdogOptions>>;
export declare const OPTIONAL_INFERENCE_FIELDS: ReadonlySet<string>;
export declare const AGY_STRIPPED_ENV_KEYS: ReadonlySet<string>;

export type WatchdogChannel = 'answer' | 'reasoning' | 'tool';
export type WatchdogReason = 'loop' | 'reasoning-limit';

export interface InferenceWatchdogState {
    trippedReason: WatchdogReason | null;
    answered: boolean;
    reasoningChars: number;
    answerWindowLength: number;
    reasoningWindowLength: number;
}

export interface InferenceWatchdog {
    onDelta: (channel: WatchdogChannel, text: string) => WatchdogReason | null;
    flush: () => WatchdogReason | null;
    getState: () => InferenceWatchdogState;
    reset: () => void;
}

export interface RejectedFieldRecovery {
    field: string;
    body: Record<string, unknown>;
}

export interface RecoverRejectedFieldOptions {
    extraOptionalFields?: Iterable<string>;
}

export interface AntigravityUsageWindow {
    id: string;
    family: string;
    label: string;
    kind: 'weekly' | 'session' | 'other';
    usedPercent: number;
    remainingPercent: number;
    resetsAt?: string;
    windowDurationMins?: number;
}

export interface ParsedAntigravityUsageOutput {
    ok: boolean;
    checkedAt: string;
    windows: AntigravityUsageWindow[];
    error?: string;
}

export interface ReadAntigravityUsageOptions {
    executable?: string;
    printTimeout?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    spawnImpl?: typeof spawn;
}

export interface AntigravityUsageProbeResult {
    ok: boolean;
    checkedAt: string;
    windows: AntigravityUsageWindow[];
    reason?: 'ok' | 'auth_required' | 'timeout' | 'probe_failed';
    message?: string;
}

export declare function endsInLoop(text: string, options?: WatchdogOptions): boolean;

export declare function createInferenceWatchdog(options?: WatchdogOptions): InferenceWatchdog;

export declare function recoverRejectedOptionalField(
    errorPayload: string | Uint8Array | Record<string, unknown>,
    requestBody: string | Uint8Array | Record<string, unknown>,
    options?: RecoverRejectedFieldOptions
): RejectedFieldRecovery | null;

export declare function parseAntigravityCliUsageOutput(
    stdout: string,
    requestedAt?: number
): ParsedAntigravityUsageOutput;

export declare function readAntigravityUsageLimits(
    options?: ReadAntigravityUsageOptions
): Promise<AntigravityUsageProbeResult>;
