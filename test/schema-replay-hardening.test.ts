/**
 * GST-7031 unit regression suite:
 *   1. Bounded read-only 40P01 retry (deadlock-retry.ts): retries only 40P01,
 *      never masks 25P02 inside active transactions, honors AbortSignal and
 *      deadlines, never retries non-40P01 errors or capability refusals.
 *   2. Narrowed hasPendingMigrations() catch: returns true only for a missing
 *      `config` table (42P01 or codeless "config table missing"), never on
 *      transient timeouts, deadlocks, connection failures, or other missing tables.
 *   3. Lock-internal schema replay fast-path (schema-replay.ts): skips DDL
 *      only when `ifNeeded: true && !forceReplay && version === newest &&
 *      fingerprint === expected`; refuses client_behind before any DDL.
 *   4. Static schema DDL lock-safety invariants on src/schema.sql and
 *      GUARDED_TABLES (zero bare DROP TRIGGER, zero unguarded ENABLE RLS,
 *      parent-first sources -> pages trigger ordering).
 */
import { describe, expect, test } from 'bun:test';
import { SCHEMA_SQL } from '../src/core/schema-embedded.generated.ts';
import { isDeadlockError, retryReadOnlyOnDeadlock } from '../src/core/deadlock-retry.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveSwapLockTimeoutMs } from '../src/core/facts/fts-index.ts';
import { tryRunPendingMigrations } from '../src/core/migrate.ts';
import { hasPendingMigrations } from '../src/core/migrate-pending.ts';
import { GUARDED_TABLES } from '../src/core/persistence/writer-guard-schema.ts';
import { withSchemaMigrationLock } from '../src/core/schema-migration-lock.ts';
import {
  readSchemaReplayState,
  schemaReplayFingerprint,
  SCHEMA_REPLAY_FINGERPRINT_KEY,
  shouldSkipSchemaReplay,
  stampSchemaReplayIfAtHead,
} from '../src/core/postgres-engine/schema-replay.ts';
import { directPoolProfile, noteDirectPoolLease, setDirectPoolProfile } from '../src/core/direct-pool-profile.ts';
import { CheckoutGauge } from '../src/core/pool-gauge.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { withEnv } from './helpers/with-env.ts';

describe('GST-7031 bounded read-only 40P01 retry', () => {
  test('retries transient SQLSTATE 40P01 up to maxAttempts and succeeds on recovery', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const result = await retryReadOnlyOnDeadlock(
      {},
      async () => {
        attempts++;
        if (attempts < 3) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return 'ok';
      },
      { maxAttempts: 3, baseDelayMs: 40, random: () => 0.5, sleep: async ms => { sleeps.push(ms); } },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([40, 80]);
  });

  test('never retries inside an active transaction (_pageTransaction: true)', async () => {
    let attempts = 0;
    await expect(retryReadOnlyOnDeadlock(
      { _pageTransaction: true },
      async () => {
        attempts++;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      },
      { maxAttempts: 3, sleep: async () => {} },
    )).rejects.toThrow('deadlock detected');
    expect(attempts).toBe(1);
  });

  test('never retries non-40P01 errors or capability refusals', async () => {
    const nonRetryable = [
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
      Object.assign(new Error('relation "pages" does not exist'), { code: '42P01' }),
      new DOMException('aborted', 'AbortError'),
      Object.assign(new Error('refused'), { code: 'engine_capability_missing' }),
    ];
    for (const err of nonRetryable) {
      let attempts = 0;
      await expect(retryReadOnlyOnDeadlock({}, async () => { attempts++; throw err; }, { maxAttempts: 3, sleep: async () => {} })).rejects.toBe(err);
      expect(attempts).toBe(1);
    }
  });

  test('honors AbortSignal and wall-clock deadlineAt without overrunning budget', async () => {
    const ac = new AbortController();
    ac.abort();
    let abortedAttempts = 0;
    await expect(retryReadOnlyOnDeadlock(
      {},
      async () => { abortedAttempts++; throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); },
      { maxAttempts: 3, signal: ac.signal, sleep: async () => {} },
    )).rejects.toThrow('deadlock detected');
    expect(abortedAttempts).toBe(1);

    let clock = 1000;
    const sleeps: number[] = [];
    let deadlineAttempts = 0;
    await expect(retryReadOnlyOnDeadlock(
      {},
      async () => {
        deadlineAttempts++;
        clock += 20;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      },
      {
        maxAttempts: 5,
        baseDelayMs: 100,
        deadlineAt: 1030,
        now: () => clock,
        random: () => 0.5,
        sleep: async ms => { sleeps.push(ms); clock += ms; },
      },
    )).rejects.toThrow('deadlock detected');
    expect(deadlineAttempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test('isDeadlockError rejects other 5-char SQLSTATE codes even if message contains text', () => {
    expect(isDeadlockError({ code: '40P01' })).toBe(true);
    expect(isDeadlockError({ sqlState: '40P01' })).toBe(true);
    expect(isDeadlockError({ code: '57014', message: 'statement timeout (not deadlock detected)' })).toBe(false);
  });
});

describe('GST-7031 hasPendingMigrations catch narrowing', () => {
  const stubEngine = (err: unknown): BrainEngine => ({
    getConfig: async () => { throw err; },
  }) as unknown as BrainEngine;

  test('returns true for missing config table (English, localized, schema-qualified, and codeless 42P01)', async () => {
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('relation "config" does not exist'), { code: '42P01' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('relation "public"."config" does not exist'), { code: '42P01' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('relation "public.config" does not exist'), { code: '42P01', table: '' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('Relation »config« existiert nicht'), { code: '42P01' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(new Error('config table missing')))).toBe(true);
  });

  test('tryRunPendingMigrations returns status error instead of throwing on transient hasPending failure', async () => {
    const transient = Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' });
    const res = await tryRunPendingMigrations(stubEngine(transient), {
      _hooks: { hasPending: async () => { throw transient; }, initSchema: async () => { throw new Error('must not run'); } },
    });
    expect(res).toMatchObject({ status: 'error', error: transient });
  });

  test('propagates transient DB errors, timeouts, deadlocks, and other missing tables instead of triggering DDL replay', async () => {
    const errors = [
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
      Object.assign(new Error('too many connections for role'), { code: '53300' }),
      Object.assign(new Error('relation "pages" does not exist'), { code: '42P01' }),
      new Error('connection terminated unexpectedly'),
      Object.assign(new Error('refused'), { code: 'engine_capability_missing' }),
    ];
    for (const err of errors) {
      await expect(hasPendingMigrations(stubEngine(err))).rejects.toBe(err);
    }
  });
});

describe('GST-7031 lock-internal schema replay fast-path', () => {
  const fp = schemaReplayFingerprint('SELECT 1;');

  test('shouldSkipSchemaReplay skips only when ifNeeded=true, not forceReplay, at head, and fingerprint matches', () => {
    const headState = { present: true, version: 352, fingerprint: fp };
    expect(shouldSkipSchemaReplay(headState, fp, 352, { ifNeeded: true })).toBe(true);
    expect(shouldSkipSchemaReplay(headState, fp, 352, {})).toBe(false);
    expect(shouldSkipSchemaReplay(headState, fp, 352, { ifNeeded: true, forceReplay: true })).toBe(false);
    expect(shouldSkipSchemaReplay({ present: true, version: 351, fingerprint: fp }, fp, 352, { ifNeeded: true })).toBe(false);
    expect(shouldSkipSchemaReplay({ present: true, version: 352, fingerprint: 'stale' }, fp, 352, { ifNeeded: true })).toBe(false);
    expect(shouldSkipSchemaReplay({ present: true, version: 352, fingerprint: null }, fp, 352, { ifNeeded: true })).toBe(false);
    expect(shouldSkipSchemaReplay({ present: false, version: 0, fingerprint: null }, fp, 352, { ifNeeded: true })).toBe(false);
  });

  test('readSchemaReplayState refuses client_behind before any DDL and handles missing/non-numeric config', async () => {
    const behindQuery = async (sql: string) => sql.includes('to_regclass')
      ? [{ present: true }]
      : [{ key: 'version', value: '999' }, { key: SCHEMA_REPLAY_FINGERPRINT_KEY, value: fp }];
    await expect(readSchemaReplayState(behindQuery, 352)).rejects.toMatchObject({ code: 'client_behind' });

    const missingQuery = async () => [{ present: false }];
    expect(await readSchemaReplayState(missingQuery, 352)).toEqual({ present: false, version: 0, fingerprint: null });

    const corruptQuery = async (sql: string) => sql.includes('to_regclass')
      ? [{ present: true }]
      : [{ key: 'version', value: 'not-a-number' }];
    expect(await readSchemaReplayState(corruptQuery, 352)).toEqual({ present: true, version: 0, fingerprint: null });
  });

  test('stampSchemaReplayIfAtHead stamps only when at head and fingerprint differs', async () => {
    const writes: string[] = [];
    const makeQuery = (present: boolean, version: string, existingFp?: string) => async (sql: string) => {
      if (sql.includes('INSERT INTO config')) { writes.push(sql); return []; }
      if (sql.includes('to_regclass')) return [{ present }];
      return [{ key: 'version', value: version }, ...(existingFp ? [{ key: SCHEMA_REPLAY_FINGERPRINT_KEY, value: existingFp }] : [])];
    };
    await stampSchemaReplayIfAtHead({}, makeQuery(false, '352'), fp, 352);
    await stampSchemaReplayIfAtHead({}, makeQuery(true, '351'), fp, 352);
    await stampSchemaReplayIfAtHead({}, makeQuery(true, '352', fp), fp, 352);
    expect(writes).toEqual([]);
    await stampSchemaReplayIfAtHead({}, makeQuery(true, '352', 'stale'), fp, 352);
    expect(writes).toHaveLength(1);
  });

  test('retryReadOnlyOnDeadlock throws immediately without sleeping when remaining <= waitMs or ambient deadline/signal fired', async () => {
    let slept = 0;
    let attempts = 0;
    const err40P01 = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    await expect(retryReadOnlyOnDeadlock({}, async () => { attempts++; throw err40P01; }, {
      baseDelayMs: 50,
      random: () => 0.5,
      now: () => 1_000,
      deadlineAt: 1_020,
      sleep: async () => { slept++; },
    })).rejects.toBe(err40P01);
    expect(attempts).toBe(1);
    expect(slept).toBe(0);

    const ac = new AbortController();
    ac.abort();
    await expect(withRequestSignal(ac.signal, () => retryReadOnlyOnDeadlock({}, async () => { attempts++; throw err40P01; }, {
      sleep: async () => { slept++; },
    }))).rejects.toBe(err40P01);
    expect(slept).toBe(0);

    await expect(withReadDeadline(Date.now() - 10, () => retryReadOnlyOnDeadlock({}, async () => { attempts++; throw err40P01; }, {
      sleep: async () => { slept++; },
    }))).rejects.toBe(err40P01);
    expect(slept).toBe(0);
  });

  test('resolveSwapLockTimeoutMs defaults to 5s when unset and honors explicit GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS', async () => {
    await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: undefined }, async () => {
      expect(resolveSwapLockTimeoutMs()).toBe(5_000);
    });
    await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '15' }, async () => {
      expect(resolveSwapLockTimeoutMs()).toBe(15_000);
    });
  });

  test('withSchemaMigrationLock keeps mutual exclusion after a timed-out tail waiter', async () => {
    const stubEngine = {} as BrainEngine;
    const order: string[] = [];
    let releaseA!: () => void;
    let aEntered!: () => void;
    const aReady = new Promise<void>(resolve => { aEntered = resolve; });

    const pA = withSchemaMigrationLock(stubEngine, async () => {
      order.push('A:start');
      aEntered();
      await new Promise<void>(resolve => { releaseA = resolve; });
      order.push('A:end');
    });
    await aReady;

    await expect(withSchemaMigrationLock(stubEngine, async () => {
      order.push('B:start');
    }, { queueTimeoutMs: 25 })).rejects.toThrow(/Timed out waiting/);

    let cEntered = false;
    const pC = withSchemaMigrationLock(stubEngine, async () => {
      cEntered = true;
      order.push('C:start');
      order.push('C:end');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(cEntered).toBe(false);

    releaseA();
    await Promise.all([pA, pC]);
    expect(cEntered).toBe(true);
    expect(order).toEqual(['A:start', 'A:end', 'C:start', 'C:end']);
  });

  test('withReservedConnection re-checks isDualPoolActive after await cm.ddl() when one_shot promotes mid-await', async () => {
    const prevProfile = directPoolProfile();
    const log: string[] = [];
    const makePool = (label: string, max: number) => ({
      options: { max },
      reserve: async () => {
        log.push(`reserve:${label}`);
        return { unsafe: async () => [], release: () => { log.push(`release:${label}`); } };
      },
    });
    const readPool = makePool('read', 2);
    const directPool = makePool('direct', 1);
    const engine = Object.create(PostgresEngine.prototype) as PostgresEngine;
    Object.defineProperty(engine, 'sql', { get: () => readPool });
    Object.defineProperty(engine, 'checkoutGauge', { value: new CheckoutGauge(), writable: true });
    Object.defineProperty(engine, '_pageTransaction', { value: false });
    Object.defineProperty(engine, 'connectionManager', {
      value: {
        isDualPoolActive: () => directPoolProfile() !== 'one_shot',
        hasDirectDdlRoute: () => true,
        describeMode: () => ({ direct_pool_size: 1 }),
        ddl: async () => {
          noteDirectPoolLease();
          return directPool;
        },
      },
      writable: true,
    });
    setDirectPoolProfile('one_shot');
    try {
      await engine.withReservedConnection(async () => 'ok', { selfContained: true });
      expect(log).toEqual(['reserve:read', 'release:read']);
    } finally {
      setDirectPoolProfile(prevProfile);
    }
  });

  test('withReservedConnection skips isDualPoolActive on ordinary route and inside page transactions', async () => {
    const log: string[] = [];
    const readPool = {
      options: { max: 2 },
      reserve: async () => {
        log.push('reserve:read');
        return { unsafe: async () => [], release: () => { log.push('release:read'); } };
      },
    };
    const makeStub = (inTx: boolean) => {
      const engine = Object.create(PostgresEngine.prototype) as PostgresEngine;
      Object.defineProperty(engine, 'sql', { get: () => readPool });
      Object.defineProperty(engine, 'checkoutGauge', { value: new CheckoutGauge(), writable: true });
      Object.defineProperty(engine, '_pageTransaction', { value: inTx });
      Object.defineProperty(engine, 'connectionManager', {
        value: {
          isDualPoolActive: () => { throw new Error('should not inspect dual-pool state'); },
        },
        writable: true,
      });
      return engine;
    };
    await makeStub(false).withReservedConnection(async () => 'ok', { route: 'ordinary' });
    await makeStub(true).withReservedConnection(async () => 'ok');
    expect(log).toEqual(['reserve:read', 'release:read', 'reserve:read', 'release:read']);
  });
});

describe('GST-7031 schema.sql lock-safety invariants', () => {
  const schemaSql = SCHEMA_SQL;

  test('GUARDED_TABLES and schema.sql order sources triggers before pages triggers', () => {
    expect(GUARDED_TABLES.indexOf('sources')).toBeGreaterThanOrEqual(0);
    expect(GUARDED_TABLES.indexOf('pages')).toBeGreaterThanOrEqual(0);
    expect(GUARDED_TABLES.indexOf('sources')).toBeLessThan(GUARDED_TABLES.indexOf('pages'));

    const sourcesTrg = schemaSql.indexOf('CREATE OR REPLACE TRIGGER git_canonical_sources_count_insert');
    const pagesTrg = schemaSql.indexOf('CREATE OR REPLACE TRIGGER bump_page_generation_trg');
    expect(sourcesTrg).toBeGreaterThan(0);
    expect(pagesTrg).toBeGreaterThan(sourcesTrg);
  });

  test('schema.sql has zero unguarded top-level DROP TRIGGER statements and zero unguarded ENABLE ROW LEVEL SECURITY blocks', () => {
    const lines = schemaSql.split('\n');
    const bareDrops = lines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => /^\s*DROP TRIGGER\b/i.test(line) && !line.startsWith('    DROP TRIGGER IF EXISTS trg_timeline_search_vector'));
    expect(bareDrops).toEqual([]);

    const bareAlters = lines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => /^ALTER TABLE\b/i.test(line));
    expect(bareAlters).toEqual([]);

    const rlsBlocks = [...schemaSql.matchAll(/DO \$rls\$[\s\S]*?END \$rls\$;/g)].map(m => m[0]);
    expect(rlsBlocks.length).toBeGreaterThan(10);
    for (const block of rlsBlocks) {
      expect(block).toContain('NOT c.relrowsecurity');
    }
  });
});
