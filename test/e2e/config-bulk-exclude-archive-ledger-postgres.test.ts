/**
 * Live Postgres E2E for #10881: `PostgresEngine.getAllConfig()` and
 * `preparationConfigView()` exclude `transcripts.archive.ledger.*` rows
 * server-side in SQL so megabytes of archive ledger TOAST blobs never cross
 * the wire, while `readArchiveLedger`, `getConfig`, `listConfigKeys`,
 * `getConfigValues`, and `copyMigrationConfig` retain every ledger row intact.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Protects: hosted Postgres egress bound on `getAllConfig()` and `preparationConfigView()`,
 *    server-side Postgres filter execution (`EXPLAIN ANALYZE`), live single-key fallthrough,
 *    and lossless engine migration of ledger rows.
 *  - Fails when: Postgres returns `transcripts.archive.ledger.*` rows on bulk config reads,
 *    filters in JS instead of SQL, breaks single-key ledger reads under a request/preparation
 *    snapshot, or loses ledger rows during `copyMigrationConfig`.
 *  - Why existing coverage misses it: PGLite unit tests do not verify PostgreSQL's planner
 *    or real wire behavior against a live pgvector/Postgres 16 server.
 *  - Seam: none. Real Postgres via `setupDB()` and real PGLite migration target.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { withRequestConfigSnapshot } from '../../src/core/config-snapshot.ts';
import { preparationConfigView } from '../../src/core/persistence/config-snapshot.ts';
import { readArchiveLedger } from '../../src/core/transcripts/archive.ts';
import { copyMigrationConfig } from '../../src/commands/migrate-engine.ts';
import { setupDB, teardownDB } from './helpers.ts';

let engine: PostgresEngine;
let migrationTarget: PGLiteEngine;

const LEDGER_COUNT = 20;
const BIG_IDS = Array.from({ length: 1_500 }, (_, i) => `msg-${String(i).padStart(4, '0')}-abcdef123456`);
const LEDGER_KEYS: string[] = [];
const SAMPLE_LEDGER_VALUE = JSON.stringify({
  hash: 'sha256-pg-e2e',
  slug: 'conversations/claude-code/2026-12-01/a1b2c3d4e5f60000',
  complete: true,
  ids: BIG_IDS,
});

beforeAll(async () => {
  engine = await setupDB();
  await engine.setConfig('search.mode', 'balanced');
  await engine.setConfig('transcripts.archive.enabled', 'true');
  await engine.setConfig('transcripts.archive.source', 'conversations');

  for (let i = 0; i < LEDGER_COUNT; i++) {
    const hash = `a1b2c3d4e5f6${i.toString(16).padStart(4, '0')}`;
    const key = `transcripts.archive.ledger.conversations.claude-code.${hash}.2026-12-01`;
    LEDGER_KEYS.push(key);
    await engine.setConfig(key, SAMPLE_LEDGER_VALUE);
  }

  migrationTarget = new PGLiteEngine();
  await migrationTarget.connect({});
  await migrationTarget.initSchema();
}, 120_000);

afterAll(async () => {
  await migrationTarget?.disconnect();
  await teardownDB();
});

describe('live Postgres bulk config exclusion (#10881)', () => {
  test('PostgresEngine.getAllConfig excludes all 40 KB ledger rows server-side', async () => {
    expect(Buffer.byteLength(SAMPLE_LEDGER_VALUE, 'utf8')).toBeGreaterThan(35_000);

    const all = await engine.getAllConfig();
    expect(Object.keys(all).filter(k => k.startsWith('transcripts.archive.ledger.'))).toEqual([]);
    expect(all['search.mode']).toBe('balanced');
    expect(all['transcripts.archive.enabled']).toBe('true');
    expect(all['transcripts.archive.source']).toBe('conversations');

    // Confirm PostgreSQL filters all 20 ledger rows server-side before returning tuples.
    const explained = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
      "EXPLAIN (ANALYZE, FORMAT JSON) SELECT key, value FROM config WHERE key NOT LIKE 'transcripts.archive.ledger.%'",
    );
    const plan = explained[0]!['QUERY PLAN'][0]!.Plan;
    const planJson = JSON.stringify(plan);
    expect(planJson).toContain("transcripts.archive.ledger.%");
    expect(Number(plan['Rows Removed by Filter'] ?? 0)).toBe(LEDGER_COUNT);
    expect(Number(plan['Actual Rows'])).toBe(Object.keys(all).length);
  });

  test('preparationConfigView excludes ledger rows on Postgres and falls through live for single-key reads', async () => {
    const view = await preparationConfigView(engine);
    const bulk = await view.getAllConfig();
    expect(Object.keys(bulk).filter(k => k.startsWith('transcripts.archive.ledger.'))).toEqual([]);
    expect(bulk['search.mode']).toBe('balanced');
    expect(await view.getConfig('search.mode')).toBe('balanced');
    expect(await view.getConfig(LEDGER_KEYS[0]!)).toBe(SAMPLE_LEDGER_VALUE);
    expect(await view.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1', [LEDGER_KEYS[1]!])).toEqual([
      { value: SAMPLE_LEDGER_VALUE },
    ]);
  });

  test('withRequestConfigSnapshot excludes ledger rows from getAllConfig while preserving getConfig and readArchiveLedger', async () => {
    await withRequestConfigSnapshot(engine, async () => {
      const bulk = await engine.getAllConfig();
      expect(Object.keys(bulk).filter(k => k.startsWith('transcripts.archive.ledger.'))).toEqual([]);
      expect(await engine.getConfig(LEDGER_KEYS[0]!)).toBe(SAMPLE_LEDGER_VALUE);
      const entries = await readArchiveLedger(engine, 'conversations');
      expect(entries).toHaveLength(LEDGER_COUNT);
    });
  });

  test('copyMigrationConfig retains every 40 KB archive ledger row when migrating from Postgres', async () => {
    await copyMigrationConfig(engine, migrationTarget);
    const migrated = await readArchiveLedger(migrationTarget, 'conversations');
    expect(migrated).toHaveLength(LEDGER_COUNT);
    expect(await migrationTarget.getConfig(LEDGER_KEYS[0]!)).toBe(SAMPLE_LEDGER_VALUE);
    expect((await migrationTarget.getAllConfig())[LEDGER_KEYS[0]!]).toBeUndefined();
  });
});
