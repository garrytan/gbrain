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
import { hasPendingMigrations } from '../src/core/migrate-pending.ts';
import { GUARDED_TABLES } from '../src/core/persistence/writer-guard-schema.ts';
import {
  readSchemaReplayState,
  schemaReplayFingerprint,
  SCHEMA_REPLAY_FINGERPRINT_KEY,
  shouldSkipSchemaReplay,
} from '../src/core/postgres-engine/schema-replay.ts';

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
    expect(sleeps).toEqual([10]);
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

  test('returns true for missing config table (42P01 and codeless stub)', async () => {
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('relation "config" does not exist'), { code: '42P01' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(Object.assign(new Error('relation "public.config" does not exist'), { code: '42P01' })))).toBe(true);
    expect(await hasPendingMigrations(stubEngine(new Error('config table missing')))).toBe(true);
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

  test('readSchemaReplayState refuses client_behind before any DDL', async () => {
    const query = async (sql: string) => sql.includes('to_regclass')
      ? [{ present: true }]
      : [{ key: 'version', value: '999' }, { key: SCHEMA_REPLAY_FINGERPRINT_KEY, value: fp }];
    await expect(readSchemaReplayState(query, 352)).rejects.toMatchObject({ code: 'client_behind' });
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

    const rlsBlocks = [...schemaSql.matchAll(/DO \$rls\$[\s\S]*?END \$rls\$;/g)].map(m => m[0]);
    expect(rlsBlocks.length).toBeGreaterThan(10);
    for (const block of rlsBlocks) {
      expect(block).toContain('NOT c.relrowsecurity');
    }
  });
});
