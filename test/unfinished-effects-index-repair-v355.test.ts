/**
 * Master's v349 (index_unfinished_persistence_effects, #11043) builds the partial index receipt compaction reads. This
 * line had already passed 349 (v350 to v354) when v349 landed on master, and the runner applies only versions above the
 * stored one (src/core/migrate.ts runMigrationsLocked: `m.version > current`), so a brain at 350 or later never built it
 * and compaction scanned every persistence effect. v355 re-runs the same idempotent build; v349 stays so a fresh brain
 * and a master brain at 348 or lower still apply it in order.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a brain at 354 (this line) with no index gets it on upgrade; a brain that has it upgrades with no change;
 *    a brain at 348 (master) applies v349 and then v355 cleanly; a second run applies nothing; the registry names v349
 *    and v355 with the same index; a fresh brain has the index with no extra step.
 *  - Regression: a brain at 350 or later never had `persistence_effects_unfinished`.
 *  - Why existing coverage misses it: test/persistence-compaction-capacity-11043-8810.test.ts checks the index on a
 *    fresh brain, which applies v349 in order.
 *  - Seam: the real registry through `runMigrations` on a brain stamped at each version, on every backend of the lane.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { PERSISTENCE_EFFECT_UNFINISHED_INDEX } from '../src/core/persistence/effect-schema.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const INDEX = PERSISTENCE_EFFECT_UNFINISHED_INDEX.name;

for (const backend of testBackends()) describe(`[${backend}] the unfinished persistence effects index across the v349 / v355 order`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  const definition = async () => (await engine.executeRaw<{ indexdef: string }>(
    'SELECT indexdef FROM pg_indexes WHERE indexname = $1', [INDEX]))[0]?.indexdef ?? null;
  const applied = async () => (await runMigrations(engine)).applied;

  test('the registry names v349 and v355 with the same index build, and the latest is the highest registered', () => {
    const v349 = MIGRATIONS.find(m => m.version === 349)!;
    const v355 = MIGRATIONS.find(m => m.version === 355)!;
    expect(v349.name).toBe('index_unfinished_persistence_effects');
    expect(v355.name).toBe('repair_unfinished_persistence_effects_index');
    expect({ idempotent: v355.idempotent, transaction: v355.transaction, sql: v355.sql }).toEqual({ idempotent: true, transaction: false, sql: '' });
    expect(Math.max(...MIGRATIONS.map(m => m.version))).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBe(355);
  });

  test('a fresh brain has the index', async () => {
    expect(await definition()).toContain("WHERE (state <> 'committed'::text)");
  });

  test('a brain at 354 that never built the index gets it on upgrade, and a second run applies nothing', async () => {
    const fresh = await definition();
    await engine.executeRaw(`DROP INDEX IF EXISTS ${INDEX}`);
    expect(await definition()).toBeNull();
    await engine.setConfig('version', '354');
    expect(await applied()).toBe(1);
    expect(await definition()).toBe(fresh);
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect(await applied()).toBe(0);
  }, 120_000);

  test('a brain at 354 that has the index upgrades with no change', async () => {
    const before = await definition();
    await engine.setConfig('version', '354');
    expect(await applied()).toBe(1);
    expect(await definition()).toBe(before);
  }, 120_000);

  test('a master brain at 348 builds it at v349, and v355 then changes nothing', async () => {
    const fresh = await definition();
    await engine.executeRaw(`DROP INDEX IF EXISTS ${INDEX}`);
    await engine.setConfig('version', '348');
    const above = MIGRATIONS.filter(m => m.version > 348).map(m => m.version);
    expect(above).toContain(349);
    expect(above).toContain(355);
    expect(await applied()).toBe(above.length);
    expect(await definition()).toBe(fresh);
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
  }, 120_000);
});
