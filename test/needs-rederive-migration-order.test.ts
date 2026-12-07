/**
 * #10924: master's v348 (backfill_needs_rederive_source_id) re-homes every needs_rederive mark filed under another
 * source to the source of the row it names. This line had already passed 348 (v350 to v353) when v348 landed on master,
 * and the runner applies only versions above the stored one (src/core/migrate.ts runMigrationsLocked: `m.version > current`),
 * so a brain at 350 or later never ran v348 and a missing lower version is never applied later. v354 re-runs the same
 * idempotent statement; v348 stays so a fresh brain and a master brain at 347 or lower still apply it in order.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after the upgrade of a brain at 353 (this line) a mark filed under another source is under the source of
 *    its row; a brain at 348 (master) upgrades to the latest cleanly; a brain at 347 applies v348 and then v354; the
 *    registry and latest.generated.ts name v348 and v354.
 *  - Regression: a brain at 353 kept a stale mark forever, and deleting the source it was filed under cascaded the mark
 *    away, so the hidden row became readable.
 *  - Why existing coverage misses it: test/purge-cross-source-rederive-10924.test.ts runs v348.sql directly on a current brain.
 *  - Seam: the real registry through `runMigrations` on a brain stamped at each version, on every backend of the lane.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { clearMarkedTakeEmotionalWeightSql, rehomeNeedsRederiveSql } from '../src/core/facts/purge-schema.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const STALE = 'stale-owner-a';

for (const backend of testBackends()) describe(`[${backend}] needs_rederive source repair across the v348 / v354 order`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  let seq = 0;

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ('${STALE}', '${STALE}') ON CONFLICT (id) DO NOTHING`);
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  /** One page, fact and take in `default`, each marked under STALE (as a release before #10924 filed them), plus a cached emotional weight. */
  const seed = async () => {
    const n = ++seq;
    const slug = `synthesis/order-${n}`;
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages(source_id, slug, type, title, compiled_truth, content_hash, emotional_weight)
         VALUES ('default', $1, 'concept', 'Order ${n}', 'body', 'h${n}', 0.7) RETURNING id`, [slug]);
    const [fact] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO facts(source_id, fact, entity_slug, visibility, source) VALUES ('default', 'order fact ${n}', $1, 'world', 'extract') RETURNING id`, [slug]);
    const [take] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO takes(page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, 'order take ${n}', 'take', 'world', 0.5) RETURNING id`, [page!.id]);
    await engine.executeRaw(
      `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', $1, '${STALE}', 'input_purged'),
         ('facts', $2, '${STALE}', 'input_purged'), ('takes', $3, '${STALE}', 'input_purged')
       ON CONFLICT (derived_table, derived_id) DO UPDATE SET source_id = EXCLUDED.source_id`,
      [String(page!.id), String(fact!.id), String(take!.id)]);
    return { pageId: page!.id, ids: [String(page!.id), String(fact!.id), String(take!.id)] };
  };
  const owners = async (ids: string[]) => (await engine.executeRaw<{ derived_table: string; source_id: string }>(
    'SELECT derived_table, source_id FROM needs_rederive WHERE derived_id = ANY($1::text[]) ORDER BY derived_table', [ids])).map(r => `${r.derived_table}=${r.source_id}`);
  const weight = async (pageId: number) => Number((await engine.executeRaw<{ emotional_weight: number }>('SELECT emotional_weight FROM pages WHERE id = $1', [pageId]))[0]!.emotional_weight);
  const STALE_OWNERS = [`facts=${STALE}`, `pages=${STALE}`, `takes=${STALE}`];
  const HOME_OWNERS = ['facts=default', 'pages=default', 'takes=default'];
  const stamp = async (version: number) => { await engine.setConfig('version', String(version)); };

  test('(d) the registry and latest.generated.ts name v348 and v354, v349 is master\'s unrelated index, and the latest is the highest registered', () => {
    const versions = MIGRATIONS.map(m => m.version);
    expect(versions).toContain(348);
    expect(versions).toContain(354);
    // master's 349 (#11043) filled the gap with an unrelated index; it does not touch needs_rederive.
    expect(MIGRATIONS.find(m => m.version === 349)?.name).toBe('index_unfinished_persistence_effects');
    expect(Math.max(...versions)).toBe(LATEST_SCHEMA_VERSION);
    // v355 re-runs master's v349 index build for a brain already past 349 (test/unfinished-effects-index-repair-v355.test.ts).
    expect(LATEST_SCHEMA_VERSION).toBe(355);
    const v348 = MIGRATIONS.find(m => m.version === 348)!;
    const v354 = MIGRATIONS.find(m => m.version === 354)!;
    expect(v348.name).toBe('backfill_needs_rederive_source_id');
    expect(v354.name).toBe('repair_needs_rederive_source_id');
    expect(v354.sql).toBe(v348.sql);
    // Both are built from the same purge-schema builders, so the two statements cannot drift apart.
    expect(v354.sql).toBe(`WITH rehomed AS (${rehomeNeedsRederiveSql()} RETURNING 1) ${clearMarkedTakeEmotionalWeightSql()}`);
    expect(v348.idempotent && v354.idempotent).toBe(true);
  });

  test('(a) a fresh brain is at the latest version and a second run applies nothing; a brain at 347 applies v348 then v354 in order', async () => {
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect((await runMigrations(engine)).applied).toBe(0);
    const marks = await seed();
    await stamp(347);
    const run = await runMigrations(engine);
    // v348, master's v349 index, v350, v351, v352, v353, v354 and v355: the repair runs and the brain ends at the latest.
    expect(run.applied).toBe(MIGRATIONS.filter(m => m.version > 347).length);
    expect(run.applied).toBe(8); // 348, master's 349 index, 350 to 355
    expect(await owners(marks.ids)).toEqual(HOME_OWNERS);
    expect(await weight(marks.pageId)).toBe(0);
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect((await runMigrations(engine)).applied).toBe(0);
  }, 180_000);

  test('(b) a brain at 353 skips v348 (the runner applies only versions above the stored one) and gets the repair through v354 alone', async () => {
    const marks = await seed();
    await stamp(353);
    // The runner's filter: the pending migrations are 354 and 355 (the index repair), and v348 is not pending though it was
    // never applied here.
    expect([...MIGRATIONS].sort((a, b) => a.version - b.version).filter(m => m.version > 353).map(m => m.version)).toEqual([354, 355]);
    expect(await owners(marks.ids)).toEqual(STALE_OWNERS);
    const run = await runMigrations(engine);
    expect(run.applied).toBe(2);
    expect(await owners(marks.ids)).toEqual(HOME_OWNERS);
    expect(await weight(marks.pageId)).toBe(0);
    expect(await engine.getConfig('version')).toBe('355');
    // A stale mark filed after the repair is not touched by a rerun at 355: only a migration at a higher version runs.
    const later = await seed();
    expect((await runMigrations(engine)).applied).toBe(0);
    expect(await owners(later.ids)).toEqual(STALE_OWNERS);
    await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_id = ANY($1::text[])`, [later.ids]);
  }, 180_000);

  test('(c) a master brain at 348 upgrades to the latest cleanly, keeping the marks v348 already re-homed and leaving a mark whose row is gone alone', async () => {
    const marks = await seed();
    await engine.executeRaw(`UPDATE needs_rederive SET source_id = 'default' WHERE derived_id = ANY($1::text[])`, [marks.ids]);
    await engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', '2000000000', '${STALE}', 'input_purged')
      ON CONFLICT (derived_table, derived_id) DO NOTHING`);
    await stamp(348);
    const run = await runMigrations(engine);
    expect(run.applied).toBe(MIGRATIONS.filter(m => m.version > 348).length);
    expect(run.applied).toBe(7); // master's 349 index, 350 to 355
    expect(await owners(marks.ids)).toEqual(HOME_OWNERS);
    expect(await owners(['2000000000'])).toEqual([`pages=${STALE}`]);
    expect(await engine.getConfig('version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect((await runMigrations(engine)).applied).toBe(0);
    await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_id = '2000000000'`);
  }, 180_000);
  test('(e) running v354 again on a repaired brain is a no-op: marks, cached weights and the stored version are unchanged', async () => {
    const marks = await seed();
    await stamp(353);
    await runMigrations(engine);
    const v354 = MIGRATIONS.find(m => m.version === 354)!;
    const snapshot = async () => JSON.stringify([
      await engine.executeRaw('SELECT derived_table, derived_id, source_id, reason FROM needs_rederive ORDER BY derived_table, derived_id'),
      await engine.executeRaw('SELECT id, emotional_weight FROM pages ORDER BY id'),
    ]);
    const before = await snapshot();
    await engine.executeRaw(v354.sql!);
    await engine.executeRaw(v354.sql!);
    expect(await snapshot()).toBe(before);
    expect(await owners(marks.ids)).toEqual(HOME_OWNERS);
    expect(await engine.getConfig('version')).toBe('355');
    expect((await runMigrations(engine)).applied).toBe(0);
  }, 180_000);
});
