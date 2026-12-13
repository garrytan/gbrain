import { expect } from 'bun:test';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { countEmbeddingHeld as countHeld, coverageRelevance, type CoverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import { withEnv } from '../helpers/with-env.ts';

// A capability refusal is a regression here, not a permitted parity-arm exclusion.
const countEmbeddingHeld: typeof countHeld = async (engine, scope, relevance) => {
  try {
    const result = await countHeld(engine, scope, relevance);
    if (result !== null) expect(await engine.countEmbeddingHeldPages(scope, relevance)).toEqual(result);
    return result;
  } catch (error) { throw new Error((error as Error).message, { cause: error }); }
};

const { parityTest } = parityArms(testBackends());
const ALL: CoverageRelevance = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };
// Keep the caller's file-plane config separate from the fixture's explicit DB-plane choice.
const isolated = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: '/var/tmp/c1-held-empty-config' }, run);
async function held(engine: BrainEngine, slug: string, opts: { sourceId?: string; large?: boolean; reason?: string; skip?: boolean; image?: boolean; type?: string } = {}) {
  await engine.putPage(slug, { type: opts.type ?? 'note', title: slug, compiled_truth: opts.large ? 'x'.repeat(1024 ** 2 + 1) : 'small', timeline: '',
    page_kind: opts.image ? 'image' : 'markdown', frontmatter: opts.skip ? { embed_skip: false } : {} }, { sourceId: opts.sourceId ?? 'default' });
  const page = (await engine.getPage(slug, { sourceId: opts.sourceId ?? 'default' }))!;
  await engine.holdPageEmbedding(Number(page.id), opts.reason ?? 'call_import');
  return Number(page.id);
}
const expected = (total: number, could = total, top?: boolean) => ({ total, could_affect: could, capped: total >= 1000, ...(top === undefined ? {} : { top_counted: top }) });

parityTest('embedding held count applies held and capped rows but excludes stale size and embed_skip rows', {
  methods: ['holdPageEmbedding', 'countEmbeddingHeldPages'], timeout: 120000,
}, async (engine, backend) => isolated(async () => {
  await held(engine, 'held/large', { large: true, reason: 'awaiting_approval' });
  const capped = await held(engine, 'held/capped', { large: true });
  // The native ledger already exists; its engine facade remains a separate deferred member.
  const ledger = backend === 'rust' ? (await (engine as RustEngine).storeFor('holdPageEmbedding')).brain : engine;
  await ledger.reservePageEmbedding(capped, { approved: true, approvedCapUsd: 0, configuredCapUsd: 0, signature: 'fixture', chunks: [{ chunkIndex: 0, costUsd: 1 }], junk: { reason: null } });
  expect((await ledger.readPageEmbeddingBudget(capped)).state).toBe('capped');
  await held(engine, 'held/archive', { reason: 'archive_backfill' });
  await held(engine, 'held/open-day', { reason: 'archive_open_day' });
  await held(engine, 'held/import', { reason: 'call_import' });
  await held(engine, 'held/no-longer-large', { reason: 'awaiting_approval' });
  await held(engine, 'held/skipped', { skip: true });
  const open = await held(engine, 'held/open'); await ledger.openPageEmbeddingHold(open);
  const count = await countEmbeddingHeld(engine, {}, ALL);
  expect(count).toEqual(expected(5));
  return count;
}));

parityTest('embedding held count preserves single multi empty source and page filters', {
  methods: ['countEmbeddingHeldPages'],
}, async (engine, backend) => isolated(async () => {
  await createSource(engine, backend, 'other-held');
  await held(engine, 'held/default');
  await held(engine, 'held/other', { sourceId: 'other-held', type: 'person' });
  const scopes = [{ sourceId: 'default' }, { sourceIds: ['default', 'other-held'] }, { sourceIds: [] }, { sourceId: 'missing' },
    { types: ['person'] }, { excludeSlugPrefixes: ['held/'] }, { pageKind: 'image' }];
  const counts = [];
  for (const [i, scope] of scopes.entries()) {
    const count = await countEmbeddingHeld(engine, scope, ALL);
    expect(count).toEqual(expected([1, 2, 0, 0, 1, 0, 0][i]!)); counts.push(count);
  }
  return counts;
}));

parityTest('embedding held count preserves all type term returned image and exact-top relevance', {
  methods: ['countEmbeddingHeldPages'],
}, async engine => isolated(async () => {
  const note = await held(engine, 'held/widget');
  const image = await held(engine, 'held/picture', { image: true, type: 'image' });
  const variants: Array<[CoverageRelevance, number]> = [
    [ALL, 1], [{ ...ALL, imageArm: true }, 2],
    [coverageRelevance([{ type: 'note' }], '', undefined, new Set()), 1],
    [coverageRelevance([{ type: 'other' }], 'widget', undefined, new Set()), 1],
    [coverageRelevance([{ type: 'other' }], 'wid', undefined, new Set()), 0],
    [coverageRelevance([{ page_id: image, exact_lookup: true }], '', undefined, new Set()), 1],
    [coverageRelevance([{ page_id: note, alias_hit: true }], '', undefined, new Set()), 1],
  ];
  const counts = [];
  for (const [relevance, could] of variants) {
    const count = await countEmbeddingHeld(engine, {}, relevance);
    expect(count).toEqual(expected(2, could, relevance.exactTopPageId === null ? undefined : true)); counts.push(count);
  }
  // SQL top_counted deliberately ignores the read scope, but still requires an applicable held row.
  const outside = await countEmbeddingHeld(engine, { sourceId: 'missing' }, { ...ALL, exactTopPageId: note });
  expect(outside).toEqual(expected(0, 0, true));
  const absent = await countEmbeddingHeld(engine, {}, { ...ALL, exactTopPageId: 999999 });
  expect(absent).toEqual(expected(2, 1, false));
  return { counts, outside, absent };
}));

parityTest('embedding held count returns zero on an empty brain and null when embeddings are disabled', {
  methods: ['countEmbeddingHeldPages'],
}, async engine => isolated(async () => {
  const empty = await countEmbeddingHeld(engine, {}, ALL); expect(empty).toEqual(expected(0));
  await held(engine, 'held/disabled');
  await engine.setConfig('embedding_disabled', 'true');
  const disabled = await countEmbeddingHeld(engine, {}, ALL); expect(disabled).toBeNull();
  return { empty, disabled };
}));
