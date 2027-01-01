import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ErrorDetail, ErrorEnvelope, LegoEnvelope, OkEnvelope } from './envelopes.js';
import type { EdgeHeadersInput } from './edge.js';

export type { ErrorDetail, ErrorEnvelope, LegoEnvelope, OkEnvelope };

export interface IpClassificationOptions {
    allowPrivateLan?: boolean;
    allowTailscale?: boolean;
}

export interface DnsLookupEntry {
    address: string;
    family?: number;
}

export type DnsLookupResult =
    | DnsLookupEntry[]
    | DnsLookupEntry
    | string[]
    | string;

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupResult> | DnsLookupResult;

export interface ValidateOutboundUrlOptions extends IpClassificationOptions {
    allowedProtocols?: readonly string[];
    allowedHosts?: readonly string[] | ReadonlySet<string> | null;
    lookupFn?: DnsLookupFn | null;
    tool?: string;
}

export interface ValidatedOutboundUrlData {
    url: string;
    hostname: string;
    port: string;
    resolvedAddresses: string[];
}

export interface SsrfErrorDetails {
    url?: string;
    protocol?: string;
    hostname?: string;
    blockedAddress?: string;
    status?: number;
    location?: string;
    maxRedirects?: number;
    timedOut?: boolean;
    code?: string;
    [key: string]: unknown;
}

export interface SafeFetchOptions extends ValidateOutboundUrlOptions {
    maxRedirects?: number;
    timeoutMs?: number;
    fetchImpl?: typeof globalThis.fetch;
}

export interface SafeFetchData {
    status: number;
    url: string;
    redirected: boolean;
    redirects: number;
    headers: Record<string, string>;
    response: Response;
}

export interface CreateRateLimiterOptions {
    windowMs?: number;
    max?: number;
    maxKeys?: number;
    nowFn?: () => number;
    tool?: string;
}

export interface RateLimitAllowedData {
    key: string;
    remaining: number;
    limit: number;
}

export interface RateLimitErrorDetails {
    key: string;
    limit: number;
    retryAfterSeconds: number;
}

export type RateLimitHeaders = {
    'X-RateLimit-Limit': string;
    'X-RateLimit-Remaining': string;
    'X-RateLimit-Reset': string;
    'Retry-After'?: string;
};

export interface RateLimitConsumeResult {
    allowed: boolean;
    limit: number;
    remaining: number;
    resetMs: number;
    retryAfterSeconds: number;
    headers: RateLimitHeaders;
    envelope: LegoEnvelope<RateLimitAllowedData, RateLimitErrorDetails>;
}

export type RateLimitNextFn = (err?: unknown) => unknown;

export interface RateLimitRefundResult {
    refunded: boolean;
    key: string;
    limit: number;
    remaining: number;
    resetMs: number;
}

export interface RateLimitMiddlewareOptions<TReq = IncomingMessage & Record<string, any>> {
    keyGenerator?: (req: TReq) => string;
    trustProxy?: boolean;
    cost?: number;
    refundOnClientError?: boolean;
    refundOnStatusCodes?:
        | readonly number[]
        | ReadonlySet<number>
        | ((statusCode: number, req: TReq, res: ServerResponse & Record<string, any>) => boolean);
}

export type RateLimitMiddleware<
    TReq = IncomingMessage & Record<string, any>,
    TRes = ServerResponse & Record<string, any>
> = (req: TReq, res: TRes, next?: RateLimitNextFn) => unknown;

export interface RateLimitEdgeCheckOptions {
    keyGenerator?: (request: Request) => string;
    corsHeaders?: EdgeHeadersInput;
    cost?: number;
}

export interface RateLimitEdgeAllowedResult {
    allowed: true;
    headers: RateLimitHeaders;
    limit: number;
    remaining: number;
    resetMs: number;
    retryAfterSeconds: 0;
    envelope: OkEnvelope<RateLimitAllowedData>;
    refund: () => RateLimitRefundResult;
    response?: undefined;
}

export interface RateLimitEdgeBlockedResult {
    allowed: false;
    headers: RateLimitHeaders;
    limit: number;
    remaining: number;
    resetMs: number;
    retryAfterSeconds: number;
    envelope: ErrorEnvelope<RateLimitErrorDetails>;
    response: Response;
}

export type RateLimitEdgeCheckResult =
    | RateLimitEdgeAllowedResult
    | RateLimitEdgeBlockedResult;

export interface RateLimiter {
    consume(rawKey?: string, cost?: number): RateLimitConsumeResult;
    refund(rawKey?: string, cost?: number, expectedResetMs?: number | null): RateLimitRefundResult;
    reset(rawKey: string): boolean;
    clear(): void;
    size(): number;
    middleware<
        TReq = IncomingMessage & Record<string, any>,
        TRes = ServerResponse & Record<string, any>
    >(
        options?: RateLimitMiddlewareOptions<TReq>
    ): RateLimitMiddleware<TReq, TRes>;
    edgeCheck(request: Request, options?: RateLimitEdgeCheckOptions): RateLimitEdgeCheckResult;
}

export interface TieredRateLimitTierConfig {
    max?: number;
    windowMs?: number;
    maxKeys?: number;
    parent?: string | null;
    refundOnClientError?: boolean;
    tool?: string;
}

export interface CreateTieredRateLimiterOptions {
    windowMs?: number;
    nowFn?: () => number;
    tiers?: Record<string, TieredRateLimitTierConfig>;
}

export interface TieredRateLimitConsumeResult extends RateLimitConsumeResult {
    tier: string;
    bindingTier: string;
    refundClientError: (statusCode?: number) => { refundedTiers: string[] };
}

export interface TieredRateLimiter {
    consume(tierName: string, rawKey?: string, cost?: number): TieredRateLimitConsumeResult;
    getTier(tierName: string): RateLimiter | null;
    clear(): void;
    readonly tiers: string[];
}

export declare function isPrivateOrReservedIp(
    ipString?: string,
    options?: IpClassificationOptions
): boolean;

export declare function validateOutboundUrl(
    rawUrl: string | URL,
    options?: ValidateOutboundUrlOptions
): Promise<LegoEnvelope<ValidatedOutboundUrlData, SsrfErrorDetails>>;

export declare function safeFetch(
    rawUrl: string | URL,
    init?: RequestInit,
    options?: SafeFetchOptions
): Promise<LegoEnvelope<SafeFetchData, SsrfErrorDetails>>;

export declare function createRateLimiter(options?: CreateRateLimiterOptions): RateLimiter;

export declare function createTieredRateLimiter(
    options?: CreateTieredRateLimiterOptions
): TieredRateLimiter;

export interface ScrubMarkers {
    readonly token: string;
    readonly secret: string;
    readonly credentials: string;
    readonly privateUrl: string;
    readonly privateHost: string;
    readonly localPath: string;
    readonly email: string;
    readonly circular: string;
    readonly maxDepth: string;
}

export declare const DEFAULT_SCRUB_MARKERS: ScrubMarkers;

export interface ScrubTextOptions {
    redactEmails?: boolean;
    redactPaths?: boolean;
    redactPrivateNetwork?: boolean;
    markers?: Partial<ScrubMarkers>;
}

export interface ScrubDataOptions extends ScrubTextOptions {
    maxDepth?: number;
    redactSensitiveKeys?: boolean;
}

export type ReadableResponseInput =
    | Response
    | { data?: { response?: Response | null } | null; response?: Response | null };

export declare function scrubSensitiveText(raw: unknown, options?: ScrubTextOptions): string;

export declare function scrubSensitiveData(value: unknown, options?: ScrubDataOptions): unknown;

export declare function scrubPrivateNetworkStrings(
    value: unknown,
    options?: ScrubDataOptions
): unknown;

export declare function readTextWithTimeout(
    res: ReadableResponseInput,
    timeoutMs?: number
): Promise<string>;

export declare function readJsonWithTimeout<T = unknown>(
    res: ReadableResponseInput,
    timeoutMs?: number
): Promise<T>;

export declare const DEFAULT_NON_SECRET_ENV_KEYS: ReadonlySet<string>;

export interface SecretEnvFieldDescriptor {
    key: string;
    value: string;
    secret?: boolean;
}

export interface ExtractSecretEnvOptions {
    nonSecretKeys?: Iterable<string> | null;
}

export interface CreateSecretValueMaskerOptions {
    minLength?: number;
    nonSecretKeys?: Iterable<string> | null;
    anonymousLabel?: string;
}

export type SecretValueMasker = (text: unknown) => string;

export declare function extractSecretEnv(
    env: Record<string, unknown> | ReadonlyMap<string, unknown> | null | undefined,
    fields?: ReadonlyArray<SecretEnvFieldDescriptor>,
    options?: ExtractSecretEnvOptions
): Record<string, string>;

export declare function createSecretValueMasker(
    envOrValues:
        | Record<string, unknown>
        | ReadonlyMap<string, unknown>
        | Iterable<string>
        | string
        | null
        | undefined,
    options?: CreateSecretValueMaskerOptions
): SecretValueMasker;

export declare class MaskedExecutionError extends Error {
    readonly code: unknown;
    constructor(original: unknown, mask: SecretValueMasker, message?: string);
}

export declare const PORTAL_ONLY_ACTIONS: ReadonlySet<string>;
export declare const MODEL_ATTRIBUTION_PURPOSES: ReadonlySet<string>;

export interface NarrowedCapabilityAuthorityResult<TClaims extends Record<string, any> = Record<string, any>> {
    claims: TClaims;
    strippedPortalActions: string[];
    authorityNarrowed: boolean;
}

export interface MintCapabilityTokenOptions {
    ttlMs?: number;
    allowNonExpiring?: boolean;
    compress?: boolean;
    compressThresholdBytes?: number;
    maxClaimsBytes?: number;
    rejectPortalOnlyActions?: boolean;
    nowMs?: number;
}

export interface VerifyCapabilityTokenOptions {
    expectedAudience?: string;
    allowNonExpiring?: boolean;
    rejectPortalOnlyActions?: boolean;
    maxClaimsBytes?: number;
    clockSkewSeconds?: number;
    nowMs?: number;
}

export interface VerifiedCapabilityTokenResult<TClaims extends Record<string, any> = Record<string, any>> {
    ok: boolean;
    claims: TClaims | null;
    kid: string | null;
    compressed: boolean;
    error: string | null;
}

export interface ModelRequestContext {
    sessionId?: string;
    actorId?: string;
    scopeId?: string;
    origin?: string;
    purpose?: string;
}

export interface BuildModelAttributionHeadersOptions {
    apiKeyHeader?: string;
    hashAllScopes?: boolean;
    allowedPurposes?: Iterable<string>;
}

export declare function deriveSigningKeyId(secret: string): string;

export declare function narrowCapabilityAuthority<TClaims extends Record<string, any> = Record<string, any>>(
    claims: TClaims
): NarrowedCapabilityAuthorityResult<TClaims>;

export declare function mintCapabilityToken(
    claims: Record<string, any>,
    secret: string,
    options?: MintCapabilityTokenOptions
): string;

export declare function verifyCapabilityToken<TClaims extends Record<string, any> = Record<string, any>>(
    token: unknown,
    secretOrSecrets: string | ReadonlyArray<string>,
    options?: VerifyCapabilityTokenOptions
): VerifiedCapabilityTokenResult<TClaims>;

export declare function hashAttributionActor(principalId: string, secret: string): string;

export declare function buildModelAttributionHeaders(
    context?: ModelRequestContext | null,
    secret?: string | null,
    options?: BuildModelAttributionHeadersOptions
): Record<string, string>;

export declare function withModelRequestContext<T>(
    context: ModelRequestContext,
    fn: () => T
): T;

export declare function getModelRequestContext(): ModelRequestContext;

export interface AssertSafeOutboundTextOptions {
    knownTokens?: readonly string[];
    forbiddenPatterns?: ReadonlyArray<RegExp | string>;
    forbidEmDash?: boolean;
    tool?: string;
}

export interface SafeOutboundTextData {
    length: number;
}

export interface SanitizeOutboundProseOptions {
    maxChars?: number;
    forbiddenPatterns?: ReadonlyArray<RegExp | string>;
    replaceEmDash?: boolean;
}

export declare function assertSafeOutboundText(
    text: string,
    options?: readonly string[] | AssertSafeOutboundTextOptions
): LegoEnvelope<SafeOutboundTextData, null>;

export declare function sanitizeOutboundProse(
    rawProse: string,
    options?: number | SanitizeOutboundProseOptions
): string;
