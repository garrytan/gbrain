/**
 * #11760: on PGLite (no autovacuum) `gbrain reconcile-links` walks every markdown page with getPage and addLink. On a
 * brain that grew since its last ANALYZE it now refreshes planner statistics first and every
 * `import.analyze_every_pages` pages, as the stale link drains do; a dry run leaves them alone.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runReconcileLinks } from '../src/commands/reconcile-links.ts';
import { withEnv, emptyHome } from './helpers/with-env.ts';

const PAGES = 600; // past the link-drain gate (500 pages) and F4b's 500-row staleness floor

async function fillWithoutAnalyze(engine: PGLiteEngine): Promise<void> {
  await withEnv({ GBRAIN_HOME: emptyHome() }, async () => {
    for (let i = 0; i < PAGES; i++) {
      await importFromContent(engine, `guides/guide-${i}`, `---\ntitle: Guide ${i}\ntype: guide\n---\nSee \`src/core/example-${i % 7}.ts\` for the details.\n`, { sourceId: 'default', noEmbed: true });
    }
  });
}

const pagesStats = async (engine: PGLiteEngine) =>
  (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stats WHERE schemaname = 'public' AND tablename = 'pages'"))[0]!.n;

describe('reconcile-links refreshes stale PGLite planner statistics', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await fillWithoutAnalyze(engine); }, 180_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the walk analyzes the stale pages table and still scans every markdown page', async () => {
    expect(await pagesStats(engine)).toBe(0);
    const result = await withEnv({ GBRAIN_HOME: emptyHome() }, () => runReconcileLinks(engine, {}));
    expect(result.markdownPagesScanned).toBe(PAGES);
    expect(await pagesStats(engine)).toBeGreaterThan(0);
  }, 120_000);
});

describe('a reconcile-links dry run leaves planner statistics alone', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await fillWithoutAnalyze(engine); }, 180_000);
  afterAll(async () => { await engine.disconnect(); });

  test('no pg_stats rows after the dry run', async () => {
    const result = await withEnv({ GBRAIN_HOME: emptyHome() }, () => runReconcileLinks(engine, { dryRun: true }));
    expect(result.markdownPagesScanned).toBe(PAGES);
    expect(await pagesStats(engine)).toBe(0);
  }, 120_000);
});
