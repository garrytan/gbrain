/**
 * A same-folder markdown link (`[x](crème.md)`, `[x](./crème.md)`) was resolved on the database path only through
 * slugifyPath (`notes/creme`), never as slugs are stored: put_page keeps accents (`notes/crème`), so a same-folder link
 * between pages written that way never became an edge from managed sync, the put_page auto-link or `extract --stale`. The
 * file walker's resolveSlug tries the path as written first, then slugified, and links them. Both spellings are now tried,
 * the stored one first.
 *
 * PGLite, then put_page plus `extract --stale` on PGLite and Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractLinksFromFile, extractStaleFromDB } from '../src/commands/extract.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const engines: Array<[string, BrainEngine]> = [];
let lite: PGLiteEngine;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await lite.disconnect();
  await closePostgres?.();
});

async function seed(engine: BrainEngine, slugs: string[]): Promise<Set<string>> {
  for (const slug of slugs) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
  return new Set(slugs);
}

/** The existing pages each extractor links `body` on `page` to. */
async function targets(page: string, body: string, pages: Set<string>): Promise<{ fs: string[]; db: string[] }> {
  const resolver = makeResolver(lite, { mode: 'batch', sourceId: 'default' });
  const { candidates } = await extractPageLinks(page, body, {}, 'note', resolver, { skipFrontmatter: true });
  const fs = [...new Set((await extractLinksFromFile(body, `${page}.md`, pages)).map(link => link.to_slug))].sort();
  return { fs, db: [...new Set(candidates.map(c => c.targetSlug).filter(target => pages.has(target)))].sort() };
}

describe('a same-folder markdown link', () => {
  test('reaches a page stored with its accents, as the file walker does', async () => {
    const pages = await seed(lite, ['t1/café/menu', 't1/café/plat', 't1/notes/crème', 't1/notes/guide']);
    expect({
      folder: await targets('t1/café/menu', 'See [the dish](plat.md).', pages),
      file: await targets('t1/notes/guide', 'See [the cream](crème.md) and [again](./crème.md).', pages),
    }).toEqual({
      folder: { fs: ['t1/café/plat'], db: ['t1/café/plat'] },
      file: { fs: ['t1/notes/crème'], db: ['t1/notes/crème'] },
    });
  });

  test('still reaches the page sync made of the file, and the stored spelling wins when both exist', async () => {
    const synced = await seed(lite, ['t2/notes/creme', 't2/notes/guide']);
    expect(await targets('t2/notes/guide', 'See [the cream](Crème.md).', synced)).toEqual({ fs: ['t2/notes/creme'], db: ['t2/notes/creme'] });
    const both = await seed(lite, ['t3/notes/crème', 't3/notes/creme', 't3/notes/guide']);
    expect(await targets('t3/notes/guide', 'See [the cream](crème.md).', both)).toEqual({ fs: ['t3/notes/crème'], db: ['t3/notes/crème'] });
  });
});

test('pages written with put_page link through a same-folder markdown link', async () => {
  for (const [kind, engine] of engines) {
    const prefix = `t4${kind}`;
    await seed(engine, [`${prefix}/notes/crème`]);
    await engine.putPage(`${prefix}/notes/guide`, { type: 'note', title: 'Guide', compiled_truth: 'Start with [the cream](crème.md).', frontmatter: {} });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    const rows = await engine.executeRaw<{ edge: string }>(
      `SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.slug = $1`, [`${prefix}/notes/guide`]);
    expect(rows.map(r => r.edge), kind).toEqual([`${prefix}/notes/guide -> ${prefix}/notes/crème`]);
  }
}, 180_000);
