/**
 * Link reading in the background gives way to requests: a managed drain asks its pace before every reference of a page
 * and after every page, reads its link targets without their text, and indexes a large source's slugs in slices.
 *
 * Protects: a search beside the link reading that follows a sync does not wait behind a whole page or a whole index.
 * Fails when: the drain stops passing its pace to extractBodyLinks, target lookups fetch page text again, or a slug index
 * built in slices loses or repeats a slug.
 * Seams: turnYield is replaced by a pace that always asks for a pause; readReflexPages is observed. PGLite, and Postgres
 * with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildBasenameIndex } from '../src/core/link-extraction.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { sourceBasenameIndex } from '../src/core/persistence/links-preparation.ts';
import * as syncYield from '../src/core/persistence/sync-yield.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const LINKS = 12;

test('a slug given twice is indexed once', () => {
  expect(buildBasenameIndex(['a/Same', 'b/same', 'a/Same'])).toEqual(new Map([['Same', ['a/Same']], ['same', ['a/Same', 'b/same']]]));
});

for (const backend of testBackends()) describe(backend, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
  }, 120_000);
  afterAll(async () => { await close?.(); });

  test('a drain asks its pace at every reference and reads no text of the pages they name', async () => {
    for (let i = 0; i < LINKS; i++) await engine.putPage(`things/t${i}`, { type: 'concept', title: `t${i}`, compiled_truth: 'A long text. '.repeat(500), frontmatter: {} });
    await engine.putPage('notes/origin', { type: 'note', title: 'origin', frontmatter: {},
      compiled_truth: Array.from({ length: LINKS }, (_, i) => `See [[things/t${i}]].`).join('\n') });
    let pauses = 0;
    const paced = spyOn(syncYield, 'turnYield').mockImplementation(() => ({ due: () => true, over: () => true,
      pause: async () => { pauses++; await new Promise<void>(resolve => setTimeout(resolve, 0)); } }));
    const read = engine.readReflexPages, texts: Array<string | null> = [];
    engine.readReflexPages = async function (this: BrainEngine, ...args) {
      const rows = await read.apply(this, args);
      texts.push(...rows.map(row => row.compiled_truth));
      return rows;
    };
    try {
      const result = await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: ['notes/origin'], backlog: false, mentions: false });
      expect(result.pages).toBe(1);
      expect(result.created).toBe(LINKS);
    } finally {
      paced.mockRestore();
      delete (engine as { readReflexPages?: unknown }).readReflexPages;
    }
    expect(pauses).toBeGreaterThan(LINKS);
    expect(texts.length).toBeGreaterThanOrEqual(LINKS);
    expect(texts.every(text => text === null)).toBe(true);
  }, 60_000);

  test('the slug index of a large source is built in slices and equals one built at once', async () => {
    await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('large','large','{}')`);
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
      SELECT 'large', 'd'||(i/7000)||'/N'||(i%7000), 'note', 'n', '', '{}'::jsonb FROM generate_series(1,9000) i ON CONFLICT DO NOTHING`);
    const [row] = await engine.executeRaw<{ slugs: string[] }>(`SELECT array_agg(slug) AS slugs FROM pages WHERE source_id='large'`);
    expect(row!.slugs.length).toBeGreaterThan(8_192);
    const before = await sourceBasenameIndex(engine, 'large');
    expect([...before].map(([key, slugs]) => [key, [...slugs].sort()]).sort()).toEqual(
      [...buildBasenameIndex(row!.slugs)].map(([key, slugs]) => [key, [...slugs].sort()]).sort());
  }, 60_000);
});
