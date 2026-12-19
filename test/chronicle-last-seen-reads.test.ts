/**
 * chronicle_last_seen reads the rows of the entity's own page and of the event pages that name it, not every timeline
 * row in the brain. The single OR across the entity page and the event `who` walked the timeline newest first until a
 * row matched, so an entity last seen long ago cost a read of the whole timeline (1.3 s per call at 200,000 pages).
 * Counts come from pg_stat_user_tables after a forced stats flush. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const OTHERS = 300;
const ROWS_EACH = 10;

describe('chronicle_last_seen reads only the rows that can match', () => {
  let engine: PGLiteEngine;
  const rowsRead = async () => {
    await engine.executeRaw('SELECT pg_stat_force_next_flush()');
    const [row] = await engine.executeRaw<{ n: string }>(
      `SELECT (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::text AS n FROM pg_stat_user_tables WHERE relname = 'timeline_entries'`);
    return Number(row!.n);
  };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const page = (slug: string) => engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Person.', timeline: '', frontmatter: {} } as never);
    for (let i = 0; i < OTHERS; i++) await page(`people/p${i}-example`);
    await page('people/target-example');
    const rows = [];
    for (let i = 0; i < OTHERS; i++) for (let k = 0; k < ROWS_EACH; k++) {
      rows.push({ slug: `people/p${i}-example`, date: `2025-${String(1 + (k % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`, summary: `row ${k}` });
    }
    rows.push({ slug: 'people/target-example', date: '2020-01-01', summary: 'old sighting' });
    await engine.addTimelineEntriesBatch(rows);
    await engine.executeRaw('ANALYZE');
  }, 120_000);

  afterAll(async () => { await engine.disconnect(); });

  test('an entity last seen long ago is found without reading the whole timeline', async () => {
    const before = await rowsRead();
    const seen = await engine.getLastSeen('people/target-example', { asof: '2026-01-01' });
    const read = (await rowsRead()) - before;
    expect(seen.last_date).toBe('2020-01-01');
    expect(read).toBeLessThan(50);
  });

  test('an entity with no sighting reads no timeline rows of other pages', async () => {
    const before = await rowsRead();
    const seen = await engine.getLastSeen('people/nobody-example', { asof: '2026-01-01' });
    const read = (await rowsRead()) - before;
    expect(seen.last_date).toBeNull();
    expect(read).toBeLessThan(50);
  });
});
