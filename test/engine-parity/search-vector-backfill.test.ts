/**
 * BrainEngine parity: `backfillSearchVectors`, the keyword-index rebuild loop that `gbrain reindex-search-vector`
 * and the migration backfills run (src/core/search-vector-backfill.ts on the SQL engines).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through
 *    test/engine-parity/harness.ts) one pass returns the number of rows it covered, reports that number through
 *    `tick`, starts after a saved `backfill.<checkpoint>.last_id` cursor, and leaves the checkpoint at or past the
 *    highest id it saw (a range step past it). `range` bounds each id window.
 *  - Regression: the Rust engine used to return 0 at once: a resumed pass, a progress bar and the row count the
 *    reindex report prints all read as "nothing to do" while the SQL engines walked the table.
 *  - Why existing coverage misses it: link-temporal.test.ts runs the whole reindex command, which ignores the backfill's
 *    return value, its ticks and its checkpoint.
 *  - Seam: none. Typed members only. Row ids are serial and engine-dependent, so every case reads them back through
 *    getPage / getChunks and compares counts and the shape of the checkpoint, never its value.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const SLUGS = ['notes/a', 'notes/b', 'notes/c', 'notes/d', 'notes/e'];

function page(title: string): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '' };
}

async function seed(engine: BrainEngine, slugs: string[]): Promise<number[]> {
  for (const slug of slugs) await engine.putPage(slug, page(slug));
  const ids: number[] = [];
  for (const slug of slugs) ids.push((await engine.getPage(slug))!.id);
  return ids.sort((a, b) => a - b);
}

/** One pass with a checkpoint of its own; `range` reaches the engine as a runtime option, as the migrations pass it. */
async function pass(engine: BrainEngine, target: 'pages' | 'chunks', checkpoint: string, extra: { range?: number; saved?: number } = {}) {
  if (extra.saved !== undefined) await engine.setConfig(`backfill.${checkpoint}.last_id`, String(extra.saved));
  const ticks: number[] = [];
  const opts = { lang: 'english', checkpoint, tick: (n: number) => ticks.push(n), ...(extra.range !== undefined ? { range: extra.range } : {}) };
  const rows = await engine.backfillSearchVectors(target, opts);
  const cursor = Number(await engine.getConfig(`backfill.${checkpoint}.last_id`));
  return { rows, ticked: ticks.reduce((a, b) => a + b, 0), cursor };
}

describe('backfillSearchVectors', () => {
  parityTest('pages: a pass returns the rows it covered, ticks the same number and leaves the checkpoint past the highest id',
    { methods: ['putPage', 'getPage', 'backfillSearchVectors', 'getConfig', 'softDeletePage'] },
    async (engine) => {
      const ids = await seed(engine, SLUGS);
      await engine.softDeletePage('notes/e');
      const r = await pass(engine, 'pages', 'parity-pages');
      expect(r.cursor).toBeGreaterThanOrEqual(ids[ids.length - 1]!);
      return { rows: r.rows, ticked: r.ticked };
    },
  );

  parityTest('pages: a saved cursor makes the pass start after it', { methods: ['putPage', 'getPage', 'backfillSearchVectors', 'getConfig', 'setConfig'] }, async (engine) => {
    const ids = await seed(engine, SLUGS);
    const r = await pass(engine, 'pages', 'parity-resume', { saved: ids[1]! });
    expect(r.cursor).toBeGreaterThanOrEqual(ids[ids.length - 1]!);
    const done = await pass(engine, 'pages', 'parity-resume', { saved: ids[ids.length - 1]! });
    return { resumed: { rows: r.rows, ticked: r.ticked }, finished: { rows: done.rows, ticked: done.ticked }, expected: ids.length - 2 };
  });

  parityTest('pages: a fractional saved cursor is read as the SQL range comparison does (ids above it, whole ids only)', { methods: ['putPage', 'getPage', 'backfillSearchVectors', 'getConfig', 'setConfig'] }, async (engine) => {
    const ids = await seed(engine, SLUGS);
    // `id > 0.5` and `id > ids[1] - 0.5` select whole ids: the first id's window starts at 0.5, the second's at ids[1] - 0.5.
    const fromStart = await pass(engine, 'pages', 'parity-fraction-start', { saved: 0.5 });
    const fromSecond = await pass(engine, 'pages', 'parity-fraction-second', { saved: ids[1]! - 0.5 });
    expect(fromStart.cursor).toBeGreaterThanOrEqual(ids[ids.length - 1]!);
    expect(fromSecond.cursor).toBeGreaterThanOrEqual(ids[ids.length - 1]!);
    return { fromStart: { rows: fromStart.rows, ticked: fromStart.ticked }, fromSecond: { rows: fromSecond.rows, ticked: fromSecond.ticked }, expected: [ids.length, ids.length - 1] };
  });

  parityTest('pages: a small range walks the table in windows and still covers every row once', { methods: ['putPage', 'getPage', 'backfillSearchVectors', 'getConfig', 'setConfig'] }, async (engine) => {
    const ids = await seed(engine, SLUGS);
    const hi = ids[ids.length - 1]!;
    const r = await pass(engine, 'pages', 'parity-range', { range: 2, saved: ids[0]! - 1 });
    // The loop stops at the first cursor that reaches the highest id, a window step at most past it.
    expect(r.cursor).toBeGreaterThanOrEqual(hi);
    expect(r.cursor).toBeLessThan(hi + 2 + (ids[0]! - 1));
    return { rows: r.rows, ticked: r.ticked };
  });

  parityTest('chunks: a pass returns the chunk rows it covered and resumes after a saved cursor', { methods: ['putPage', 'sealChunks', 'getChunks', 'backfillSearchVectors', 'getConfig', 'setConfig'] }, async (engine) => {
    await seed(engine, ['notes/a', 'notes/b', 'notes/c']);
    await installChunks(engine, 'notes/a', [chunk(0, 'alpha one'), chunk(1, 'alpha two')]);
    await installChunks(engine, 'notes/c', [chunk(0, 'gamma one')]);
    const ids = [...(await engine.getChunks('notes/a')), ...(await engine.getChunks('notes/c'))].map(c => c.id).sort((a, b) => a - b);
    expect(ids).toHaveLength(3);
    const all = await pass(engine, 'chunks', 'parity-chunks');
    expect(all.cursor).toBeGreaterThanOrEqual(ids[2]!);
    const resumed = await pass(engine, 'chunks', 'parity-chunks-resume', { saved: ids[0]! });
    return { all: { rows: all.rows, ticked: all.ticked }, resumed: { rows: resumed.rows, ticked: resumed.ticked } };
  });

  parityTest('pages: a rebuild after an unchanged put keeps a takes fence out of the keyword index, as the sanitized timeline does',
    { methods: ['putPage', 'sealChunks', 'backfillSearchVectors', 'getConfig', 'searchTitles'] },
    async (engine) => {
      const input: PageInput = {
        type: 'note',
        title: 'Fenced timeline',
        compiled_truth: 'Fenced timeline body',
        timeline: '- 2026-01-01: shipped\n<!--- gbrain:takes:begin -->\n| 1 | zorbluxquine private view |\n<!--- gbrain:takes:end -->\n',
      };
      await engine.putPage('notes/fenced', input);
      await installChunks(engine, 'notes/fenced', [chunk(0, 'ordinary body text')]);
      await engine.putPage('notes/fenced', input); // an unchanged put
      await pass(engine, 'pages', 'parity-fenced');
      const fenced = await engine.searchTitles('zorbluxquine');
      const plain = await engine.searchTitles('shipped');
      return { fenced: fenced.map((r) => r.slug), plain: plain.map((r) => r.slug) };
    },
  );

  parityTest('an empty brain covers nothing and ticks nothing', { methods: ['backfillSearchVectors', 'getConfig'] }, async (engine) => {
    const pages = await pass(engine, 'pages', 'parity-empty-pages');
    const chunks = await pass(engine, 'chunks', 'parity-empty-chunks');
    return { pages: { rows: pages.rows, ticked: pages.ticked }, chunks: { rows: chunks.rows, ticked: chunks.ticked } };
  });
});
