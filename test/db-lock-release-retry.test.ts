/**
 * #12121: bounded retry on transient DB connection loss during lock release.
 *
 * When a DB connection drops while a cycle, sync, or other lock holder runs
 * `handle.release()`, the token-fenced `DELETE` is safe and idempotent to retry
 * within a bounded wall-clock budget. Permanent SQL errors and pools closed by
 * this process must fail immediately without retrying, and retries must never
 * disturb a successor's active lock row.
 *
 * Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { GBrainError } from '../src/core/types.ts';
import {
  inspectLock,
  tryAcquireDbLock,
  withRefreshingLock,
} from '../src/core/db-lock.ts';
import { _registeredCleanupCountForTests } from '../src/core/process-cleanup.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

interface BackendFixture {
  kind: 'pglite' | 'postgres';
  engine: BrainEngine;
  databaseUrl?: string;
  close: () => Promise<void>;
}

const fixtures: BackendFixture[] = [];
let disposablePglite: PGLiteEngine | null = null;

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_url: '' });
      await engine.initSchema();
      fixtures.push({ kind: 'pglite', engine, close: () => engine.disconnect() });
    } else {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      fixtures.push({ kind: 'postgres', engine: pg.engine, databaseUrl: pg.databaseUrl, close: pg.close });
    }
  }
  const scratch = new PGLiteEngine();
  await scratch.connect({ database_url: '' });
  await scratch.initSchema();
  disposablePglite = scratch;
}, 120_000);

afterAll(async () => {
  if (disposablePglite) {
    try { await disposablePglite.disconnect(); } catch { /* already disconnected in test */ }
    disposablePglite = null;
  }
  for (const fixture of fixtures) await fixture.close();
});

function withReleaseFaults(
  engine: BrainEngine,
  onRelease: (
    attempt: number,
    realRelease: BrainEngine['releaseCycleLock'],
    lockId: string,
    opts: Parameters<BrainEngine['releaseCycleLock']>[1],
  ) => Promise<boolean>,
): { proxy: BrainEngine; getAttempts: () => number } {
  let attempts = 0;
  const realRelease = engine.releaseCycleLock.bind(engine);
  const proxy = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'releaseCycleLock') {
        return (lockId: string, opts: Parameters<BrainEngine['releaseCycleLock']>[1]) => {
          attempts += 1;
          return onRelease(attempts, realRelease, lockId, opts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, getAttempts: () => attempts };
}

function makeFakeClock() {
  let current = 0;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
    advance: (ms: number) => { current += ms; },
  };
}

function codedError(message: string, code: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

describe('db-lock release transient retry (#12121)', () => {
  test('retries default lock release across transient connection drop and frees lock immediately', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-default-${kind}`;
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
        if (attempt === 1) throw codedError('read ECONNRESET', 'ECONNRESET');
        if (attempt === 2) throw codedError('terminating connection due to administrator command', '57P01');
        return realRelease(id, opts);
      });

      const handle = await tryAcquireDbLock(proxy, lockId, 5);
      expect(handle).not.toBeNull();

      await handle!.release();

      expect(getAttempts()).toBe(3);
      expect(await inspectLock(engine, lockId)).toBeNull();

      const next = await tryAcquireDbLock(engine, lockId, 5);
      expect(next).not.toBeNull();
      await next!.release();
    }
  });

  test('retries all transient connection/restart error classes cleanly', async () => {
    const transientErrors: Array<{ label: string; make: () => unknown }> = [
      { label: 'ECONNRESET', make: () => codedError('read ECONNRESET', 'ECONNRESET') },
      { label: 'ECONNABORTED', make: () => codedError('write ECONNABORTED', 'ECONNABORTED') },
      { label: 'ETIMEDOUT', make: () => codedError('read ETIMEDOUT', 'ETIMEDOUT') },
      { label: 'EPIPE', make: () => codedError('write EPIPE', 'EPIPE') },
      { label: 'ECONNREFUSED', make: () => codedError('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED', { syscall: 'connect' }) },
      { label: 'EAI_AGAIN', make: () => codedError('getaddrinfo EAI_AGAIN db.example.com', 'EAI_AGAIN') },
      { label: 'CONNECTION_CLOSED', make: () => codedError('write CONNECTION_CLOSED 127.0.0.1:5432', 'CONNECTION_CLOSED') },
      { label: 'CONNECTION_DESTROYED', make: () => codedError('write CONNECTION_DESTROYED 127.0.0.1:5432', 'CONNECTION_DESTROYED') },
      { label: 'CONNECT_TIMEOUT', make: () => codedError('write CONNECT_TIMEOUT 127.0.0.1:5432', 'CONNECT_TIMEOUT') },
      { label: '08006', make: () => codedError('connection failure', '08006') },
      { label: '08003', make: () => codedError('connection does not exist', '08003') },
      { label: '08001', make: () => codedError('unable to establish connection', '08001') },
      { label: '57P01', make: () => codedError('terminating connection due to administrator command', '57P01') },
      { label: '57P02', make: () => codedError('terminating connection because of crash of another server process', '57P02') },
      { label: '57P03', make: () => codedError('the database system is shutting down', '57P03') },
      { label: '53300', make: () => codedError('too many clients already', '53300') },
      { label: 'Supavisor XX000 EMAXCONN', make: () => codedError('(EMAXCONN) max client connections reached, limit: 200', 'XX000') },
      { label: 'Supavisor XX000 MaxClientsInSessionMode', make: () => codedError('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size', 'XX000') },
      { label: 'GBrainError pool exhausted', make: () => new GBrainError('Cannot connect to database (pool exhausted)', 'pooler limit reached', 'retry') },
      { label: 'message-only too many clients', make: () => new Error('FATAL: sorry, too many clients already') },
      { label: 'message-only reserved slots', make: () => new Error('FATAL: remaining connection slots are reserved for non-replication superuser connections') },
      { label: 'vanished Unix socket', make: () => codedError('connect ENOENT /var/run/postgresql/.s.PGSQL.5432', 'ENOENT', { syscall: 'connect' }) },
      {
        label: 'AggregateError ECONNREFUSED',
        make: () => new AggregateError([
          codedError('connect ECONNREFUSED ::1:5432', 'ECONNREFUSED', { syscall: 'connect' }),
          codedError('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED', { syscall: 'connect' }),
        ], ''),
      },
      { label: 'wrapped cause ECONNRESET', make: () => new Error('release query failed', { cause: codedError('read ECONNRESET', 'ECONNRESET') }) },
      { label: 'message-only shutting down', make: () => new Error('the database system is shutting down') },
    ];

    for (const { engine, kind } of fixtures) {
      for (let i = 0; i < transientErrors.length; i++) {
        const entry = transientErrors[i]!;
        const lockId = `test-release-matrix-${kind}-${i}`;
        const clock = makeFakeClock();
        const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
          if (attempt === 1) throw entry.make();
          return realRelease(id, opts);
        });

        const handle = await tryAcquireDbLock(proxy, lockId, 5, {
          releaseRetry: { budgetMs: 1_000, baseDelayMs: 50, maxDelayMs: 200, sleep: clock.sleep, now: clock.now },
        });
        expect(handle).not.toBeNull();

        await handle!.release();

        expect(getAttempts(), entry.label).toBe(2);
        expect(clock.sleeps, entry.label).toEqual([50]);
        expect(await inspectLock(engine, lockId), entry.label).toBeNull();
      }
    }
  });

  test('bounds retries to the configured wall-clock budget and rethrows the last transient error', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-bounded-${kind}`;
      const clock = makeFakeClock();
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt) => {
        throw codedError(`read ECONNRESET #${attempt}`, 'ECONNRESET');
      });

      const beforeCleanup = _registeredCleanupCountForTests();
      const handle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: { budgetMs: 500, baseDelayMs: 50, maxDelayMs: 200, sleep: clock.sleep, now: clock.now },
      });
      expect(handle).not.toBeNull();
      expect(_registeredCleanupCountForTests()).toBe(beforeCleanup + 1);

      let caught: unknown;
      try {
        await handle!.release();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('read ECONNRESET #5');
      expect(getAttempts()).toBe(5);
      expect(clock.sleeps).toEqual([50, 100, 200, 150]);
      expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(500);
      expect(_registeredCleanupCountForTests()).toBe(beforeCleanup);

      // Clean up the stranded row for this test.
      await engine.releaseCycleLock(lockId, { holderPid: process.pid, acquisitionToken: handle!.acquisitionToken });
    }
  });

  test('does not retry after a slow attempt that already consumed the retry budget', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-slow-attempt-${kind}`;
      const clock = makeFakeClock();
      const { proxy, getAttempts } = withReleaseFaults(engine, async () => {
        clock.advance(15_500);
        throw codedError('write CONNECT_TIMEOUT 127.0.0.1:5432', 'CONNECT_TIMEOUT');
      });

      const handle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: { budgetMs: 15_000, baseDelayMs: 100, maxDelayMs: 1_000, sleep: clock.sleep, now: clock.now },
      });
      expect(handle).not.toBeNull();

      await expect(handle!.release()).rejects.toThrow(/CONNECT_TIMEOUT/);
      expect(getAttempts()).toBe(1);
      expect(clock.sleeps).toEqual([]);

      await engine.releaseCycleLock(lockId, { holderPid: process.pid, acquisitionToken: handle!.acquisitionToken });
    }
  });

  test('reports locally closed pools and permanent DB errors immediately with zero retries', async () => {
    const nonRetryableErrors: Array<{ label: string; make: () => unknown }> = [
      { label: 'CONNECTION_ENDED', make: () => codedError('write CONNECTION_ENDED 127.0.0.1:5432', 'CONNECTION_ENDED') },
      { label: 'wrapped CONNECTION_ENDED', make: () => new Error('release failed', { cause: codedError('write CONNECTION_ENDED 127.0.0.1:5432', 'CONNECTION_ENDED') }) },
      { label: 'transient outer wrapping CONNECTION_ENDED', make: () => Object.assign(new Error('read ECONNRESET', { cause: codedError('write CONNECTION_ENDED 127.0.0.1:5432', 'CONNECTION_ENDED') }), { code: 'ECONNRESET' }) },
      { label: 'mixed AggregateError ECONNRESET + CONNECTION_ENDED', make: () => new AggregateError([codedError('read ECONNRESET', 'ECONNRESET'), codedError('write CONNECTION_ENDED 127.0.0.1:5432', 'CONNECTION_ENDED')], 'mixed') },
      { label: 'cyclic cause non-transient', make: () => { const e = codedError('permission denied', '42501') as Error & { cause?: unknown }; e.cause = e; return e; } },
      { label: 'ended transaction CONNECTION_CLOSED', make: () => codedError('CONNECTION_CLOSED: Transaction has ended', 'CONNECTION_CLOSED') },
      { label: 'No database connection GBrainError', make: () => new GBrainError('No database connection', 'connect() has not been called', 'connect first') },
      { label: 'PGLite not connected', make: () => new Error('PGLite not connected. Call connect() first.') },
      { label: 'PGLite closing', make: () => new Error('PGLite not connected: datastore is closing') },
      { label: 'engine_closed', make: () => codedError('engine closed', 'engine_closed') },
      { label: 'engine_capability_missing', make: () => codedError('capability refused', 'engine_capability_missing') },
      { label: 'SQLSTATE 42501 permission denied', make: () => codedError('permission denied for table gbrain_cycle_locks', '42501') },
      { label: 'SQLSTATE 42P01 undefined table', make: () => codedError('relation "gbrain_cycle_locks" does not exist', '42P01') },
      { label: 'SQLSTATE 22P02 invalid uuid', make: () => codedError('invalid input syntax for type uuid', '22P02') },
      { label: 'filesystem ENOENT open', make: () => codedError('ENOENT: no such file, open /tmp/connection closed.md', 'ENOENT', { syscall: 'open', path: '/tmp/connection closed.md' }) },
      { label: 'path-quoting error', make: () => new Error('failed to read notes/connection closed.md') },
      { label: 'generic application error', make: () => new Error('unexpected lock release error') },
    ];

    for (const { engine, kind } of fixtures) {
      for (let i = 0; i < nonRetryableErrors.length; i++) {
        const entry = nonRetryableErrors[i]!;
        const lockId = `test-release-noretry-${kind}-${i}`;
        const clock = makeFakeClock();
        const { proxy, getAttempts } = withReleaseFaults(engine, async () => {
          throw entry.make();
        });

        const handle = await tryAcquireDbLock(proxy, lockId, 5, {
          releaseRetry: { budgetMs: 15_000, baseDelayMs: 50, maxDelayMs: 200, sleep: clock.sleep, now: clock.now },
        });
        expect(handle).not.toBeNull();

        await expect(handle!.release()).rejects.toThrow();
        expect(getAttempts(), entry.label).toBe(1);
        expect(clock.sleeps, entry.label).toEqual([]);

        await engine.releaseCycleLock(lockId, { holderPid: process.pid, acquisitionToken: handle!.acquisitionToken });
      }
    }
  });

  test('fails fast on a real disconnected engine with exactly 1 attempt', async () => {
    const pglite = disposablePglite!;
    const { proxy: pgLiteProxy, getAttempts: getPgliteAttempts } = withReleaseFaults(
      pglite,
      (_attempt, realRelease, id, opts) => realRelease(id, opts),
    );
    const lock = await tryAcquireDbLock(pgLiteProxy, 'test-release-real-disconnect-pglite', 5);
    expect(lock).not.toBeNull();
    await pglite.disconnect();

    await expect(lock!.release()).rejects.toThrow(/PGLite not connected/i);
    expect(getPgliteAttempts()).toBe(1);

    const pgFixture = fixtures.find(f => f.kind === 'postgres');
    if (pgFixture?.databaseUrl) {
      const pg = new PostgresEngine();
      await pg.connect({ database_url: pgFixture.databaseUrl, poolSize: 2 });
      const { proxy: pgProxy, getAttempts: getPgAttempts } = withReleaseFaults(
        pg,
        (_attempt, realRelease, id, opts) => realRelease(id, opts),
      );
      const pgLock = await tryAcquireDbLock(pgProxy, 'test-release-real-disconnect-pg', 5);
      expect(pgLock).not.toBeNull();
      await pg.disconnect();

      await expect(pgLock!.release()).rejects.toThrow(/No database connection|CONNECTION_ENDED/i);
      expect(getPgAttempts()).toBe(1);

      await pgFixture.engine.releaseCycleLock('test-release-real-disconnect-pg', {
        holderPid: process.pid,
        acquisitionToken: pgLock!.acquisitionToken,
      });
    }
  });

  test('handles budgetMs: 0 (no retry) and non-finite retry opts (falls back to bounded defaults)', async () => {
    for (const { engine, kind } of fixtures) {
      const zeroClock = makeFakeClock();
      const zeroId = `test-release-budget-zero-${kind}`;
      const zeroFaults = withReleaseFaults(engine, async () => {
        throw codedError('read ECONNRESET', 'ECONNRESET');
      });
      const zeroHandle = await tryAcquireDbLock(zeroFaults.proxy, zeroId, 5, {
        releaseRetry: { budgetMs: 0, baseDelayMs: 50, maxDelayMs: 200, sleep: zeroClock.sleep, now: zeroClock.now },
      });
      expect(zeroHandle).not.toBeNull();
      await expect(zeroHandle!.release()).rejects.toThrow(/ECONNRESET/);
      expect(zeroFaults.getAttempts()).toBe(1);
      expect(zeroClock.sleeps).toEqual([]);
      await engine.releaseCycleLock(zeroId, { holderPid: process.pid, acquisitionToken: zeroHandle!.acquisitionToken });

      const nanClock = makeFakeClock();
      const nanId = `test-release-budget-nan-${kind}`;
      const nanFaults = withReleaseFaults(engine, async () => {
        throw codedError('read ECONNRESET', 'ECONNRESET');
      });
      const nanHandle = await tryAcquireDbLock(nanFaults.proxy, nanId, 5, {
        releaseRetry: {
          budgetMs: Number.NaN,
          baseDelayMs: Number.POSITIVE_INFINITY,
          maxDelayMs: Number.NaN,
          sleep: nanClock.sleep,
          now: nanClock.now,
        },
      });
      expect(nanHandle).not.toBeNull();
      await expect(nanHandle!.release()).rejects.toThrow(/ECONNRESET/);
      expect(nanClock.sleeps.reduce((a, b) => a + b, 0)).toBe(15_000);
      expect(nanFaults.getAttempts()).toBe(19);
      await engine.releaseCycleLock(nanId, { holderPid: process.pid, acquisitionToken: nanHandle!.acquisitionToken });
    }
  });

  test('retry after a committed DELETE whose response dropped is idempotent and succeeds', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-dropped-ack-${kind}`;
      const clock = makeFakeClock();
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
        if (attempt === 1) {
          // Server deleted the row, then socket dropped before client received ack.
          expect(await realRelease(id, opts)).toBe(true);
          throw codedError('read ECONNRESET', 'ECONNRESET');
        }
        return realRelease(id, opts);
      });

      const handle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: { budgetMs: 1_000, baseDelayMs: 25, maxDelayMs: 100, sleep: clock.sleep, now: clock.now },
      });
      expect(handle).not.toBeNull();

      await handle!.release();

      expect(getAttempts()).toBe(2);
      expect(await inspectLock(engine, lockId)).toBeNull();
    }
  });

  test('retried release remains token-fenced and never deletes a valid active successor lock', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-fenced-successor-${kind}`;
      const clock = makeFakeClock();
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
        if (attempt <= 2) throw codedError('terminating connection due to administrator command', '57P01');
        return realRelease(id, opts);
      });

      const oldHandle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: { budgetMs: 1_000, baseDelayMs: 25, maxDelayMs: 100, sleep: clock.sleep, now: clock.now },
      });
      expect(oldHandle).not.toBeNull();

      // Simulate lease expiry + takeover by a new live holder.
      await engine.executeRaw(
        `UPDATE gbrain_cycle_locks SET ttl_expires_at = NOW() - INTERVAL '1 hour', last_refreshed_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
        [lockId],
      );
      const successor = await tryAcquireDbLock(engine, lockId, 5);
      expect(successor).not.toBeNull();
      expect(successor!.acquisitionToken).not.toBe(oldHandle!.acquisitionToken);

      await oldHandle!.release();

      expect(getAttempts()).toBe(3);
      const snap = await inspectLock(engine, lockId);
      expect(snap).not.toBeNull();
      expect(snap!.acquisition_token).toBe(successor!.acquisitionToken);
      expect(await successor!.refresh()).toBe(true);

      await successor!.release();
      expect(await inspectLock(engine, lockId)).toBeNull();
    }
  });

  test('keeps exit cleanup handler registered during retries and deregisters once release settles', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-cleanup-lifetime-${kind}`;
      let resumeSleep!: () => void;
      let notifyEntered!: () => void;
      const sleepEntered = new Promise<void>((resolve) => { notifyEntered = resolve; });
      const sleepGate = new Promise<void>((resolve) => { resumeSleep = resolve; });

      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
        if (attempt === 1) throw codedError('read ECONNRESET', 'ECONNRESET');
        return realRelease(id, opts);
      });

      const beforeCount = _registeredCleanupCountForTests();
      const handle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: {
          budgetMs: 1_000,
          baseDelayMs: 50,
          maxDelayMs: 200,
          sleep: async () => {
            notifyEntered();
            await sleepGate;
          },
        },
      });
      expect(handle).not.toBeNull();
      expect(_registeredCleanupCountForTests()).toBe(beforeCount + 1);

      const releasePromise = handle!.release();
      await sleepEntered;

      // While retrying across the connection drop, the exit cleanup handler is still active.
      expect(_registeredCleanupCountForTests()).toBe(beforeCount + 1);

      resumeSleep();
      await releasePromise;

      expect(getAttempts()).toBe(2);
      expect(_registeredCleanupCountForTests()).toBe(beforeCount);
      expect(await inspectLock(engine, lockId)).toBeNull();
    }
  });

  test('aborts retry immediately if the pool is closed by this process mid-retry', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-mid-retry-ended-${kind}`;
      const clock = makeFakeClock();
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt) => {
        if (attempt === 1) throw codedError('read ECONNRESET', 'ECONNRESET');
        throw codedError('write CONNECTION_ENDED 127.0.0.1:5432', 'CONNECTION_ENDED');
      });

      const handle = await tryAcquireDbLock(proxy, lockId, 5, {
        releaseRetry: { budgetMs: 15_000, baseDelayMs: 50, maxDelayMs: 200, sleep: clock.sleep, now: clock.now },
      });
      expect(handle).not.toBeNull();

      await expect(handle!.release()).rejects.toThrow(/CONNECTION_ENDED/);
      expect(getAttempts()).toBe(2);
      expect(clock.sleeps).toEqual([50]);

      await engine.releaseCycleLock(lockId, { holderPid: process.pid, acquisitionToken: handle!.acquisitionToken });
    }
  });

  test('withRefreshingLock survives a transient drop during lock release and returns the work result', async () => {
    for (const { engine, kind } of fixtures) {
      const lockId = `test-release-refreshing-lock-${kind}`;
      const { proxy, getAttempts } = withReleaseFaults(engine, async (attempt, realRelease, id, opts) => {
        if (attempt === 1) throw codedError('terminating connection due to administrator command', '57P01');
        return realRelease(id, opts);
      });

      const result = await withRefreshingLock(proxy, lockId, async () => 'cycle-complete', { ttlMinutes: 5 });
      expect(result).toBe('cycle-complete');
      expect(getAttempts()).toBe(2);
      expect(await inspectLock(engine, lockId)).toBeNull();
    }
  });
});
