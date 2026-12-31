import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import cron from 'node-cron';

import { PolygresClient } from './polygres.js';
import { EvidenceGroundingEngine } from './evqa-grounding.js';
import { DbosClient } from './dbos.js';
import { initDb, exec as dbExec, run as dbRun, closeDb } from './db.js';
import { openSqliteDb } from './sqlite.js';
import { createApiServer } from './http.js';
import {
    edgeJsonResponse,
    edgeSseResponse,
    createEdgeKvJsonStore,
    createEdgeRouter,
} from './edge.js';
import {
    createIdempotencyStore,
    createIdempotencyMiddleware,
} from './idempotency.js';
import { createAuth } from './auth.js';
import { defineCli } from './cli.js';
import { createScheduler } from './scheduler.js';
import { envBool, validateRequired } from './config.js';

test('polygres.js: hostname matching, strict default TLS, POLYGRES_URL precedence, and options.ssl override', async () => {
    const origPg = pg.Pool;
    const capturedConfigs = [];
    pg.Pool = class FakePool {
        constructor(cfg) {
            capturedConfigs.push(cfg);
        }
        async end() {}
    };

    const prevPolygres = process.env.POLYGRES_URL;
    const prevPolygress = process.env.POLYGRESS_URL;
    const prevDbUrl = process.env.DATABASE_URL;
    try {
        // Spoofed hostname containing polygres.com in query or subdomain prefix must NOT match
        new PolygresClient({ connectionString: 'postgresql://user:pass@evil.example/db?ref=polygres.com' });
        assert.equal(capturedConfigs.at(-1).ssl, false);

        new PolygresClient({ connectionString: 'postgresql://user:pass@polygres.com.evil.example/db' });
        assert.equal(capturedConfigs.at(-1).ssl, false);

        // Real polygres.com and *.polygres.com default to rejectUnauthorized: true
        new PolygresClient({ connectionString: 'postgresql://user:pass@polygres.com/db' });
        assert.deepEqual(capturedConfigs.at(-1).ssl, { rejectUnauthorized: true });

        new PolygresClient({ connectionString: 'postgresql://user:pass@proj.db.polygres.com/db' });
        assert.deepEqual(capturedConfigs.at(-1).ssl, { rejectUnauthorized: true });

        // Caller explicit options.ssl overrides default
        new PolygresClient({
            connectionString: 'postgresql://user:pass@proj.db.polygres.com/db',
            ssl: { rejectUnauthorized: false },
        });
        assert.deepEqual(capturedConfigs.at(-1).ssl, { rejectUnauthorized: false });

        // POLYGRES_URL takes precedence over legacy POLYGRESS_URL and DATABASE_URL
        process.env.POLYGRES_URL = 'postgresql://u:p@primary.db.polygres.com/db1';
        process.env.POLYGRESS_URL = 'postgresql://u:p@legacy.db.polygres.com/db2';
        process.env.DATABASE_URL = 'postgresql://u:p@fallback.example/db3';
        const fromEnv = new PolygresClient();
        assert.equal(fromEnv.connectionString, 'postgresql://u:p@primary.db.polygres.com/db1');
        assert.deepEqual(capturedConfigs.at(-1).ssl, { rejectUnauthorized: true });
    } finally {
        pg.Pool = origPg;
        if (prevPolygres === undefined) delete process.env.POLYGRES_URL;
        else process.env.POLYGRES_URL = prevPolygres;
        if (prevPolygress === undefined) delete process.env.POLYGRESS_URL;
        else process.env.POLYGRESS_URL = prevPolygress;
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
    }
});

test('polygres.js: initializeSchema isolates pgvector failure with SAVEPOINT and sync/load preserve subsecond IDs, confidence=0, bbox, and safe rollback', async () => {
    const client = new PolygresClient({ connectionString: 'postgresql://u:p@localhost:5432/db' });
    const queries = [];
    const releasedWith = [];
    let rollbackFails = false;
    let commitFails = false;

    const fakePgClient = {
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.includes('CREATE EXTENSION IF NOT EXISTS vector')) {
                throw new Error('extension "vector" is not available');
            }
            if (commitFails && sql === 'COMMIT') {
                throw new Error('primary commit failure');
            }
            if (rollbackFails && sql === 'ROLLBACK') {
                throw new Error('secondary rollback failure');
            }
            return { rows: [], rowCount: 1 };
        },
        release(err) {
            releasedWith.push(err);
        },
    };

    client.pool = {
        async connect() {
            return fakePgClient;
        },
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.startsWith('SELECT * FROM roughin_video_evidence')) {
                return {
                    rows: [
                        {
                            id: 'evidence-clip.mp4-1.1-2.1',
                            source_clip: 'clip.mp4',
                            start_sec: '1.10',
                            end_sec: '2.10',
                            description: 'pipe joint A',
                            keyframe_path: '/kf/a.jpg',
                            entities: ['pex'],
                            bbox: [10, 20, 30, 40],
                            confidence: '0.000',
                        },
                        {
                            id: 'evidence-clip.mp4-1.3-2.3',
                            source_clip: 'clip.mp4',
                            start_sec: '1.30',
                            end_sec: '2.30',
                            description: 'pipe joint B',
                            keyframe_path: '/kf/b.jpg',
                            entities: ['copper'],
                            bbox: [50, 60, 70, 80],
                            confidence: '0.750',
                        },
                    ],
                };
            }
            return { rows: [] };
        },
        async end() {},
    };

    // 1. SAVEPOINT isolates pgvector failure, scopes PK to (project_id, id), and migrates start_sec/end_sec to NUMERIC(12,3)
    await client.initializeSchema();
    const sqls = queries.map((q) => q.sql);
    assert.ok(sqls.includes('SAVEPOINT sp_pgvector'));
    assert.ok(sqls.includes('ROLLBACK TO SAVEPOINT sp_pgvector'));
    assert.ok(sqls.includes('RELEASE SAVEPOINT sp_pgvector'));
    assert.ok(sqls.includes('COMMIT'));
    assert.ok(sqls.some((s) => s.includes('bbox JSONB')));
    assert.ok(sqls.some((s) => s.includes('PRIMARY KEY (project_id, id)')));
    assert.ok(sqls.some((s) => s.includes('start_sec NUMERIC(12,3)')));
    assert.ok(sqls.some((s) => s.includes('end_sec NUMERIC(12,3)')));
    assert.ok(sqls.some((s) => s.includes('ALTER TABLE roughin_video_evidence ALTER COLUMN start_sec TYPE NUMERIC(12,3)')));
    assert.ok(sqls.some((s) => s.includes('ALTER TABLE roughin_video_evidence ALTER COLUMN end_sec TYPE NUMERIC(12,3)')));
    assert.equal(releasedWith[0], undefined);

    // 2. syncEvidenceIndex preserves subsecond IDs, confidence=0, bbox, ON CONFLICT (project_id, id), and legacy ID cleanup
    queries.length = 0;
    const evqa = new EvidenceGroundingEngine('proj-1');
    evqa.indexEvidence({
        sourceClip: 'clip.mp4',
        startSec: 1.1,
        endSec: 2.1,
        description: 'pipe joint A',
        bbox: [10, 20, 30, 40],
        confidence: 0,
    });
    evqa.indexEvidence({
        sourceClip: 'clip.mp4',
        startSec: 1.3,
        endSec: 2.3,
        description: 'pipe joint B',
        bbox: [50, 60, 70, 80],
        confidence: 0.75,
    });
    await client.syncEvidenceIndex(evqa);
    const inserts = queries.filter((q) => q.sql.includes('INSERT INTO roughin_video_evidence'));
    assert.equal(inserts.length, 2);
    assert.notEqual(inserts[0].params[0], inserts[1].params[0]);
    assert.match(inserts[0].params[0], /1\.1.*2\.1/);
    assert.match(inserts[1].params[0], /1\.3.*2\.3/);
    assert.equal(inserts[0].params[8], JSON.stringify([10, 20, 30, 40]));
    assert.equal(inserts[0].params[9], 0);
    assert.match(inserts[0].sql, /ON CONFLICT \(project_id, id\)/);
    assert.match(inserts[0].sql, /updated_at = NOW\(\)/);
    const deletes = queries.filter((q) => q.sql.includes('DELETE FROM roughin_video_evidence'));
    assert.equal(deletes.length, 2);
    assert.deepEqual(deletes[0].params, ['proj-1', 'evidence-clip.mp4-1-2', 'clip.mp4', 1.1, 2.1]);
    assert.match(deletes[0].sql, /start_sec = ROUND\(\$4::numeric, 3\)/);
    assert.match(deletes[0].sql, /end_sec = ROUND\(\$5::numeric, 3\)/);
    assert.match(deletes[0].sql, /start_sec <> TRUNC\(start_sec\) OR end_sec <> TRUNC\(end_sec\)/);
    assert.doesNotMatch(deletes[0].sql, /<= 0\.5\b/);
    assert.doesNotMatch(deletes[0].sql, /<= 0\.005\b/);

    // 2b. Two projects indexing identical clip.mp4 interval 1.101-2.1 stay scoped by project_id, and integer-second IDs skip legacy delete
    queries.length = 0;
    const evqaA = new EvidenceGroundingEngine('proj-A');
    evqaA.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.101, endSec: 2.1, description: 'A' });
    evqaA.indexEvidence({ sourceClip: 'clip.mp4', startSec: 3, endSec: 4, description: 'A-int' });
    const evqaB = new EvidenceGroundingEngine('proj-B');
    evqaB.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.101, endSec: 2.1, description: 'B' });
    await client.syncEvidenceIndex(evqaA);
    await client.syncEvidenceIndex(evqaB);
    const multiInserts = queries.filter((q) => q.sql.includes('INSERT INTO roughin_video_evidence'));
    assert.equal(multiInserts.length, 3);
    assert.equal(multiInserts[0].params[0], 'evidence-clip.mp4-1.101-2.1');
    assert.equal(multiInserts[0].params[1], 'proj-A');
    assert.equal(multiInserts[1].params[0], 'evidence-clip.mp4-3-4');
    assert.equal(multiInserts[2].params[0], 'evidence-clip.mp4-1.101-2.1');
    assert.equal(multiInserts[2].params[1], 'proj-B');
    const multiDeletes = queries.filter((q) => q.sql.includes('DELETE FROM roughin_video_evidence'));
    assert.equal(multiDeletes.length, 2); // skipped for integer-second 3-4 where legacyId === evidenceId
    assert.equal(multiDeletes[0].params[0], 'proj-A');
    assert.equal(multiDeletes[1].params[0], 'proj-B');

    // 2c. R03: Custom IDs never trigger legacy DELETE, and tight 0.005s tolerance protects exact-integer rows [1,2]
    queries.length = 0;
    const evqaCustom = new EvidenceGroundingEngine('proj-custom');
    evqaCustom.indexEvidence({
        id: 'custom-seg-1',
        sourceClip: 'clip.mp4',
        startSec: 1.1,
        endSec: 2.1,
        description: 'custom id subsecond',
    });
    await client.syncEvidenceIndex(evqaCustom);
    const customDeletes = queries.filter((q) => q.sql.includes('DELETE FROM roughin_video_evidence'));
    assert.equal(customDeletes.length, 0);

    // R04: Exact ROUND($n::numeric, 3) predicate protects exact-integer rows [1,2] even against [1.001,2.001], [1.0006,2.0006], [1.004,2.004], [0.999,1.999]
    const round3 = (n) => Number(Number(n).toFixed(3));
    const simulatedRows = [
        { project_id: 'proj-sim', id: 'evidence-clip.mp4-1-2', source_clip: 'clip.mp4', start_sec: 1, end_sec: 2 },
    ];
    const simPool = {
        async connect() {
            return {
                async query(sql, params) {
                    if (sql.includes('DELETE FROM roughin_video_evidence')) {
                        const usesExactRound3 =
                            /start_sec = ROUND\(\$4::numeric, 3\)/.test(sql) &&
                            /end_sec = ROUND\(\$5::numeric, 3\)/.test(sql);
                        const [pid, lid, clip, s, e] = params;
                        for (let i = simulatedRows.length - 1; i >= 0; i--) {
                            const row = simulatedRows[i];
                            if (
                                usesExactRound3 &&
                                row.project_id === pid &&
                                row.id === lid &&
                                row.source_clip === clip &&
                                round3(row.start_sec) === round3(s) &&
                                round3(row.end_sec) === round3(e)
                            ) {
                                simulatedRows.splice(i, 1);
                            }
                        }
                    } else if (sql.includes('INSERT INTO roughin_video_evidence')) {
                        simulatedRows.push({
                            project_id: params[1],
                            id: params[0],
                            source_clip: params[2],
                            start_sec: round3(params[3]),
                            end_sec: round3(params[4]),
                        });
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
    const simClient = new PolygresClient({ connectionString: 'postgresql://u:p@localhost:5432/db' });
    simClient.pool = simPool;
    const evqaNeighbor = new EvidenceGroundingEngine('proj-sim');
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.001, endSec: 2.001, description: 'ms neighbor 1' });
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.0006, endSec: 2.0006, description: 'ms rounds to 1.001' });
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.004, endSec: 2.004, description: 'ms neighbor 4' });
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 0.999, endSec: 1.999, description: 'ms neighbor neg' });
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.1, endSec: 2.1, description: 'neighbor' });
    evqaNeighbor.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.2, endSec: 2.3, description: 'neighbor 2' });
    await simClient.syncEvidenceIndex(evqaNeighbor);
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-1-2' && r.start_sec === 1 && r.end_sec === 2));
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-1.001-2.001'));
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-1.004-2.004'));
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-0.999-1.999'));
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-1.1-2.1'));
    assert.ok(simulatedRows.some((r) => r.id === 'evidence-clip.mp4-1.2-2.3'));

    // Also verify a genuinely legacy-keyed subsecond row IS still deleted on exact 3-decimal match
    const legacySubRows = [
        { project_id: 'proj-leg', id: 'evidence-clip.mp4-1-2', source_clip: 'clip.mp4', start_sec: 1.001, end_sec: 2.001 },
        { project_id: 'proj-leg', id: 'evidence-clip.mp4-1-2', source_clip: 'clip.mp4', start_sec: 1.0, end_sec: 2.0 },
    ];
    const legClient = new PolygresClient({ connectionString: 'postgresql://u:p@localhost:5432/db' });
    legClient.pool = {
        async connect() {
            return {
                async query(sql, params) {
                    if (sql.includes('DELETE FROM roughin_video_evidence')) {
                        const [pid, lid, clip, s, e] = params;
                        for (let i = legacySubRows.length - 1; i >= 0; i--) {
                            const row = legacySubRows[i];
                            if (
                                row.project_id === pid &&
                                row.id === lid &&
                                row.source_clip === clip &&
                                round3(row.start_sec) === round3(s) &&
                                round3(row.end_sec) === round3(e)
                            ) {
                                legacySubRows.splice(i, 1);
                            }
                        }
                    } else if (sql.includes('INSERT INTO roughin_video_evidence')) {
                        legacySubRows.push({
                            project_id: params[1],
                            id: params[0],
                            source_clip: params[2],
                            start_sec: round3(params[3]),
                            end_sec: round3(params[4]),
                        });
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
    const evqaLeg = new EvidenceGroundingEngine('proj-leg');
    evqaLeg.indexEvidence({ sourceClip: 'clip.mp4', startSec: 1.001, endSec: 2.001, description: 'migrate legacy' });
    await legClient.syncEvidenceIndex(evqaLeg);
    assert.ok(legacySubRows.some((r) => r.id === 'evidence-clip.mp4-1-2' && r.start_sec === 1 && r.end_sec === 2));
    assert.ok(!legacySubRows.some((r) => r.id === 'evidence-clip.mp4-1-2' && r.start_sec === 1.001));
    assert.ok(legacySubRows.some((r) => r.id === 'evidence-clip.mp4-1.001-2.001'));

    // R05 (Astra P0-01): PG decimal half-away-from-zero ROUND(2.9995::numeric, 3) === 3 must NOT delete exact-integer [3,4]
    const pgRound3 = (val) => {
        const str = String(val);
        const match = str.match(/^(-?)(\d+)(?:\.(\d+))?$/);
        if (!match) return Number(Number(val).toFixed(3));
        const sign = match[1] === '-' ? -1n : 1n;
        const intPart = match[2];
        const fracPart = match[3] || '';
        const padded = fracPart.padEnd(4, '0');
        let scaled = BigInt(intPart + padded.slice(0, 3));
        if (Number(padded[3]) >= 5) {
            scaled += 1n;
        }
        return Number(sign * scaled) / 1000;
    };
    const r05Rows = [];
    const r05Client = new PolygresClient({ connectionString: 'postgresql://u:p@localhost:5432/db' });
    r05Client.pool = {
        async connect() {
            return {
                async query(sql, params) {
                    if (sql.includes('DELETE FROM roughin_video_evidence')) {
                        const guardsIntegers =
                            /start_sec <> TRUNC\(start_sec\) OR end_sec <> TRUNC\(end_sec\)/.test(sql);
                        const [pid, lid, clip, s, e] = params;
                        for (let i = r05Rows.length - 1; i >= 0; i--) {
                            const row = r05Rows[i];
                            const hasFraction =
                                row.start_sec !== Math.trunc(row.start_sec) ||
                                row.end_sec !== Math.trunc(row.end_sec);
                            if (
                                row.project_id === pid &&
                                row.id === lid &&
                                row.source_clip === clip &&
                                pgRound3(row.start_sec) === pgRound3(s) &&
                                pgRound3(row.end_sec) === pgRound3(e) &&
                                (!guardsIntegers || hasFraction)
                            ) {
                                r05Rows.splice(i, 1);
                            }
                        }
                    } else if (sql.includes('INSERT INTO roughin_video_evidence')) {
                        const row = {
                            project_id: params[1],
                            id: params[0],
                            source_clip: params[2],
                            start_sec: pgRound3(params[3]),
                            end_sec: pgRound3(params[4]),
                        };
                        const existingIdx = r05Rows.findIndex(
                            (r) => r.project_id === row.project_id && r.id === row.id
                        );
                        if (existingIdx !== -1) r05Rows[existingIdx] = row;
                        else r05Rows.push(row);
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
    // Verify JS toFixed(3) vs PG decimal half-up divergence directly
    assert.equal(pgRound3(2.9995), 3);
    assert.equal(pgRound3(3.9995), 4);
    assert.equal((2.9995).toFixed(3), '2.999');
    assert.equal((3.9995).toFixed(3), '3.999');

    // Pre-seed genuine legacy subsecond row on a separate project so it is NOT overwritten by the [3,4] upsert first
    r05Rows.push({
        project_id: 'proj-r05-leg',
        id: 'evidence-clip.mp4-3-4',
        source_clip: 'clip.mp4',
        start_sec: 3.123,
        end_sec: 4.123,
    });
    const evqaR05 = new EvidenceGroundingEngine('proj-r05');
    evqaR05.indexEvidence({ sourceClip: 'clip.mp4', startSec: 3, endSec: 4, description: 'exact int' });
    evqaR05.indexEvidence({ sourceClip: 'clip.mp4', startSec: 2.9995, endSec: 3.9995, description: 'half-up boundary' });
    await r05Client.syncEvidenceIndex(evqaR05);
    assert.ok(r05Rows.some((r) => r.project_id === 'proj-r05' && r.id === 'evidence-clip.mp4-3-4' && r.start_sec === 3 && r.end_sec === 4));
    assert.ok(r05Rows.some((r) => r.project_id === 'proj-r05' && r.id === 'evidence-clip.mp4-2.999-3.999'));

    const evqaR05Leg = new EvidenceGroundingEngine('proj-r05-leg');
    evqaR05Leg.indexEvidence({ sourceClip: 'clip.mp4', startSec: 3.123, endSec: 4.123, description: 'migrate subsecond legacy' });
    await r05Client.syncEvidenceIndex(evqaR05Leg);
    assert.ok(!r05Rows.some((r) => r.project_id === 'proj-r05-leg' && r.id === 'evidence-clip.mp4-3-4' && r.start_sec === 3.123));
    assert.ok(r05Rows.some((r) => r.project_id === 'proj-r05-leg' && r.id === 'evidence-clip.mp4-3.123-4.123'));

    // 3. loadEvidenceEngine restores bbox, confidence=0, and forwards row.id to indexEvidence()
    const origIndexEvidence = EvidenceGroundingEngine.prototype.indexEvidence;
    const forwardedIds = [];
    EvidenceGroundingEngine.prototype.indexEvidence = function spyIndexEvidence(segment) {
        forwardedIds.push(segment.id);
        return origIndexEvidence.call(this, segment);
    };
    let loaded;
    try {
        loaded = await client.loadEvidenceEngine('proj-1');
    } finally {
        EvidenceGroundingEngine.prototype.indexEvidence = origIndexEvidence;
    }
    assert.deepEqual(forwardedIds, ['evidence-clip.mp4-1.1-2.1', 'evidence-clip.mp4-1.3-2.3']);
    assert.equal(loaded.evidenceIndex.length, 2);
    assert.deepEqual(loaded.evidenceIndex[0].bbox, [10, 20, 30, 40]);
    assert.equal(loaded.evidenceIndex[0].confidence, 0);
    assert.deepEqual(loaded.evidenceIndex[1].bbox, [50, 60, 70, 80]);
    assert.equal(loaded.evidenceIndex[1].confidence, 0.75);

    // 4. Failing ROLLBACK does not mask primary error and passes rollback error to release()
    releasedWith.length = 0;
    commitFails = true;
    rollbackFails = true;
    await assert.rejects(() => client.syncEvidenceIndex(evqa), /primary commit failure/);
    assert.ok(releasedWith[0] instanceof Error);
    assert.match(releasedWith[0].message, /secondary rollback failure/);
});

test('dbos.js: healQueue skips missing/non-finite timestamps, predicates updates, and counts only rowCount > 0', async () => {
    const now = Date.now();
    const updates = [];
    const fakePool = {
        async query(sql, params) {
            if (sql.startsWith('SELECT job_id')) {
                return {
                    rows: [
                        { job_id: 'null-ts', status: 'running', started_at_ms: null },
                        { job_id: 'undef-ts', status: 'running', started_at_ms: undefined },
                        { job_id: 'nan-ts', status: 'running', started_at_ms: 'not-a-number' },
                        { job_id: 'blank-ts', status: 'running', started_at_ms: '   ' },
                        { job_id: 'stale-won-race', status: 'running', started_at_ms: now - 600_000 },
                        { job_id: 'stale-lost-race', status: 'processing_heavy_inference', started_at_ms: now - 600_000 },
                    ],
                };
            }
            updates.push({ sql, params });
            return { rowCount: params[0] === 'stale-won-race' ? 1 : 0 };
        },
        async end() {},
    };

    const client = new DbosClient(fakePool);
    const result = await client.healQueue({ appTimeoutMs: 300_000 });
    assert.equal(result.triaged, 6);
    assert.equal(result.failed, 1);
    assert.equal(updates.length, 2);
    assert.match(updates[0].sql, /status IN \('running', 'processing_heavy_inference'\)/);
    assert.match(updates[0].sql, /status = \$3/);
    assert.match(updates[0].sql, /started_at_ms = \$4/);
    assert.equal(updates[0].params[2], 'running');
});

test('dbos.js: healSystemWorkflows enforces PENDING and staleness predicate with 1-arg and 2-arg calls', async () => {
    const origPool = pg.Pool;
    const queries = [];
    const now = Date.now();
    pg.Pool = class FakeSysPool {
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.startsWith('SELECT workflow_uuid')) {
                return {
                    rows: [
                        { workflow_uuid: 'wf-stale', status: 'PENDING', created_at: now - 600_000, updated_at: now - 600_000 },
                        { workflow_uuid: 'wf-fresh', status: 'PENDING', created_at: now - 10_000, updated_at: now - 10_000 },
                    ],
                };
            }
            return { rowCount: 1 };
        }
        async end() {}
    };

    try {
        const client = new DbosClient({ async query() {}, async end() {} });
        const healedDefault = await client.healSystemWorkflows('postgres://localhost/dbos_sys');
        assert.equal(healedDefault, 1);
        assert.match(queries[0].sql, /status = 'PENDING'/);
        assert.match(queries[0].sql, /COALESCE\(updated_at, created_at\) <= \$1/);
        assert.match(queries[1].sql, /status = 'PENDING'/);
        assert.match(queries[1].sql, /COALESCE\(updated_at, created_at\) <= \$2/);
        assert.equal(queries[1].params[0], 'wf-stale');

        queries.length = 0;
        const healedCustom = await client.healSystemWorkflows('postgres://localhost/dbos_sys', { staleAfterMs: 5_000 });
        assert.equal(healedCustom, 2);
    } finally {
        pg.Pool = origPool;
    }
});

test('db.js & sqlite.js: preserve numeric lastInsertRowid and expose non-enumerable lossless lastInsertRowidBigInt', () => {
    const bigId = 9007199254740993n; // > Number.MAX_SAFE_INTEGER

    closeDb();
    try {
        initDb(':memory:', { wal: false });
        dbExec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
        const res1 = dbRun('INSERT INTO items (id, label) VALUES (?, ?)', [1, 'small']);
        assert.equal(res1.lastInsertRowid, 1);
        assert.equal(res1.lastInsertRowidBigInt, 1n);
        assert.equal(res1.changes, 1);
        assert.equal(Object.getOwnPropertyDescriptor(res1, 'lastInsertRowidBigInt').enumerable, false);
        assert.deepEqual(Object.keys(res1).sort(), ['changes', 'lastInsertRowid']);
        assert.deepEqual(JSON.parse(JSON.stringify(res1)), { lastInsertRowid: 1, changes: 1 });

        const res2 = dbRun('INSERT INTO items (id, label) VALUES (?, ?)', [bigId, 'big']);
        assert.equal(typeof res2.lastInsertRowid, 'number');
        assert.equal(res2.lastInsertRowidBigInt, bigId);
        assert.equal(res2.changes, 1);
        assert.doesNotThrow(() => JSON.stringify(res2));
    } finally {
        closeDb();
    }

    const store = openSqliteDb(':memory:', { wal: false });
    try {
        store.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
        const r1 = store.run('INSERT INTO items (id, label) VALUES (?, ?)', [1, 'small']);
        assert.equal(r1.lastInsertRowid, 1);
        assert.equal(r1.lastInsertRowidBigInt, 1n);
        assert.equal(r1.changes, 1);
        assert.equal(Object.getOwnPropertyDescriptor(r1, 'lastInsertRowidBigInt').enumerable, false);
        assert.deepEqual(Object.keys(r1).sort(), ['changes', 'lastInsertRowid']);
        assert.deepEqual(JSON.parse(JSON.stringify(r1)), { changes: 1, lastInsertRowid: 1 });

        const r2 = store.run('INSERT INTO items (id, label) VALUES (?, ?)', [bigId, 'big']);
        assert.equal(typeof r2.lastInsertRowid, 'number');
        assert.equal(r2.lastInsertRowidBigInt, bigId);
        assert.equal(r2.changes, 1);
        assert.doesNotThrow(() => JSON.stringify(r2));
    } finally {
        store.close();
    }
});

test('http.js: upstream ECONNRESET routes to error handler and primitive return values serialize', async () => {
    const server = createApiServer({
        serviceName: 'lens1-http',
        routes: {
            'GET /upstream-reset': () => {
                const err = new Error('upstream connection reset');
                err.code = 'ECONNRESET';
                throw err;
            },
            'POST /upstream-reset-post': () => {
                const err = new Error('upstream post reset');
                err.code = 'ECONNRESET';
                throw err;
            },
            'GET /prim-str': () => 'hello',
            'GET /prim-num': () => 0,
            'GET /prim-bool': () => false,
            'GET /manual': ({ res }) => {
                res.statusCode = 201;
                res.end('manual');
                return 'ignored-after-end';
            },
        },
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const getReset = await fetch(`http://127.0.0.1:${port}/upstream-reset`);
        assert.equal(getReset.status, 500);
        const getResetBody = await getReset.json();
        assert.equal(getResetBody.ok, false);

        const postReset = await fetch(`http://127.0.0.1:${port}/upstream-reset-post`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hello: 'world' }),
        });
        assert.equal(postReset.status, 500);
        const postResetBody = await postReset.json();
        assert.equal(postResetBody.ok, false);

        const sResp = await fetch(`http://127.0.0.1:${port}/prim-str`);
        assert.equal(sResp.status, 200);
        assert.equal((await sResp.json()).data, 'hello');

        const nResp = await fetch(`http://127.0.0.1:${port}/prim-num`);
        assert.equal(nResp.status, 200);
        assert.equal((await nResp.json()).data, 0);

        const bResp = await fetch(`http://127.0.0.1:${port}/prim-bool`);
        assert.equal(bResp.status, 200);
        assert.equal((await bResp.json()).data, false);

        const mResp = await fetch(`http://127.0.0.1:${port}/manual`);
        assert.equal(mResp.status, 201);
        assert.equal(await mResp.text(), 'manual');
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
});

test('edge.js: exact HEAD beats GET fallback, null-body statuses, health parity, SSE abort, and external KV list()', async () => {
    // 1. exact HEAD beats GET fallback declared earlier
    const router = createEdgeRouter({
        serviceName: 'edge-lens1',
        routes: {
            'GET /resource': () => new Response('from-get', { status: 200, headers: { 'X-Handler': 'GET' } }),
            'HEAD /resource': () => new Response(null, { status: 200, headers: { 'X-Handler': 'HEAD' } }),
        },
    });
    const headRes = await router.fetch(new Request('https://edge.local/resource', { method: 'HEAD' }));
    assert.equal(headRes.headers.get('X-Handler'), 'HEAD');
    const getRes = await router.fetch(new Request('https://edge.local/resource', { method: 'GET' }));
    assert.equal(getRes.headers.get('X-Handler'), 'GET');

    // 1b. ALL route preserves first-match dispatch for GET and HEAD; HEAD-only deferral does not reorder ALL
    const allFirstRouter = createEdgeRouter({
        serviceName: 'edge-all-first',
        routes: {
            '/items/current': () => new Response('from-all', { status: 200, headers: { 'X-Handler': 'ALL' } }),
            'GET /items/:id': ({ params }) => new Response(`item:${params.id}`, { status: 200, headers: { 'X-Handler': 'GET-PARAM' } }),
        },
    });
    const allGet = await allFirstRouter.fetch(new Request('https://edge.local/items/current', { method: 'GET' }));
    assert.equal(allGet.headers.get('X-Handler'), 'ALL');
    const allHead = await allFirstRouter.fetch(new Request('https://edge.local/items/current', { method: 'HEAD' }));
    assert.equal(allHead.headers.get('X-Handler'), 'ALL');

    const getParamFirstRouter = createEdgeRouter({
        serviceName: 'edge-get-first',
        routes: {
            'GET /items/:id': ({ params }) => new Response(`item:${params.id}`, { status: 200, headers: { 'X-Handler': 'GET-PARAM' } }),
            '/items/current': () => new Response('from-all', { status: 200, headers: { 'X-Handler': 'ALL' } }),
        },
    });
    const paramGet = await getParamFirstRouter.fetch(new Request('https://edge.local/items/current', { method: 'GET' }));
    assert.equal(paramGet.headers.get('X-Handler'), 'GET-PARAM');
    const paramHead = await getParamFirstRouter.fetch(new Request('https://edge.local/items/current', { method: 'HEAD' }));
    assert.equal(paramHead.headers.get('X-Handler'), 'ALL');

    // 2. edgeJsonResponse uses null body for 204, 205, 304
    for (const status of [204, 205, 304]) {
        const res = edgeJsonResponse({ ignored: true }, { status });
        assert.equal(res.status, status);
        assert.equal(res.body, null);
    }

    // 3. evaluateEdgeHealth mirrors http.js
    const unauthRouter = createEdgeRouter({
        serviceName: 'edge-h',
        healthCheck: async () => ({ status: 401, code: 'UNAUTHORIZED', message: 'Bad key' }),
    });
    const r401 = await unauthRouter.fetch(new Request('https://edge.local/health'));
    assert.equal(r401.status, 401);
    assert.equal((await r401.json()).error.code, 'UNAUTHORIZED');

    // Thrown errors with details.status or error.details.status === 401 return 401 UNAUTHORIZED
    const thrownDetails401Router = createEdgeRouter({
        serviceName: 'edge-h',
        healthCheck: async () => {
            throw Object.assign(new Error('probe'), { details: { status: 401 } });
        },
    });
    const td401 = await thrownDetails401Router.fetch(new Request('https://edge.local/health'));
    assert.equal(td401.status, 401);
    assert.equal((await td401.json()).error.code, 'UNAUTHORIZED');

    const thrownNested401Router = createEdgeRouter({
        serviceName: 'edge-h',
        healthCheck: async () => {
            throw Object.assign(new Error('nested probe'), { error: { details: { status: 401 } } });
        },
    });
    const tn401 = await thrownNested401Router.fetch(new Request('https://edge.local/health'));
    assert.equal(tn401.status, 401);
    assert.equal((await tn401.json()).error.code, 'UNAUTHORIZED');

    const unreadyRouter = createEdgeRouter({
        serviceName: 'edge-h',
        healthCheck: async () => ({ ok: true, data: { ready: false, db: 'down' } }),
    });
    const r503 = await unreadyRouter.fetch(new Request('https://edge.local/health'));
    assert.equal(r503.status, 503);
    assert.equal((await r503.json()).error.code, 'UNHEALTHY');

    const okRouter = createEdgeRouter({
        serviceName: 'edge-h',
        healthCheck: async () => ({ ok: true, tool: 'probe', summary: 'good', data: { db: 'up' } }),
    });
    const r200 = await okRouter.fetch(new Request('https://edge.local/health'));
    assert.equal(r200.status, 200);
    const body200 = await r200.json();
    assert.equal(body200.data.db, 'up');
    assert.equal(body200.data.ok, undefined);

    // 4. SSE closes stream on request abort and rejects subsequent writes
    const ac = new AbortController();
    let writeAfterAbort = null;
    let sendAfterAbort = null;
    const req = new Request('https://edge.local/stream', { signal: ac.signal });
    const sseResp = edgeSseResponse(
        async (sse) => {
            assert.equal(sse.sendToken('before'), true);
            ac.abort(new Error('client gone'));
            writeAfterAbort = sse.sendToken('after');
            sendAfterAbort = sse.send('note', { msg: 'after' });
        },
        { request: req }
    );
    const reader = sseResp.body.getReader();
    while (true) {
        const { done } = await reader.read();
        if (done) break;
    }
    assert.equal(writeAfterAbort, false);
    assert.equal(sendAfterAbort, false);

    // 5. External KV namespace lacking list() returns explicit unsupported-operation error envelope
    const extKv = createEdgeKvJsonStore({
        async get() { return null; },
        async put() {},
    });
    const listRes = await extKv.list();
    assert.equal(listRes.ok, false);
    assert.equal(listRes.error.code, 'KV_LIST_UNSUPPORTED');
});

test('idempotency.js: unambiguous compositeScopedKey prevents colon collisions and preserves full SHA-256 hex length', () => {
    const store = createIdempotencyStore({ maxKeyLength: 255 });
    const mw = createIdempotencyMiddleware(store, { requireHeader: true });

    const makeReq = (path, key, body = { item: 1 }) => ({
        method: 'POST',
        originalUrl: path,
        headers: { 'idempotency-key': key },
        body,
    });
    const makeRes = () => ({
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(k, v) { this.headers[k] = v; },
        end(chunk) { this.body = chunk ? JSON.parse(chunk) : null; },
    });

    // Collision pair: POST /orders + a:1  vs  POST /orders:a + 1
    let hit1 = 0;
    let hit2 = 0;
    const res1 = makeRes();
    mw(makeReq('/orders', 'a:1'), res1, () => { hit1 += 1; res1.end(JSON.stringify({ ok: true, id: 1 })); });
    const res2 = makeRes();
    mw(makeReq('/orders:a', '1'), res2, () => { hit2 += 1; res2.end(JSON.stringify({ ok: true, id: 2 })); });
    assert.equal(hit1, 1);
    assert.equal(hit2, 1);
    assert.equal(res2.statusCode, 200);

    // Long key triggers SHA-256 hashing without truncation below 64 hex chars
    const longKey = 'k'.repeat(240);
    const seenKeys = [];
    const realStore = createIdempotencyStore({ maxKeyLength: 255 });
    const spyingStore = {
        ...realStore,
        begin(k, fp, opts) {
            seenKeys.push(k);
            return realStore.begin(k, fp, opts);
        },
        commit: (...args) => realStore.commit(...args),
        release: (...args) => realStore.release(...args),
    };
    const spyMw = createIdempotencyMiddleware(spyingStore, { requireHeader: true });
    const resLong = makeRes();
    spyMw(makeReq('/very-long-endpoint-path', longKey), resLong, () => {
        resLong.end(JSON.stringify({ ok: true }));
    });
    assert.equal(seenKeys.length, 1);
    assert.match(seenKeys[0], /^sha256:[0-9a-f]{64}$/);

    // Tiny maxKeyLength (<64) must NOT silently truncate the SHA-256 digest
    const smallStore = createIdempotencyStore({ maxKeyLength: 32 });
    const smallMw = createIdempotencyMiddleware(smallStore, { requireHeader: true });
    const resSmall = makeRes();
    smallMw(makeReq('/very-long-endpoint-path-that-exceeds-32', 'abcdefgh'), resSmall, () => {
        resSmall.end(JSON.stringify({ ok: true }));
    });
    assert.equal(resSmall.statusCode, 400);
    assert.equal(resSmall.body.ok, false);
    assert.equal(resSmall.body.error.code, 'IDEMPOTENCY_KEY_TOO_LONG');
});

test('auth.js: clearTokenCookie matches setTokenCookie attributes and requireAuth/optionalAuth validate decoded payload', () => {
    const auth = createAuth({ secret: 'lens1-test-secret', cookieName: 'sid', secureCookie: true });
    let setOpts = null;
    let clearOpts = null;
    const mockRes = {
        cookie(_name, _val, opts) { setOpts = opts; },
        clearCookie(_name, opts) { clearOpts = opts; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return this; },
    };

    auth.setTokenCookie(mockRes, 'tok');
    auth.clearTokenCookie(mockRes);
    assert.equal(clearOpts.httpOnly, setOpts.httpOnly);
    assert.equal(clearOpts.secure, setOpts.secure);
    assert.equal(clearOpts.sameSite, setOpts.sameSite);
    assert.equal(clearOpts.path, setOpts.path);

    // String JWT payload and object payload missing id must be rejected
    const stringToken = jwt.sign('plain-string', 'lens1-test-secret');
    const missingIdToken = jwt.sign({ email: 'a@b.com' }, 'lens1-test-secret');
    const validZeroIdToken = jwt.sign({ id: 0, email: 'zero@b.com' }, 'lens1-test-secret');

    for (const badToken of [stringToken, missingIdToken]) {
        let nextCalled = false;
        const req = { cookies: { sid: badToken } };
        const res = {
            status(c) { this.statusCode = c; return this; },
            json(p) { this.payload = p; return this; },
        };
        auth.requireAuth(req, res, () => { nextCalled = true; });
        assert.equal(nextCalled, false);
        assert.equal(res.statusCode, 401);

        let optNext = false;
        const optReq = { cookies: { sid: badToken } };
        auth.optionalAuth(optReq, res, () => { optNext = true; });
        assert.equal(optNext, true);
        assert.equal(optReq.user, undefined);
    }

    let okNext = false;
    const okReq = { cookies: { sid: validZeroIdToken } };
    auth.requireAuth(okReq, mockRes, () => { okNext = true; });
    assert.equal(okNext, true);
    assert.deepEqual(okReq.user, { id: 0, email: 'zero@b.com' });
});

test('cli.js: resolves conflicting option types across subcommands', async () => {
    const cli = defineCli({
        name: 'conflict-cli',
        commands: {
            alpha: {
                options: { target: { type: 'boolean' } },
                run: ({ values }) => ({ cmd: 'alpha', target: values.target }),
            },
            beta: {
                options: { target: { type: 'string' } },
                run: ({ values }) => ({ cmd: 'beta', target: values.target }),
            },
            status: {
                run: () => ({ cmd: 'status' }),
            },
        },
    });

    const out = [];
    const io = { stdout: (l) => out.push(l), stderr: (l) => out.push(l) };

    const rBeta = await cli.run(['--target', 'prod', 'beta'], io);
    assert.equal(rBeta.exitCode, 0);
    assert.deepEqual(rBeta.result, { cmd: 'beta', target: 'prod' });

    const rBetaStatus = await cli.run(['--target', 'status', 'beta'], io);
    assert.equal(rBetaStatus.exitCode, 0);
    assert.deepEqual(rBetaStatus.result, { cmd: 'beta', target: 'status' });

    const rBadStatus = await cli.run(['--target', 'status'], io);
    assert.equal(rBadStatus.exitCode, 1);
    assert.equal(rBadStatus.result.error.code, 'INVALID_ARGS');

    const rBetaEq = await cli.run(['--target=staging', 'beta'], io);
    assert.equal(rBetaEq.exitCode, 0);
    assert.deepEqual(rBetaEq.result, { cmd: 'beta', target: 'staging' });

    const rAlpha = await cli.run(['--target', 'alpha'], io);
    assert.equal(rAlpha.exitCode, 0);
    assert.deepEqual(rAlpha.result, { cmd: 'alpha', target: true });
});

test('R03 evqa-grounding.js: preserves caller-supplied non-empty id verbatim including trailing whitespace', () => {
    const engine = new EvidenceGroundingEngine('proj-ws');
    const exact = engine.indexEvidence({
        id: 'scene-17',
        sourceClip: 'clip.mp4',
        startSec: 1,
        endSec: 2,
        description: 'exact',
    });
    const trailingSpace = engine.indexEvidence({
        id: 'scene-17 ',
        sourceClip: 'clip.mp4',
        startSec: 1,
        endSec: 2,
        description: 'trailing space',
    });
    const blank = engine.indexEvidence({
        id: '   ',
        sourceClip: 'clip.mp4',
        startSec: 1,
        endSec: 2,
        description: 'blank fallback',
    });

    assert.equal(exact.id, 'scene-17');
    assert.equal(trailingSpace.id, 'scene-17 ');
    assert.notEqual(exact.id, trailingSpace.id);
    assert.equal(blank.id, 'evidence-clip.mp4-1-2');
});

test('R03 cli.js: canParseStrictly checks candidate positional match when status also accepts string --target', async () => {
    const cli = defineCli({
        name: 'conflict-status-cli',
        commands: {
            alpha: {
                options: { target: { type: 'boolean' } },
                run: ({ values }) => ({ cmd: 'alpha', target: values.target }),
            },
            beta: {
                options: { target: { type: 'string' } },
                run: ({ values }) => ({ cmd: 'beta', target: values.target }),
            },
            status: {
                options: { target: { type: 'string' } },
                run: ({ values }) => ({ cmd: 'status', target: values.target }),
            },
        },
    });

    const out = [];
    const io = { stdout: (l) => out.push(l), stderr: (l) => out.push(l) };

    const rBetaStatus = await cli.run(['--target', 'status', 'beta'], io);
    assert.equal(rBetaStatus.exitCode, 0);
    assert.deepEqual(rBetaStatus.result, { cmd: 'beta', target: 'status' });

    const rStatus = await cli.run(['--target', 'prod', 'status'], io);
    assert.equal(rStatus.exitCode, 0);
    assert.deepEqual(rStatus.result, { cmd: 'status', target: 'prod' });

    const rStatusBetaVal = await cli.run(['--target', 'beta', 'status'], io);
    assert.equal(rStatusBetaVal.exitCode, 0);
    assert.deepEqual(rStatusBetaVal.result, { cmd: 'status', target: 'beta' });

    // R04: Rejected preliminary command candidate must never execute when resolveConflictingCommand returns null
    const rUnknownAfterStatusVal = await cli.run(['--target', 'status', 'unknown'], io);
    assert.equal(rUnknownAfterStatusVal.exitCode, 1);
    assert.equal(rUnknownAfterStatusVal.result.error.code, 'UNKNOWN_COMMAND');

    const rMissingAfterStatusVal = await cli.run(['--target', 'status'], io);
    assert.equal(rMissingAfterStatusVal.exitCode, 1);
    assert.equal(rMissingAfterStatusVal.result.error.code, 'INVALID_ARGS');

    const rAlphaAfterStatusVal = await cli.run(['--target', 'status', 'alpha'], io);
    assert.equal(rAlphaAfterStatusVal.exitCode, 1);
    assert.equal(rAlphaAfterStatusVal.result.error.code, 'INVALID_ARGS');

    const rStatusSelf = await cli.run(['--target', 'status', 'status'], io);
    assert.equal(rStatusSelf.exitCode, 0);
    assert.deepEqual(rStatusSelf.result, { cmd: 'status', target: 'status' });
});

test('scheduler.js: start() is idempotent without orphaned jobs and sync throw in runImmediately does not abort start()', async () => {
    const origSchedule = cron.schedule;
    let stopCalls = 0;
    const tasks = [];
    cron.schedule = (_expr, _fn) => {
        const task = { stopped: false, stop() { this.stopped = true; stopCalls += 1; } };
        tasks.push(task);
        return task;
    };

    try {
        const ran = [];
        const scheduler = createScheduler();
        scheduler.add('sync-throw', '* * * * *', () => {
            ran.push('sync-throw');
            throw new Error('sync boom');
        }, { runImmediately: true });
        scheduler.add('after-throw', '* * * * *', async () => {
            ran.push('after-throw');
        }, { runImmediately: true });

        scheduler.start();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(ran, ['sync-throw', 'after-throw']);
        assert.equal(tasks.length, 2);
        assert.equal(stopCalls, 0);

        // Second start() must stop previous handles before replacing, without re-firing runImmediately
        scheduler.start();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(tasks[0].stopped, true);
        assert.equal(tasks[1].stopped, true);
        assert.equal(stopCalls, 2);
        assert.equal(tasks.length, 4);
        assert.deepEqual(ran, ['sync-throw', 'after-throw']);

        scheduler.stop();
        assert.equal(stopCalls, 4);

        // Starting again after stop() IS a stopped-to-running transition, so runImmediately runs once more
        scheduler.start();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(ran, ['sync-throw', 'after-throw', 'sync-throw', 'after-throw']);
        assert.equal(tasks.length, 6);

        scheduler.stop();
        assert.equal(stopCalls, 6);
    } finally {
        cron.schedule = origSchedule;
    }
});

test('config.js: validateRequired accepts false/0 and envBool normalizes string representations across all layers', () => {
    assert.equal(
        validateRequired({ flag: false, count: 0, name: 'ok' }, ['flag', 'count', 'name']),
        true
    );
    assert.throws(
        () => validateRequired({ a: '', b: null, c: undefined }, ['a', 'b', 'c']),
        /Missing required config: a, b, c/
    );

    const key = '__LENS1_BOOL_TEST__';
    const prev = process.env[key];
    try {
        for (const t of ['true', 'TRUE', '1', 'yes', 'Yes', 'on', 'ON', ' true ']) {
            process.env[key] = t;
            assert.equal(envBool(key, false, false), true, `env=${t}`);
        }
        for (const f of ['false', 'FALSE', '0', 'no', 'No', 'off', 'OFF', ' false ']) {
            process.env[key] = f;
            assert.equal(envBool(key, true, true), false, `env=${f}`);
        }

        // Blank env falls through to normalized fileValue
        process.env[key] = '   ';
        assert.equal(envBool(key, 'false', true), false);
        assert.equal(envBool(key, 'no', true), false);
        assert.equal(envBool(key, 'off', true), false);
        assert.equal(envBool(key, '0', true), false);
        assert.equal(envBool(key, 'yes', false), true);
        assert.equal(envBool(key, 'on', false), true);

        // Unset env and fileValue fall through to normalized defaultValue
        delete process.env[key];
        assert.equal(envBool(key, undefined, 'false'), false);
        assert.equal(envBool(key, null, 'off'), false);
        assert.equal(envBool(key, undefined, 'yes'), true);
        assert.equal(envBool(key, undefined, '1'), true);
        assert.equal(envBool(key, undefined, undefined), false);
    } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
    }
});
