/**
 * A rename leaves `old -> new` in slug_aliases, so a mention of the old name keeps reaching the page that moved. Once
 * a new page takes the old slug, get_page and link resolution reach that page (the exact slug wins), but entity
 * enrichment (`extract_entities`) followed the alias first: the mention went to the renamed page, as a timeline entry
 * and a backlink, never to the live page whose slug and title name the entity. It followed an alias to a deleted page
 * too, and created the new stub at that page's slug, which brought the deleted page back with the stub's text.
 *
 * PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
import { makeResolver } from '../src/core/link-extraction.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const engines: Array<[string, BrainEngine]> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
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
  for (const [kind, engine] of engines) if (kind === 'pglite') await engine.disconnect();
  await closePostgres?.();
});

const person = (engine: BrainEngine, slug: string, title: string, body: string) =>
  engine.putPage(slug, { type: 'person', title, compiled_truth: body, frontmatter: {} });

/** Timeline entries on each page, and the pages each one links to (enrichment's backlink). */
async function mentions(engine: BrainEngine, slugs: string[]): Promise<Record<string, { timeline: number; links: string[] }>> {
  const out: Record<string, { timeline: number; links: string[] }> = {};
  for (const slug of slugs) {
    const [{ n }] = await engine.executeRaw<{ n: number }>(
      'SELECT count(*)::int AS n FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1', [slug]);
    const links = await engine.executeRaw<{ to: string }>(
      'SELECT t.slug AS "to" FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = $1', [slug]);
    out[slug] = { timeline: n, links: links.map(r => r.to).sort() };
  }
  return out;
}

const enrich = (engine: BrainEngine, entityName: string, sourceSlug: string) =>
  enrichEntity(engine, { entityName, entityType: 'person', context: 'met at Acme', sourceSlug }, { trusted: true });

describe('enrichment after a rename', () => {
  test('a mention reaches the live page at a renamed page\'s old slug, as get_page and links do', async () => {
    for (const [kind, engine] of engines) {
      // Alice Example's page moves to people/alice-sample when she changes her name; another Alice Example comes later.
      await person(engine, 'people/alice-example', 'Alice Example', 'Our first contact.');
      expect(await engine.updateSlug('people/alice-example', 'people/alice-sample'), kind).toBe(1);
      await person(engine, 'people/alice-sample', 'Alice Sample', 'Our first contact, now Alice Sample.');
      await person(engine, 'people/alice-example', 'Alice Example', 'A second Alice Example, at Acme.');
      await engine.putPage('notes/acme-visit', { type: 'note', title: 'Acme visit', compiled_truth: 'Met Alice Example from Acme.', frontmatter: {} });
      const result = await enrich(engine, 'Alice Example', 'notes/acme-visit');
      const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
      expect({
        alias: await engine.resolveSlugWithAlias('people/alice-example', 'default'),
        page: (await engine.readPageSnapshot('people/alice-example', { sourceId: 'default', resolveAlias: true }))?.page.title,
        link: await resolver.resolve('people/alice-example'),
        enriched: [result.action, result.slug],
        mentions: await mentions(engine, ['people/alice-example', 'people/alice-sample']),
      }, kind).toEqual({
        alias: 'people/alice-sample',
        page: 'Alice Example',
        link: 'people/alice-example',
        enriched: ['updated', 'people/alice-example'],
        mentions: {
          'people/alice-example': { timeline: 1, links: ['notes/acme-visit'] },
          'people/alice-sample': { timeline: 0, links: [] },
        },
      });
    }
  }, 120_000);

  test('with no page at the old slug, a mention still follows the rename', async () => {
    for (const [kind, engine] of engines) {
      await person(engine, 'people/bob-example', 'Bob Example', 'A contact.');
      expect(await engine.updateSlug('people/bob-example', 'people/bob-example-acme'), kind).toBe(1);
      await engine.putPage('notes/bob-call', { type: 'note', title: 'Call', compiled_truth: 'Called Bob Example.', frontmatter: {} });
      const result = await enrich(engine, 'Bob Example', 'notes/bob-call');
      expect({ enriched: [result.action, result.slug], mentions: await mentions(engine, ['people/bob-example-acme']) }, kind).toEqual({
        enriched: ['updated', 'people/bob-example-acme'],
        mentions: { 'people/bob-example-acme': { timeline: 1, links: ['notes/bob-call'] } },
      });
      expect(await engine.getPage('people/bob-example', { sourceId: 'default' }), kind).toBeNull();
    }
  }, 120_000);

  test('an alias to a deleted page is not followed: the stub takes the name\'s slug and the deleted page stays deleted', async () => {
    for (const [kind, engine] of engines) {
      await person(engine, 'people/carol-example', 'Carol Example', 'The original page.');
      expect(await engine.updateSlug('people/carol-example', 'people/carol-example-acme'), kind).toBe(1);
      await engine.softDeletePage('people/carol-example-acme');
      await engine.putPage('notes/carol-call', { type: 'note', title: 'Call', compiled_truth: 'Called Carol Example.', frontmatter: {} });
      const result = await enrich(engine, 'Carol Example', 'notes/carol-call');
      const rows = await engine.executeRaw<{ slug: string; deleted: boolean; body: string }>(
        `SELECT slug, deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE slug LIKE 'people/carol-%' ORDER BY slug`);
      expect({ enriched: [result.action, result.slug], deleted: rows.filter(r => r.deleted).map(r => [r.slug, r.body]) }, kind).toEqual({
        enriched: ['created', 'people/carol-example'],
        deleted: [['people/carol-example-acme', 'The original page.']],
      });
    }
  }, 120_000);
});
