/**
 * #11970: schema step 80 converts takes resolved with only the legacy boolean
 * after step 43's backfill.
 *
 * Protects: step 43 mapped `resolved_outcome` true/false to `resolved_quality`
 * correct/incorrect once, then added the consistency CHECK. A row written
 * later with the boolean alone passes that CHECK (`NULL = 'correct'` is
 * unknown, which a CHECK accepts) and stays out of the quality index and the
 * scorecard. Step 80 re-creates the CHECK, so it converts those rows first;
 * unresolved rows keep a NULL quality, and partial and unresolvable verdicts
 * stay as they are.
 * Fails when: step 80 widens the CHECK without repeating the conversion
 * (master: both late resolutions keep a NULL quality).
 *
 * The step's SQL runs through runMigrationSQL, as the runner runs it, on PGLite
 * and, when DATABASE_URL is set, on real PostgreSQL; the runner case replays
 * the migrations from version 79 on PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrationSQL, runMigrations } from '../src/core/migrate.ts';
import { v080 } from '../src/core/schema-migrations/v080-takes-unresolvable-quality-v0-37-2-0.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SLUG = 'bets/orchard-alice-example';
/** row_num → [resolved_outcome, resolved_quality] as written, then the quality expected after step 80. */
const ROWS: Array<[number, boolean | null, string | null, string | null]> = [
  [1, true, null, 'correct'],
  [2, false, null, 'incorrect'],
  [3, null, null, null],
  [4, null, 'partial', 'partial'],
  [5, null, 'unresolvable', 'unresolvable'],
  [6, true, 'correct', 'correct'],
];

for (const kind of testBackends()) describe(`#11970 v080 converts late boolean resolutions (${kind})`, () => {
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
    await engine.putPage(SLUG, { type: 'note', title: 'Orchard bets', compiled_truth: '# Orchard bets' });
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
    pageId = Number(page!.id);
  }, 120_000);

  afterAll(async () => { await close(); }, 60_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM takes WHERE page_id = $1', [pageId]);
    for (const [row, outcome, quality] of ROWS) {
      await engine.executeRaw(
        `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_outcome, resolved_quality)
         VALUES ($1, $2, $3, 'bet', 'alice-example', 0.6, $4, $5)`,
        [pageId, row, `orchard bet ${row}`, outcome, quality]);
    }
  });

  const qualities = async () => Object.fromEntries((await engine.executeRaw<{ row_num: number; q: string | null }>(
    'SELECT row_num, resolved_quality AS q FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId])).map(r => [Number(r.row_num), r.q]));
  const expected = Object.fromEntries(ROWS.map(([row, , , q]) => [row, q]));

  test('the step maps true to correct and false to incorrect and leaves the rest', async () => {
    await runMigrationSQL(engine, v080, v080.sql);
    expect(await qualities()).toEqual(expected);
    await runMigrationSQL(engine, v080, v080.sql);
    expect(await qualities()).toEqual(expected);
  }, 60_000);

  if (kind === 'pglite') {
    test('the runner, replaying from version 79, converts them on the way to the latest version', async () => {
      await engine.setConfig('version', '79');
      await runMigrations(engine);
      expect(Number(await engine.getConfig('version'))).toBeGreaterThan(80);
      expect(await qualities()).toEqual(expected);
    }, 300_000);
  }
});
