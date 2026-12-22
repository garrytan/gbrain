/**
 * #12532: a rename leaves `old -> new` in slug_aliases. Entity enrichment (`extract_entities`) follows it only when no
 * live page has the old slug and the renamed page is still live, as get_page and link resolution do.
 *
 * Fails when: a mention lands on the renamed page while another page holds the name's slug, or a mention recreates a
 * deleted page. PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

async function withEngine(backend: string, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
  try { await run(engine); } finally { await close(); }
}

const person = (engine: BrainEngine, slug: string, title: string, body: string) =>
  engine.putPage(slug, { type: 'person', title, compiled_truth: body, frontmatter: {} });
const mention = async (engine: BrainEngine, entityName: string) => {
  await engine.putPage('notes/visit', { type: 'note', title: 'Visit', compiled_truth: `Met ${entityName}.`, frontmatter: {} });
  const { action, slug } = await enrichEntity(engine, { entityName, entityType: 'person', context: 'met at Acme', sourceSlug: 'notes/visit' }, { trusted: true });
  return { action, slug };
};
const people = (engine: BrainEngine) => engine.executeRaw<{ slug: string; live: boolean; body: string; mentions: number; links: number }>(
  `SELECT p.slug, p.deleted_at IS NULL AS live, p.compiled_truth AS body,
     (SELECT count(*)::int FROM timeline_entries t WHERE t.page_id=p.id) AS mentions, (SELECT count(*)::int FROM links l WHERE l.from_page_id=p.id) AS links
   FROM pages p WHERE p.slug LIKE 'people/%' ORDER BY p.slug`);

for (const backend of testBackends()) {
  describe(`enrichment after a rename (${backend})`, () => {
    test('a live page at the old slug takes the mention, not the renamed page', async () => {
      await withEngine(backend, async engine => {
        await person(engine, 'people/alice-example', 'Alice Example', 'The first contact.');
        expect(await engine.updateSlug('people/alice-example', 'people/alice-sample')).toBe(1);
        await person(engine, 'people/alice-sample', 'Alice Sample', 'The first contact, renamed.');
        await person(engine, 'people/alice-example', 'Alice Example', 'A second contact of that name.');
        expect(await mention(engine, 'Alice Example')).toEqual({ action: 'updated', slug: 'people/alice-example' });
        expect(await people(engine)).toEqual([
          { slug: 'people/alice-example', live: true, body: 'A second contact of that name.', mentions: 1, links: 1 },
          { slug: 'people/alice-sample', live: true, body: 'The first contact, renamed.', mentions: 0, links: 0 },
        ]);
      });
    }, 120_000);

    test('a deleted renamed page stays deleted; the mention gets its own page', async () => {
      await withEngine(backend, async engine => {
        await person(engine, 'people/carol-example', 'Carol Example', 'The original text.');
        expect(await engine.updateSlug('people/carol-example', 'people/carol-example-acme')).toBe(1);
        await engine.softDeletePage('people/carol-example-acme');
        expect(await mention(engine, 'Carol Example')).toEqual({ action: 'created', slug: 'people/carol-example' });
        expect((await people(engine)).map(({ slug, live, body }) => ({ slug, live, original: body === 'The original text.' }))).toEqual([
          { slug: 'people/carol-example', live: true, original: false },
          { slug: 'people/carol-example-acme', live: false, original: true },
        ]);
      });
    }, 120_000);

    test('a deleted page at the name\'s own slug is neither revived nor overwritten', async () => {
      await withEngine(backend, async engine => {
        await person(engine, 'people/dana-example', 'Dana Example', 'The original text.');
        await engine.softDeletePage('people/dana-example');
        expect(await mention(engine, 'Dana Example')).toEqual({ action: 'skipped', slug: 'people/dana-example' });
        expect(await people(engine)).toEqual([{ slug: 'people/dana-example', live: false, body: 'The original text.', mentions: 0, links: 0 }]);
      });
    }, 120_000);

    test('with nothing at the old slug, a mention still follows the rename', async () => {
      await withEngine(backend, async engine => {
        await person(engine, 'people/bob-example', 'Bob Example', 'A contact.');
        expect(await engine.updateSlug('people/bob-example', 'people/bob-example-acme')).toBe(1);
        expect(await mention(engine, 'Bob Example')).toEqual({ action: 'updated', slug: 'people/bob-example-acme' });
      });
    }, 120_000);
  });
}
