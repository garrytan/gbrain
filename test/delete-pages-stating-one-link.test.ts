/**
 * Two pages can state the same link between two other pages (two notes folded into one leave that behind). `links` allows
 * one row per link without an origin, and a deleted page's links lose theirs, so deleting the second page used to fail.
 *
 * Fails when: a page can't be deleted for good because another page stated the same link; the link itself is lost while
 * one row should stay; a link another page still states, or a different link, is removed.
 * Real seams: both engines (Postgres with DATABASE_URL), deletePage, deletePages, the purge and the removal of a source.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`pages that state one link (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
  }, 120_000);
  afterAll(async () => { await close(); });

  const page = (slug: string, sourceId = 'default') =>
    engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `About ${slug}.`, timeline: '', frontmatter: {} }, { sourceId });
  const state = (origin: string, originSourceId = 'default', type = 'related') => engine.addLink('people/alice-example', 'companies/widget-co', '', type, 'frontmatter',
    origin, 'related', { fromSourceId: 'default', toSourceId: 'default', originSourceId });
  const links = async () => (await engine.executeRaw<{ link_type: string; origin: string | null }>(
    'SELECT l.link_type, o.slug AS origin FROM links l LEFT JOIN pages o ON o.id = l.origin_page_id ORDER BY 1, 2 NULLS FIRST')).map(l => `${l.link_type}:${l.origin ?? 'none'}`);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM links');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('work', 'work') ON CONFLICT DO NOTHING");
    for (const slug of ['people/alice-example', 'companies/widget-co', 'notes/first', 'notes/second', 'notes/third']) await page(slug);
    for (const slug of ['notes/first', 'notes/second', 'notes/third']) await state(slug);
    await state('notes/second', 'default', 'advises');
  });

  test('one after the other, each can be deleted and the link stays once', async () => {
    await engine.deletePage('notes/first', { sourceId: 'default' });
    expect(await links()).toEqual(['advises:notes/second', 'related:none', 'related:notes/second', 'related:notes/third']);
    await engine.deletePage('notes/second', { sourceId: 'default' });
    expect(await links()).toEqual(['advises:none', 'related:none', 'related:notes/third']);
  });

  test('together in one batch', async () => {
    expect((await engine.deletePages(['notes/first', 'notes/second'], { sourceId: 'default' })).sort()).toEqual(['notes/first', 'notes/second']);
    expect(await links()).toEqual(['advises:none', 'related:none', 'related:notes/third']);
  });

  test('when the purge takes them after the waiting time', async () => {
    for (const slug of ['notes/first', 'notes/second']) await engine.softDeletePage(slug, { sourceId: 'default' });
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '10 days' WHERE deleted_at IS NOT NULL");
    expect((await engine.purgeDeletedPages(72)).slugs.sort()).toEqual(['notes/first', 'notes/second']);
    expect(await links()).toEqual(['advises:none', 'related:none', 'related:notes/third']);
  });

  test('when their source is removed', async () => {
    for (const slug of ['notes/work-one', 'notes/work-two']) { await page(slug, 'work'); await state(slug, 'work'); }
    expect(await deleteSourceRow(engine, 'work')).toBe(true);
    expect(await links()).toEqual(['advises:notes/second', 'related:none', 'related:notes/first', 'related:notes/second', 'related:notes/third']);
  });
});
