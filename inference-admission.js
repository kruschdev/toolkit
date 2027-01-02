import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPgPool } from './pg.js';
import { createInferenceTimer } from './inference-budget.js';

// Reserve (KINF, +slot) for inference and (KINF, -slot) for queue registration.
// A dedicated backend owns the session lock from admission until release(true).
const NAMESPACE = 0x4b494e46;
const SLOTS = new Map([['d3', 1], ['qwen4', 2], ['audit', 3]]);
const connections = new Map();
const active = new AsyncLocalStorage();
const IO_MS = 3000;

// Only registration is serialized. Take the transaction lock BEFORE reading
// pg_stat_activity so concurrent arrivals can't both take the last queue place.
const REGISTER = `
  SELECT pg_advisory_xact_lock($1, $2),
         CASE WHEN current_setting('server_version_num')::int >= 140000
              THEN set_config('idle_session_timeout', '30s', false) END`;

const WAITERS = `
  datname = current_database() AND usename = current_user
  AND application_name ~ $1 AND state_change > clock_timestamp() - interval '15 seconds'`;

const ENQUEUE = `
  SELECT depth, CASE WHEN depth < $2 THEN
    set_config('application_name', $3 || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text, false)
    END AS ticket
  FROM (SELECT count(*)::int AS depth FROM pg_stat_activity WHERE ${WAITERS}) AS queue
  WHERE current_setting('track_activities') = 'on'`;

// Fixed-width server time makes the binary name order priority, then FIFO.
// PID breaks ties within a microsecond. Nested CASE avoids evaluating the
// volatile lock function until the caller has actually reached the head.
const POLL = `
  WITH review AS MATERIALIZED (
    SELECT $3::boolean AND EXISTS (
      SELECT FROM pg_stat_activity
      WHERE datname = current_database() AND usename = current_user
        AND application_name = 'jean-pr-review-active-v1'
        AND state_change > clock_timestamp() - interval '45 seconds'
    ) AS parked
  )
  SELECT parked, CASE WHEN NOT parked AND NOT EXISTS (
      SELECT FROM pg_stat_activity WHERE ${WAITERS}
      AND (application_name COLLATE "C", pid) < ($2::text COLLATE "C", pg_backend_pid())
    ) THEN CASE WHEN pg_try_advisory_lock($4, $5)
      THEN set_config('application_name', $6, false) = $6 ELSE false END
    ELSE false END AS admitted,
    CASE WHEN $7::bigint IS NOT NULL THEN
      (extract(epoch FROM clock_timestamp()) * 1000000)::bigint
        - right($2::text, 16)::bigint >= $7::bigint * 1000
    END AS due FROM review
  WHERE current_setting('application_name') = $2`;

// Publish on the existing backend before polling at audit rank. Even older
// clients see the original timestamp and PID when comparing the new ticket.
const PROMOTE = `
  SELECT set_config('application_name', $2, false) AS promoted
  WHERE current_setting('application_name') = $1`;

class AdmissionError extends Error {
  constructor(code = 'SCHEDULER_UNAVAILABLE') {
    super(`Inference admission failed (${code})`);
    this.code = code;
  }
}

function validate({ resource, priority, databaseUrl, signal, maxWaiting, maxWaitMs, agingMs,
  maxParkMs, onReviewPause, pollMs, heartbeatMs }, run) {
  const url = typeof databaseUrl === 'string' && URL.parse(databaseUrl);
  const positive = (value, max) => Number.isInteger(value) && value > 0 && value <= max;
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      !SLOTS.has(resource) || active.getStore()?.has(resource) || typeof run !== 'function' ||
      !Number.isInteger(priority) || priority < 0 || priority > 5 ||
      !positive(maxWaiting, 1024) || !positive(maxWaitMs, 2147483647) ||
      (agingMs !== undefined && !positive(agingMs, 2147483647)) ||
      (maxParkMs !== 0 && !positive(maxParkMs, 2147483647)) ||
      (onReviewPause !== undefined && typeof onReviewPause !== 'function') ||
      !positive(pollMs, 5000) || !positive(heartbeatMs, 10000) ||
      (signal != null && !(signal instanceof AbortSignal))) throw new AdmissionError();
  if (signal?.aborted) throw new AdmissionError('QUEUE_ABORTED');
  // Bound even pending TCP handshakes before the database can count waiters.
  if ((connections.get(resource) ?? 0) >= maxWaiting + 1) throw new AdmissionError('QUEUE_FULL');
}

async function query(client, text, values = []) {
  const result = await client.query({ text, values, query_timeout: IO_MS });
  return result.rows?.[0];
}

async function acquire(session, { resource, priority, maxWaiting, agingMs, pollMs }, signal, setParked) {
  const client = await session.db.pool.connect();
  if (signal.aborted) {
    client.release(true);
    signal.throwIfAborted();
  }
  session.client = client;
  client.on('error', session.lost);
  client.on('end', session.lost);
  const slot = SLOTS.get(resource);
  const prefix = `krusch:v1:wait:${resource}:`;
  const pattern = `^${prefix}[0-5]:[0-9]{16}$`;
  const running = `krusch:v1:run:${resource}:${priority}`;
  // Only audit, sweep and background defer to a fresh Jean PR heartbeat.
  // Emergency, interactive and GitHub still compete for the same resource lock.
  const deferToReview = priority >= 3;
  const send = (text, values) => {
    signal.throwIfAborted();
    return query(client, text, values);
  };
  await send("BEGIN; SET LOCAL idle_in_transaction_session_timeout = '10s'; SET LOCAL statement_timeout = '2500ms'");
  await send(REGISTER, [NAMESPACE, -slot]);
  const { depth, ticket } = await send(ENQUEUE, [pattern, maxWaiting, `${prefix}${priority}:`]);
  if (depth >= maxWaiting) throw new AdmissionError('QUEUE_FULL');
  if (!Number.isInteger(depth) || !ticket) throw new AdmissionError();
  await send('COMMIT');
  const canAge = resource !== 'audit' && priority >= 4 && agingMs !== undefined;
  let current = ticket;
  for (;;) {
    const ageAfter = canAge && current === ticket ? agingMs : null;
    const { admitted, due, parked } = await send(POLL, [pattern, current, deferToReview, NAMESPACE, slot, running, ageAfter]);
    signal.throwIfAborted();
    setParked(deferToReview && parked === true);
    signal.throwIfAborted();
    if (admitted === true) return { queueDepth: depth, ...(current !== ticket && { aged: true }) };
    if (admitted !== false) throw new AdmissionError();
    if (ageAfter !== null && due === true) {
      const agedTicket = `${prefix}3:${ticket.slice(-16)}`;
      const { promoted } = await send(PROMOTE, [ticket, agedTicket]);
      if (promoted !== agedTicket) throw new AdmissionError();
      current = promoted;
      continue;
    }
    await sleep(pollMs, undefined, { signal });
  }
}

async function interruptible(operation, signal) {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, operation()]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function waitForAdmission(session, options) {
  const deadline = new AbortController();
  const expire = () => deadline.abort();
  const timer = createInferenceTimer(options.maxWaitMs, expire);
  const signal = AbortSignal.any([deadline.signal, session.lease.signal, options.signal].filter(Boolean));
  let parked = false;
  let cap;
  function setParked(hold) {
    if (!options.maxParkMs || parked === hold) return;
    timer.setPaused(hold);
    if (hold) {
      signal.throwIfAborted();
      cap = setTimeout(expire, Math.ceil(options.maxParkMs - timer.pausedMs));
    } else {
      clearTimeout(cap);
      if (timer.pausedMs >= options.maxParkMs) expire();
    }
    parked = hold;
    options.onReviewPause?.(hold);
  }
  try {
    session.db = options.createPool(options.databaseUrl, {
      max: 1, logger: {}, connectionTimeoutMillis: IO_MS,
    });
    const metrics = await interruptible(() => acquire(session, options, signal, setParked), signal);
    const elapsed = performance.now() - session.start;
    const parkedMs = timer.pausedMs;
    if (elapsed - parkedMs >= options.maxWaitMs) throw new AdmissionError('QUEUE_TIMEOUT');
    signal.throwIfAborted();
    return { ...metrics, waitMs: Math.floor(elapsed), ...(parkedMs > 0 && { parkedMs: Math.floor(parkedMs) }) };
  } catch (error) {
    if (options.signal?.aborted) throw new AdmissionError('QUEUE_ABORTED');
    if (deadline.signal.aborted) throw new AdmissionError('QUEUE_TIMEOUT');
    throw error instanceof AdmissionError ? error : new AdmissionError();
  } finally {
    clearTimeout(cap);
    timer.clear();
    // A failed poll or cancellation must not leave an outer caller paused.
    if (parked) {
      try { options.onReviewPause?.(false); } catch { /* Preserve the admission error. */ }
    }
  }
}

// A dropped TCP path may not emit an immediate client error. Bound detection
// with a serial heartbeat and bound abandoned server sessions with idle timeout.
function watchSession(session, heartbeatMs) {
  let stopped = false;
  async function ping() {
    try {
      await query(session.client, 'SELECT 1');
      if (!stopped) timer = setTimeout(ping, heartbeatMs);
    } catch {
      if (!stopped) session.lost();
    }
  }
  let timer = setTimeout(ping, heartbeatMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function execute(session, options, metrics, run) {
  if (options.signal?.aborted) throw new AdmissionError('QUEUE_ABORTED');
  const lease = session.lease.signal;
  const signal = options.signal ? AbortSignal.any([lease, options.signal]) : lease;
  const held = new Set(active.getStore());
  held.add(options.resource);
  const stop = watchSession(session, options.heartbeatMs);
  try {
    // Caller cancellation is cooperative once running. Keep the slot until
    // the provider has settled, unless the session itself has been lost.
    const result = await interruptible(async () => active.run(held, run, { signal, ...metrics }), lease);
    lease.throwIfAborted();
    return result;
  } catch (error) {
    lease.throwIfAborted();
    throw error;
  } finally {
    held.delete(options.resource);
    stop();
  }
}

async function dispose(session, resource) {
  try {
    if (session.client) {
      session.client.off('error', session.lost);
      session.client.off('end', session.lost);
      session.client.release(true);
    }
    if (session.db) await interruptible(() => session.db.close(), AbortSignal.timeout(IO_MS + 1000));
  } catch {
    // A disconnected backend already releases all session locks.
  } finally {
    connections.set(resource, connections.get(resource) - 1);
  }
}

/**
 * Admit one operation on a shared PostgreSQL session lock. Requires a direct
 * session connection and a common database and role for all participants.
 * @param {object} options Resource, numeric priority, database URL and queue bounds.
 * @param {number} [options.agingMs] Time before waiting sweeps and background model calls join the audit queue rank.
 * @param {number} [options.maxParkMs] Cumulative review hold limit. Zero preserves wall-clock timeouts.
 * @param {Function} [options.onReviewPause] Synchronous transition hook for caller-owned deadlines.
 * @param {Function} run Receives { signal, waitMs, queueDepth } and aged: true for promoted requests.
 * @returns {Promise<unknown>} The operation's original result.
 */
export async function withAdmission({
  resource, priority, databaseUrl, signal, maxWaitMs = 600000, maxWaiting = 64,
  agingMs, maxParkMs = 0, onReviewPause, pollMs = 150, createPool = createPgPool, heartbeatMs = 5000,
} = {}, run) {
  const options = { resource, priority, databaseUrl, signal, maxWaitMs, maxWaiting, agingMs,
    maxParkMs, onReviewPause, pollMs, createPool, heartbeatMs };
  validate(options, run);
  connections.set(resource, (connections.get(resource) ?? 0) + 1);
  const lease = new AbortController();
  const session = { start: performance.now(), lease, lost: () => lease.abort(new AdmissionError()) };
  try {
    const metrics = await waitForAdmission(session, options);
    return await execute(session, options, metrics, run);
  } finally {
    // Never hold a caller past its deadline waiting for a pending connection.
    // acquire() destroys even a client that arrives after cancellation.
    void dispose(session, resource);
  }
}
