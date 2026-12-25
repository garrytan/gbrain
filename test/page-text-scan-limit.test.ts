/**
 * A page whose text takes too long to read stops instead of holding the process, and its links are unfinished.
 *
 * Authoring gate:
 * 1. Protects: every path that reads a page's links runs it in one process with other work, so one page may
 *    hold it for about a second at most. A page stopped that way keeps its earlier links, stays stale, is
 *    reported, and does not stop the pages beside it or the write that saved it.
 * 2. Fails when: a scan has no limit, a caller publishes or stamps the stopped page, or the sweep reads it again
 *    before it changes.
 * 3. Existing coverage: large-page-text-scan pins how long the scans take, not what happens past the limit.
 * 4. Seam: `performance.now` advances one unit per reading, so the limit depends on how many times a page's scans
 *    look at the clock (its length) and never on the machine. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { classifyItemFailure } from '../src/core/item-failure.ts';
import { extractPageLinks, type SlugResolver } from '../src/core/link-extraction.ts';
import { LINK_HOLD_THRESHOLD_RUNS } from '../src/core/persistence/links-extraction-holds.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { _resetDeferredSegmentedPagesForTests, runMaintenanceSweep } from '../src/core/sweep.ts';
import { finder, TextScanLimitError, withScanLimit } from '../src/core/text-scan.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-scan-limit-db-'));
let closePostgres: (() => Promise<void>) | undefined;
beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir }); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.(); rmSync(dataDir, { recursive: true, force: true });
});

let clock: { mockRestore(): void } | undefined;
afterEach(() => { clock?.mockRestore(); clock = undefined; _resetDeferredSegmentedPagesForTests(); });
function countReadingsAsTime() {
  let at = 0;
  clock = spyOn(performance, 'now').mockImplementation(() => at++);
}

const resolver = { resolve: async () => null, resolveBasenameMatches: async () => [] } as unknown as SlugResolver;
const LONG = `See [[topics/hub]].\n\n${'a/b '.repeat(50_000)}`;
const extract = (text: string) => extractPageLinks('notes/long', text, {}, 'note', resolver);

test('a scan stops at its limit, and only inside withScanLimit', () => {
  countReadingsAsTime();
  const scan = () => { const next = finder('x'.repeat(1_000_000), 'x'); for (let i = 0; i < 1_000_000; i++) next(i); return 'done'; };
  expect(() => withScanLimit(scan)).toThrow(TextScanLimitError);
  expect(scan()).toBe('done');
  expect(withScanLimit(() => 'short')).toBe('short');
});

test('one slow step that never looks at the clock is still reported', () => {
  expect(() => withScanLimit(() => Bun.sleepSync(30), 10)).toThrow(TextScanLimitError);
});

test('a page past the limit yields no links at all, and the same page is read in full without it', async () => {
  expect((await extract(LONG)).candidates.map(c => c.targetSlug)).toContain('topics/hub');
  countReadingsAsTime();
  const error = await extract(LONG).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TextScanLimitError);
  expect(classifyItemFailure(error)).toMatchObject({ code: 'unreadable_item', scope: 'item', class: 'content' });
});

for (const [index, backend] of backends.entries()) {
  const seed = async (engine: BrainEngine, slug: string) => {
    await engine.putPage('topics/hub', { type: 'concept', title: 'hub', compiled_truth: 'The hub.', frontmatter: {} });
    await engine.putPage('topics/old', { type: 'concept', title: 'old', compiled_truth: 'Older.', frontmatter: {} });
    await engine.putPage(slug, { type: 'note', title: 'long', compiled_truth: 'See [[topics/old]].', frontmatter: {} });
    await engine.putPage(`${slug}-short`, { type: 'note', title: 'short', compiled_truth: 'See [[topics/hub]].', frontmatter: {} });
    await extractManagedStaleLinks(engine, { mentions: false });
    await engine.putPage(slug, { type: 'note', title: 'long', compiled_truth: LONG, frontmatter: {} });
    await engine.executeRaw(`UPDATE pages SET links_extracted_at = NULL, links_extract_failure = NULL WHERE slug = ANY($1::text[])`, [[slug, `${slug}-short`]]);
  };
  const state = async (engine: BrainEngine, slug: string) => {
    const [row] = await engine.executeRaw<{ stamped: boolean; failure: { state: string; attempts: number } | null }>(
      'SELECT links_extracted_at IS NOT NULL AS stamped, links_extract_failure AS failure FROM pages WHERE slug = $1', [slug]);
    return { stamped: row!.stamped, failure: row!.failure?.state ?? null, links: (await engine.getLinks(slug)).map(l => l.to_slug).sort() };
  };

  test(`${backend}: stale extraction keeps the page stale with its earlier links, reports it, then holds it`, async () => {
    const engine = engines[index]!, slug = 'notes/stale';
    await seed(engine, slug);
    countReadingsAsTime();
    for (let run = 1; run <= LINK_HOLD_THRESHOLD_RUNS; run++) {
      const result = await extractManagedStaleLinks(engine, { mentions: false });
      expect(result.failures).toEqual([expect.objectContaining({ slug, code: 'unreadable_item', attempts: run, held: run === LINK_HOLD_THRESHOLD_RUNS })]);
      expect(result.failures![0]!.message).toContain('unfinished');
      expect(await state(engine, slug)).toEqual({ stamped: false, failure: run === LINK_HOLD_THRESHOLD_RUNS ? 'held' : 'failing', links: ['topics/old'] });
    }
    expect(await state(engine, `${slug}-short`)).toEqual({ stamped: true, failure: null, links: ['topics/hub'] });
    expect((await extractManagedStaleLinks(engine, { mentions: false })).failed).toBeUndefined();
    clock!.mockRestore(); clock = undefined;
    await engine.executeRaw('UPDATE pages SET links_extract_failure = NULL WHERE slug = $1', [slug]);
    await extractManagedStaleLinks(engine, { mentions: false });
    expect(await state(engine, slug)).toEqual({ stamped: true, failure: null, links: ['topics/hub'] });
  }, 120_000);

  test(`${backend}: the sweep leaves the page unstamped, finishes the page beside it and does not read it again until it changes`, async () => {
    const engine = engines[index]!, slug = 'notes/swept';
    await seed(engine, slug);
    countReadingsAsTime();
    const sweep = () => runMaintenanceSweep(engine, { corpus: false, now: () => 0 });
    const first = await sweep();
    expect(first.skipped).toContainEqual({ reason: 'link_extraction_unfinished', count: 1 });
    expect(await state(engine, slug)).toEqual({ stamped: false, failure: 'failing', links: ['topics/old'] });
    expect(await state(engine, `${slug}-short`)).toEqual({ stamped: true, failure: null, links: ['topics/hub'] });
    expect((await sweep()).skipped.map(s => s.reason)).not.toContain('link_extraction_unfinished');
    await engine.putPage(slug, { type: 'note', title: 'long', compiled_truth: 'Now [[topics/hub]].', frontmatter: {} });
    await sweep();
    expect(await state(engine, slug)).toEqual({ stamped: true, failure: null, links: ['topics/hub'] });
  }, 120_000);

  test(`${backend}: several such pages do not stop the pages behind them, and each is held`, async () => {
    const engine = engines[index]!;
    await seed(engine, 'notes/first');
    const long = Array.from({ length: 7 }, (_, i) => `notes/many-${i}`);
    for (const slug of long) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: LONG, frontmatter: {} });
    await engine.putPage('notes/behind', { type: 'note', title: 'behind', compiled_truth: 'See [[topics/hub]].', frontmatter: {} });
    countReadingsAsTime();
    for (let run = 1; run <= LINK_HOLD_THRESHOLD_RUNS; run++) {
      const result = await extractManagedStaleLinks(engine, { mentions: false, sourceId: 'default' });
      expect(result.systemic).toBeUndefined();
      expect(result.failed).toBe(long.length + 1);
      expect(await state(engine, 'notes/behind')).toEqual({ stamped: true, failure: null, links: ['topics/hub'] });
    }
    for (const slug of long) expect(await state(engine, slug)).toMatchObject({ stamped: false, failure: 'held' });
    _resetDeferredSegmentedPagesForTests();
    const swept = await runMaintenanceSweep(engine, { corpus: false, now: () => 0 });
    expect(swept.skipped.map(s => s.reason)).not.toContain('link_extraction_unfinished');
  }, 240_000);

  test(`${backend}: preparing links for a write reports an error instead of refusing the write`, async () => {
    const engine = engines[index]!, slug = 'notes/written';
    await seed(engine, slug);
    const page = (await engine.readPageSnapshot(slug))!.page;
    countReadingsAsTime();
    const prepared = await prepareAutomaticLinks(engine, slug, page as never, 'default');
    expect(prepared.unfinished).toBeInstanceOf(TextScanLimitError);
    expect(await engine.transaction(tx => prepared.apply(tx))).toMatchObject({ created: 0, removed: 0, errors: 1 });
    expect((await state(engine, slug)).links).toEqual(['topics/old']);
  }, 120_000);

  test(`${backend}: an unmanaged stale extraction names the page and derives the others`, async () => {
    const engine = engines[index]!, slug = 'notes/unmanaged';
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await seed(engine, slug);
    countReadingsAsTime();
    const result = await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: false });
    expect(result.pagesProcessed).toBeGreaterThan(0);
    expect(await state(engine, slug)).toMatchObject({ stamped: false, links: ['topics/old'] });
    expect(await state(engine, `${slug}-short`)).toMatchObject({ stamped: true, links: ['topics/hub'] });
  }, 120_000);
}
