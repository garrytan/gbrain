/**
 * An unmanaged connector run on PGLite (no autovacuum) refreshes planner statistics every
 * `import.analyze_every_pages` pages it writes, as `gbrain import` and managed sync do. Without it, every
 * statement of a long backfill plans against the statistics of a nearly empty brain and each page costs
 * more than the last (#11760).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { publishConnectorPage } from '../src/core/connectors/api-source.ts';
import { withEnv, emptyHome } from './helpers/with-env.ts';

/** Publishes `pages` connector pages through an unmanaged, database-record run; returns the pg_stats rows for `pages`. */
async function backfill(engine: PGLiteEngine, analyzeEvery: string, pages: number): Promise<number> {
  await engine.setConfig('import.analyze_every_pages', analyzeEvery);
  const summary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [] as string[], factsRetired: 0 };
  const ctx = { engine, sourceId: 'default', managed: null, summary, label: 'Example', tag: 'example', record: 'database' as const, dir: null };
  await withEnv({ GBRAIN_HOME: emptyHome() }, async () => {
    for (let i = 0; i < pages; i++) {
      await publishConnectorPage(ctx, {
        relPath: `notes/backfill-${i}.md`, markdown: `---\ntitle: Backfill ${i}\ntype: note\n---\nItem ${i} from the example connector.\n`,
        commitMessage: 'example', privateMessage: 'example', retireReason: 'example',
      });
    }
  });
  expect(summary.added).toBe(pages);
  const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stats WHERE schemaname = 'public' AND tablename = 'pages'");
  return row!.n;
}

describe('an unmanaged connector run refreshes PGLite planner statistics', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the pages table is analyzed every import.analyze_every_pages written pages', async () => {
    // ~3 pages-table row changes per page: 260 pages pass F4b's 500-row staleness floor before the tick at page 250.
    expect(await backfill(engine, '50', 260)).toBeGreaterThan(0);
  }, 120_000);
});

describe('with import.analyze_every_pages at 0 a connector run leaves statistics alone', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('no pg_stats rows after the same run', async () => {
    expect(await backfill(engine, '0', 260)).toBe(0);
  }, 120_000);
});
