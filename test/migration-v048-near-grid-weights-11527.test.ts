/**
 * #11527: schema step 48 puts every take weight on the 0.05 grid in one pass.
 *
 * Protects: step 48 rounds `takes.weight` (REAL) to the grid. It skipped any
 * value within 0.001 of a grid point as float noise, so a real near-grid
 * weight such as 0.5005 kept its false precision. The step now compares each
 * weight with the REAL it would write: 0.5005 becomes 0.5, 0.74 becomes 0.75,
 * stored grid points (0.5, 0.55) are left alone, and a second pass rewrites no
 * row.
 * Fails when: the tolerance alone decides (master: 0.5005 survives).
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL. The runner
 * case replays the migrations from version 47 on PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrationSQL, runMigrations } from '../src/core/migrate.ts';
import { v048 } from '../src/core/schema-migrations/v048-takes-weight-round-to-grid.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SLUG = 'notes/orchard-alice-example';
/** row_num → stored weight, then the weight expected after step 48 (both as the REAL reads back, to 4 places). */
const ROWS: Array<[number, number, number]> = [[1, 0.5005, 0.5], [2, 0.5, 0.5], [3, 0.74, 0.75], [4, 0.55, 0.55]];

for (const kind of testBackends()) describe(`#11527 v048 rounds near-grid take weights (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let pageId = 0;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const pgl = new PGLiteEngine();
      await pgl.connect({});
      await pgl.initSchema();
      engine = pgl;
      close = async () => { await pgl.disconnect(); };
    }
    await engine.putPage(SLUG, { type: 'note', title: 'Orchard', compiled_truth: '# Orchard' });
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
    pageId = Number(page!.id);
  }, 120_000);

  afterAll(async () => { await close(); }, 60_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM takes WHERE page_id = $1', [pageId]);
    for (const [row, weight] of ROWS) {
      await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, $2, $3, 'take', 'alice-example', $4::real)`,
        [pageId, row, `orchard take ${row}`, weight]);
    }
  });

  const weights = async () => Object.fromEntries((await engine.executeRaw<{ row_num: number; w: number; v: string }>(
    'SELECT row_num, round(weight::numeric, 4)::float8 AS w, xmin::text AS v FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId]))
    .map(r => [Number(r.row_num), { w: Number(r.w), v: r.v }]));
  const expectedWeights = Object.fromEntries(ROWS.map(([row, , w]) => [row, w]));
  const onlyWeights = (rows: Record<number, { w: number }>) => Object.fromEntries(Object.entries(rows).map(([k, r]) => [Number(k), r.w]));

  test('one pass puts 0.5005 and 0.74 on the grid, keeps 0.5 and 0.55, and a second pass rewrites nothing', async () => {
    const before = await weights();
    await runMigrationSQL(engine, v048, v048.sql);
    const first = await weights();
    expect(onlyWeights(first)).toEqual(expectedWeights);
    expect(first[2]!.v).toBe(before[2]!.v);
    expect(first[4]!.v).toBe(before[4]!.v);
    await runMigrationSQL(engine, v048, v048.sql);
    expect(await weights()).toEqual(first);
  }, 60_000);

  if (kind === 'pglite') {
    test('the runner, replaying from version 47, rounds them on the way to the latest version', async () => {
      await engine.setConfig('version', '47');
      await runMigrations(engine);
      expect(Number(await engine.getConfig('version'))).toBeGreaterThan(48);
      expect(onlyWeights(await weights())).toEqual(expectedWeights);
    }, 300_000);
  }
});
