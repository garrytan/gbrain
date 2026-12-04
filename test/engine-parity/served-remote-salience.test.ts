/**
 * BrainEngine parity: the salience reads a remote caller's operations reach, over the served wire: the pages that mattered
 * lately (getRecentSalience, the get_recent_salience tool) and the salience scores of a list of pages
 * (getSalienceScores, the post-fusion stage of hybrid search and whoknows).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: over an open page, a private page, a readers-only page, a deleted page, a briefing page and pages in
 *    another source, with and without the privacy flag, with the options the salience operation passes (readPolicyOpts),
 *    with a holder allow-list, a source scope, a slug prefix and recency bias, and for a window, a list or a page that
 *    holds nothing.
 *  - Regression: a served answer that differs from the in-process one (a hidden page's score shown or an open page's
 *    dropped, a take count or an average that moved, a page ranked or limited differently, a briefing page not left out)
 *    fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: access-policy.test.ts calls these members on the arm's own engine for a folder rule
 *    only, and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages, takes and emotional weights are written with typed members (putPage, addTakesBatch,
 *    setEmotionalWeightBatch, softDeletePage); the reads run inside withRemoteCaller as get_recent_salience calls them.
 *    getRecentSalience reads "now" for its window and its recency term, so every page is written at run time, the window
 *    is 30 days, and the answer holds only the fields that do not move with time: the page, its title and type, its
 *    emotional weight, its take count and average, and its score rounded to two places (the recency term of a page written
 *    seconds ago is 1 on every arm). `updated_at` is left out. Scores of getSalienceScores carry no time term and compare whole.
 *    The ranked lists have distinct weights where a limit cuts them, so the cut never depends on a tie. Page ids are per arm.
 */
import { expect } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { SalienceResult } from '../../src/core/types.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

/** What the salience operation passes beside the scope (readPolicyOpts): the privacy flag, safe chunks and the holder allow-list. */
const PROD = { excludePrivate: true, requireSafeChunks: true, takesHoldersAllowList: ['world'] };

const take = (page_id: number, row_num: number, claim: string, extra: Partial<TakeBatchInput> = {}): TakeBatchInput => ({
  page_id, row_num, claim, kind: 'take', holder: 'garry', weight: 0.5, ...extra,
});

const round = (n: number) => Number(n.toFixed(2));
const recent = (list: SalienceResult[]) => list.map(r => ({
  slug: r.slug, source_id: r.source_id, title: r.title, type: r.type, emotional_weight: r.emotional_weight, take_count: r.take_count,
  take_avg_weight: round(r.take_avg_weight), score: round(r.score), types: [typeof r.updated_at === 'object', typeof r.score],
}));
const bySlug = (list: SalienceResult[]) => sorted(recent(list), r => `${r.source_id}::${r.slug}`);
const scores = (m: Map<string, number>) => sorted([...m].map(([key, score]) => [key, round(score)] as [string, number]), ([key]) => key);

async function seedSalience(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const put = (slug: string, title: string, sourceId?: string) =>
    engine.putPage(slug, { type: 'note', title, compiled_truth: `${title} body.`, timeline: '', frontmatter: {} }, sourceId ? { sourceId } : undefined);
  const twin = await put('people/jane-doe', 'Jane Doe', 'second');
  await put('briefings/2026-06-30', 'Briefing');
  await put('notes/gone', 'Gone');
  const id = async (slug: string) => Number((await engine.getPage(slug))!.id);
  const pages = { jane: await id('people/jane-doe'), priv: await id('people/jane-zqprivmark'), readers: await id('people/jane-zqreadersmark'), acme: await id('companies/acme'), twin: Number(twin.id) };
  await engine.addTakesBatch([
    take(pages.jane, 1, 'jane open bet', { kind: 'bet', weight: 0.9 }),
    take(pages.jane, 2, 'jane alice bet', { kind: 'bet', holder: 'alice', weight: 0.7 }),
    take(pages.jane, 3, 'jane world fact', { kind: 'fact', holder: 'world', weight: 1 }),
    take(pages.jane, 4, 'jane retired take', { active: false }),
    take(pages.priv, 1, 'private garry bet', { kind: 'bet', weight: 0.8 }),
    take(pages.readers, 1, 'readers garry bet', { kind: 'bet', weight: 0.6 }),
    take(pages.readers, 2, 'readers world fact', { kind: 'fact', holder: 'world', weight: 1 }),
    take(pages.acme, 1, 'acme world fact', { kind: 'fact', holder: 'world', weight: 1 }),
  ]);
  await engine.addTakesBatch([take(pages.twin, 1, 'twin second-source bet', { kind: 'bet', weight: 0.95 })]);
  // Distinct weights on the pages a limit can cut between; the rest keep the default of none.
  await engine.setEmotionalWeightBatch([
    { slug: 'people/jane-doe', source_id: 'second', weight: 0.95 },
    { slug: 'people/jane-doe', source_id: 'default', weight: 0.9 },
    { slug: 'people/jane-zqprivmark', source_id: 'default', weight: 0.85 },
    { slug: 'people/jane-zqreadersmark', source_id: 'default', weight: 0.8 },
    { slug: 'companies/acme', source_id: 'default', weight: 0.6 },
    { slug: 'meetings/2026-01-01-acme', source_id: 'default', weight: 0.5 },
    { slug: 'briefings/2026-06-30', source_id: 'default', weight: 0.99 },
    { slug: 'notes/gone', source_id: 'default', weight: 0.97 },
  ]);
  await engine.softDeletePage('notes/gone');
  const refs = [
    ...['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'companies/acme', 'meetings/2026-01-01-acme', 'meetings/2026-01-02-zqprivmark',
      'briefings/2026-06-30', 'notes/gone', 'people/nobody'].map(slug => ({ slug, source_id: 'default' })),
    { slug: 'people/jane-doe', source_id: 'second' },
    { slug: 'people/jane-doe', source_id: 'absent' },
  ];
  return { refs };
}

parityTest('a remote caller reads the recently salient pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'addTakesBatch', 'setEmotionalWeightBatch', 'softDeletePage', 'getRecentSalience'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedSalience(engine, backend);
  const read = async (as: As) => {
    const out = {
      plain: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100 }))),
      privacy: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true }))),
      prod: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, ...PROD, sourceId: 'default' }))),
      prodDefaults: bySlug(await as(() => engine.getRecentSalience({ ...PROD, sourceId: 'default' }))),
      holdersOff: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, takesHoldersAllowList: undefined }))),
      holdersNone: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, takesHoldersAllowList: [] }))),
      second: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, sourceId: 'second' }))),
      federated: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, sourceIds: ['default', 'second'] }))),
      absent: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, sourceId: 'absent' }))),
      people: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, slugPrefix: 'people/' }))),
      meetings: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, slugPrefix: 'meetings/' }))),
      briefings: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, slugPrefix: 'briefings' }))),
      biased: bySlug(await as(() => engine.getRecentSalience({ days: 30, limit: 100, excludePrivate: true, recency_bias: 'on' }))),
      // Distinct scores at the cut: the open page of each source rank above every other page the caller may read.
      limited: recent(await as(() => engine.getRecentSalience({ days: 30, limit: 2, excludePrivate: true }))).map(r => `${r.source_id}::${r.slug}`),
      limitedScoped: recent(await as(() => engine.getRecentSalience({ days: 30, limit: 2, excludePrivate: true, sourceId: 'default' }))).map(r => `${r.source_id}::${r.slug}`),
      empty: await as(() => engine.getRecentSalience({ days: 0, limit: 100, excludePrivate: true })),
    };
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const names = (rows: Array<{ slug: string }>) => rows.map(r => r.slug);
  // Not vacuous: the open pages are ranked, the hidden pages and the briefing page and the deleted page are not, and the window of zero days is empty.
  expect(names(answer.world.privacy)).toContain('people/jane-doe');
  expect(names(answer.world.privacy)).not.toContain('people/jane-zqprivmark');
  expect(names(answer.world.privacy)).not.toContain('briefings/2026-06-30');
  expect(names(answer.world.privacy)).not.toContain('notes/gone');
  expect(names(answer.alice.privacy)).toContain('people/jane-zqreadersmark');
  expect(names(answer.world.privacy)).not.toContain('people/jane-zqreadersmark');
  expect(names(answer.world.briefings)).toEqual(['briefings/2026-06-30']);
  expect(answer.world.limited).toEqual(['default::people/jane-doe', 'second::people/jane-doe']);
  expect(answer.world.empty).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the salience scores of a list of pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'addTakesBatch', 'setEmotionalWeightBatch', 'softDeletePage', 'getSalienceScores'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  const { refs } = await seedSalience(engine, backend);
  const read = async (as: As) => ({
    plain: scores(await as(() => engine.getSalienceScores(refs))),
    privacy: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true }))),
    prod: scores(await as(() => engine.getSalienceScores(refs, { ...PROD, sourceIds: ['default'] }))),
    holdersOff: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, takesHoldersAllowList: undefined }))),
    holdersNone: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, takesHoldersAllowList: [] }))),
    garry: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, takesHoldersAllowList: ['garry', 'world'] }))),
    second: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, sourceId: 'second' }))),
    federated: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, sourceIds: ['default', 'second'] }))),
    absent: scores(await as(() => engine.getSalienceScores(refs, { excludePrivate: true, sourceId: 'absent' }))),
    one: scores(await as(() => engine.getSalienceScores([refs[0]!], { excludePrivate: true }))),
    none: scores(await as(() => engine.getSalienceScores([], { excludePrivate: true }))),
    missing: scores(await as(() => engine.getSalienceScores([{ slug: 'people/nobody', source_id: 'default' }], { excludePrivate: true }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const keys = (rows: Array<[string, number]>) => rows.map(([key]) => key);
  // Not vacuous: the open pages score, a hidden page, a deleted page and a page that does not exist do not, and the empty list scores nothing.
  expect(keys(answer.world.privacy)).toContain('default::people/jane-doe');
  expect(keys(answer.world.privacy)).toContain('second::people/jane-doe');
  expect(keys(answer.world.privacy)).not.toContain('default::people/jane-zqprivmark');
  expect(keys(answer.alice.privacy)).toContain('default::people/jane-zqreadersmark');
  expect(keys(answer.world.privacy)).not.toContain('default::people/jane-zqreadersmark');
  expect(keys(answer.world.privacy)).not.toContain('default::notes/gone');
  expect(answer.world.none).toEqual([]);
  expect(answer.world.missing).toEqual([]);
  return answer;
});
