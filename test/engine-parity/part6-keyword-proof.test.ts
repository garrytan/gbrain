/** Keyword maintenance must preserve populated search results and report real work, not a fabricated rebuild count. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { BACKFILL_RANGE } from '../../src/core/search-vector-backfill.ts';

const { parityTest } = parityArms(testBackends());

async function pageId(engine: Parameters<typeof seedPage>[0], backend: string, slug: string): Promise<number> {
  if (backend === 'rust') {
    const snapshot = await (engine as RustEngine).openStore('keyword backfill cursor fixture').brain.readPageSnapshot(slug, { sourceId: 'default' });
    return Number(snapshot.page.id);
  }
  return Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
}

parityTest('keyword trigger replacement preserves populated page and chunk searches', {
  methods: ['replaceSearchVectorTriggerFunction'],
}, async (engine) => {
  await engine.replaceSearchVectorTriggerFunction('pages', 'english');
  await engine.replaceSearchVectorTriggerFunction('chunks', 'english');
  await seedPage(engine, { slug: 'notes/quokka', input: { type: 'note', title: 'Quokka', compiled_truth: 'quokka habitat', timeline: '' }, chunks: [chunk(0, 'quokka habitat')] });
  const pages = (await engine.searchKeywordPages('quokka', undefined, { limit: 10 })).map(row => row.slug);
  const chunks = (await engine.searchKeyword('quokka', { limit: 10 })).map(row => row.slug);
  expect({ pages, chunks }).toEqual({ pages: ['notes/quokka'], chunks: ['notes/quokka'] });
  return { pages, chunks };
});

parityTest('keyword backfill checkpoints populated pages before a repeated call reports no rows', {
  methods: ['backfillSearchVectors', 'getConfig'],
}, async (engine) => {
  await seedPage(engine, { slug: 'notes/quokka', input: { type: 'note', title: 'Quokka', compiled_truth: 'quokka habitat', timeline: '' }, chunks: [chunk(0, 'quokka habitat')] });
  const ticks: number[] = [];
  const checkpoint = 'part6-resume';
  const first = await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint, tick: n => ticks.push(n) });
  const second = await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint, tick: n => ticks.push(n) });
  const cursor = await engine.getConfig(`backfill.${checkpoint}.last_id`);
  expect({ first, second, cursor, ticks }).toEqual({ first: 1, second: 0, cursor: '100000', ticks: [1] });
  const hits = (await engine.searchKeyword('quokka', { limit: 10 })).map(row => row.slug);
  expect(hits).toEqual(['notes/quokka']);
  return { first, second, cursor, ticks, hits };
});

parityTest('keyword backfill resumes above a nonzero cursor and advances across a sparse high-id range', {
  methods: ['backfillSearchVectors', 'getConfig', 'setConfig'],
}, async (engine, backend) => {
  await seedPage(engine, { slug: 'notes/cursor-before', input: { type: 'note', title: 'Before cursor', compiled_truth: 'before cursor', timeline: '' } });
  const before = await pageId(engine, backend, 'notes/cursor-before');
  await seedPage(engine, { slug: 'notes/cursor-after', input: { type: 'note', title: 'After cursor', compiled_truth: 'after cursor', timeline: '' } });
  if (backend !== 'rust') await engine.executeRaw('UPDATE pages SET id = 50001 WHERE slug = $1', ['notes/cursor-after']);
  const checkpoint = 'part6-sparse-resume';
  await engine.setConfig(`backfill.${checkpoint}.last_id`, String(before));
  const ticks: number[] = [];
  const count = await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint, tick: n => ticks.push(n) });
  const cursor = await engine.getConfig(`backfill.${checkpoint}.last_id`);
  expect({ count, cursor, ticks }).toEqual({ count: 1, cursor: String(before + BACKFILL_RANGE), ticks: [1] });
  return { count, ticks };
});

parityTest('an existing English facts index stays present with populated facts', {
  methods: ['ensureFactsKeywordIndex'],
}, async (engine) => {
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A naturalist.', timeline: '' });
  await engine.insertFact({ fact: 'Alice Example studies quokka habitats.', entity_slug: 'people/alice-example', source: 'fixture' }, { source_id: 'default' });
  const state = await engine.ensureFactsKeywordIndex('english');
  expect(state).toBe('present');
  const facts = await engine.listFactsByEntity('default', 'people/alice-example');
  expect(facts.map(row => row.fact)).toEqual(['Alice Example studies quokka habitats.']);
  return { state, facts: facts.map(row => row.fact) };
});

parityTest('a Spanish trigger replacement is applied by SQL engines while the native English-only store refuses it', {
  methods: ['replaceSearchVectorTriggerFunction'],
}, async (engine) => {
  await engine.replaceSearchVectorTriggerFunction('pages', 'spanish');
  await engine.replaceSearchVectorTriggerFunction('chunks', 'spanish');
  return { replaced: 2 };
});

parityTest('a Spanish facts keyword index swaps on SQL engines while the native English-only store refuses it', {
  methods: ['ensureFactsKeywordIndex'],
}, async (engine) => {
  const state = await engine.ensureFactsKeywordIndex('spanish');
  expect(state).toBe('swapped');
  return { state };
});
