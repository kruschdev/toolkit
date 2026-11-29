import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

/**
 * Normalize an MCP tool definition and enforce mandatory 4-boolean annotations + title (INV-STACK-03).
 *
 * @param {object} toolDef
 * @returns {object}
 */
export function defineMcpTool({
  name,
  title,
  description = '',
  inputSchema = { type: 'object', properties: {} },
  annotations = {},
  readOnlyHint,
  destructiveHint,
  idempotentHint,
  openWorldHint,
  ...rest
} = {}) {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('[defineMcpTool] Tool "name" must be a non-empty string.');
  }
  const cleanName = name.trim();
  const rawAnnotations = annotations && typeof annotations === 'object' ? annotations : {};
  const normalizedSchema =
    inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
      ? {
          ...inputSchema,
          type: inputSchema.type || 'object',
          properties:
            inputSchema.properties && typeof inputSchema.properties === 'object'
              ? inputSchema.properties
              : {},
        }
      : { type: 'object', properties: {} };

  return {
    ...rest,
    name: cleanName,
    description: String(description ?? ''),
    inputSchema: normalizedSchema,
    annotations: {
      ...rawAnnotations,
      title: String(rawAnnotations.title || title || cleanName),
      readOnlyHint: Boolean(readOnlyHint ?? rawAnnotations.readOnlyHint ?? true),
      destructiveHint: Boolean(destructiveHint ?? rawAnnotations.destructiveHint ?? false),
      idempotentHint: Boolean(idempotentHint ?? rawAnnotations.idempotentHint ?? true),
      openWorldHint: Boolean(openWorldHint ?? rawAnnotations.openWorldHint ?? false),
    },
  };
}

/**
 * Build a deterministic MCP text result wrapping an INV-LEGO-01 success envelope.
 *
 * @param {string} tool
 * @param {string} summary
 * @param {object} [data={}]
 * @returns {{ content: Array<{ type: 'text', text: string }> }}
 */
export function okMcpResult(tool, summary, data = {}) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          tool: String(tool),
          summary: String(summary),
          data: data ?? {},
        }),
      },
    ],
  };
}

/**
 * Build a deterministic MCP error result wrapping an INV-LEGO-01 error envelope.
 *
 * @param {string} tool
 * @param {string} code
 * @param {string} message
 * @param {*} [details=null]
 * @returns {{ isError: true, content: Array<{ type: 'text', text: string }> }}
 */
export function errorMcpResult(tool, code, message, details = null) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          tool: String(tool),
          summary: String(message),
          error: {
            code: String(code || 'TOOL_ERROR'),
            message: String(message),
            ...(details !== null && details !== undefined ? { details } : {}),
          },
        }),
      },
    ],
  };
}

/**
 * Deterministic check for required fields declared on `toolDef.inputSchema.required`.
 *
 * @param {object} toolDef
 * @param {object} [args={}]
 * @returns {{ valid: boolean, missing: string[] }}
 */
export function validateToolArgs(toolDef, args = {}) {
  const required = Array.isArray(toolDef?.inputSchema?.required)
    ? toolDef.inputSchema.required
    : [];
  if (required.length === 0) {
    return { valid: true, missing: [] };
  }

  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const missing = [];
  for (const field of required) {
    const key = String(field);
    if (!Object.hasOwn(safeArgs, key) || safeArgs[key] === undefined || safeArgs[key] === null) {
      missing.push(key);
    }
  }

  return {
    valid: missing.length === 0,
    missing,
  };
}

/**
 * Synchronously normalizes MCP tools and registers `ListToolsRequestSchema` and
 * `CallToolRequestSchema` handlers on an existing MCP `Server` instance.
 *
 * Supports brownfield synchronous server factories while enforcing `INV-STACK-03`
 * 4-boolean annotations and optional `rethrowMcpError` JSON-RPC protocol propagation.
 *
 * @param {object} server - MCP SDK `Server` instance
 * @param {Array} [tools=[]] - Array of tool definition objects
 * @param {Function} toolHandler - Async/sync function handling tool calls `(name, args, request)`
 * @param {object} [options={}]
 * @returns {{ server: object, normalizedTools: Array, listTools: Function, callTool: Function }}
 */
export function registerMcpHandlers(server, tools = [], toolHandler, options = {}) {
  const normalizedTools = Array.isArray(tools)
    ? tools.map((tool) => defineMcpTool(tool))
    : [];
  const toolMap = new Map(normalizedTools.map((tool) => [tool.name, tool]));
  const fallbackServerName = String(options.serverName || 'mcp-server');

  const listToolsHandler = async () => {
    return { tools: normalizedTools };
  };

  const callToolHandler = async (request) => {
    const toolName = String(request?.params?.name ?? '').trim();
    const toolArgs = request?.params?.arguments ?? {};
    const toolDef = toolMap.get(toolName);

    try {
      if (
        !toolDef &&
        normalizedTools.length > 0 &&
        options.strictTools === true &&
        options.strictUnknownTool !== false
      ) {
        return errorMcpResult(toolName, 'UNKNOWN_TOOL', `Unknown tool: ${toolName}`);
      }

      if (toolDef && options.validateArgs !== false) {
        const validation = validateToolArgs(toolDef, toolArgs);
        if (!validation.valid) {
          return errorMcpResult(
            toolName,
            'INVALID_ARGUMENTS',
            `Missing required argument(s) for ${toolName}: ${validation.missing.join(', ')}`,
            { missing: validation.missing }
          );
        }
      }

      const result = await toolHandler(toolName, toolArgs, request);

      if (result && typeof result === 'object' && Array.isArray(result.content)) {
        return result;
      }

      if (result && typeof result === 'object') {
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(result.ok === false ? { isError: true } : {}),
        };
      }

      return okMcpResult(toolName, 'Completed', { result: result ?? null });
    } catch (error) {
      if (
        options.rethrowMcpError === true &&
        error &&
        typeof error === 'object' &&
        (error instanceof McpError ||
          error.name === 'McpError' ||
          (typeof error.code === 'number' && error.code <= -32000))
      ) {
        throw error;
      }
      const code = error?.code ? String(error.code) : 'TOOL_ERROR';
      const msg = error instanceof Error ? error.message : String(error);
      return errorMcpResult(toolName || fallbackServerName, code, `Error executing tool: ${msg}`);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, listToolsHandler);
  server.setRequestHandler(CallToolRequestSchema, callToolHandler);

  return {
    server,
    normalizedTools,
    listTools: listToolsHandler,
    callTool: callToolHandler,
  };
}

/**
 * Creates and starts a standardized MCP Server over stdio (or returns `{ server, normalizedTools }`
 * when `options.connect === false` for unit testing).
 *
 * @param {string} name - Name of the MCP server
 * @param {string} version - Version of the server
 * @param {Array} tools - Array of tool definition objects
 * @param {Function} toolHandler - Async function handling tool calls (name, args, request)
 * @param {object} [options={}]
 */
export async function createMcpServer(name, version, tools = [], toolHandler, options = {}) {
  const server = options.server || new Server(
    { name, version },
    { capabilities: options.capabilities || { tools: {} } }
  );

  const handle = registerMcpHandlers(server, tools, toolHandler, {
    ...options,
    serverName: name,
  });

  if (options.connect === false) {
    return handle;
  }

  const transport = options.transport || new StdioServerTransport();
  try {
    await server.connect(transport);
  } catch (err) {
    console.error(`[${name}] MCP connect error:`, err);
    try {
      await server.close?.();
    } catch {
      // Ignore cleanup errors during failed startup
    }
    throw err;
  }

  // Log strictly to stderr to prevent breaking the stdio JSON protocol on stdout
  console.error(`[${name}] MCP Server started on stdio.`);

  return server;
}

/**
 * Create a canonical `INV-STACK-03` read-only `check_readiness` MCP tool definition
 * pairing with `createCompositeReadinessCheck` from `@krusch/toolkit/http`.
 *
 * @param {object} [options={}]
 * @param {string} [options.name='check_readiness']
 * @param {string} [options.title='Check Deployment Readiness']
 * @param {string} [options.description]
 * @returns {object}
 */
export function defineReadinessMcpTool({
  name = 'check_readiness',
  title = 'Check Deployment Readiness',
  description =
    'Run a tri-state composite readiness verdict across required subsystems before issuing expensive queries. Returns ready (boolean), per-subsystem checks (true/false/null), actionable blockers, and unverified permission gaps (403) while surfacing 401 credential failures explicitly.',
  inputSchema,
  annotations = {},
  ...rest
} = {}) {
  return defineMcpTool({
    ...rest,
    name,
    title,
    description,
    inputSchema: inputSchema || {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
}

/**
 * Default maximum number of tools in the initial core MCP tool list, including
 * the opt-in pack switcher tool when opt-in packs are registered.
 * Harvested from permitzip/mutinybim (Apache-2.0) script-first MCP budget pattern.
 */
export const DEFAULT_CORE_TOOL_BUDGET = 10;

/**
 * Default tool name for dynamic opt-in tool pack enablement (`notifications/tools/list_changed`).
 */
export const DEFAULT_ENABLE_PACK_TOOL = 'enable_tool_pack';

function normalizePackKey(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function boundedLevenshtein(a, b, maxDist = 3) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function suggestPackSlugs(query, slugs, limit = 4) {
  const q = normalizePackKey(query).slice(0, 64);
  if (!q) return slugs.slice(0, limit);
  const within = slugs.filter((s) => s.includes(q) || q.includes(s));
  const prefix = slugs.filter((s) => !within.includes(s) && q.length >= 2 && s.slice(0, Math.min(4, q.length)) === q.slice(0, Math.min(4, q.length)));
  const fuzzy = slugs
    .filter((s) => !within.includes(s) && !prefix.includes(s))
    .map((s) => {
      const cap = Math.min(16, Math.max(2, Math.floor(Math.max(q.length, s.length) * 0.4)));
      return { slug: s, dist: boundedLevenshtein(q, s, cap), cap };
    })
    .filter((entry) => entry.dist <= entry.cap)
    .sort((a, b) => a.dist - b.dist || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .map((entry) => entry.slug);
  return [...within, ...prefix, ...fuzzy].slice(0, limit);
}

const RESERVED_PACK_SLUGS = new Set(['core', 'all', 'none']);

/**
 * Create a script-first, budget-gated MCP tool registry with dynamic opt-in tool packs.
 *
 * Enforces:
 * - Every core and pack tool passes `defineMcpTool` (INV-STACK-03 4-boolean annotations).
 * - Zero duplicate tool names across core tools, opt-in packs, or the pack switcher tool.
 * - Default exposed tool count (`coreTools` + pack switcher when opt-in packs exist) stays
 *   at or below `maxCoreTools` (default `10`).
 * - Opt-in packs stay registered but hidden until enabled via `enablePack()` or the
 *   auto-synthesized `enable_tool_pack` control tool, triggering `onToolsChanged`.
 *
 * @param {object} [options={}]
 * @returns {object} Pack-aware MCP registry
 */
export function createPackAwareMcpRegistry({
  coreTools = [],
  packs = [],
  initialPacks = 'none',
  maxCoreTools = DEFAULT_CORE_TOOL_BUDGET,
  enablePackToolName = DEFAULT_ENABLE_PACK_TOOL,
  enforceBudget = true,
  onToolsChanged = null,
} = {}) {
  if (!Array.isArray(coreTools)) {
    throw new Error('[createPackAwareMcpRegistry] "coreTools" must be an array.');
  }
  if (!Array.isArray(packs)) {
    throw new Error('[createPackAwareMcpRegistry] "packs" must be an array.');
  }
  if (!Number.isInteger(maxCoreTools) || maxCoreTools < 1) {
    throw new Error('[createPackAwareMcpRegistry] "maxCoreTools" must be a positive integer.');
  }
  const controlName =
    typeof enablePackToolName === 'string' && enablePackToolName.trim().length > 0
      ? enablePackToolName.trim()
      : DEFAULT_ENABLE_PACK_TOOL;

  const normalizedCore = [];
  const coreToolMap = new Map();
  for (const rawTool of coreTools) {
    const tool = defineMcpTool(rawTool);
    if (coreToolMap.has(tool.name)) {
      throw new Error(`[createPackAwareMcpRegistry] Duplicate core tool name: "${tool.name}".`);
    }
    if (tool.name === controlName) {
      throw new Error(
        `[createPackAwareMcpRegistry] Core tool name "${tool.name}" collides with enablePackToolName.`
      );
    }
    coreToolMap.set(tool.name, tool);
    normalizedCore.push(tool);
  }

  const normalizedPacks = [];
  const packsBySlug = new Map();
  const aliasToSlug = new Map();
  const toolToPackSlug = new Map();
  const packToolMap = new Map();

  for (const rawPack of packs) {
    if (!rawPack || typeof rawPack !== 'object' || Array.isArray(rawPack)) {
      throw new Error('[createPackAwareMcpRegistry] Each pack must be a plain object.');
    }
    const rawSlug = rawPack.slug || rawPack.id;
    const slug = normalizePackKey(rawSlug);
    if (!slug) {
      throw new Error('[createPackAwareMcpRegistry] Every pack requires a non-empty "slug" or "id".');
    }
    if (RESERVED_PACK_SLUGS.has(slug)) {
      throw new Error(`[createPackAwareMcpRegistry] Reserved pack slug is forbidden: "${slug}".`);
    }
    if (packsBySlug.has(slug)) {
      throw new Error(`[createPackAwareMcpRegistry] Duplicate pack slug: "${slug}".`);
    }
    if (!Array.isArray(rawPack.tools)) {
      throw new Error(`[createPackAwareMcpRegistry] Pack "${slug}" must define a "tools" array.`);
    }

    const packTools = [];
    for (const rawTool of rawPack.tools) {
      const tool = defineMcpTool(rawTool);
      if (coreToolMap.has(tool.name)) {
        throw new Error(
          `[createPackAwareMcpRegistry] Pack "${slug}" repeats core tool "${tool.name}".`
        );
      }
      if (tool.name === controlName) {
        throw new Error(
          `[createPackAwareMcpRegistry] Pack "${slug}" collides with control tool "${controlName}".`
        );
      }
      if (toolToPackSlug.has(tool.name)) {
        throw new Error(
          `[createPackAwareMcpRegistry] Tool "${tool.name}" is declared in both "${toolToPackSlug.get(tool.name)}" and "${slug}".`
        );
      }
      toolToPackSlug.set(tool.name, slug);
      packToolMap.set(tool.name, tool);
      packTools.push(tool);
    }

    const candidateAliases = [
      slug,
      rawPack.id,
      rawPack.slug,
      ...(Array.isArray(rawPack.aliases) ? rawPack.aliases : []),
    ]
      .map(normalizePackKey)
      .filter(Boolean);
    const uniqueAliases = [...new Set(candidateAliases)];
    for (const alias of uniqueAliases) {
      if (RESERVED_PACK_SLUGS.has(alias)) {
        throw new Error(
          `[createPackAwareMcpRegistry] Reserved pack alias "${alias}" is forbidden on pack "${slug}".`
        );
      }
      if (aliasToSlug.has(alias) && aliasToSlug.get(alias) !== slug) {
        throw new Error(
          `[createPackAwareMcpRegistry] Pack alias "${alias}" conflicts between "${aliasToSlug.get(alias)}" and "${slug}".`
        );
      }
      aliasToSlug.set(alias, slug);
    }

    const normalized = {
      id: String(rawPack.id || slug),
      slug,
      purpose: String(rawPack.purpose || ''),
      aliases: uniqueAliases,
      tools: packTools,
    };
    packsBySlug.set(slug, normalized);
    normalizedPacks.push(normalized);
  }

  const enableAllInitially = initialPacks === 'all';
  const enabledSlugs = new Set();
  if (enableAllInitially) {
    for (const pack of normalizedPacks) enabledSlugs.add(pack.slug);
  } else if (Array.isArray(initialPacks)) {
    for (const entry of initialPacks) {
      const resolved = aliasToSlug.get(normalizePackKey(entry));
      if (!resolved) {
        const known = normalizedPacks.map((p) => p.slug).join(', ');
        throw new Error(
          `[createPackAwareMcpRegistry] Unknown initial pack "${entry}". Available packs: ${known || '(none)'}.`
        );
      }
      enabledSlugs.add(resolved);
    }
  } else if (initialPacks !== 'none' && initialPacks !== undefined && initialPacks !== null) {
    throw new Error(
      '[createPackAwareMcpRegistry] "initialPacks" must be "none", "all", or an array of pack slugs.'
    );
  }

  const controlToolIncluded = normalizedPacks.length > 0 && !enableAllInitially;
  const controlToolDef = controlToolIncluded
    ? defineMcpTool({
        name: controlName,
        title: 'Enable Optional Tool Pack',
        description:
          'List available opt-in MCP tool packs (call with no arguments) or enable a named pack for the current session so its tools appear in tools/list.',
        inputSchema: {
          type: 'object',
          properties: {
            pack: {
              type: 'string',
              description: `Pack slug or alias to enable (${normalizedPacks.map((p) => p.slug).join(', ')}). Omit to list available packs.`,
            },
            family: {
              type: 'string',
              description: 'Alias for "pack".',
            },
          },
          additionalProperties: false,
        },
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      })
    : null;

  const initialEnabledToolCount = enableAllInitially
    ? 0
    : [...enabledSlugs].reduce((acc, s) => acc + (packsBySlug.get(s)?.tools.length || 0), 0);
  const totalDefaultCount = normalizedCore.length + (controlToolIncluded ? 1 : 0) + initialEnabledToolCount;
  if (enforceBudget && totalDefaultCount > maxCoreTools) {
    throw new Error(
      `[createPackAwareMcpRegistry] Core tool budget exceeded: ${totalDefaultCount} default tools (${normalizedCore.length} core${controlToolIncluded ? ' + 1 pack switcher' : ''}${initialEnabledToolCount > 0 ? ` + ${initialEnabledToolCount} initially enabled pack tools` : ''}) exceeds maxCoreTools=${maxCoreTools}. Move secondary tools into opt-in packs or a script API.`
    );
  }

  function resolvePack(nameOrAlias) {
    const key = normalizePackKey(nameOrAlias);
    if (!key) return null;
    const slug = aliasToSlug.get(key);
    return slug ? packsBySlug.get(slug) || null : null;
  }

  function listTools() {
    const out = [...normalizedCore];
    if (controlToolDef) out.push(controlToolDef);
    for (const pack of normalizedPacks) {
      if (enabledSlugs.has(pack.slug)) {
        out.push(...pack.tools);
      }
    }
    return out;
  }

  function isToolActive(toolName) {
    if (coreToolMap.has(toolName)) return true;
    if (controlToolDef && toolName === controlName) return true;
    const packSlug = toolToPackSlug.get(toolName);
    return Boolean(packSlug && enabledSlugs.has(packSlug));
  }

  function getToolDefinition(toolName) {
    if (coreToolMap.has(toolName)) return coreToolMap.get(toolName);
    if (controlToolDef && toolName === controlName) return controlToolDef;
    const packSlug = toolToPackSlug.get(toolName);
    if (packSlug && enabledSlugs.has(packSlug)) {
      return packToolMap.get(toolName) || null;
    }
    return null;
  }

  function getPackForTool(toolName) {
    return toolToPackSlug.get(toolName) || null;
  }

  function notifyChanged(event) {
    if (typeof onToolsChanged !== 'function') return;
    try {
      const maybePromise = onToolsChanged(event);
      if (maybePromise && typeof maybePromise.then === 'function') {
        Promise.resolve(maybePromise).catch(() => {});
      }
    } catch {
      // Best-effort observer isolation after state commit
    }
  }

  function enablePack(nameOrAlias) {
    const pack = resolvePack(nameOrAlias);
    if (!pack) {
      const slugs = normalizedPacks.map((p) => p.slug);
      const suggestions = suggestPackSlugs(nameOrAlias, slugs);
      return {
        ok: false,
        error: 'UNKNOWN_PACK',
        requested: typeof nameOrAlias === 'string' ? nameOrAlias : '',
        suggestions,
        availablePacks: slugs,
        message: `Unknown tool pack "${typeof nameOrAlias === 'string' ? nameOrAlias : ''}".${suggestions.length > 0 ? ` Near: ${suggestions.join(', ')}.` : ''} Available: ${slugs.join(', ') || '(none)'}.`,
        listChanged: false,
      };
    }
    const alreadyEnabled = enabledSlugs.has(pack.slug);
    if (!alreadyEnabled) {
      enabledSlugs.add(pack.slug);
      notifyChanged({ action: 'enable', pack: pack.slug, tools: pack.tools.map((t) => t.name) });
    }
    return {
      ok: true,
      pack: pack.slug,
      newlyEnabled: !alreadyEnabled,
      alreadyEnabled,
      toolsAdded: alreadyEnabled ? [] : pack.tools.map((t) => t.name),
      packTools: pack.tools.map((t) => t.name),
      activeToolCount: listTools().length,
      listChanged: !alreadyEnabled,
    };
  }

  function disablePack(nameOrAlias) {
    const pack = resolvePack(nameOrAlias);
    if (!pack) {
      const slugs = normalizedPacks.map((p) => p.slug);
      const suggestions = suggestPackSlugs(nameOrAlias, slugs);
      const reqStr = typeof nameOrAlias === 'string' ? nameOrAlias : '';
      return {
        ok: false,
        error: 'UNKNOWN_PACK',
        requested: reqStr,
        suggestions,
        availablePacks: slugs,
        message: `Unknown tool pack "${reqStr}".${suggestions.length > 0 ? ` Near: ${suggestions.join(', ')}.` : ''} Available: ${slugs.join(', ') || '(none)'}.`,
        listChanged: false,
      };
    }
    const wasEnabled = enabledSlugs.delete(pack.slug);
    if (wasEnabled) {
      notifyChanged({ action: 'disable', pack: pack.slug, tools: pack.tools.map((t) => t.name) });
    }
    return {
      ok: true,
      pack: pack.slug,
      newlyDisabled: wasEnabled,
      activeToolCount: listTools().length,
      listChanged: wasEnabled,
    };
  }

  function handleControlTool(args = {}) {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const hasPack = Object.hasOwn(safeArgs, 'pack') && safeArgs.pack !== undefined && safeArgs.pack !== null;
    const hasFamily = Object.hasOwn(safeArgs, 'family') && safeArgs.family !== undefined && safeArgs.family !== null;
    const requested = hasPack ? safeArgs.pack : hasFamily ? safeArgs.family : undefined;
    if (requested !== undefined && typeof requested !== 'string') {
      return {
        listChanged: false,
        result: errorMcpResult(controlName, 'INVALID_ARGUMENTS', 'Argument "pack" must be a string.'),
      };
    }
    if (requested === undefined || requested.trim() === '') {
      const lines = normalizedPacks.map(
        (p) =>
          `- ${p.slug} (${p.tools.length} tools, ${enabledSlugs.has(p.slug) ? 'enabled' : 'off'})${p.purpose ? `: ${p.purpose}` : ''}`
      );
      return {
        listChanged: false,
        result: okMcpResult(
          controlName,
          `Available tool packs (${normalizedPacks.length}):\n${lines.join('\n')}`,
          {
            packs: normalizedPacks.map((p) => ({
              slug: p.slug,
              id: p.id,
              purpose: p.purpose,
              enabled: enabledSlugs.has(p.slug),
              toolCount: p.tools.length,
              tools: p.tools.map((t) => t.name),
            })),
            activeToolCount: listTools().length,
          }
        ),
      };
    }

    const outcome = enablePack(String(requested));
    if (!outcome.ok) {
      return {
        listChanged: false,
        result: errorMcpResult(controlName, outcome.error, outcome.message, {
          requested: outcome.requested,
          suggestions: outcome.suggestions,
          availablePacks: outcome.availablePacks,
        }),
      };
    }
    const summary = outcome.newlyEnabled
      ? `Enabled tool pack "${outcome.pack}" (+${outcome.toolsAdded.length} tools; ${outcome.activeToolCount} active).`
      : `Tool pack "${outcome.pack}" is already enabled (${outcome.activeToolCount} active).`;
    return {
      listChanged: outcome.listChanged,
      result: okMcpResult(controlName, summary, outcome),
    };
  }

  function assertCoreToolBudget() {
    const violations = [];
    if (totalDefaultCount > maxCoreTools) {
      violations.push(
        `Default tool list (${totalDefaultCount}) exceeds maxCoreTools (${maxCoreTools}).`
      );
    }
    return {
      ok: violations.length === 0,
      coreCount: normalizedCore.length,
      controlToolIncluded,
      totalDefaultCount,
      maxCoreTools,
      packCount: normalizedPacks.length,
      totalRegisteredTools:
        normalizedCore.length + (controlToolIncluded ? 1 : 0) + packToolMap.size,
      violations,
    };
  }

  function getState() {
    return {
      maxCoreTools,
      coreTools: normalizedCore.map((t) => t.name),
      enablePackToolName: controlToolDef ? controlName : null,
      enabledPacks: [...enabledSlugs].sort(),
      availablePacks: normalizedPacks.map((p) => p.slug),
      activeTools: listTools().map((t) => t.name),
    };
  }

  return {
    maxCoreTools,
    enablePackToolName: controlToolDef ? controlName : null,
    coreTools: normalizedCore,
    packs: normalizedPacks,
    listTools,
    resolvePack,
    enablePack,
    disablePack,
    handleControlTool,
    isToolActive,
    getToolDefinition,
    getPackForTool,
    assertCoreToolBudget,
    getState,
  };
}

/**
 * Register a pack-aware MCP registry on an MCP SDK `Server`, automatically
 * handling `ListToolsRequestSchema`, `CallToolRequestSchema`, opt-in pack
 * enablement, inactive-pack refusal hints, and `notifications/tools/list_changed`.
 *
 * @param {object} server - MCP SDK `Server` instance
 * @param {object} registry - Registry created by `createPackAwareMcpRegistry`
 * @param {Function} toolHandler - Async/sync handler `(name, args, request)` for active tools
 * @param {object} [options={}]
 * @returns {object}
 */
export function registerPackAwareMcpHandlers(server, registry, toolHandler, options = {}) {
  if (!registry || typeof registry.listTools !== 'function') {
    throw new Error('[registerPackAwareMcpHandlers] A valid pack-aware registry is required.');
  }
  const fallbackServerName = String(options.serverName || 'mcp-server');

  const listToolsHandler = async () => ({
    tools: registry.listTools(),
  });

  const callToolHandler = async (request) => {
    const toolName = String(request?.params?.name ?? '').trim();
    const toolArgs = request?.params?.arguments ?? {};

    try {
      if (registry.enablePackToolName && toolName === registry.enablePackToolName) {
        const { listChanged, result } = registry.handleControlTool(toolArgs);
        if (listChanged && typeof server?.sendToolListChanged === 'function') {
          try {
            await server.sendToolListChanged();
          } catch {
            // Best-effort notification when transport is not yet connected
          }
        }
        return result;
      }

      const activeDef = registry.getToolDefinition(toolName);
      if (!activeDef) {
        const disabledPack = registry.getPackForTool(toolName);
        if (disabledPack) {
          return errorMcpResult(
            toolName,
            'PACK_NOT_ENABLED',
            `Tool "${toolName}" belongs to opt-in pack "${disabledPack}", which is not enabled. Call ${registry.enablePackToolName || DEFAULT_ENABLE_PACK_TOOL}({ pack: "${disabledPack}" }) first.`,
            { pack: disabledPack, enableTool: registry.enablePackToolName }
          );
        }
        if (options.strictTools !== false) {
          return errorMcpResult(toolName, 'UNKNOWN_TOOL', `Unknown tool: ${toolName}`);
        }
      }

      if (activeDef && options.validateArgs !== false) {
        const validation = validateToolArgs(activeDef, toolArgs);
        if (!validation.valid) {
          return errorMcpResult(
            toolName,
            'INVALID_ARGUMENTS',
            `Missing required argument(s) for ${toolName}: ${validation.missing.join(', ')}`,
            { missing: validation.missing }
          );
        }
      }

      const result = await toolHandler(toolName, toolArgs, request);
      if (result && typeof result === 'object' && Array.isArray(result.content)) {
        return result;
      }
      if (result && typeof result === 'object') {
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(result.ok === false ? { isError: true } : {}),
        };
      }
      return okMcpResult(toolName, 'Completed', { result: result ?? null });
    } catch (error) {
      if (
        options.rethrowMcpError === true &&
        error &&
        typeof error === 'object' &&
        (error instanceof McpError ||
          error.name === 'McpError' ||
          (typeof error.code === 'number' && error.code <= -32000))
      ) {
        throw error;
      }
      const code = error?.code ? String(error.code) : 'TOOL_ERROR';
      const msg = error instanceof Error ? error.message : String(error);
      return errorMcpResult(toolName || fallbackServerName, code, `Error executing tool: ${msg}`);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, listToolsHandler);
  server.setRequestHandler(CallToolRequestSchema, callToolHandler);

  return {
    server,
    registry,
    listTools: listToolsHandler,
    callTool: callToolHandler,
  };
}

