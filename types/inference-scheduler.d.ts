export type InferenceWorkload = 'emergency' | 'interactive' | 'github' | 'audit' | 'sweep' | 'background';
export type InferenceResource = 'd3' | 'qwen4' | 'audit';

export interface InferenceControls {
    /** Hard cancellation remains active throughout queueing, parking and execution. */
    signal?: AbortSignal;
    /** A fresh GitHub review suspended or released the waiting request. */
    onReviewPause?: (paused: boolean) => void;
    /** Observe each scheduled attempt in this scope. Nested scopes inherit unless overridden. */
    onMetrics?: (metrics: Readonly<{
        event: 'inference_scheduler';
        resource: InferenceResource;
        workload: InferenceWorkload;
        waitMs: number;
        queueDepth: number | null;
        runMs: number;
        aged?: true;
        parkedMs?: number;
        outcome: 'ok' | 'error' | 'QUEUE_ABORTED' | 'QUEUE_TIMEOUT' | 'QUEUE_FULL' | 'SCHEDULER_UNAVAILABLE';
    }>) => void;
}

export interface InferenceOptions extends Omit<InferenceControls, 'onMetrics'> {
    resource?: InferenceResource;
    model?: string;
    provider?: string;
    /** Distinguishes a local OpenAI-compatible endpoint from the cloud service. */
    apiUrl?: string;
}

/** Configured cumulative review hold limit, or zero when parking is disabled. */
export function inferenceReviewParkMs(): number;

/** Start a pausable active-time budget. Clear it when the operation settles. */
export function createInferenceTimer(ms: number, onExpire: () => void): {
    setPaused: (paused: boolean) => void;
    clear: () => void;
    readonly pausedMs: number;
};

/** Run a call chain at a trusted priority. The default is interactive. */
export function withInferenceWorkload<T>(workload: InferenceWorkload, fn: () => T, controls?: InferenceControls): T;

/** Combine the active workload scope signal with an explicit caller AbortSignal. */
export function inferenceCallerSignal(signal?: AbortSignal): AbortSignal | undefined;

/** Forward the provided signal to the model transport for cancellation on lease loss. */
export function scheduleInference<T>(
    options: InferenceOptions,
    run: (signal: AbortSignal | undefined) => T,
): Promise<Awaited<T>>;
