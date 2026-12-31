export type LLMProvider = 'gemini' | 'three-chair' | 'cascade' | 'openai' | 'openrouter' | 'xai' | 'grok' | 'ollama' | (string & {});
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface LLMChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool' | (string & {});
    content: string | null;
    tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name: string; arguments: string | Record<string, unknown> };
    }>;
    [key: string]: unknown;
}

export interface LLMConfig {
    provider: LLMProvider;
    apiKey?: string;
    model: string;
    analysisModel?: string;
    fastModel?: string;
    apiUrl?: string;
    temperature?: number;
    maxTokens?: number;
    strictMaxTokens?: boolean;
    thinkingLevel?: ThinkingLevel;
    automaticContinuation?: boolean;
    continuationToken?: string;
    maxContinuationHops?: number;
    timeout?: number;
    format?: 'json' | string;
    responseSchema?: Record<string, unknown>;
    tools?: unknown[];
    toolConfig?: Record<string, unknown>;
    disableAutoToolConfigNone?: boolean;
    messages?: LLMChatMessage[];
    [key: string]: unknown;
}

export interface ChatOptions {
    useAnalysisModel?: boolean;
    bypassCascade?: boolean;
    maxTokens?: number;
    strictMaxTokens?: boolean;
    temperature?: number;
    thinkingLevel?: ThinkingLevel;
    automaticContinuation?: boolean;
    continuationToken?: string;
    maxContinuationHops?: number;
    timeout?: number;
    signal?: AbortSignal;
    traceContext?: unknown;
    tools?: unknown[];
    toolConfig?: Record<string, unknown>;
    disableAutoToolConfigNone?: boolean;
    messages?: LLMChatMessage[];
    returnFullResponse?: boolean;
    retryRejectedField?: boolean;
    fetchImpl?: typeof fetch;
    allowBurst?: boolean;
    allowFrontier?: boolean;
    tiers?: unknown[];
    breaker?: unknown;
    complexityScore?: number;
    specialistRole?: string;
    verifyResult?: (
        result: ChatFullResponse,
        context: {
            tier: Record<string, unknown>;
            attemptIndex: number;
            complexityScore: number;
            role: string;
        }
    ) =>
        | { ok?: boolean; reason?: string }
        | boolean
        | void
        | undefined
        | Promise<{ ok?: boolean; reason?: string } | boolean | void | undefined>;
    [key: string]: unknown;
}

export type KnownChatOptions = {
    [K in keyof ChatOptions as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: ChatOptions[K];
};

export type LlmConfig = Partial<LLMConfig> & Record<string, any>;
export type LlmChatOptions = ChatOptions;

export interface ChatFullResponse {
    text: string;
    finishReason?: string | null;
    continuationToken?: string | null;
    hops?: number;
    tool_calls?: unknown[];
    groundingMetadata?: Record<string, unknown> | null;
    routedTierId?: string;
    routedModel?: string;
    routedEndpoint?: string;
    complexityScore?: number;
    specialistRole?: string;
    attemptCount?: number;
    attempts?: unknown[];
    usage?: {
        initialPromptTokens?: number;
        inputTokens?: number;
        cachedTokens?: number;
        outputTokens?: number;
        thoughtTokens?: number;
        totalTokens?: number;
        hops?: number;
        estimatedCostUsd?: number;
    };
}

export interface ResolvedModelConfig {
    provider: LLMProvider;
    model: string;
    apiUrl: string;
    maxTokens: number;
    temperature: number;
    thinkingLevel?: ThinkingLevel;
    analysisModel: string;
}

export declare function isGemini4Model(modelName?: string): boolean;

export declare function normalizeThinkingLevel(
    level?: string,
    modelName?: string
): ThinkingLevel | undefined;

export declare function resolveMaxOutputTokens(
    modelName: string,
    config?: Record<string, unknown>,
    options?: Record<string, unknown>
): number;

export declare function chat(
    systemPrompt: string,
    userMessage: string,
    config: LLMConfig,
    options: ChatOptions & { returnFullResponse: true }
): Promise<ChatFullResponse>;

export declare function chat(
    systemPrompt: string,
    userMessage: string,
    config: LLMConfig,
    options?: ChatOptions
): Promise<string>;

export declare function chatJson<TResult = Record<string, any>>(
    systemPrompt: string,
    userMessage: string,
    config: LLMConfig,
    options: KnownChatOptions & { returnFullResponse: true }
): Promise<ChatFullResponse & { parsed: TResult }>;

export declare function chatJson<TResult = Record<string, any>>(
    systemPrompt: string,
    userMessage: string,
    config: LLMConfig,
    options?: KnownChatOptions & { returnFullResponse?: false }
): Promise<TResult>;

export declare function chatJson<TResult = Record<string, any>>(
    systemPrompt: string,
    userMessage: string,
    config: LLMConfig,
    options?: KnownChatOptions
): Promise<TResult | (ChatFullResponse & { parsed: TResult })>;

export declare function resolveGeminiToolConfig(
    config?: Partial<LLMConfig> & Record<string, unknown>,
    options?: ChatOptions
): Record<string, unknown> | undefined;

export declare function buildGeminiPayload(
    systemPrompt: string,
    userMessage: string,
    config: Partial<LLMConfig> & Record<string, unknown>,
    options?: ChatOptions,
    continuationToken?: string
): Record<string, unknown>;

export declare function extractGeminiTextParts(
    parts?: Array<{ text?: string; thought?: boolean; [key: string]: unknown }>
): string;

export declare function resolveModelConfig(
    taskName: string,
    config?: Record<string, any>
): ResolvedModelConfig;

export declare function scoreThreeChairDifficulty(
    promptText?: string,
    hints?: { complexityScore?: number; role?: string }
): Promise<{ complexityScore: number; role: string }>;

export declare function createThreeChairCascadeRouter(
    routerOptions?: Record<string, any>
): {
    tiers: readonly unknown[];
    breaker: unknown;
    routeAndExecute(
        systemPrompt: string,
        userMessage: string,
        config?: Record<string, any>,
        options?: ChatOptions
    ): Promise<ChatFullResponse>;
};
