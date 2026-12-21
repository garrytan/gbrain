/**
 * Facts drain daily-budget state persistence on real PostgreSQL 16 (#12326).
 * Verifies zero-schema-migration config-row persistence of facts.drain_state:
 * 20+ zero-spend deferrals never evict 24h spend, >200 spending runs stay
 * strictly bounded while preserving total 24h spend, and Postgres engines
 * remain not_applicable for the PGLite-only automatic drain loop.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  FACTS_DRAIN_STATE_KEY,
  __resetFactsDrainNoticesForTests,
  dailySpentUsd,
  readFactsDrainState,
  readFactsDrainStatus,
  runFactsDrain,
  writeFactsDrainState,
  type FactsDrainRunRecord,
  type FactsDrainState,
} from '../../src/core/facts/drain.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';

async function onPostgres(fn: (db: BrainEngine) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-facts-drain-pg-'));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const { engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      try { await fn(engine); } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

function makeRun(overrides: Partial<FactsDrainRunRecord>): FactsDrainRunRecord {
  const iso = new Date().toISOString();
  return {
    owner: 'serve',
    started_at: iso,
    finished_at: iso,
    outcome: 'daily_budget_exhausted',
    completed: 0,
    failed: 0,
    deferred: 0,
    facts_inserted: 0,
    spent_usd: 0,
    unpriced_calls: 0,
    backlog_before: 100,
    backlog_after: 100,
    model: 'anthropic:claude-sonnet-4-6',
    error: { code: 'facts_drain_deferred', reason: 'daily_budget_exhausted', message: 'daily budget exhausted' },
    ...overrides,
  };
}

describe('facts.drain_state daily-budget persistence on PostgreSQL (#12326)', () => {
  afterEach(() => { __resetFactsDrainNoticesForTests(); });
  afterAll(() => { __resetFactsDrainNoticesForTests(); });
  test('20+ zero-spend deferrals round-tripped through Postgres config never evict 24h spend', () => onPostgres(async db => {
    const now = Date.now();
    let state: FactsDrainState = {
      version: 1,
      first_run_reported_at: new Date(now - 3600_000).toISOString(),
      runs: [
        makeRun({ started_at: new Date(now - 2 * 3600_000).toISOString(), finished_at: new Date(now - 2 * 3600_000 + 2000).toISOString(), outcome: 'max_jobs', completed: 50, spent_usd: 0.30, error: undefined }),
        makeRun({ started_at: new Date(now - 3600_000).toISOString(), finished_at: new Date(now - 3600_000 + 2000).toISOString(), outcome: 'daily_budget_exhausted', completed: 22, spent_usd: 0.13, error: { code: 'facts_drain_deferred', reason: 'daily_budget_exhausted', message: 'cap reached' } }),
      ],
    };
    await writeFactsDrainState(db, state);

    for (let i = 0; i < 40; i++) {
      state = await readFactsDrainState(db);
      state.runs.push(makeRun({
        started_at: new Date(now - (40 - i) * 60_000).toISOString(),
        finished_at: new Date(now - (40 - i) * 60_000 + 1000).toISOString(),
      }));
      await writeFactsDrainState(db, state);
    }

    const reloaded = await readFactsDrainState(db);
    expect(dailySpentUsd(reloaded, now)).toBeCloseTo(0.43, 6);
    expect(reloaded.runs.length).toBeLessThanOrEqual(3);

    // Postgres remains not_applicable for the PGLite-only automatic drain loop.
    expect((await runFactsDrain(db, { owner: 'serve' })).outcome).toBe('not_applicable');
    expect((await readFactsDrainStatus(db, now)).health).toBe('not_applicable');
  }), 120_000);

  test('300 spending runs in 24h round-trip through Postgres config with bounded size and preserved total spend', () => onPostgres(async db => {
    const now = Date.now();
    let state: FactsDrainState = { version: 1, runs: [] };
    for (let i = 0; i < 300; i++) {
      state.runs.push(makeRun({
        outcome: 'drained',
        completed: 1,
        spent_usd: 0.015,
        started_at: new Date(now - (300 - i) * 60_000).toISOString(),
        finished_at: new Date(now - (300 - i) * 60_000 + 500).toISOString(),
        error: undefined,
      }));
      await writeFactsDrainState(db, state);
      state = await readFactsDrainState(db);
    }

    expect(dailySpentUsd(state, now)).toBeCloseTo(4.50, 6);
    expect(state.runs.length).toBeLessThanOrEqual(220);
    const raw = await db.getConfig(FACTS_DRAIN_STATE_KEY);
    expect(raw).not.toBeNull();
    expect(raw!.length).toBeLessThan(96 * 1024);
    expect(dailySpentUsd(state, now + 24 * 3600_000 + 10 * 60_000)).toBe(0);
  }), 120_000);
});
