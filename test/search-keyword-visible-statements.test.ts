/**
 * A remote keyword call reads the pages' bodies in batches and plans on fresh statistics.
 *
 * A remote caller's keyword page and its keyword count enumerate every matching page (search/keyword-paging.ts
 * visibleKeywordRows) and run the hidden-citation filter over each window (search/evidence.ts
 * withoutHiddenCitationHits). Read with fixed 256-row windows and one page snapshot per matching page, a 10,005-match
 * corpus cost 40 window statements and 10,005 snapshot reads per call, and test/search-keyword-cap.slow.test.ts ran
 * past its 120 s timeout in CI. On a never-analyzed PGLite brain the window and count statements also ran on empty
 * planner statistics (a scan per match), because they skipped the refresh searchKeyword runs first.
 *
 * Authoring gate: (1) the snapshot statement counts of one remote keyword page and one remote hybrid call's keyword
 * count, and the planner refresh before the first keyword read; (2) fails if the filter reads snapshots per page or
 * if a keyword read plans on empty statistics; (3) the 10,005-page timing lives in the slow lane; this
 * bounds the cause at 2,000 pages; (4) no seam: engine members are counted on the real PGLite engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { callSearch, seedPage } from './helpers/keyword-paging-fixture.ts';

const PAGES = 2_000;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await seedPage(engine, 'bulk/template', 'The nebulite archive entry.');
  const cols = (await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'pages' AND column_name NOT IN ('id', 'slug', 'search_vector') AND is_generated = 'NEVER'`))
    .map(r => r.column_name);
  await engine.executeRaw(`INSERT INTO pages (slug, ${cols.join(', ')}) SELECT 'bulk/p' || g, ${cols.map(c => `t.${c}`).join(', ')}
    FROM pages t, generate_series(1, ${PAGES - 1}) g WHERE t.slug = 'bulk/template'`);
  await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality)
    SELECT p.id, 0, 'The nebulite archive entry ' || p.slug, 'compiled_truth', 'text' FROM pages p WHERE p.slug LIKE 'bulk/p%'`);
}, 120_000);

afterAll(async () => { await engine?.disconnect(); });

/** Counts `fn`'s calls of the engine members that read the population or the pages' bodies. */
async function counted<T>(fn: () => Promise<T>): Promise<{ out: T; snapshots: number; batches: number }> {
  const calls = { snapshots: 0, batches: 0 };
  const e = engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const saved = { readPageSnapshot: e.readPageSnapshot, readPageSnapshotsBatch: e.readPageSnapshotsBatch };
  e.readPageSnapshot = function (this: unknown, ...a: unknown[]) { calls.snapshots++; return saved.readPageSnapshot.apply(this, a); };
  e.readPageSnapshotsBatch = function (this: unknown, ...a: unknown[]) { calls.batches++; return saved.readPageSnapshotsBatch.apply(this, a); };
  try { return { out: await fn(), ...calls }; } finally { Object.assign(e, saved); }
}

const stats = async (table: string) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stats WHERE tablename = $1`, [table]))[0]?.n ?? 0);

describe('a remote keyword call over 2,000 matching pages', () => {
  test('the first keyword read refreshes never-analyzed planner statistics before it plans', async () => {
    expect(await stats('content_chunks')).toBe(0);
    const top = await callSearch(engine, { query: 'nebulite', match: 'keyword', limit: 10 });
    expect(top.retrieval).toMatchObject({ total: PAGES, truncated: true });
    expect(await stats('content_chunks')).toBeGreaterThan(0);
    expect(await stats('pages')).toBeGreaterThan(0);
  }, 60_000);

  test('a keyword page reads the page bodies in batches', async () => {
    const { out, snapshots, batches } = await counted(() => callSearch(engine, { query: 'nebulite', match: 'keyword', limit: 10 }));
    expect(out.retrieval).toMatchObject({ total: PAGES, truncated: true });
    expect(out.rows.length).toBe(10);
    // One batch statement per 256-row window (plus the shown rows' delivery checks), never one per page.
    expect(snapshots).toBe(0);
    expect(batches).toBeLessThanOrEqual(20);
  }, 60_000);

  test("a hybrid call's visible keyword count is bounded the same way", async () => {
    const { snapshots, batches } = await counted(() => callSearch(engine, { query: 'nebulite' }));
    expect(snapshots).toBe(0);
    expect(batches).toBeLessThanOrEqual(20);
  }, 60_000);
});
