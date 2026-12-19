/**
 * PGLite: the keyword page count (`gbrain search`'s "Keyword matches: N pages") and the keyword page window run
 * behind the first-read planner refresh, like searchKeyword and searchVector. On a brain whose statistics are
 * stale, the count otherwise plans its page probe against a nearly empty `pages` table and walks the whole
 * source once per matching chunk.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withEnv, emptyHome } from './helpers/with-env.ts';

const PAGES = 260; // ~3 pages-table row changes per page: past F4b's 500-row staleness floor

/** Writes PAGES pages without an ANALYZE, so `pages` is past F4b's staleness floor with no statistics. */
async function fillWithoutAnalyze(engine: PGLiteEngine): Promise<void> {
  await withEnv({ GBRAIN_HOME: emptyHome() }, async () => {
    for (let i = 0; i < PAGES; i++) {
      await importFromContent(engine, `notes/harbor-${i}`, `---\ntitle: Harbor ${i}\ntype: note\n---\nThe harbor ledger entry ${i}.\n`, { sourceId: 'default', noEmbed: true });
    }
  });
}

const pagesStats = async (engine: PGLiteEngine) =>
  (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stats WHERE schemaname = 'public' AND tablename = 'pages'"))[0]!.n;

describe('countKeywordPages refreshes stale planner statistics first', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await fillWithoutAnalyze(engine); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the count analyzes the stale pages table and still answers', async () => {
    expect(await pagesStats(engine)).toBe(0);
    expect(await engine.countKeywordPages('harbor')).toBe(PAGES);
    expect(await pagesStats(engine)).toBeGreaterThan(0);
  }, 60_000);
});

describe('searchKeywordPages refreshes stale planner statistics first', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await fillWithoutAnalyze(engine); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the page window analyzes the stale pages table and still answers', async () => {
    expect(await pagesStats(engine)).toBe(0);
    expect((await engine.searchKeywordPages('harbor', undefined, { limit: 10 })).length).toBe(10);
    expect(await pagesStats(engine)).toBeGreaterThan(0);
  }, 60_000);
});
