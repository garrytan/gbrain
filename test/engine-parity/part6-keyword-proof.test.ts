/** Keyword maintenance must preserve populated search results and report real work, not a fabricated rebuild count. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { BACKFILL_RANGE } from '../../src/core/search-vector-backfill.ts';

const { parityTest } = parityArms(testBackends());
const PAGE_SEED_CONCURRENCY = 25;

async function seedPagesBounded(engine: Parameters<typeof seedPage>[0], count: number): Promise<void> {
  for (let start = 0; start < count; start += PAGE_SEED_CONCURRENCY) {
    await Promise.all(Array.from({ length: Math.min(PAGE_SEED_CONCURRENCY, count - start) }, (_, offset) => {
      const index = start + offset;
      return seedPage(engine, {
        slug: `notes/pages-resume-${index}`,
        input: { type: 'note', title: `Resumed pages ${index}`, compiled_truth: `resumed pages window ${index}`, timeline: '' },
        ...(index === count - 1 ? { chunks: [chunk(0, 'resumed pages window final')] } : {}),
      });
    }));
  }
}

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

parityTest('a resumed chunks backfill crosses two full windows before its final checkpoint', {
  methods: ['backfillSearchVectors', 'getConfig', 'setConfig'],
}, async (engine) => {
  const checkpoint = 'part6-chunks-resume-windows';
  await seedPage(engine, {
    slug: 'notes/chunks-resume-windows',
    input: { type: 'note', title: 'Chunks resume windows', compiled_truth: 'Chunks resume windows.', timeline: '' },
    chunks: Array.from({ length: 10_002 }, (_, index) => chunk(index, `resumed chunks window ${index}`)),
  });
  await engine.setConfig(`backfill.${checkpoint}.last_id`, '1');
  const ticks: number[] = [];
  const count = await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint, tick: n => ticks.push(n) });
  const cursor = await engine.getConfig(`backfill.${checkpoint}.last_id`);
  expect(count).toBe(ticks.reduce((total, n) => total + n, 0));
  expect(ticks).toEqual([5_000, 5_000, ticks[2]!]);
  expect(ticks[2]).toBeGreaterThan(0);
  expect(Number(cursor)).toBeGreaterThan(50_000);
  const hits = (await engine.searchKeyword('resumed', { limit: 10 })).map(row => row.slug);
  expect(hits).toEqual(['notes/chunks-resume-windows']);
  return { resumed: Number(cursor) > 1, windows: ticks.length, fullWindows: ticks.slice(0, 2).every(n => n === 5_000), hits };
});

parityTest('a resumed pages backfill advances past a full first window', {
  methods: ['backfillSearchVectors', 'getConfig', 'setConfig'],
  timeout: 120_000,
}, async (engine) => {
  const checkpoint = 'part6-pages-resume-windows';
  await seedPagesBounded(engine, 5_002);
  await engine.setConfig(`backfill.${checkpoint}.last_id`, '1');
  const ticks: number[] = [];
  const count = await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint, tick: n => ticks.push(n) });
  const cursor = await engine.getConfig(`backfill.${checkpoint}.last_id`);
  expect(count).toBe(ticks.reduce((total, n) => total + n, 0));
  expect(ticks).toEqual([5_000, ticks[1]!]);
  expect(ticks[1]).toBeGreaterThan(0);
  expect(Number(cursor)).toBeGreaterThan(5_000);
  const hits = (await engine.searchKeywordPages('resumed', undefined, { limit: 10 })).map(row => row.slug);
  expect(hits).toContain('notes/pages-resume-5001');
  return { resumed: Number(cursor) > 1, windows: ticks.length, fullFirstWindow: ticks[0] === 5_000, latestHit: hits.includes('notes/pages-resume-5001') };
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

type KeywordRefusal = { code?: unknown; reason?: unknown; message?: unknown };
type ExpectedKeywordRefusal = { code: unknown; reason: unknown; message: unknown };

const SpanishRefusals = {
  replaceSearchVectorTriggerFunction: {
    code: 'engine_capability_missing',
    reason: 'keyword_search',
    message: 'This brain\'s engine does not support replaceSearchVectorTriggerFunction (keyword language spanish (the store indexes english only)) yet (it needs the keyword_search capability), so nothing ran.',
  },
  ensureFactsKeywordIndex: {
    code: 'engine_capability_missing',
    reason: 'keyword_search',
    message: 'This brain\'s engine does not support ensureFactsKeywordIndex (keyword language spanish (the store indexes english only)) yet (it needs the keyword_search capability), so nothing ran.',
  },
} as const;

async function assertSpanishRefusals(runs: ReadonlyArray<() => Promise<unknown>>, expected: ExpectedKeywordRefusal): Promise<never> {
  const errors = await Promise.all(runs.map(async run => {
    try {
      await run();
      return null;
    } catch (error) {
      return error;
    }
  }));
  expect(errors.map(error => {
    const refusal = error as KeywordRefusal | null;
    return refusal && { code: refusal.code, reason: refusal.reason, message: refusal.message };
  })).toEqual(runs.map(() => expected));
  throw errors[0] ?? new Error('expected exact Spanish keyword refusals for pages and chunks');
}

parityTest('a Spanish trigger replacement changes SQL pg_proc bodies while the native English-only store refuses it', {
  methods: ['replaceSearchVectorTriggerFunction'],
  declines: [{ member: 'replaceSearchVectorTriggerFunction', option: 'keyword language spanish (the store indexes english only)' }],
}, async (engine, backend) => {
  if (backend === 'rust') return assertSpanishRefusals([
    () => engine.replaceSearchVectorTriggerFunction('pages', 'spanish'),
    () => engine.replaceSearchVectorTriggerFunction('chunks', 'spanish'),
  ],
    SpanishRefusals.replaceSearchVectorTriggerFunction,
  );
  await engine.replaceSearchVectorTriggerFunction('pages', 'spanish');
  await engine.replaceSearchVectorTriggerFunction('chunks', 'spanish');
  const triggers = await engine.executeRaw<{ proname: string; prosrc: string }>(
    "SELECT proname, prosrc FROM pg_proc WHERE proname = ANY($1::text[]) ORDER BY proname",
    [['update_chunk_search_vector', 'update_page_search_vector']],
  );
  expect(triggers.map(({ proname, prosrc }) => ({ proname, spanish: prosrc.includes("to_tsvector('spanish'") }))).toEqual([
    { proname: 'update_chunk_search_vector', spanish: true },
    { proname: 'update_page_search_vector', spanish: true },
  ]);
  return { triggers: triggers.map(({ proname, prosrc }) => ({ proname, spanish: prosrc.includes("to_tsvector('spanish'") })) };
});

parityTest('a Spanish facts keyword index is real on SQL engines while the native English-only store refuses it', {
  methods: ['ensureFactsKeywordIndex'],
  declines: [{ member: 'ensureFactsKeywordIndex', option: 'keyword language spanish (the store indexes english only)' }],
}, async (engine, backend) => {
  if (backend === 'rust') return assertSpanishRefusals([
    () => engine.ensureFactsKeywordIndex('spanish')],
    SpanishRefusals.ensureFactsKeywordIndex,
  );
  expect(await engine.ensureFactsKeywordIndex('spanish')).toBe('swapped');
  const [factsIndex] = await engine.executeRaw<{ definition: string }>(
    "SELECT pg_get_indexdef(to_regclass('idx_facts_fts')) AS definition",
  );
  expect(factsIndex?.definition).toContain("to_tsvector('spanish'::regconfig");
  return { spanish: factsIndex?.definition.includes("to_tsvector('spanish'::regconfig") === true };
});
