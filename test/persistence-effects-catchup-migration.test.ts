/** A brain already above master's v349 must still build its unfinished-effects index on upgrade. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`[${backend}] unfinished persistence effects index catch-up`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  for (const version of [350, 351, 352, 353, 354]) test(`a brain stamped ${version} without v349's index catches up, and a second upgrade does nothing`, async () => {
    await engine.executeRaw('DROP INDEX IF EXISTS persistence_effects_unfinished');
    await engine.setConfig('version', String(version));
    const indexes = () => engine.executeRaw<{ indexdef: string; indisvalid: boolean }>(
      `SELECT indexdef, indisvalid FROM pg_indexes JOIN pg_index ON indexrelid = (schemaname || '.' || indexname)::regclass
       WHERE indexname = 'persistence_effects_unfinished'`);
    expect(await indexes()).toEqual([]);
    const first = await runMigrations(engine);
    const rows = await indexes();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisvalid).toBe(true);
    expect(rows[0]!.indexdef).toContain('(request_id)');
    expect(rows[0]!.indexdef).toContain("state <> 'committed'");
    expect(first.applied).toBe(LATEST_SCHEMA_VERSION - version);
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect((await runMigrations(engine)).applied).toBe(0);
    expect(await indexes()).toEqual(rows);
  }, 120_000);
});
