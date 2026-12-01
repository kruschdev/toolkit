import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SCALE_TIERS,
  GEMINI_TOOL_RETRIEVAL_MODELS,
  inferModelScaleMetadata,
  resolveScaleProfile,
  buildScaleAwareDirective,
  measureToolSchemaSavings,
  isGeminiToolRetrievalSupported,
  resolveAutoPinnedToolNames,
  deriveToolShortDescription,
  buildGeminiInteractionsTools,
  validateGeminiStatelessToolHistory,
  createToolBudgetGate,
  createDeltaContextTracker,
  buildSafeGeminiToolConfig,
  normalizeCodeSnippetForHash,
  inspectOutputDefects,
  detectDatasetSchemaHazards,
  formatTimeoutWithPartialStdout,
  runAsyncWithPartialStdout,
  evaluateMutationStallGuard,
  evaluateSourceFingerprintDrift,
  auditInfallibleAssertions,
  createGroundedHarnessLoop
} from './grounded-harness.js';
import * as rootBarrel from './index.js';

describe('@krusch/toolkit/grounded-harness — Scale-Aware & Low-Tool-Call Harness Brick (v0.2)', () => {
  test('root barrel re-exports all 20 grounded-harness primitives plus resolveGeminiToolConfig', () => {
    assert.equal(rootBarrel.SCALE_TIERS, SCALE_TIERS);
    assert.equal(rootBarrel.GEMINI_TOOL_RETRIEVAL_MODELS, GEMINI_TOOL_RETRIEVAL_MODELS);
    assert.equal(rootBarrel.inferModelScaleMetadata, inferModelScaleMetadata);
    assert.equal(rootBarrel.resolveScaleProfile, resolveScaleProfile);
    assert.equal(rootBarrel.buildScaleAwareDirective, buildScaleAwareDirective);
    assert.equal(rootBarrel.measureToolSchemaSavings, measureToolSchemaSavings);
    assert.equal(rootBarrel.isGeminiToolRetrievalSupported, isGeminiToolRetrievalSupported);
    assert.equal(rootBarrel.resolveAutoPinnedToolNames, resolveAutoPinnedToolNames);
    assert.equal(rootBarrel.deriveToolShortDescription, deriveToolShortDescription);
    assert.equal(rootBarrel.buildGeminiInteractionsTools, buildGeminiInteractionsTools);
    assert.equal(rootBarrel.validateGeminiStatelessToolHistory, validateGeminiStatelessToolHistory);
    assert.equal(rootBarrel.createToolBudgetGate, createToolBudgetGate);
    assert.equal(rootBarrel.createDeltaContextTracker, createDeltaContextTracker);
    assert.equal(rootBarrel.buildSafeGeminiToolConfig, buildSafeGeminiToolConfig);
    assert.equal(rootBarrel.normalizeCodeSnippetForHash, normalizeCodeSnippetForHash);
    assert.equal(rootBarrel.inspectOutputDefects, inspectOutputDefects);
    assert.equal(rootBarrel.detectDatasetSchemaHazards, detectDatasetSchemaHazards);
    assert.equal(rootBarrel.formatTimeoutWithPartialStdout, formatTimeoutWithPartialStdout);
    assert.equal(rootBarrel.runAsyncWithPartialStdout, runAsyncWithPartialStdout);
    assert.equal(rootBarrel.createGroundedHarnessLoop, createGroundedHarnessLoop);
    assert.equal(typeof rootBarrel.resolveGeminiToolConfig, 'function');
  });

  test('resolveScaleProfile enforces diminishing-return curve across model sizes and reasoning modes', () => {
    const small = resolveScaleProfile({ model: 'qwen2.5-coder:7b' });
    assert.equal(small.tier, SCALE_TIERS.SMALL_MODEL);
    assert.equal(small.injectPlanBindStep, true);
    assert.equal(small.softHoldPlaceholdersAndDates, true);
    assert.equal(small.maxMechanicalVerifyNudges, 1);
    assert.match(buildScaleAwareDirective(small), /PLAN -> BIND -> ACT/);

    const mid = resolveScaleProfile({ model: 'gemma4:31b' });
    assert.equal(mid.tier, SCALE_TIERS.MID_MODEL);
    assert.equal(mid.injectPlanBindStep, false);
    assert.equal(mid.softHoldPlaceholdersAndDates, false);
    assert.equal(mid.maxMechanicalVerifyNudges, 0);
    assert.equal(buildScaleAwareDirective(mid), '');

    const frontier = resolveScaleProfile({ model: 'gemini-4-argon' });
    assert.equal(frontier.tier, SCALE_TIERS.FRONTIER_REASONING);
    assert.equal(frontier.injectPlanBindStep, false);
    assert.equal(frontier.rescueSerializedToolCalls, false);
    assert.equal(frontier.maxMechanicalVerifyNudges, 0);

    for (const p of [small, mid, frontier]) {
      assert.equal(p.enforceZeroMutationImperativeNudge, false);
      assert.equal(p.enforceTwoPhaseAnalyticalNudge, false);
      assert.equal(p.maxReadStreak, 0);
    }
  });

  test('createGroundedHarnessLoop compiles zero-LLM KV-cache-stable prompts, memoizes reads, and scopes FORCE_VERIFY to real diffs', async () => {
    const tools = Array.from({ length: 20 }, (_, idx) => ({
      name: idx === 0 ? 'run_sql' : `aux_tool_${idx}`,
      title: `Auxiliary Enterprise Tool ${idx}`,
      description: `Enterprise auxiliary connector tool #${idx} with realistic multi-field schema metadata for ERP/CRM sync.`,
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'Filter query string.' },
          limit: { type: 'integer', description: 'Row limit.' },
          includeArchived: { type: 'boolean', description: 'Include archived records.' }
        }
      }
    }));

    const loop = createGroundedHarnessLoop({
      model: 'gemma4:31b',
      standingInvariants: ['All financial totals must be reported in EUR.'],
      schemaSummaryText: 'TABLE settlements (id TEXT, amount_eur REAL, disputed INT)',
      docs: [
        {
          id: 'fee_policy',
          title: 'Settlement Rules',
          text: 'Disputed rows with disputed=1 add a flat 15.00 EUR chargeback handling fee.'
        }
      ],
      fileDigests: { 'settlements.sqlite': 'sha256_v1' },
      tools,
      pinnedToolNames: ['run_sql'],
      deferThreshold: 12
    });

    const p1 = await loop.compilePrompt('Calculate disputed chargeback handling fees.');
    const p2 = await loop.compilePrompt('Count total rows in settlements.');
    assert.equal(p1.ok, true);
    assert.equal(p1.data.llmIngestionCalls, 0);
    assert.equal(p1.data.prefixHash, p2.data.prefixHash);
    assert.equal(p1.data.geminiToolConfig, null);
    assert.ok(p1.data.toolSavings.reductionPct > 50);

    // First read allowed, identical repeat read memoized in 0 external round-trips
    const r1 = loop.interceptToolCall('run_sql', { sql: 'SELECT SUM(amount_eur) FROM settlements -- step 1' }, { isMutating: false });
    assert.equal(r1.data.allowed, true);
    loop.recordToolOutcome(r1.data.callSignature, {
      ok: true,
      preview: '420.50 EUR',
      isMutating: false
    });

    // Re-commented identical SQL matches exact signature and returns MEMOIZED_PRIOR_READ first, then BLOCK_SPIN_LOOP on stubborn 3rd repeat
    const r2 = loop.interceptToolCall('run_sql', { sql: 'SELECT SUM(amount_eur) FROM settlements -- retry comment' }, { isMutating: false });
    assert.equal(r2.data.decision, 'MEMOIZED_PRIOR_READ');
    assert.equal(r2.data.cachedPreview, '420.50 EUR');

    const r3 = loop.interceptToolCall('run_sql', { sql: 'SELECT SUM(amount_eur) FROM settlements' }, { isMutating: false });
    assert.equal(r3.data.decision, 'BLOCK_SPIN_LOOP');
    assert.equal(loop.getStats().spinLoopsBlocked, 1);

    // Clean analytical stop allowed with 0 nudges when pendingDiffsCount === 0
    const cleanStop = loop.verifyStop({
      stopRequested: true,
      assistantText: '435.50 EUR'
    });
    assert.equal(cleanStop.data.allowStop, true);
    assert.equal(cleanStop.data.action, 'ALLOW_STOP');

    // Unverified staged diff triggers FORCE_VERIFY
    const mut = loop.interceptToolCall('write_file', { path: 'src/calc.js', content: 'export const X = 1;\n' }, { isMutating: true });
    assert.equal(mut.data.allowed, true);
    loop.recordToolOutcome(mut.data.callSignature, {
      ok: true,
      isMutating: true,
      pendingDiffsDelta: 1
    });

    const blockedStop = loop.verifyStop({
      stopRequested: true,
      assistantText: 'Updated calc.js.'
    });
    assert.equal(blockedStop.data.allowStop, false);
    assert.equal(blockedStop.data.action, 'FORCE_VERIFY');
  });

  test('v0.2 Empirical Trace Patterns (#1-#6): Gemini NONE guard, Defect-Only Output Gate, Python // hash safety, Schema Hazards & Timeout Partial Stdout', async () => {
    // Pattern 1: Tool-less loop sets geminiToolConfig mode NONE
    const toolLessLoop = createGroundedHarnessLoop({ model: 'gemini-4-argon', tools: [] });
    const compiled = await toolLessLoop.compilePrompt('Compute merchant fee ratio.');
    assert.deepEqual(compiled.data.geminiToolConfig, { functionCallingConfig: { mode: 'NONE' } });
    assert.equal(buildSafeGeminiToolConfig({ tools: [{ name: 'run_py' }] }), null);

    // Pattern 2: Zero-Turn Defect-Only Output Gate
    assert.equal(inspectOutputDefects({ candidateAnswer: 'Not Applicable', expectNonEmptyAnswer: true }).hasDefect, false);
    assert.equal(inspectOutputDefects({ candidateAnswer: '0', expectNonEmptyAnswer: true }).hasDefect, false);
    assert.equal(inspectOutputDefects({ candidateAnswer: false, expectNonEmptyAnswer: true }).hasDefect, false);
    assert.equal(inspectOutputDefects({ candidateAnswer: 'NaN', expectNonEmptyAnswer: true }).primaryDefect?.code, 'EMPTY_OR_NULL_BAILOUT');
    assert.equal(inspectOutputDefects({ candidateAnswer: [], expectNonEmptyAnswer: true }).primaryDefect?.code, 'EMPTY_OR_NULL_BAILOUT');
    assert.equal(inspectOutputDefects({ assistantText: 'partial', finishReason: 'MAX_TOKENS' }).primaryDefect?.code, 'TRUNCATED_OUTPUT');
    assert.equal(inspectOutputDefects({ assistantText: 'call:python_interpreter{code:"1+1"}' }).primaryDefect?.code, 'SERIALIZED_TOOL_CALL_IN_TEXT');
    assert.equal(inspectOutputDefects({ candidateAnswer: 'np.float64(0.0912)' }).primaryDefect?.code, 'RAW_DATAFRAME_OR_NUMPY_REPR');
    // Code-spanned explanation in prose does NOT false-positive
    assert.equal(inspectOutputDefects({ assistantText: 'Converted `np.float64(0.09)` to `0.09`.' }).hasDefect, false);

    // Pattern 3: Quote-aware & Python floor-division-safe normalization + failed spin block
    const py1 = normalizeCodeSnippetForHash('q = 15 // 4  # integer floor division\nurl = "https://api.example/v1#frag"\nprint(q)', 'code');
    const py2 = normalizeCodeSnippetForHash('q = 15 // 4  # different comment\n\nurl = "https://api.example/v1#frag"   \nprint(q)', 'code');
    const pyFloat = normalizeCodeSnippetForHash('q = 15 / 4\nurl = "https://api.example/v1#frag"\nprint(q)', 'code');
    assert.equal(py1, py2);
    assert.notEqual(py1, pyFloat);
    assert.match(py1, /15 \/\/ 4/);
    assert.match(py1, /#frag/);

    const failCall1 = toolLessLoop.interceptToolCall('exec_py', { code: 'x = 1 / 0  # try 1' }, { isMutating: false });
    assert.equal(failCall1.data.allowed, true);
    toolLessLoop.recordToolOutcome(failCall1.data.callSignature, { ok: false, preview: 'ZeroDivisionError' });
    const failCall2 = toolLessLoop.interceptToolCall('exec_py', { code: 'x = 1 / 0  # try 2' }, { isMutating: false });
    assert.equal(failCall2.data.decision, 'BLOCK_SPIN_LOOP');

    // Pattern 4: CSV "NA" string literal & JSON null/[] wildcard hazard detection
    const hazards = detectDatasetSchemaHazards({
      headers: ['tx_id', 'region'],
      csvRows: [['1', 'EU'], ['2', 'NA'], ['3', 'US']],
      jsonRecords: [
        { rule_id: 'r1', account_type: [], capture_delay: null },
        { rule_id: 'r2', account_type: ['H'], capture_delay: 'immediate' }
      ]
    });
    assert.equal(hazards.hasLiteralNaHazard, true);
    assert.deepEqual(hazards.naHazardColumns, ['region']);
    assert.ok(hazards.emptyArrayFields.includes('account_type'));
    assert.ok(hazards.nullFields.includes('capture_delay'));
    assert.ok(hazards.wildcardCandidateFields.includes('account_type'));

    // Pattern 6: Partial stdout preservation on async timeout
    const timedOut = await runAsyncWithPartialStdout(
      async ({ signal, onStdout }) => {
        onStdout('step_1_rows=4812\n');
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          }, { once: true });
        });
        return { ok: true };
      },
      { timeoutMs: 40, label: 'Python analytics step' }
    );
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.hasFinalAnswer, false);
    assert.equal(timedOut.finalAnswer, null);
    assert.match(timedOut.stdout, /step_1_rows=4812/);
    assert.match(timedOut.formattedObservation, /PARTIAL STDOUT BEFORE TIMEOUT/);
  });

  test('Gemini v1beta/interactions Tool Retrieval: auto-pins prompt-named tools, compiles server/client modes without HTTP 400 traps, and validates stateless signatures', () => {
    assert.equal(isGeminiToolRetrievalSupported('gemini-4-argon'), true);
    assert.equal(isGeminiToolRetrievalSupported('gemini-4-hydrogen'), true);
    assert.equal(isGeminiToolRetrievalSupported('gemini-4-carbon'), true);
    assert.equal(isGeminiToolRetrievalSupported('models/gemini-3.8-flash'), true);
    assert.equal(isGeminiToolRetrievalSupported('gemini-3.6-flash'), true);
    assert.equal(isGeminiToolRetrievalSupported('gemini-2.5-pro'), false);
    assert.equal(isGeminiToolRetrievalSupported('qwen3-coder-30b-moe'), false);

    const catalog = Array.from({ length: 18 }, (_, idx) => {
      if (idx === 0) {
        return {
          name: 'context_retrieve',
          component: 'context',
          description: 'Hydrate active working memory and project invariants at session start.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
        };
      }
      if (idx === 4) {
        return {
          name: 'git_dependency_graph',
          component: 'git',
          description: 'Trace inbound callers and outbound callees before changing public interfaces. Supports multi-hop AST traversal.',
          inputSchema: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] }
        };
      }
      if (idx === 9) {
        return {
          name: 'billing_get_customer',
          component: 'billing',
          description: 'Retrieve customer ledger balance and invoice history from billing service with currency normalization.',
          inputSchema: { type: 'object', properties: { customerId: { type: 'string' } }, required: ['customerId'] }
        };
      }
      if (idx === 10) {
        return {
          name: 'crm_get_customer',
          component: 'crm',
          description: 'Retrieve customer contact profile and account owner from CRM service.',
          inputSchema: { type: 'object', properties: { customerId: { type: 'string' } }, required: ['customerId'] }
        };
      }
      return {
        name: `aux_tool_${idx}`,
        component: 'ops',
        description: `Auxiliary operational tool ${idx} with extended validation parameters. Secondary sentence details.`,
        inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] }
      };
    });

    // Identifier-boundary auto-pinning: pins git_dependency_graph mentioned in systemPrompt, ignores partial aux_tool_1_v2
    const systemPrompt = 'Call context_retrieve on turn 1 and git_dependency_graph before changing signatures (never aux_tool_1_v2).';
    const pinCheck = resolveAutoPinnedToolNames(catalog, {
      pinnedToolNames: ['context_retrieve'],
      systemPrompt
    });
    assert.deepEqual(pinCheck.autoPinnedToolNames, ['git_dependency_graph']);
    assert.deepEqual(pinCheck.pinnedToolNames, ['context_retrieve', 'git_dependency_graph']);

    // 1. Server-side mode via createToolBudgetGate.toGeminiInteractionsTools()
    const gate = createToolBudgetGate({
      tools: catalog,
      pinnedToolNames: ['context_retrieve'],
      systemPrompt,
      deferThreshold: 12
    });
    assert.deepEqual(gate.autoPinnedToolNames, ['git_dependency_graph']);

    const serverCompiled = gate.toGeminiInteractionsTools({
      mode: 'server',
      model: 'gemini-4-argon',
      mcpServers: [{ name: 'remote_docs', url: 'https://example.com/mcp', deferLoading: true }]
    });
    assert.equal(serverCompiled.mode, 'server');
    assert.equal(serverCompiled.deferred, true);
    assert.deepEqual(serverCompiled.tools[0], { type: 'tool_search' });
    assert.equal('name' in serverCompiled.tools[0], false);

    const eagerGit = serverCompiled.tools.find((t) => t.name === 'git_dependency_graph');
    assert.equal(eagerGit.defer_loading, undefined);
    assert.equal(eagerGit.short_description, undefined);

    const deferredBilling = serverCompiled.tools.find((t) => t.name === 'billing_get_customer');
    assert.equal(deferredBilling.defer_loading, true);
    assert.match(deferredBilling.short_description, /^\[billing\] /);
    assert.deepEqual(deferredBilling.parameters.required, ['customerId']);

    const deferredMcp = serverCompiled.tools.find((t) => t.type === 'mcp_server');
    assert.equal(deferredMcp.defer_loading, true);
    assert.deepEqual(serverCompiled.deferredMcpServerNames, ['remote_docs']);

    // Unsupported model or small catalog falls back to static declarations (0 defer_loading / short_description)
    const unsupportedFallback = gate.toGeminiInteractionsTools({ mode: 'server', model: 'gemini-2.5-pro' });
    assert.equal(unsupportedFallback.mode, 'static');
    assert.equal(unsupportedFallback.deferred, false);
    assert.equal(unsupportedFallback.tools.some((t) => t.type === 'tool_search' || t.defer_loading), false);

    // 2. Client-side mode backed by local Okapi BM25 + namespace filtering (static mcpServers preserved without defer_loading)
    const clientCompiled = gate.toGeminiInteractionsTools({
      mode: 'client',
      model: 'gemini-4-argon',
      clientSearchName: 'search_tool_registry',
      mcpServers: [{ name: 'remote_docs', url: 'https://example.com/mcp', deferLoading: true }]
    });
    assert.equal(clientCompiled.mode, 'client');
    assert.equal(clientCompiled.tools[0].type, 'tool_search');
    assert.equal(clientCompiled.tools[0].execution, 'client');
    assert.equal(clientCompiled.tools[0].name, 'search_tool_registry');
    assert.match(clientCompiled.tools[0].description, /billing.*crm/);
    assert.equal(clientCompiled.tools.some((t) => t.defer_loading === true || 'short_description' in t), false);
    const clientMcp = clientCompiled.tools.find((t) => t.type === 'mcp_server');
    assert.deepEqual(clientMcp, { type: 'mcp_server', name: 'remote_docs', url: 'https://example.com/mcp' });
    assert.deepEqual(clientCompiled.deferredMcpServerNames, []);

    const hitStep = clientCompiled.resolveClientSearchResult({
      type: 'function_call',
      id: 'fc_search_99',
      name: 'search_tool_registry',
      arguments: { query: 'customer invoice balance', namespace: 'billing', limit: 3 }
    });
    assert.equal(hitStep.type, 'function_result');
    assert.equal(hitStep.call_id, 'fc_search_99');
    assert.equal(Array.isArray(hitStep.result), true);
    assert.equal(hitStep.result.length, 1);
    assert.equal(hitStep.result[0].type, 'function');
    assert.equal(hitStep.result[0].name, 'billing_get_customer');
    assert.equal(hitStep.result[0].defer_loading, undefined);

    const missStep = clientCompiled.resolveClientSearchResult({
      id: 'fc_search_miss',
      arguments: { query: 'quantum_teleportation_drive' }
    });
    assert.equal(missStep.result[0].type, 'text');
    assert.match(missStep.result[0].text, /Available namespaces:/);

    // 3. Stateless circulation & signature audit
    const validHistory = validateGeminiStatelessToolHistory(
      [
        { type: 'user_input', content: [{ type: 'text', text: 'Check customer c_42 balance.' }] },
        { type: 'thought', signature: 'sig_th_1', summary: 'Need billing tool.' },
        { type: 'tool_search_call', id: 'tsc_1', signature: 'sig_tsc_1', arguments: { function_names: ['billing_get_customer'] } },
        {
          type: 'tool_search_result',
          call_id: 'tsc_1',
          signature: 'sig_tsr_1',
          result: [{ type: 'function', name: 'billing_get_customer', parameters: { type: 'object' } }]
        },
        { type: 'function_call', id: 'fc_1', signature: 'sig_fc_1', name: 'billing_get_customer', arguments: { customerId: 'c_42' } },
        { type: 'function_result', call_id: 'fc_1', name: 'billing_get_customer', result: [{ type: 'text', text: '{"balance":0}' }] }
      ],
      { deferredToolNames: serverCompiled.deferredToolNames }
    );
    assert.equal(validHistory.valid, true);
    assert.deepEqual(validHistory.loadedToolNames, ['billing_get_customer']);

    const brokenHistory = validateGeminiStatelessToolHistory(
      [
        { type: 'thought', signature: 'sig_th_ok', summary: 'Thinking...' },
        { type: 'function_call', id: 'fc_missing_sig', name: 'context_retrieve', arguments: { query: '*' } },
        { type: 'tool_search_result', call_id: 'tsc_never_called', signature: 'sig_tsr_orphan', result: [] },
        { type: 'tool_search_call', id: 'tsc_orphan' },
        { type: 'mcp_server_tool_call', id: 'mcp_1', server_name: 'remote_docs', name: 'read_doc', arguments: {} },
        { type: 'function_result', call_id: 'fc_unsearched', name: 'crm_get_customer', result: [] }
      ],
      {
        deferredToolNames: serverCompiled.deferredToolNames,
        deferredMcpServerNames: ['remote_docs']
      }
    );
    assert.equal(brokenHistory.valid, false);
    const defectCodes = brokenHistory.defects.map((d) => d.code);
    assert.ok(defectCodes.includes('MISSING_THOUGHT_SIGNATURE'));
    assert.ok(brokenHistory.defects.some((d) => d.code === 'MISSING_THOUGHT_SIGNATURE' && d.toolName === 'context_retrieve'));
    assert.ok(defectCodes.includes('ORPHANED_TOOL_SEARCH_RESULT'));
    assert.ok(defectCodes.includes('MISSING_TOOL_SEARCH_RESULT'));
    assert.ok(brokenHistory.defects.some((d) => d.code === 'MISSING_CIRCULATED_TOOL_CONTEXT' && d.toolName === 'remote_docs:read_doc'));
    assert.ok(brokenHistory.defects.some((d) => d.code === 'MISSING_CIRCULATED_TOOL_CONTEXT' && d.toolName === 'crm_get_customer'));

    // 4. createGroundedHarnessLoop forwards baseSystemPrompt + standingInvariants into toolGate auto-pinning
    const loopWithNamedTools = createGroundedHarnessLoop({
      model: 'gemini-4-argon',
      baseSystemPrompt: 'Always call context_retrieve on turn 1.',
      standingInvariants: ['Run git_dependency_graph before modifying public exports.'],
      tools: catalog,
      pinnedToolNames: [],
      deferThreshold: 12
    });
    assert.deepEqual(loopWithNamedTools.toolGate.autoPinnedToolNames, ['context_retrieve', 'git_dependency_graph']);
    const loopGemini = loopWithNamedTools.toolGate.toGeminiInteractionsTools({ mode: 'server', model: 'gemini-4-argon' });
    assert.deepEqual(loopGemini.eagerToolNames, ['context_retrieve', 'git_dependency_graph']);

    // 5. Duplicate tool deduplication & schema non-mutation
    const dupCatalog = [...catalog, { ...catalog[9] }];
    const dedupCompiled = buildGeminiInteractionsTools(dupCatalog, { mode: 'server', model: 'gemini-4-argon' });
    assert.equal(
      dedupCompiled.tools.filter((t) => t.name === 'billing_get_customer').length,
      1
    );
    const compiledBilling = dedupCompiled.tools.find((t) => t.name === 'billing_get_customer');
    compiledBilling.parameters.required.push('mutated_field');
    assert.deepEqual(catalog[9].inputSchema.required, ['customerId']);
  });

  test('createGroundedHarnessLoop reconciles UNKNOWN_COMMIT across fault-injected Lost-ACK vs. Lost-Request & intervening mutations', () => {
    const remoteState = {
      inv_ack: { paid: false, writes: 0 },
      inv_req: { paid: false, writes: 0 }
    };

    const loop = createGroundedHarnessLoop({
      model: 'gemini-4-argon',
      fileDigests: { 'ledger.json': 'sha_v1' }
    });

    // 1. Pre-read caches { paid: false }
    const r0 = loop.interceptToolCall('get_invoice', { id: 'inv_ack' }, { isMutating: false });
    assert.equal(r0.data.allowed, true);
    loop.recordToolOutcome(r0.data.callSignature, {
      ok: true,
      preview: JSON.stringify(remoteState.inv_ack),
      isMutating: false
    });

    // 2. Lost-ACK: remote write succeeds, response times out -> UNKNOWN_COMMIT
    const wAck = loop.interceptToolCall('pay_invoice', { id: 'inv_ack', cents: 5000 }, { isMutating: true });
    assert.equal(wAck.data.allowed, true);
    remoteState.inv_ack = { paid: true, writes: 1 };
    const wAckOut = loop.recordToolOutcome(wAck.data.callSignature, {
      timedOut: true,
      stdout: 'sending payment...',
      isMutating: true
    });
    assert.equal(wAckOut.data.status, 'UNKNOWN_COMMIT');
    assert.equal(wAckOut.data.unknownCommit, true);

    // 3. Blind retry held before reconciliation read (zero double-write)
    const blindAck = loop.interceptToolCall('pay_invoice', { cents: 5000, id: 'inv_ack' }, { isMutating: true });
    assert.equal(blindAck.data.allowed, false);
    assert.equal(blindAck.data.decision, 'HOLD_UNKNOWN_COMMIT');
    assert.equal(blindAck.data.code, 'UNKNOWN_COMMIT_REQUIRES_RECONCILIATION');
    assert.equal(remoteState.inv_ack.writes, 1);

    // 4. Inconclusive read keeps UNKNOWN_COMMIT held; ALREADY_APPLIED promotes to COMMITTED
    const rInc = loop.interceptToolCall('get_gateway_health', {}, { isMutating: false });
    assert.equal(rInc.data.allowed, true);
    loop.recordToolOutcome(rInc.data.callSignature, {
      ok: true,
      reconciledOutcome: 'INCONCLUSIVE',
      preview: 'ambiguous',
      isMutating: false
    });
    const stillHeld = loop.interceptToolCall('pay_invoice', { id: 'inv_ack', cents: 5000 }, { isMutating: true });
    assert.equal(stillHeld.data.decision, 'HOLD_UNKNOWN_COMMIT');

    const rAck = loop.interceptToolCall('get_invoice', { id: 'inv_ack' }, { isMutating: false });
    assert.equal(rAck.data.allowed, true);
    loop.recordToolOutcome(rAck.data.callSignature, {
      ok: true,
      reconciledOutcome: 'ALREADY_APPLIED',
      preview: JSON.stringify(remoteState.inv_ack),
      isMutating: false
    });
    const blockedLateRetry = loop.interceptToolCall('pay_invoice', { id: 'inv_ack', cents: 5000 }, { isMutating: true });
    assert.equal(blockedLateRetry.data.decision, 'BLOCK_DUPLICATE_WRITE');

    // 5. Lost-Request: request drops before reaching server -> UNKNOWN_COMMIT -> hold -> read { paid: false } -> single retry unlocked
    const wReq = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true });
    assert.equal(wReq.data.allowed, true);
    const wReqOut = loop.recordToolOutcome(wReq.data.callSignature, {
      unknownCommit: true,
      preview: 'ECONNRESET',
      isMutating: true
    });
    assert.equal(wReqOut.data.status, 'UNKNOWN_COMMIT');
    assert.equal(wReqOut.data.unknownCommit, true);

    const blindReq = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true });
    assert.equal(blindReq.data.decision, 'HOLD_UNKNOWN_COMMIT');

    // Eventual-consistency replica read cannot establish NOT_APPLIED -> stays held
    const rReplica = loop.interceptToolCall('get_invoice_replica', { id: 'inv_req' }, { isMutating: false });
    assert.equal(rReplica.data.allowed, true);
    loop.recordToolOutcome(rReplica.data.callSignature, {
      ok: true,
      reconciledOutcome: 'NOT_APPLIED',
      readConsistency: 'eventual',
      preview: JSON.stringify(remoteState.inv_req),
      isMutating: false
    });
    const stillHeldReplica = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true });
    assert.equal(stillHeldReplica.data.decision, 'HOLD_UNKNOWN_COMMIT');

    // Linearizable primary read establishes NOT_APPLIED -> unlocks single retry
    const rReq = loop.interceptToolCall('get_invoice', { id: 'inv_req' }, { isMutating: false });
    assert.equal(rReq.data.allowed, true);
    loop.recordToolOutcome(rReq.data.callSignature, {
      ok: true,
      reconciledOutcome: 'NOT_APPLIED',
      readConsistency: 'linearizable',
      preview: JSON.stringify(remoteState.inv_req),
      isMutating: false
    });

    const retryReq = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true, blockSpinLoop: true });
    assert.equal(retryReq.data.allowed, true);
    remoteState.inv_req = { paid: true, writes: 1 };
    loop.recordToolOutcome(retryReq.data.callSignature, { ok: true, isMutating: true });

    // 6. Duplicate after commit blocked, then unlocked after a different committed mutation
    const dupReq = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true });
    assert.equal(dupReq.data.decision, 'BLOCK_DUPLICATE_WRITE');

    const diffMut = loop.interceptToolCall('set_note', { note: 'reconciled' }, { isMutating: true });
    assert.equal(diffMut.data.allowed, true);
    loop.recordToolOutcome(diffMut.data.callSignature, { ok: true, isMutating: true });

    const afterDiffMut = loop.interceptToolCall('pay_invoice', { id: 'inv_req', cents: 9000 }, { isMutating: true });
    assert.equal(afterDiffMut.data.allowed, true);
    loop.recordToolOutcome(afterDiffMut.data.callSignature, { ok: true, isMutating: true });

    const stats = loop.getStats();
    assert.equal(stats.unknownCommits, 2);
    assert.equal(stats.unknownCommitHolds, 4);
    assert.equal(stats.duplicateWritesBlocked, 2);
    assert.equal(stats.committedMutations, 4);
  });

  test('INV-GH-13 evaluateMutationStallGuard tracks monotonic case progress without penalizing multi-file edits', () => {
    // 1. Pre-mutation baseline run records bestPassedCases=2 with stalledStreak=0
    const baseline = evaluateMutationStallGuard({
      priorState: {},
      isMutating: false,
      passedCases: 2,
      totalCases: 6,
      verificationPassed: false,
      maxStalledMutations: 3
    });
    assert.equal(baseline.stalled, false);
    assert.equal(baseline.stalledStreak, 0);
    assert.equal(baseline.bestPassedCases, 2);
    assert.equal(baseline.mutationsSinceLastEval, 0);

    // 2. Multi-file edits before running verification never increment stalledStreak
    let state = baseline.nextState;
    for (let i = 1; i <= 4; i += 1) {
      const editStep = evaluateMutationStallGuard({
        priorState: state,
        isMutating: true,
        maxStalledMutations: 3
      });
      assert.equal(editStep.stalled, false);
      assert.equal(editStep.stalledStreak, 0);
      assert.equal(editStep.mutationsSinceLastEval, i);
      state = editStep.nextState;
    }

    // 3. Verification with 0 new passing cases increments stalledStreak to 1
    const stall1 = evaluateMutationStallGuard({
      priorState: state,
      isMutating: false,
      passedCases: 2,
      totalCases: 6,
      verificationPassed: false,
      maxStalledMutations: 3
    });
    assert.equal(stall1.stalledStreak, 1);
    assert.equal(stall1.mutationsSinceLastEval, 0);
    assert.equal(stall1.stalled, false);

    // 4. Strict improvement (2 -> 4 passing cases) resets stalledStreak to 0
    const editBeforeImprove = evaluateMutationStallGuard({
      priorState: stall1.nextState,
      isMutating: true
    });
    const improved = evaluateMutationStallGuard({
      priorState: editBeforeImprove.nextState,
      passedCases: 4,
      totalCases: 6,
      verificationPassed: false
    });
    assert.equal(improved.stalledStreak, 0);
    assert.equal(improved.bestPassedCases, 4);
    assert.equal(improved.stalled, false);

    // 5. Three consecutive non-improving verified edit cycles trigger STALLED_MUTATION_LOOP
    let cur = improved.nextState;
    let lastEval = null;
    for (const cases of [4, 3, 4]) {
      cur = evaluateMutationStallGuard({ priorState: cur, isMutating: true }).nextState;
      lastEval = evaluateMutationStallGuard({
        priorState: cur,
        passedCases: cases,
        totalCases: 6,
        verificationPassed: false,
        maxStalledMutations: 3
      });
      cur = lastEval.nextState;
      if (cases === 3) {
        // Regression preserves high-water bestPassedCases=4
        assert.equal(lastEval.bestPassedCases, 4);
      }
    }
    assert.equal(lastEval.stalled, true);
    assert.equal(lastEval.stalledStreak, 3);
    assert.equal(lastEval.reason, 'STALLED_MUTATION_LOOP');
    assert.match(lastEval.correctivePrompt, /bestPassedCases=4/);

    // 6. Full pass resets stalledStreak to 0
    const allPass = evaluateMutationStallGuard({
      priorState: lastEval.nextState,
      passedCases: 6,
      totalCases: 6,
      verificationPassed: true
    });
    assert.equal(allPass.stalled, false);
    assert.equal(allPass.stalledStreak, 0);
    assert.equal(allPass.bestPassedCases, 6);
  });

  test('INV-GH-14 evaluateSourceFingerprintDrift detects upstream modifications/deletions while exempting session mutations and escaping paths', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-drift-'));
    try {
      const keepPath = path.join(tmpDir, 'src', 'keep.js');
      const modPath = path.join(tmpDir, 'src', 'upstream.js');
      const delPath = path.join(tmpDir, 'src', 'removed.js');
      const sessPath = path.join(tmpDir, 'src', 'session_edited.js');
      fs.mkdirSync(path.dirname(keepPath), { recursive: true });

      const sha = (txt) => crypto.createHash('sha256').update(txt).digest('hex');
      fs.writeFileSync(keepPath, 'export const KEEP = 1;\n');
      fs.writeFileSync(modPath, 'export const V = 1;\n');
      fs.writeFileSync(delPath, 'export const OLD = true;\n');
      fs.writeFileSync(sessPath, 'export const S = 1;\n');

      const baselineDigests = {
        './src/keep.js': sha('export const KEEP = 1;\n'),
        'src\\upstream.js': sha('export const V = 1;\n'),
        'src/removed.js': sha('export const OLD = true;\n'),
        'src/session_edited.js': sha('export const S = 1;\n'),
        '../outside_escape.js': 'deadbeef'
      };

      // Clean check before upstream changes
      const clean = evaluateSourceFingerprintDrift({
        baselineDigests,
        workspaceDir: tmpDir,
        sessionMutatedPaths: new Set(['src/session_edited.js'])
      });
      assert.equal(clean.drifted, false);
      assert.equal(clean.checkedCount, 3);
      assert.equal(clean.reason, null);

      // Mutate session_edited.js (exempt) + upstream.js (flagged) + delete removed.js (flagged)
      fs.writeFileSync(sessPath, 'export const S = 999;\n');
      fs.writeFileSync(modPath, 'export const V = 2;\n');
      fs.unlinkSync(delPath);

      const drifted = evaluateSourceFingerprintDrift({
        baselineDigests,
        workspaceDir: tmpDir,
        sessionMutatedPaths: ['./src/session_edited.js']
      });
      assert.equal(drifted.drifted, true);
      assert.equal(drifted.checkedCount, 3);
      assert.equal(drifted.reason, 'STALE_GROUNDING_DRIFT');
      assert.equal(drifted.driftedFiles.length, 2);
      assert.deepEqual(
        drifted.driftedFiles.map((f) => ({ path: f.path, status: f.status })),
        [
          { path: 'src/upstream.js', status: 'MODIFIED_UPSTREAM' },
          { path: 'src/removed.js', status: 'DELETED_UPSTREAM' }
        ]
      );
      assert.match(drifted.correctivePrompt, /src\/upstream\.js, src\/removed\.js/);

      // In-memory currentDigests map works without workspaceDir
      const memDrift = evaluateSourceFingerprintDrift({
        baselineDigests: { 'a.rs': 'h1', 'b.rs': 'h2' },
        currentDigests: { 'a.rs': 'h1', 'b.rs': null }
      });
      assert.equal(memDrift.drifted, true);
      assert.equal(memDrift.driftedFiles[0].status, 'DELETED_UPSTREAM');

      // SEC-02: Blocks leaf symlinks and parent-dir symlinks escaping workspaceDir while allowing valid '..foo' filenames
      const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sec02-ext-'));
      try {
        const extSecret = path.join(extDir, 'secret.txt');
        fs.writeFileSync(extSecret, 'secret-payload\n');
        fs.symlinkSync(extSecret, path.join(tmpDir, 'leaf_escape.txt'));
        fs.symlinkSync(extDir, path.join(tmpDir, 'dir_escape'));
        const dotDotFoo = path.join(tmpDir, '..foo.js');
        fs.writeFileSync(dotDotFoo, 'export const DOT = 1;\n');

        const secCheck = evaluateSourceFingerprintDrift({
          baselineDigests: {
            'leaf_escape.txt': '0'.repeat(64),
            'dir_escape/secret.txt': '0'.repeat(64),
            'dir_escape/missing_oracle.txt': '0'.repeat(64),
            '..foo.js': sha('export const DOT = 1;\n').toUpperCase()
          },
          workspaceDir: tmpDir
        });
        assert.equal(secCheck.checkedCount, 1);
        assert.equal(secCheck.drifted, false);
      } finally {
        fs.rmSync(extDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('INV-GH-15 auditInfallibleAssertions catches Rust unwrap/expect/panic!/todo!/unimplemented! and JS process.exit while honoring // INFALLIBLE: and #[cfg(test)]', () => {
    const rustSource = [
      "pub fn parse_header<'a>(raw: &'a str) -> Result<&'a str, String> {",
      '    let literal = r#"fake .unwrap() and todo!("ignored")"#;',
      '    // INFALLIBLE: split_once verified non-empty prefix above',
      '    let clean = Some(raw).unwrap();',
      '    letinline = Some(clean).expect("ok"); // INFALLIBLE: clean is bound right above',
      '    let bad_unwrap = Some(literal).unwrap();',
      '    // INFALLIBLE: justification never excuses todo! stubs',
      '    todo!("finish edge case")',
      '}',
      '',
      '#[cfg(test)]',
      '#[allow(clippy::unwrap_used)]',
      'mod tests {',
      '    #[test]',
      '    fn unit_test_allows_unwrap() {',
      '        let x: Option<i32> = Some(1);',
      '        assert_eq!(x.unwrap(), 1);',
      '        panic!("test panic allowed");',
      '    }',
      '}',
      '',
      '#[cfg(test)]',
      'mod external_tests;',
      '',
      'pub fn post_decl(flag: bool) -> Result<i32, String> {',
      '    if !flag { unimplemented!() }',
      '    Ok(1)',
      '}'
    ].join('\n');

    const rustAudit = auditInfallibleAssertions({
      code: rustSource,
      filePath: 'src/parser.rs'
    });
    assert.equal(rustAudit.language, 'rust');
    assert.equal(rustAudit.fallibleContractDetected, true);
    assert.equal(rustAudit.passed, false);
    assert.equal(rustAudit.reason, 'UNEXPLAINED_INFALLIBLE_ASSERTION');
    assert.deepEqual(
      rustAudit.findings.map((f) => ({ line: f.line, kind: f.kind })),
      [
        { line: 6, kind: 'unwrap' },
        { line: 8, kind: 'todo!' },
        { line: 26, kind: 'unimplemented!' }
      ]
    );

    // JS fallible envelope module catches unexplained process.exit and rejects string-spoofed comments
    const jsSource = [
      "import { okEnvelope, errorEnvelope } from './http.js';",
      'export function handleReq(input) {',
      '  const msg = "never call process.exit(1) here";',
      '  // INFALLIBLE: fatal bootstrap invariant check',
      '  if (input === "BOOTSTRAP_FATAL") process.exit(2);',
      '  const spoof = "// INFALLIBLE: fake inside string"; process.exit(1);',
      '  const tmpl = `interpolated: ${input ? "ok" : process.exit(3)}`;',
      '  return okEnvelope("svc", msg + tmpl, {});',
      '}'
    ].join('\n');

    const jsAudit = auditInfallibleAssertions({
      code: jsSource,
      filePath: 'src/handler.js'
    });
    assert.equal(jsAudit.language, 'javascript');
    assert.equal(jsAudit.fallibleContractDetected, true);
    assert.equal(jsAudit.passed, false);
    assert.deepEqual(
      jsAudit.findings.map((f) => ({ line: f.line, kind: f.kind })),
      [
        { line: 6, kind: 'process.exit' },
        { line: 7, kind: 'process.exit' }
      ]
    );

    // Non-fallible CLI script is exempt by default unless requireFallibleContract === false
    const cliCode = 'if (!process.argv[2]) process.exit(1);\n';
    assert.equal(auditInfallibleAssertions({ code: cliCode, filePath: 'bin/cli.js' }).passed, true);
    assert.equal(
      auditInfallibleAssertions({ code: cliCode, filePath: 'bin/cli.js', requireFallibleContract: false }).passed,
      false
    );
  });

  test('createGroundedHarnessLoop integrates INV-GH-13..15 across interceptToolCall, recordToolOutcome, verifyStop, and getStats', () => {
    const loop = createGroundedHarnessLoop({
      model: 'gemini-4-argon',
      maxStalledMutations: 2,
      fileDigests: {
        'src/engine.rs': 'sha_base_engine',
        'src/shared.rs': 'sha_base_shared'
      }
    });

    // Baseline test run: 1/4 passing
    const t0 = loop.interceptToolCall('bash', { command: 'cargo test' }, { isMutating: false });
    loop.recordToolOutcome(t0.data.callSignature, {
      ok: false,
      isMutating: false,
      passedCases: 1,
      totalCases: 4,
      verificationPassed: false
    });

    // Cycle 1: edit src/engine.rs -> test still 1/4 (stalledStreak = 1)
    const e1 = loop.interceptToolCall('write_file', { path: 'src/engine.rs', content: 'v1' }, { isMutating: true });
    assert.equal(e1.data.allowed, true);
    loop.recordToolOutcome(e1.data.callSignature, { ok: true, isMutating: true, pendingDiffsDelta: 1 });

    const t1 = loop.interceptToolCall('bash', { command: 'cargo test -- --nocapture' }, { isMutating: false });
    const o1 = loop.recordToolOutcome(t1.data.callSignature, {
      ok: false,
      isMutating: false,
      passedCases: 1,
      totalCases: 4,
      verificationPassed: false
    });
    assert.equal(o1.data.stalledStreak, 1);

    // Cycle 2: edit src/engine.rs -> test still 1/4 (stalledStreak = 2 >= maxStalledMutations)
    const e2 = loop.interceptToolCall('write_file', { path: 'src/engine.rs', content: 'v2' }, { isMutating: true });
    assert.equal(e2.data.allowed, true);
    loop.recordToolOutcome(e2.data.callSignature, { ok: true, isMutating: true });

    const t2 = loop.interceptToolCall('bash', { command: 'cargo test -q' }, { isMutating: false });
    const o2 = loop.recordToolOutcome(t2.data.callSignature, {
      ok: false,
      isMutating: false,
      passedCases: 1,
      totalCases: 4,
      verificationPassed: false
    });
    assert.equal(o2.data.stalledStreak, 2);

    // Next blind mutation is held with HOLD_STALLED_MUTATION while read calls remain allowed
    const heldMut = loop.interceptToolCall('write_file', { path: 'src/engine.rs', content: 'v3' }, { isMutating: true });
    assert.equal(heldMut.data.allowed, false);
    assert.equal(heldMut.data.decision, 'HOLD_STALLED_MUTATION');
    assert.equal(heldMut.data.code, 'STALLED_MUTATION_LOOP');
    assert.equal(heldMut.data.stalledStreak, 2);
    assert.equal(heldMut.data.bestPassedCases, 1);

    const readAllowed = loop.interceptToolCall('read_file', { path: 'docs/spec.md' }, { isMutating: false });
    assert.equal(readAllowed.data.allowed, true);
    // Reset stall after user clarifies requirements, then verify passes 4/4
    loop.recordToolOutcome(readAllowed.data.callSignature, {
      ok: true,
      isMutating: false,
      resetMutationStall: true
    });

    const e3 = loop.interceptToolCall('write_file', { path: 'src/engine.rs', content: 'v3_clarified' }, { isMutating: true });
    assert.equal(e3.data.allowed, true);
    loop.recordToolOutcome(e3.data.callSignature, { ok: true, isMutating: true });
    loop.recordToolOutcome('cargo_test_pass', {
      ok: true,
      isMutating: false,
      passedCases: 4,
      totalCases: 4,
      verificationPassed: true,
      pendingDiffsDelta: -1
    });

    // verifyStop catches upstream drift on src/shared.rs while ignoring session-mutated src/engine.rs
    const stopStale = loop.verifyStop({
      stopRequested: true,
      assistantText: 'Implemented engine.',
      currentFileDigests: {
        'src/engine.rs': 'sha_session_v3',
        'src/shared.rs': 'sha_upstream_changed'
      }
    });
    assert.equal(stopStale.data.allowStop, false);
    assert.equal(stopStale.data.action, 'FORCE_REVERIFY_STALE_SOURCE');
    assert.equal(stopStale.data.reason, 'STALE_GROUNDING_DRIFT');
    assert.equal(stopStale.data.driftedFiles.length, 1);
    assert.equal(stopStale.data.driftedFiles[0].path, 'src/shared.rs');

    // verifyStop catches unexplained .unwrap() in auditedFiles
    const stopPanic = loop.verifyStop({
      stopRequested: true,
      assistantText: 'Implemented engine.',
      currentFileDigests: {
        'src/engine.rs': 'sha_session_v3',
        'src/shared.rs': 'sha_base_shared'
      },
      auditedFiles: [
        {
          filePath: 'src/engine.rs',
          code: 'pub fn run(x: Option<i32>) -> Result<i32, String> {\n    Ok(x.unwrap())\n}\n'
        }
      ]
    });
    assert.equal(stopPanic.data.allowStop, false);
    assert.equal(stopPanic.data.action, 'REJECT_UNEXPLAINED_PANIC');
    assert.equal(stopPanic.data.reason, 'UNEXPLAINED_INFALLIBLE_ASSERTION');
    assert.equal(stopPanic.data.infallibleFindings.length, 1);

    // Clean stop once panic is replaced with Result handling
    const stopClean = loop.verifyStop({
      stopRequested: true,
      assistantText: 'Implemented engine cleanly.',
      currentFileDigests: {
        'src/engine.rs': 'sha_session_v3',
        'src/shared.rs': 'sha_base_shared'
      },
      auditedFiles: [
        {
          filePath: 'src/engine.rs',
          code: 'pub fn run(x: Option<i32>) -> Result<i32, String> {\n    x.ok_or_else(|| "missing".to_string())\n}\n'
        }
      ]
    });
    assert.equal(stopClean.data.allowStop, true);
    assert.equal(stopClean.data.action, 'ALLOW_STOP');

    const finalStats = loop.getStats();
    assert.equal(finalStats.stalledMutationHolds, 1);
    assert.equal(finalStats.staleGroundingBlocks, 1);
    assert.equal(finalStats.infallibleAuditBlocks, 1);
  });

  test('EchoMERIT validateToolOutputContract enforces schema, numeric/unit/quantity bounds, ReDoS-safe citations, sum conservation & out-of-scope refusal', async () => {
    const { TOOL_OUTPUT_DEFECT_CODES, validateToolOutputContract } = await import('./index.js');

    const clean = validateToolOutputContract(
      {
        dose: { value: 50, unit: 'MG' },
        principal: 100,
        interest: 25.5,
        total: 125.5,
        zeroFlag: 0,
        boolFlag: false,
        citations: ['[DOC-1]', '[DOC-2]']
      },
      {
        requiredFields: ['zeroFlag', 'boolFlag'],
        numericRanges: { dose: { min: 10, max: 100 }, total: { min: 0 } },
        expectedUnits: { dose: 'mg' },
        caseInsensitiveUnits: true,
        requireCitations: { minCount: 2 },
        sumConsistency: [{ parts: ['principal', 'interest'], total: 'total', tolerance: 1e-6 }]
      }
    );
    assert.equal(clean.valid, true);
    assert.equal(clean.status, 'VALID');

    // Missing part in sumConsistency must NOT silently pass
    const missingPart = validateToolOutputContract(
      { principal: 100, interest: null, total: 999 },
      { sumConsistency: [{ parts: ['principal', 'interest'], total: 'total' }] }
    );
    assert.equal(missingPart.valid, false);
    assert.ok(missingPart.defects.some((d) => d.code === TOOL_OUTPUT_DEFECT_CODES.FORMULA_CONSISTENCY_MISMATCH));

    // ReDoS nested quantifier regex is deterministically rejected
    const redos = validateToolOutputContract('hello [SRC-1]', {
      parseJson: false,
      requireCitations: { pattern: '(a+)+$' }
    });
    assert.equal(redos.valid, false);
    assert.ok(redos.defects.some((d) => d.code === TOOL_OUTPUT_DEFECT_CODES.INVALID_CONTRACT_REGEX));

    // Out-of-scope field triggers deterministic OUT_OF_SCOPE_REFUSED
    const oos = validateToolOutputContract(
      { meta: { unsupported_query: true } },
      { outOfScopeField: 'meta.unsupported_query', refusalMessage: 'Out of deterministic tool scope.' }
    );
    assert.equal(oos.valid, false);
    assert.equal(oos.status, 'OUT_OF_SCOPE_REFUSED');
    assert.equal(oos.defects[0].code, TOOL_OUTPUT_DEFECT_CODES.OUT_OF_SCOPE_QUERY);
  });
});
