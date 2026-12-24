/**
 * #7338: on PGLite a keyword search whose words start no page title skips the title-prefix arm. Planning that arm's
 * second copy of the page filters took longer than the search itself, and a sync running at the same time waited for it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { countKeywordPages, searchKeywordPages, type KeywordPagesDialect } from '../../src/core/engine-sql/keyword-pages.ts';
import { scopedRead } from '../../src/core/engine-sql/brands.ts';
import type { SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { refreshProjectionStatistics } from '../../src/core/search/projection-statistics.ts';

let engine: PGLiteEngine;
const opts = { sourceId: 'default', excludePrivate: true, requireSafeChunks: true, titlePrefix: true };
const statements: string[] = [];
const titleArms = () => statements.filter(sql => sql.includes('ILIKE') && sql.includes('JOIN sources'));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const seed = (slug: string, title: string, body: string) =>
    importFromContent(engine, slug, serializeMarkdown({}, body, '', { type: 'note', title, tags: [] }), { noEmbed: true });
  await seed('notes/title-only', 'Cobalt Relay Runbook', 'Stage four signoff.');
  await seed('notes/body-only', 'Weekly notes', 'The zebra crossing opened.');
  await seed('notes/both', 'Zebra plan', 'A zebra plan for the spring.');
  const db = engine.db;
  const query = db.query.bind(db);
  db.query = ((sql: string, ...rest: unknown[]) => { statements.push(sql); return (query as (...a: unknown[]) => unknown)(sql, ...rest); }) as typeof db.query;
}, 60_000);
afterAll(() => engine.disconnect());

test('words that start no title run no title arm, and still find the page body', async () => {
  statements.length = 0;
  const rows = await engine.searchKeywordPages('crossing', opts, { limit: 10 });
  expect(await engine.countKeywordPages('crossing', opts)).toBe(1);
  expect(rows.map(r => r.slug)).toEqual(['notes/body-only']);
  expect(titleArms()).toEqual([]);
});

test('words that start a title run the title arm in both reads', async () => {
  statements.length = 0;
  const rows = await engine.searchKeywordPages('Cobalt Relay', opts, { limit: 10 });
  expect(await engine.countKeywordPages('Cobalt Relay', opts)).toBe(1);
  expect(rows.map(r => r.slug)).toEqual(['notes/title-only']);
  expect(titleArms()).toHaveLength(2);
});

test('the probe changes no result', async () => {
  const run = (read: Parameters<Parameters<typeof searchKeywordPages>[0]>[0]) => read(scopedRead((engine as unknown as { engineSql: SqlExecutor }).engineSql));
  for (const q of ['zebra', 'Zebra plan', '"Cobalt Relay Runbook"', 'crossing OR Cobalt', 'zebra -plan', 'signoff', 'ab', 'nowhere', '100% Cobalt_']) {
    const read = async (dialect: KeywordPagesDialect) => [
      (await searchKeywordPages(run as never, q, opts, { limit: 10 }, dialect)).map(r => [r.slug, r.score, r.chunk_id, r.chunk_text]),
      await countKeywordPages(run as never, q, opts, dialect),
    ];
    expect(await read({ titleProbe: true }), q).toEqual(await read({}));
  }
});

test('the statistics refresh after a big write leaves no index entries waiting to be merged', async () => {
  const pending = async () => (await engine.executeRaw<{ n: number }>(
    `SELECT gin_clean_pending_list('idx_pages_trgm'::regclass)::int AS n`))[0]!.n;
  await engine.executeRaw(`UPDATE pages SET title = title || ' again'`);
  expect(await pending()).toBeGreaterThan(0);
  await engine.executeRaw(`UPDATE pages SET title = title || ' and again'`);
  expect(await refreshProjectionStatistics(engine)).toBe(true);
  expect(await pending()).toBe(0);
});
