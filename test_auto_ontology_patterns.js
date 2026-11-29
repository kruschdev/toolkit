import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as rootToolkit from './index.js';
import {
    DEFAULT_ALLOWED_PG_FUNCTIONS,
    assertSafeReadOnlySql,
    executeReadOnlySql,
} from './pg.js';
import {
    READINESS_PROBE_FORBIDDEN,
    createApiServer,
    createCompositeReadinessCheck,
} from './http.js';
import { defineReadinessMcpTool } from './mcp-server.js';
import {
    createOneShotSoftRefusalGate,
    detectJoinFanoutRisk,
    createReactLoopDiscipline,
} from './grounded-harness.js';

describe('NVIDIA/auto-ontology Pattern Harvest (#1-#4) + Carbon Audit Regressions (#1-#21)', () => {
    it('exports all harvested primitives from the root @krusch/toolkit barrel', () => {
        for (const sym of [
            'DEFAULT_ALLOWED_PG_FUNCTIONS',
            'assertSafeReadOnlySql',
            'executeReadOnlySql',
            'READINESS_PROBE_FORBIDDEN',
            'createCompositeReadinessCheck',
            'defineReadinessMcpTool',
            'createOneShotSoftRefusalGate',
            'detectJoinFanoutRisk',
            'createReactLoopDiscipline',
        ]) {
            assert.ok(sym in rootToolkit, `Missing root barrel export: ${sym}`);
        }
        assert.deepEqual(
            [...DEFAULT_ALLOWED_PG_FUNCTIONS],
            ['pg_typeof', 'pg_column_size', 'pg_size_pretty']
        );
    });

    describe('Pattern #1: Hardened Read-Only SQL Gate (@krusch/toolkit/pg)', () => {
        it('accepts clean SELECT/WITH queries, REPLACE(), comment col, pg_version_num = ($1), and appends outer LIMIT', () => {
            const sql = `
                WITH recent_orders AS (
                    SELECT o.id, o.customer_id, REPLACE(o.comment, 'a', 'b') AS clean_comment,
                           EXTRACT(YEAR FROM o.created_at) AS yr
                    FROM sales.orders o
                    WHERE o.status = 'SHIPPED' AND o.pg_version_num = ($1)
                )
                SELECT ro.yr, COUNT(*) AS n, pg_typeof(ro.id) AS id_type
                FROM recent_orders ro
                JOIN sales.customers c ON c.id = ro.customer_id
                GROUP BY ro.yr;
            `;
            const safe = assertSafeReadOnlySql(sql, {
                allowedTables: ['"sales"."orders"', 'sales.customers'],
                maxRows: 50,
                maxParamIndex: 1,
            });
            assert.ok(safe.endsWith('LIMIT 50'), `Expected auto LIMIT 50, got: ${safe}`);
            assert.ok(!safe.includes(';'));

            // Preserves explicit top-level LIMIT <= maxRows without wrapping
            const withLimit = assertSafeReadOnlySql('SELECT id FROM sales.orders LIMIT 10', {
                allowedTables: ['sales.orders'],
                maxRows: 50,
            });
            assert.equal(withLimit, 'SELECT id FROM sales.orders LIMIT 10');

            // Wraps LIMIT ALL, LIMIT > maxRows, and ignores column alias `AS fetch`
            const limitAll = assertSafeReadOnlySql('SELECT id FROM sales.orders LIMIT ALL', {
                allowedTables: ['sales.orders'],
                maxRows: 10,
            });
            assert.equal(limitAll, 'SELECT * FROM (SELECT id FROM sales.orders LIMIT ALL) AS _ro_cap LIMIT 10');

            const limitHuge = assertSafeReadOnlySql('SELECT id FROM sales.orders LIMIT 9999', {
                allowedTables: ['sales.orders'],
                maxRows: 10,
            });
            assert.equal(limitHuge, 'SELECT * FROM (SELECT id FROM sales.orders LIMIT 9999) AS _ro_cap LIMIT 10');

            const aliasFetch = assertSafeReadOnlySql('SELECT id AS fetch FROM sales.orders', {
                allowedTables: ['sales.orders'],
                maxRows: 10,
            });
            assert.equal(aliasFetch, 'SELECT id AS fetch FROM sales.orders LIMIT 10');

            // Subquery LIMIT does not suppress outer LIMIT
            const subLimit = assertSafeReadOnlySql(
                'SELECT * FROM (SELECT id FROM sales.orders LIMIT 5) sub',
                { allowedTables: ['sales.orders'], maxRows: 25 }
            );
            assert.ok(subLimit.endsWith('LIMIT 25'));
        });

        it('blocks CTE-embedded DML, SELECT INTO, row locks, multi-statements, admin clauses, comments, backslashes, and dollar-quoting', () => {
            const attacks = [
                'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d',
                'WITH u AS (UPDATE orders SET total = 0 RETURNING *) SELECT * FROM u',
                'WITH i AS (INSERT INTO orders VALUES (1) RETURNING *) SELECT * FROM i',
                'SELECT * INTO temp_copy FROM orders',
                'SELECT * FROM orders FOR UPDATE',
                'SELECT * FROM orders FOR NO KEY UPDATE',
                'SELECT * FROM orders FOR SHARE',
                'SELECT * FROM orders FOR KEY SHARE',
                'SELECT 1; DROP TABLE orders',
                'SELECT * FROM orders -- comment',
                'SELECT * FROM orders /* block */',
                'SELECT $$hidden$$ FROM orders',
                'SELECT $tag$hidden$tag$ FROM orders',
                "SELECT E'escaped' FROM orders",
                "SELECT 'back\\slash' FROM orders",
                'SELECT 1 \\ FROM orders',
                'DROP TABLE orders',
                'SELECT $0 FROM orders',
                'SELECT $70000 FROM orders',
                'SELECT * FROM (TABLE orders) s',
                "COMMENT ON TABLE orders IS 'x'",
                'REFRESH MATERIALIZED VIEW mv_sales',
            ];
            for (const sql of attacks) {
                assert.throws(
                    () => assertSafeReadOnlySql(sql),
                    /\[pg\.readOnlySql\]/,
                    `Expected rejection for: ${sql}`
                );
            }

            // Audit #7: requireSelectOrWith: false still blocks ANALYZE / COMMIT / ROLLBACK
            for (const txAttack of ['ANALYZE orders', 'COMMIT', 'ROLLBACK', 'BEGIN', 'SAVEPOINT sp']) {
                assert.throws(
                    () => assertSafeReadOnlySql(txAttack, { requireSelectOrWith: false }),
                    /\[pg\.readOnlySql\]/
                );
            }
            assert.equal(
                assertSafeReadOnlySql('VALUES (1, 2)', { requireSelectOrWith: false }),
                'VALUES (1, 2)'
            );
        });

        it('blocks PostgreSQL read-only-bypass and SPI functions (Audit #4)', () => {
            const attacks = [
                "SELECT pg_read_file('/etc/passwd')",
                'SELECT "pg_advisory_lock"(42)',
                'SELECT pg_catalog.pg_terminate_backend(123)',
                "SELECT dblink_exec('conn', 'DELETE FROM orders')",
                "SELECT lo_import('/etc/passwd')",
                "SELECT setval('orders_id_seq', 999)",
                "SELECT nextval('orders_id_seq')",
                "SELECT set_config('search_path', 'evil', false)",
                "SELECT query_to_xml('DELETE FROM orders', true, true, '')",
                'SELECT pg_sleep(10)',
                "SELECT * FROM ts_stat('SELECT to_tsvector(notes) FROM other_table')",
                "SELECT brin_summarize_new_values('idx')",
                "SELECT gin_clean_pending_list('idx')",
                "SELECT xpath('/a', '<a/>'::xml)",
                "SELECT * FROM xmltable('/a' PASSING '<a/>'::xml COLUMNS x text)",
            ];
            for (const sql of attacks) {
                assert.throws(
                    () => assertSafeReadOnlySql(sql),
                    /Disallowed SQL function/,
                    `Expected function block for: ${sql}`
                );
            }
        });

        it('blocks Audit #1-#3 & #16 allowedTables bypasses (position=, SRF comma, ONLY(), alias cols, TABLESAMPLE, CTE self-ref & subquery leak, cross-schema, string iterable)', () => {
            const bypasses = [
                // Audit #1: operator-dropped NON_TABLE_FROM_CALLERS
                'SELECT 1 FROM (SELECT 1 AS position) x WHERE x.position = (SELECT count(*) FROM other_table)',
                // Audit #2: FROM-list bypasses
                'SELECT * FROM generate_series(1, 1), other_table',
                'SELECT * FROM ONLY (other_table)',
                'SELECT * FROM (SELECT 1) AS t(a), other_table',
                'SELECT * FROM allowed_items t(a), other_table',
                'SELECT * FROM allowed_items TABLESAMPLE SYSTEM (50), other_table',
                // Audit #3: non-recursive CTE self-ref & subquery CTE leakage
                'WITH other_table AS (SELECT * FROM other_table) SELECT * FROM other_table',
                'SELECT (WITH other_table AS (SELECT 1) SELECT * FROM other_table), * FROM other_table',
                // Comma-join & schema mismatch
                'SELECT * FROM sales.orders, hr.salaries',
                'SELECT * FROM archive.orders',
                // Audit #16: cross-schema search_path leak
                'SELECT * FROM orders',
            ];
            for (const sql of bypasses) {
                assert.throws(
                    () => assertSafeReadOnlySql(sql, { allowedTables: ['allowed_items', 'sales.orders'] }),
                    /Unretrieved or disallowed table\(s\) referenced/,
                    `Expected allowedTables rejection for: ${sql}`
                );
            }

            // Recursive CTE self-reference IS permitted while physical table is still checked
            assert.doesNotThrow(() =>
                assertSafeReadOnlySql(
                    'WITH RECURSIVE tree AS (SELECT id FROM sales.orders UNION ALL SELECT t.id FROM tree t) SELECT * FROM tree',
                    { allowedTables: ['sales.orders'] }
                )
            );

            // Bare string iterable footgun throws TypeError
            assert.throws(
                () => assertSafeReadOnlySql('SELECT * FROM users', { allowedTables: 'users' }),
                TypeError
            );
            assert.throws(
                () => assertSafeReadOnlySql('SELECT 1', { allowedPgFunctions: 'pg_typeof' }),
                TypeError
            );
            // Boolean coercion rejected
            assert.throws(
                () => assertSafeReadOnlySql('SELECT 1', { maxRows: true }),
                /maxRows/
            );
        });

        it('executes inside READ ONLY tx via withTransaction or connect(), enforces maxRows+1 truncation, and rejects non-tx wrappers (Audit #5, #6, #17, #20)', async () => {
            const executed = [];
            const mockPoolWithConnect = {
                query: async () => ({ rows: [] }),
                connect: async () => ({
                    query: async (sql, params) => {
                        executed.push({ sql, params });
                        if (sql.includes('_ro_cap')) {
                            // 3 rows returned for maxRows=2 (LIMIT 3) -> truncated: true
                            return { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] };
                        }
                        return { rows: [] };
                    },
                    release: () => {},
                }),
            };

            const res = await executeReadOnlySql(mockPoolWithConnect, 'SELECT id FROM sales.orders WHERE id > $1', {
                params: [0],
                allowedTables: ['sales.orders'],
                maxRows: 2,
                timeoutMs: 5000,
            });

            assert.equal(res.ok, true);
            assert.equal(res.tool, 'pg.readOnlyQuery');
            assert.equal(executed[0].sql, 'BEGIN');
            assert.equal(executed[1].sql, 'SET TRANSACTION READ ONLY');
            assert.equal(executed[2].sql, 'SET LOCAL statement_timeout = 5000');
            assert.equal(executed[3].sql, 'SELECT * FROM (SELECT id FROM sales.orders WHERE id > $1) AS _ro_cap LIMIT 3');
            assert.deepEqual(executed[3].params, [0]);
            assert.equal(executed[4].sql, 'COMMIT');
            assert.equal(res.data.sql, 'SELECT id FROM sales.orders WHERE id > $1 LIMIT 2');
            assert.equal(res.data.rowCount, 2);
            assert.equal(res.data.truncated, true);

            // Rejects raw { query } wrapper without tx support
            await assert.rejects(
                () => executeReadOnlySql({ query: async () => ({ rows: [] }) }, 'SELECT 1'),
                /READ ONLY transactions/
            );
            // Rejects boolean timeoutMs and out-of-range $2 when only 1 param supplied
            await assert.rejects(
                () => executeReadOnlySql(mockPoolWithConnect, 'SELECT $1', { params: [1], timeoutMs: true }),
                /timeoutMs/
            );
            await assert.rejects(
                () => executeReadOnlySql(mockPoolWithConnect, 'SELECT $2', { params: [1] }),
                /Out-of-range SQL parameter \$2/
            );
        });
    });

    describe('Pattern #2: One-Shot Evidence-Backed Soft Refusal & Join Fan-Out Detector', () => {
        it('refuses once per (payload, findings), rejects empty-payload bypass, handles BigInt/type collisions, and skips on last turn (Audit #11)', () => {
            const gate = createOneShotSoftRefusalGate({ maxTracked: 4 });

            assert.equal(gate.evaluate({ payload: 'SELECT 1', findings: [] }).action, 'ALLOW');

            // Missing/empty payload is never memoized (no global bypass)
            const empty1 = gate.evaluate({ findings: ['0 rows'] });
            const empty2 = gate.evaluate({ findings: ['0 rows'] });
            assert.equal(empty1.allow, false);
            assert.equal(empty2.allow, false);

            // First submission with warning A -> refused once
            const first = gate.evaluate({
                payload: "SELECT * FROM orders WHERE status = 'open'",
                findings: ["Filter status = 'open' matched 0 rows"],
                evidence: { storedValues: ['OPEN', 'CLOSED'] },
            });
            assert.equal(first.allow, false);
            assert.equal(first.action, 'SOFT_REFUSE_ONCE');
            assert.equal(gate.hasReviewed("SELECT * FROM orders WHERE status = 'open'"), true);

            // Same payload with a BRAND-NEW unseen warning B -> still refused once (Audit #11)
            const newFinding = gate.evaluate({
                payload: "SELECT * FROM orders WHERE status = 'open'",
                findings: ['SUM(orders.total) inflated by join fan-out'],
            });
            assert.equal(newFinding.allow, false);
            assert.equal(newFinding.action, 'SOFT_REFUSE_ONCE');

            // Identical resubmit for warning A (whitespace-normalized) -> ALLOW_RESUBMIT
            const second = gate.evaluate({
                payload: "SELECT  *  FROM orders   WHERE status = 'open'",
                findings: ["Filter status = 'open' matched 0 rows"],
            });
            assert.equal(second.allow, true);
            assert.equal(second.action, 'ALLOW_RESUBMIT');

            // BigInt & circular payloads do not crash, and string vs JSON object do not collide
            const cyc = { id: 1n };
            cyc.self = cyc;
            assert.equal(gate.evaluate({ payload: cyc, findings: ['warn'] }).action, 'SOFT_REFUSE_ONCE');
            assert.equal(gate.evaluate({ payload: '{"a":1}', findings: ['warn'] }).action, 'SOFT_REFUSE_ONCE');
            assert.equal(gate.evaluate({ payload: { a: 1 }, findings: ['warn'] }).action, 'SOFT_REFUSE_ONCE');

            // Last turn bypasses refusal
            const last = gate.evaluate({
                payload: "SELECT * FROM orders WHERE region = 'Narnia'",
                findings: ["Filter region = 'Narnia' matched 0 rows."],
                isLastTurn: true,
            });
            assert.equal(last.allow, true);
            assert.equal(last.action, 'ALLOW_LAST_TURN');
        });

        it('handles null distinctRatio, nullable UNIQUE cols, composite PK GROUP BY, 3-part names, and aliased self-joins (Audit #12)', () => {
            const keyProfiles = {
                suppliers: { pk: ['id'], columns: { id: { isUnique: true, distinctRatio: 1.0 } } },
                asn: {
                    pk: ['order_id', 'line_no'],
                    columns: {
                        supplier_id: { isUnique: false, distinctRatio: 0.25 },
                        unprofiled_col: { distinctRatio: null },
                        nullable_unique: { isUnique: true, distinctRatio: 0.85 },
                    },
                },
                employees: {
                    pk: ['id'],
                    columns: {
                        id: { isUnique: true, distinctRatio: 1.0 },
                        manager_id: { isUnique: false, distinctRatio: 0.2 },
                    },
                },
            };

            // Null distinctRatio MUST NOT coerce to 0
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', table: 'suppliers', column: 'rate' }],
                    joinedTables: [{ table: 'asn', joinColumns: ['unprofiled_col'] }],
                    keyProfiles,
                }).hasFanoutRisk,
                false
            );

            // Nullable UNIQUE column MUST NOT be flagged as repeating
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', table: 'suppliers', column: 'rate' }],
                    joinedTables: [{ table: 'asn', joinColumns: ['nullable_unique'] }],
                    keyProfiles,
                }).hasFanoutRisk,
                false
            );

            // Composite PK in 3-part schema.table.col GROUP BY exempts fan-out
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', table: 'suppliers', column: 'rate' }],
                    joinedTables: [{ table: 'asn', joinColumns: ['supplier_id'] }],
                    keyProfiles,
                    groupByColumns: ['public.asn.order_id', 'public.asn.line_no'],
                }).hasFanoutRisk,
                false
            );

            // Aliased 1-to-many self-join IS detected
            const selfJoin = detectJoinFanoutRisk({
                aggregates: [{ fn: 'SUM', table: 'employees', alias: 'mgr', column: 'salary' }],
                joinedTables: [{ table: 'employees', alias: 'sub', joinColumns: ['manager_id'] }],
                keyProfiles,
            });
            assert.equal(selfJoin.hasFanoutRisk, true);
            assert.equal(selfJoin.warnings[0].fanoutTable, 'employees');
        });
    });

    describe('Pattern #3: Tri-State RBAC-Aware Composite Readiness (@krusch/toolkit/http & mcp)', () => {
        it('enforces explicit caller-RBAC 403, fails closed on downstream IAM 403 & malformed map probes, and integrates with createApiServer (Audit #8-#10, #18-#19)', async () => {
            // Explicit caller RBAC 403 degrades to null + unverified
            const checkViewer = createCompositeReadinessCheck(
                [
                    { name: 'catalog', check: async () => true },
                    { name: 'semantic_layer', check: async () => ({ ok: true, detail: { terms: 31 } }) },
                    {
                        name: 'connections',
                        check: async () => READINESS_PROBE_FORBIDDEN,
                        unverifiedMessage: 'connections: admin-only endpoint (403)',
                    },
                    { name: 'optional_cache', required: false, check: async () => ({ status: 401 }) },
                ],
                { tool: 'ontology.readiness' }
            );
            const viewerVerdict = await checkViewer();
            assert.equal(viewerVerdict.ok, true);
            assert.equal(viewerVerdict.data.ready, true);
            assert.equal(viewerVerdict.data.checks.connections, null);
            assert.equal(viewerVerdict.data.checks.optional_cache, false);
            assert.ok(viewerVerdict.summary.includes('2 check(s) passed'));

            // Audit #10: Arbitrary thrown downstream IAM 403 FAILS CLOSED (ready: false)
            const checkIamBroken = createCompositeReadinessCheck({
                vault: async () => {
                    throw Object.assign(new Error('AccessDenied'), { response: { status: 403 } });
                },
            });
            const iamVerdict = await checkIamBroken();
            assert.equal(iamVerdict.ok, true);
            assert.equal(iamVerdict.data.ready, false);
            assert.equal(iamVerdict.data.checks.vault, false);

            // Audit #9: Malformed object-map probe FAILS CLOSED (ready: false)
            const checkMalformed = createCompositeReadinessCheck({
                db: { required: true, fn: () => true },
            });
            const malformedVerdict = await checkMalformed();
            assert.equal(malformedVerdict.data.ready, false);
            assert.equal(malformedVerdict.data.checks.db, false);

            // Audit #18: Duplicate probe names preserve failure precedence
            const checkDup = createCompositeReadinessCheck([
                { name: 'db', check: async () => false },
                { name: 'db', check: async () => true },
            ]);
            const dupVerdict = await checkDup();
            assert.equal(dupVerdict.data.ready, false);
            assert.equal(dupVerdict.data.checks.db, false);

            // Audit #8: createApiServer /health returns 503 on ready=false and 401 on UNAUTHORIZED
            const unreadyServer = createApiServer({
                serviceName: 'test-svc',
                healthCheck: createCompositeReadinessCheck({ db: () => false }),
            });
            await new Promise((r) => unreadyServer.listen(0, '127.0.0.1', r));
            try {
                const { port } = unreadyServer.address();
                const resp = await fetch(`http://127.0.0.1:${port}/health`);
                assert.equal(resp.status, 503);
                const body = await resp.json();
                assert.equal(body.ok, false);
                assert.equal(body.error.details.ready, false);
            } finally {
                await new Promise((r) => unreadyServer.close(r));
            }

            const unauthServer = createApiServer({
                serviceName: 'test-svc',
                healthCheck: createCompositeReadinessCheck({ db: () => ({ status: 401, message: 'Expired token' }) }),
            });
            await new Promise((r) => unauthServer.listen(0, '127.0.0.1', r));
            try {
                const { port } = unauthServer.address();
                const resp = await fetch(`http://127.0.0.1:${port}/health`);
                assert.equal(resp.status, 401);
                const body = await resp.json();
                assert.equal(body.error.code, 'UNAUTHORIZED');
                assert.equal(body.error.details.status, 401);
            } finally {
                await new Promise((r) => unauthServer.close(r));
            }

            // Audit #19: defineReadinessMcpTool forwards ...rest, annotations, and inputSchema
            const customMcp = defineReadinessMcpTool({
                inputSchema: { type: 'object', properties: { verbose: { type: 'boolean' } } },
                annotations: { customTag: 'ops' },
                outputSchema: { type: 'object' },
            });
            assert.equal(customMcp.annotations.readOnlyHint, true);
            assert.equal(customMcp.annotations.customTag, 'ops');
            assert.ok('verbose' in customMcp.inputSchema.properties);
            assert.deepEqual(customMcp.outputSchema, { type: 'object' });
        });
    });

    describe('Pattern #4: ReAct Loop Discipline (Audit #13, #17)', () => {
        it('fixes isLastTurn off-by-one, eliminates soft-refusal deadlock on terminal tools, gates failed lookups, and protects UTF-16 surrogates', () => {
            const loop = createReactLoopDiscipline({
                maxToolCalls: 4,
                terminalToolNames: ['submit'],
                lookupToolNames: ['retrieve'],
                maxConsecutiveNudges: null, // Audit #17: null must default to 2, not coerce to 0
                maxObservationChars: 5,
            });
            const tools = [{ name: 'retrieve' }, { name: 'run_sql' }, { name: 'submit' }];

            // Failed lookup does NOT satisfy lookupPerformed (Audit #13)
            const c1 = loop.beforeToolCall('retrieve', { query: 'bad' });
            assert.equal(c1.allow, true);
            assert.equal(c1.isLastTurn, false);
            loop.recordToolObservation('retrieve', { query: 'bad' }, 'timeout error', { ok: false });
            assert.equal(
                loop.validateTerminalAnswer({ text: 'Revenue is $500.', hasExecutablePayload: false }).action,
                'REJECT_UNGROUNDED_PROSE'
            );

            // Successful lookup latches lookupPerformed; UTF-16 surrogate pair is not split; null obs -> ''
            const c2 = loop.beforeToolCall('retrieve', { query: 'revenue' });
            assert.equal(c2.allow, true);
            assert.equal(c2.isLastTurn, false);
            const emojiRec = loop.recordToolObservation('retrieve', { query: 'revenue' }, 'abcd😀ef');
            assert.equal(emojiRec.truncated, true);
            assert.ok(emojiRec.observation.startsWith('abcd\n'), 'Must not leave lone high surrogate');
            assert.equal(loop.recordToolObservation('noop', {}, null, { cacheable: false }).observation, '');
            assert.equal(
                loop.validateTerminalAnswer({ text: 'Revenue is extendedprice.', hasExecutablePayload: false }).allow,
                true
            );

            // Terminal tool `submit` soft-refused once can be resubmitted unchanged without SHORT_CIRCUIT_DUPLICATE deadlock!
            const s1 = loop.beforeToolCall('submit', { sql: 'SELECT 1' });
            assert.equal(s1.allow, true);
            assert.equal(s1.budgetRemaining, 1);
            assert.equal(s1.isLastTurn, false); // Penultimate call is NOT isLastTurn
            loop.recordToolObservation('submit', { sql: 'SELECT 1' }, 'SOFT_REFUSE_ONCE: 0 rows');

            // Remaining budget is 1 -> selectExposedTools funnels to submit only
            assert.deepEqual(loop.selectExposedTools(tools).map((t) => t.name), ['submit']);

            // Exact same `submit` resubmitted on final turn is ALLOWED (no deadlock!)
            const s2 = loop.beforeToolCall('submit', { sql: 'SELECT 1' });
            assert.equal(s2.allow, true);
            assert.equal(s2.budgetRemaining, 0);
            assert.equal(s2.isLastTurn, true);

            // Budget exhausted (0 remaining) -> selectExposedTools returns [] and calls fail without over-incrementing
            assert.deepEqual(loop.selectExposedTools(tools), []);
            const exhausted = loop.beforeToolCall('submit', { sql: 'SELECT 1' });
            assert.equal(exhausted.allow, false);
            assert.equal(exhausted.action, 'BUDGET_EXHAUSTED');
            assert.equal(exhausted.toolCallsUsed, 4);

            // maxConsecutiveNudges defaulted to 2 (not 0 from null)
            assert.equal(loop.recordNoToolTurn().allowNudge, true);
            assert.equal(loop.recordNoToolTurn().allowNudge, true);
            assert.equal(loop.recordNoToolTurn().allowNudge, false);
        });
    });

    describe('Phase 4 Re-Audit Regressions (Bugs #1-#9)', () => {
        it('blocks parenthesized JOINs, quoted case-sensitive CTE shadowing, alias-before-TABLESAMPLE, inheritance *, func AS (coldefs), LIMIT exprs, and FETCH WITH TIES', () => {
            const sqlBypasses = [
                'SELECT * FROM (secret_table CROSS JOIN allowed_table)',
                'SELECT * FROM ((secret_table INNER JOIN allowed_table ON true))',
                'WITH "Secret_Table" AS (SELECT 1) SELECT * FROM secret_table',
                'SELECT * FROM allowed_table AS a TABLESAMPLE SYSTEM (100), secret_table',
                'SELECT * FROM allowed_table *, secret_table',
                "SELECT * FROM json_to_record('{}') AS (a int), secret_table",
            ];
            for (const sql of sqlBypasses) {
                assert.throws(
                    () => assertSafeReadOnlySql(sql, { allowedTables: ['allowed_table'] }),
                    /Unretrieved or disallowed table/,
                    `Expected bypass rejection for: ${sql}`
                );
            }

            // Arithmetic LIMIT expression and FETCH WITH TIES are wrapped with maxRows cap
            const limitExpr = assertSafeReadOnlySql('SELECT * FROM allowed_table LIMIT 1 + 999999', {
                allowedTables: ['allowed_table'],
                maxRows: 10,
            });
            assert.equal(
                limitExpr,
                'SELECT * FROM (SELECT * FROM allowed_table LIMIT 1 + 999999) AS _ro_cap LIMIT 10'
            );

            const withTies = assertSafeReadOnlySql(
                'SELECT * FROM allowed_table ORDER BY 1 FETCH FIRST 1 ROWS WITH TIES',
                { allowedTables: ['allowed_table'], maxRows: 10 }
            );
            assert.equal(
                withTies,
                'SELECT * FROM (SELECT * FROM allowed_table ORDER BY 1 FETCH FIRST 1 ROWS WITH TIES) AS _ro_cap LIMIT 10'
            );

            // FETCH FIRST N ROWS ONLY <= maxRows is cleanly preserved unwrapped
            const fetchOnly = assertSafeReadOnlySql(
                'SELECT * FROM allowed_table ORDER BY 1 FETCH FIRST 5 ROWS ONLY',
                { allowedTables: ['allowed_table'], maxRows: 10 }
            );
            assert.equal(fetchOnly, 'SELECT * FROM allowed_table ORDER BY 1 FETCH FIRST 5 ROWS ONLY');
        });

        it('handles nested composite readiness envelopes, { ok: true, ready: false }, errorEnvelope 401, and non-numeric status + statusCode 401', async () => {
            const childUnready = createCompositeReadinessCheck({ db: () => false });
            const parent1 = createCompositeReadinessCheck([{ name: 'sub', check: () => childUnready() }]);
            const r1 = await parent1();
            assert.equal(r1.ok, true);
            assert.equal(r1.data.ready, false);
            assert.equal(r1.data.checks.sub, false);

            const parent2 = createCompositeReadinessCheck([{ name: 'svc', check: () => ({ ok: true, ready: false }) }]);
            const r2 = await parent2();
            assert.equal(r2.data.ready, false);
            assert.equal(r2.data.checks.svc, false);

            const child401 = createCompositeReadinessCheck({ db: () => ({ status: 401 }) });
            const parent3 = createCompositeReadinessCheck([{ name: 'sub', check: () => child401() }]);
            const r3 = await parent3();
            assert.equal(r3.ok, false);
            assert.equal(r3.error.code, 'UNAUTHORIZED');

            const parent4 = createCompositeReadinessCheck([
                { name: 'api', check: () => ({ status: 'error', statusCode: 401 }) },
            ]);
            const r4 = await parent4();
            assert.equal(r4.ok, false);
            assert.equal(r4.error.code, 'UNAUTHORIZED');
        });

        it('prevents Date/Set/Map hash collisions, accepts evaluate().fingerprint in hasReviewed, preserves shared DAG objects, and isolates self-join aliases', () => {
            // Date instances with different timestamps do not collide
            const loop = createReactLoopDiscipline({ maxToolCalls: 5 });
            assert.equal(loop.beforeToolCall('query_events', { since: new Date('2026-01-01T00:00:00Z') }).allow, true);
            loop.recordToolObservation('query_events', { since: new Date('2026-01-01T00:00:00Z') }, 'jan-data');
            const dec = loop.beforeToolCall('query_events', { since: new Date('2026-12-31T00:00:00Z') });
            assert.equal(dec.allow, true);
            assert.equal(dec.duplicate, false);

            // Shared non-circular DAG objects are NOT marked [Circular]
            const shared = { col: 'id' };
            const obs = loop.recordToolObservation('inspect', { id: 1 }, { left: shared, right: shared }).observation;
            assert.equal(obs, '{"left":{"col":"id"},"right":{"col":"id"}}');

            // hasReviewed(result.fingerprint) returns true
            const gate = createOneShotSoftRefusalGate();
            const r = gate.evaluate({ payload: 'SELECT * FROM orders WHERE id = 0', findings: ['0 rows'] });
            assert.equal(gate.hasReviewed(r.fingerprint), true);

            // Self-join alias e2 is NOT falsely suppressed by GROUP BY employees.id or narrowedTables: ['employees']
            const keyProfiles = {
                employees: {
                    pk: ['id'],
                    columns: {
                        id: { isUnique: true, distinctRatio: 1.0 },
                        dept_id: { isUnique: false, distinctRatio: 0.1 },
                    },
                },
            };
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', column: 'salary', table: 'employees', alias: 'e1' }],
                    joinedTables: [{ table: 'employees', alias: 'e2', joinColumns: ['dept_id'] }],
                    keyProfiles,
                    groupByColumns: ['employees.id'],
                }).hasFanoutRisk,
                true
            );
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', column: 'salary', table: 'employees', alias: 'e1' }],
                    joinedTables: [{ table: 'employees', alias: 'e2', joinColumns: ['dept_id'] }],
                    keyProfiles,
                    narrowedTables: ['employees'],
                }).hasFanoutRisk,
                true
            );
            // Narrowing/grouping specifically on alias e2 DOES suppress it
            assert.equal(
                detectJoinFanoutRisk({
                    aggregates: [{ fn: 'SUM', column: 'salary', table: 'employees', alias: 'e1' }],
                    joinedTables: [{ table: 'employees', alias: 'e2', joinColumns: ['dept_id'] }],
                    keyProfiles,
                    groupByColumns: ['e2.id'],
                }).hasFanoutRisk,
                false
            );
        });
    });
});
