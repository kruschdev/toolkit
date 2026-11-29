export interface McpToolAnnotations {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
    [key: string]: unknown;
}

export interface McpInputSchema {
    type?: string;
    properties?: Record<string, unknown>;
    required?: readonly string[] | string[];
    additionalProperties?: boolean | Record<string, unknown>;
    [key: string]: unknown;
}

export interface McpToolInput {
    name: string;
    title?: string;
    description?: string;
    inputSchema?: McpInputSchema;
    annotations?: Partial<McpToolAnnotations>;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    [key: string]: unknown;
}

export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: McpInputSchema & {
        type: string;
        properties: Record<string, unknown>;
    };
    annotations: McpToolAnnotations;
    [key: string]: unknown;
}

export interface McpTextContent {
    type: 'text';
    text: string;
}

export interface McpToolResult {
    content: McpTextContent[];
    isError?: boolean;
    [key: string]: unknown;
}

export interface ToolArgsValidationResult {
    valid: boolean;
    missing: string[];
}

export type McpToolHandler = (
    name: string,
    args: Record<string, any>,
    request?: any
) => unknown | Promise<unknown>;

export interface RegisterMcpHandlersOptions {
    validateArgs?: boolean;
    strictTools?: boolean;
    strictUnknownTool?: boolean;
    rethrowMcpError?: boolean;
    serverName?: string;
}

export interface CreateMcpServerOptions extends RegisterMcpHandlersOptions {
    connect?: boolean;
    capabilities?: Record<string, unknown>;
    server?: any;
    transport?: any;
}

export interface DisconnectedMcpServerHandle {
    server: any;
    normalizedTools: McpToolDefinition[];
    listTools: () => Promise<{ tools: McpToolDefinition[] }>;
    callTool: (request: {
        params?: { name?: string; arguments?: Record<string, unknown> };
    }) => Promise<McpToolResult>;
}

export declare function defineMcpTool(toolDef: McpToolInput): McpToolDefinition;

export declare function okMcpResult<TData = Record<string, unknown>>(
    tool: string,
    summary: string,
    data?: TData
): { content: McpTextContent[] };

export declare function errorMcpResult(
    tool: string,
    code: string,
    message: string,
    details?: unknown
): { isError: true; content: McpTextContent[] };

export declare function validateToolArgs(
    toolDef: { inputSchema?: { required?: readonly string[] | string[] } } | null | undefined,
    args?: Record<string, unknown>
): ToolArgsValidationResult;

export declare function registerMcpHandlers(
    server: any,
    tools?: McpToolInput[],
    toolHandler?: McpToolHandler,
    options?: RegisterMcpHandlersOptions
): DisconnectedMcpServerHandle;

export declare function createMcpServer(
    name: string,
    version: string,
    tools: McpToolInput[] | undefined,
    toolHandler: McpToolHandler,
    options: CreateMcpServerOptions & { connect: false }
): Promise<DisconnectedMcpServerHandle>;

export declare function createMcpServer(
    name: string,
    version: string,
    tools?: McpToolInput[],
    toolHandler?: McpToolHandler,
    options?: CreateMcpServerOptions
): Promise<any>;

export interface DefineReadinessMcpToolOptions {
    name?: string;
    title?: string;
    description?: string;
    inputSchema?: McpInputSchema;
    annotations?: Partial<McpToolAnnotations>;
    [key: string]: unknown;
}

export declare function defineReadinessMcpTool(
    options?: DefineReadinessMcpToolOptions
): McpToolDefinition;

export declare const DEFAULT_CORE_TOOL_BUDGET: number;

export declare const DEFAULT_ENABLE_PACK_TOOL: string;

export interface McpToolPackInput {
    id?: string;
    slug?: string;
    purpose?: string;
    aliases?: ReadonlyArray<string>;
    tools: ReadonlyArray<McpToolInput>;
}

export interface NormalizedMcpToolPack {
    id: string;
    slug: string;
    purpose: string;
    aliases: string[];
    tools: McpToolDefinition[];
}

export interface PackChangeEvent {
    action: 'enable' | 'disable';
    pack: string;
    tools: string[];
}

export interface CreatePackAwareMcpRegistryOptions {
    coreTools?: ReadonlyArray<McpToolInput>;
    packs?: ReadonlyArray<McpToolPackInput>;
    initialPacks?: 'none' | 'all' | ReadonlyArray<string>;
    maxCoreTools?: number;
    enablePackToolName?: string;
    enforceBudget?: boolean;
    onToolsChanged?: ((event: PackChangeEvent) => void) | null;
}

export interface EnablePackSuccessResult {
    ok: true;
    pack: string;
    newlyEnabled: boolean;
    alreadyEnabled: boolean;
    toolsAdded: string[];
    packTools: string[];
    activeToolCount: number;
    listChanged: boolean;
}

export interface UnknownPackResult {
    ok: false;
    error: 'UNKNOWN_PACK';
    requested: string;
    suggestions: string[];
    availablePacks: string[];
    message: string;
    listChanged: false;
}

export type EnablePackResult = EnablePackSuccessResult | UnknownPackResult;

export interface DisablePackSuccessResult {
    ok: true;
    pack: string;
    newlyDisabled: boolean;
    activeToolCount: number;
    listChanged: boolean;
}

export type DisablePackResult = DisablePackSuccessResult | UnknownPackResult;

export interface CoreToolBudgetReport {
    ok: boolean;
    coreCount: number;
    controlToolIncluded: boolean;
    totalDefaultCount: number;
    maxCoreTools: number;
    packCount: number;
    totalRegisteredTools: number;
    violations: string[];
}

export interface PackAwareMcpRegistryState {
    maxCoreTools: number;
    coreTools: string[];
    enablePackToolName: string | null;
    enabledPacks: string[];
    availablePacks: string[];
    activeTools: string[];
}

export interface PackAwareMcpRegistry {
    maxCoreTools: number;
    enablePackToolName: string | null;
    coreTools: McpToolDefinition[];
    packs: NormalizedMcpToolPack[];
    listTools: () => McpToolDefinition[];
    resolvePack: (nameOrAlias: string) => NormalizedMcpToolPack | null;
    enablePack: (nameOrAlias: string) => EnablePackResult;
    disablePack: (nameOrAlias: string) => DisablePackResult;
    handleControlTool: (args?: Record<string, unknown>) => {
        listChanged: boolean;
        result: McpToolResult;
    };
    isToolActive: (toolName: string) => boolean;
    getToolDefinition: (toolName: string) => McpToolDefinition | null;
    getPackForTool: (toolName: string) => string | null;
    assertCoreToolBudget: () => CoreToolBudgetReport;
    getState: () => PackAwareMcpRegistryState;
}

export interface PackAwareMcpServerHandle {
    server: any;
    registry: PackAwareMcpRegistry;
    listTools: () => Promise<{ tools: McpToolDefinition[] }>;
    callTool: (request: {
        params?: { name?: string; arguments?: Record<string, unknown> };
    }) => Promise<McpToolResult>;
}

export declare function createPackAwareMcpRegistry(
    options?: CreatePackAwareMcpRegistryOptions
): PackAwareMcpRegistry;

export declare function registerPackAwareMcpHandlers(
    server: any,
    registry: PackAwareMcpRegistry,
    toolHandler: McpToolHandler,
    options?: RegisterMcpHandlersOptions
): PackAwareMcpServerHandle;
