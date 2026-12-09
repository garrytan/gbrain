/** Keyword maintenance must preserve populated search results and report real work, not a fabricated rebuild count. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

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

parityTest('keyword backfill on populated pages and chunks reports the rebuilt rows and keeps search content', {
  methods: ['backfillSearchVectors'],
}, async (engine) => {
  await seedPage(engine, { slug: 'notes/quokka', input: { type: 'note', title: 'Quokka', compiled_truth: 'quokka habitat', timeline: '' }, chunks: [chunk(0, 'quokka habitat')] });
  const pageTicks: number[] = [];
  const chunkTicks: number[] = [];
  const pages = await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: 'part6-pages', tick: n => pageTicks.push(n) });
  const chunks = await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint: 'part6-chunks', tick: n => chunkTicks.push(n) });
  expect({ pages, chunks }).toEqual({ pages: 1, chunks: 1 });
  expect(pageTicks.reduce((a, b) => a + b, 0)).toBe(pages);
  expect(chunkTicks.reduce((a, b) => a + b, 0)).toBe(chunks);
  const hits = (await engine.searchKeyword('quokka', { limit: 10 })).map(row => row.slug);
  expect(hits).toEqual(['notes/quokka']);
  return { pages, chunks, hits };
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
