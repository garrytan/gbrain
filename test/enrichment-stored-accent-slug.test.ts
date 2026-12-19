/**
 * Entity enrichment (`extract_entities`) folds a name's accents into its slug (`Renée Exemple` → `people/renee-exemple`),
 * but `put_page` keeps them (validateSlug only lowercases and composes), so a page an agent wrote for the same person
 * sits at `people/renée-exemple`. Enrichment must find that page, as it finds one an older brain wrote under the
 * ASCII-only slug, instead of minting a second page for the same entity at the folded slug.
 *
 * PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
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

async function reset(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'people/%' OR slug LIKE 'companies/%' OR slug LIKE 'notes/%'`);
}

async function entitySlugs(engine: BrainEngine): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE (slug LIKE 'people/%' OR slug LIKE 'companies/%') AND deleted_at IS NULL ORDER BY slug`);
  return rows.map(r => r.slug);
}

const enrich = (engine: BrainEngine, entityName: string, entityType: 'person' | 'company') =>
  enrichEntity(engine, { entityName, entityType, context: 'met at the conference', sourceSlug: 'notes/day1' }, { trusted: true });

describe('enrichment finds the page put_page wrote for an accented name', () => {
  test('a person or company page at the accent-keeping slug is updated, not duplicated', async () => {
    for (const [kind, engine] of engines) {
      await reset(engine);
      await engine.putPage('people/renée-exemple', { type: 'person', title: 'Renée Exemple', compiled_truth: 'Written by an agent.', frontmatter: {} });
      await engine.putPage('companies/société-exemple', { type: 'company', title: 'Société Exemple', compiled_truth: 'Written by an agent.', frontmatter: {} });
      await engine.putPage('notes/day1', { type: 'note', title: 'Day 1', compiled_truth: 'Met Renée Exemple of Société Exemple.', frontmatter: {} });
      const person = await enrich(engine, 'Renée Exemple', 'person');
      const company = await enrich(engine, 'Société Exemple', 'company');
      expect({ person: [person.action, person.slug], company: [company.action, company.slug] }, kind).toEqual({
        person: ['updated', 'people/renée-exemple'],
        company: ['updated', 'companies/société-exemple'],
      });
      expect(await entitySlugs(engine), kind).toEqual(['companies/société-exemple', 'people/renée-exemple']);
    }
  }, 120_000);

  test('a page at the accent-keeping slug that names someone else is left alone', async () => {
    for (const [kind, engine] of engines) {
      await reset(engine);
      await engine.putPage('people/renée-exemple', { type: 'person', title: 'Another Person', compiled_truth: 'A different page.', frontmatter: {} });
      const result = await enrich(engine, 'Renée Exemple', 'person');
      expect([result.action, result.slug], kind).toEqual(['created', 'people/renee-exemple']);
      expect(await entitySlugs(engine), kind).toEqual(['people/renee-exemple', 'people/renée-exemple']);
    }
  }, 120_000);

  test('with no page for the name, the stub is created at the folded slug as before', async () => {
    for (const [kind, engine] of engines) {
      await reset(engine);
      const result = await enrich(engine, 'Renée Exemple', 'person');
      expect([result.action, result.slug], kind).toEqual(['created', 'people/renee-exemple']);
      const ascii = await enrich(engine, 'Ivan Example', 'person');
      expect([ascii.action, ascii.slug], kind).toEqual(['created', 'people/ivan-example']);
      expect(await entitySlugs(engine), kind).toEqual(['people/ivan-example', 'people/renee-exemple']);
    }
  }, 120_000);
});
