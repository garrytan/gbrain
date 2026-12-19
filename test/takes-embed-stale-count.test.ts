/**
 * `embedStaleTakes` (`gbrain takes embed`, the takes pass of `gbrain embed --stale`) reports how many takes are
 * stale, also when one pass cannot read them all.
 *
 * Protects: with more stale takes than one pass reads (`listStaleTakes` stops at 100,000), `total_stale` is the
 * count `countStaleTakes` gives, so `gbrain takes embed` prints the takes that still remain stale after the pass
 * and the drain's "embedded X of Y" names the real Y; `would_embed` stays what one pass embeds, as in embed-facts.
 * Fails when: `total_stale` is the length of the capped list: with 100,005 stale takes the pass reports 100,000,
 * and after embedding them the CLI says "0 remain stale" while 5 do.
 * Seams: the injected `embedFn` (no provider call; it fails every batch).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { embedStaleTakes } from '../src/core/embed-takes.ts';

describe('embedStaleTakes counts every stale take', () => {
  let engine: PGLiteEngine;
  const STALE = 100_005;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const page = await engine.putPage('companies/bulk-example', { type: 'company', title: 'Bulk example', compiled_truth: 'Many takes.', timeline: '' });
    await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, active)
      SELECT $1, g, 'bulk claim ' || g, 'take', 'world', 0.5, true FROM generate_series(1, ${STALE}) g`, [page.id]);
    expect(await engine.countStaleTakes({})).toBe(STALE);
  }, 300_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('a dry run reports every stale take and what one pass would embed', async () => {
    const result = await embedStaleTakes(engine, { dryRun: true });
    expect(result.total_stale).toBe(STALE);
    expect(result.would_embed).toBe(100_000);
  }, 120_000);

  test('a run reports every stale take, so the takes left stale are counted', async () => {
    const result = await embedStaleTakes(engine, { batchSize: 500, embedFn: async () => { throw new Error('provider down'); } });
    expect(result.total_stale).toBe(STALE);
    expect(result.embedded).toBe(0);
    expect(result.failures).toBe(100_000);
  }, 120_000);
});
