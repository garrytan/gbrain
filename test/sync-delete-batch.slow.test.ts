/**
 * v0.41.19.0 — sync delete batched perf gate
 *
 * `.slow.test.ts` keeps this OUT of the fast parallel loop (per CLAUDE.md
 * test taxonomy). Run via `bun run test:slow`. Pins the headline perf
 * promise: a 10K-page delete on PGLite works in batches and stays cheap.
 *
 * How long that takes depends on the machine (a CI runner took over the 5 s
 * this file used to allow), so each loop is judged twice against work done on
 * the same machine next to it:
 * - batches of one page, on the same table: a page in a full batch costs less
 *   than half of a page on its own. A batch that works page by page fails it.
 * - plain SQL that touches no page: the 10K pages cost less than 35 runs of
 *   it. A delete that got slower at every batch size, or that slows down with
 *   the pages already gone, fails it.
 *
 * The same machinery on Postgres + pgbouncer is faster per-batch (no WASM
 * overhead, real index-backed scans). PGLite is the lower bound; if this
 * passes there, production wins by a wider margin.
 *
 * The delete loop is timed in thread CPU time (PGLite runs on this thread),
 * which measures the work rather than how long the scheduler made it wait.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DELETE_BATCH_SIZE } from '../src/core/engine-constants.ts';
import { cpuMsAsync } from './helpers/cpu-time.ts';

const N = 10_000;
let engine: PGLiteEngine;

const ALONE = 50;
const PLAIN_SQL_RUNS = 5;
const MAX_PLAIN_SQL_RUNS = 35;
type DeleteBatch = (slugs: string[], opts: { sourceId: string }) => Promise<string[]>;

/** Deletes the N `prefix` pages in full batches and judges the thread CPU against the two yardsticks (see the top). */
async function expectCheapBatches(name: string, prefix: string, alone: string, call: DeleteBatch): Promise<void> {
  const timed = async (slugs: string[], size: number) => {
    let deleted = 0;
    const ms = await cpuMsAsync(async () => {
      for (let i = 0; i < slugs.length; i += size) deleted += (await call(slugs.slice(i, i + size), { sourceId: 'default' })).length;
    });
    expect(deleted).toBe(slugs.length);
    return ms;
  };
  const plainSql = async () => (await cpuMsAsync(async () => {
    for (let run = 0; run < PLAIN_SQL_RUNS; run++) {
      await engine.executeRaw('SELECT count(*) FROM (SELECT md5(g::text) AS m FROM generate_series(1, 200000) g ORDER BY 1) t');
    }
  })) / PLAIN_SQL_RUNS;

  const pageAlone = await timed(slugsOf(alone, ALONE), 1) / ALONE;
  const before = await plainSql();
  const elapsed = await timed(slugsOf(prefix, N), DELETE_BATCH_SIZE);
  const plain = (before + await plainSql()) / 2;
  process.stderr.write(`[sync-delete-batch perf] ${name}: 10K pages in ${elapsed.toFixed(0)}ms of thread CPU, ${(elapsed / plain).toFixed(1)} runs of plain SQL (${plain.toFixed(0)}ms); a page in a full batch costs ${(elapsed / N / pageAlone).toFixed(3)} of one alone (${pageAlone.toFixed(2)}ms)\n`);
  expect(elapsed / N).toBeLessThan(pageAlone / 2);
  expect(elapsed).toBeLessThan(MAX_PLAIN_SQL_RUNS * plain);
}

const slugsOf = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

const seed = (prefix: string, from: number, to: number) => engine.executeRaw(
  `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
   SELECT 'default', '${prefix}' || g, 'note', '${prefix}' || g, 'body', '', '{}'::jsonb
   FROM generate_series(${from}, ${to}) g`,
);

// Both fixtures are seeded once, here, so each test's 30 s budget covers only
// its delete loop. The first rows are ANALYZEd before the bulk insert: on an
// empty table bump_page_generation_fn's cached MAX(generation) plan is a seq
// scan, which makes a fresh-session 10K-row seed quadratic (~6 s of CPU
// instead of ~0.8 s).
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await seed('perf/page-', 0, 99);
  await engine.executeRaw('ANALYZE pages');
  await seed('perf/page-', 100, N - 1);
  await seed('perf/soft-', 0, N - 1);
  await seed('perf/alone-hard-', 0, ALONE - 1);
  await seed('perf/alone-soft-', 0, ALONE - 1);
});

afterAll(async () => {
  await engine.disconnect();
});

test('10K-page batched delete stays cheap on PGLite', async () => {
  // Confirm seed.
  const countRows = await engine.executeRaw<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM pages WHERE slug LIKE 'perf/page-%'`,
  );
  expect(Number(countRows[0].c)).toBe(N);

  // Batched delete, mirroring the sync loop's chunking.
  await expectCheapBatches('hard delete', 'perf/page-', 'perf/alone-hard-', (slugs, opts) => engine.deletePages(slugs, opts));
}, 30_000);

test('#4587: 10K-page batched SOFT delete stays cheap on PGLite', async () => {
  // Sync's delete lanes now run softDeletePages (UPDATE ... deleted_at),
  // so the loop's perf promise moves with them — same gate, same chunking.
  await expectCheapBatches('soft delete', 'perf/soft-', 'perf/alone-soft-', (slugs, opts) => engine.softDeletePages(slugs, opts));

  // Idempotency at scale: a full re-run flips nothing (deleted_at IS NULL).
  const allSlugs = slugsOf('perf/soft-', N);
  let reFlipped = 0;
  for (let i = 0; i < allSlugs.length; i += DELETE_BATCH_SIZE) {
    reFlipped += (await engine.softDeletePages(allSlugs.slice(i, i + DELETE_BATCH_SIZE), { sourceId: 'default' })).length;
  }
  expect(reFlipped).toBe(0);
}, 30_000);
