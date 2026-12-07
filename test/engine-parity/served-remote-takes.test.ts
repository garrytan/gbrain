/**
 * BrainEngine parity: the takes a remote caller's operations read, over the served wire (listTakes, listActiveTakesForPages,
 * getScorecard, getCalibrationCurve, countStaleTakes, searchTakesVector).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each of these reads,
 *    called by a remote caller with no identity and by the remote member alice-example, answers what PGLite answers in
 *    process for the same caller: over takes on an open page, a private page, a readers-only page and a page in another
 *    source, with and without the privacy flag, a holder allow-list and a source scope, and for a page, a holder or a
 *    source that has no takes.
 *  - Regression: a served answer that differs from the in-process one (a hidden page's take shown or an open page's
 *    dropped, a count or a curve bucket that moved, a vector hit missing) fails the harness comparison; a refusal fails
 *    the case.
 *  - Why existing coverage misses it: takes, extract-takes and take-vector-search call these members on the arm's own
 *    engine, and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Takes are written with addTakesBatch, resolveTake and updateTakeEmbeddings; the reads run inside
 *    withRemoteCaller with the options the takes operations pass (readPolicyOpts). Ids and times are per arm, so answers
 *    name rows by page slug and claim.
 */
import { expect } from 'bun:test';
import type { BrainEngine, Take, TakeBatchInput, TakeHit } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { basisEmbedding, createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const PRIVATE_PAGES = ['people/jane-zqprivmark', 'people/jane-zqreadersmark'];
const round = (n: number | null | undefined) => (n == null ? n : Number(n.toFixed(4)));

const take = (page_id: number, row_num: number, claim: string, extra: Partial<TakeBatchInput> = {}): TakeBatchInput => ({
  page_id, row_num, claim, kind: 'take', holder: 'garry', weight: 0.5, ...extra,
});

/** The entity brain with takes on an open page, an owner-private page, a readers-only page, a second open page and a page in another source. */
async function seedTakes(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const twin = await engine.putPage('people/jane-doe', { type: 'person', title: 'Jane Doe', compiled_truth: 'Twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  const id = async (slug: string) => Number((await engine.getPage(slug))!.id);
  const pages = { jane: await id('people/jane-doe'), priv: await id('people/jane-zqprivmark'), readers: await id('people/jane-zqreadersmark'), acme: await id('companies/acme'), twin: Number(twin.id) };
  await engine.addTakesBatch([
    take(pages.jane, 1, 'jane open bet', { kind: 'bet', weight: 0.9, since_date: '2026-01-10', source: 'meeting' }),
    take(pages.jane, 2, 'jane alice bet', { kind: 'bet', holder: 'alice', weight: 0.7, since_date: '2026-02-10' }),
    take(pages.jane, 3, 'jane world fact', { kind: 'fact', holder: 'world', weight: 1 }),
    take(pages.jane, 4, 'jane retired take', { active: false }),
    take(pages.priv, 1, 'private garry bet', { kind: 'bet', weight: 0.8, since_date: '2026-03-10' }),
    take(pages.priv, 2, 'private alice bet', { kind: 'bet', holder: 'alice', weight: 0.3, since_date: '2026-03-20' }),
    take(pages.readers, 1, 'readers garry bet', { kind: 'bet', weight: 0.6, since_date: '2026-04-10' }),
    take(pages.readers, 2, 'readers alice bet', { kind: 'bet', holder: 'alice', weight: 0.4, since_date: '2026-04-20' }),
    take(pages.acme, 1, 'acme open bet', { kind: 'bet', weight: 0.5, since_date: '2026-05-10' }),
    take(pages.acme, 2, 'acme world fact', { kind: 'fact', holder: 'world', weight: 1 }),
  ]);
  await engine.addTakesBatch([take(pages.twin, 1, 'twin second-source bet', { kind: 'bet', weight: 0.95, since_date: '2026-06-10' })]);
  const names = new Map<number, string>(Object.entries(pages).map(([name, pageId]) => [pageId, name]));
  return { pages, names, missing: Math.max(...Object.values(pages)) + 100_000 };
}

/** The part of a take that is the same on every arm. */
const view = (t: Take) => ({
  page_slug: t.page_slug, row_num: t.row_num, claim: t.claim, kind: t.kind, holder: t.holder, weight: t.weight, since_date: t.since_date,
  until_date: t.until_date, source: t.source, active: t.active, resolved_quality: t.resolved_quality, resolved_outcome: t.resolved_outcome,
});
const views = (rows: Take[]) => sorted(rows.map(view), r => `${r.page_slug}#${String(r.row_num).padStart(3, '0')}#${r.claim}`);
const hitView = (hits: TakeHit[]) => hits.map(h => ({
  page_slug: h.page_slug, row_num: h.row_num, claim: h.claim, kind: h.kind, holder: h.holder, weight: h.weight, since_date: h.since_date,
  until_date: h.until_date, source: h.source, score: Number(h.score.toFixed(6)), types: [typeof h.take_id, typeof h.page_id, typeof h.score],
}));
const slugsOf = (rows: Array<{ page_slug: string }>) => [...new Set(rows.map(r => r.page_slug))].sort();

parityTest('a remote caller lists the takes of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'addTakesBatch', 'listTakes', 'listActiveTakesForPages'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  const { pages, names, missing } = await seedTakes(engine, backend);
  const read = async (as: As) => {
    const list = async (opts: Parameters<BrainEngine['listTakes']>[0]) => views(await as(() => engine.listTakes(opts)));
    const byPage: Record<string, unknown> = {};
    for (const [name, pageId] of Object.entries(pages)) {
      byPage[name] = {
        open: await list({ page_id: pageId }),
        hidden: await list({ page_id: pageId, excludePrivate: true }),
        inactive: await list({ page_id: pageId, active: false, excludePrivate: true }),
      };
    }
    const active = new Map(await as(() => engine.listActiveTakesForPages([...Object.values(pages), missing], { takesHoldersAllowList: undefined })));
    const garry = await as(() => engine.listActiveTakesForPages([...Object.values(pages), missing], { takesHoldersAllowList: ['garry', 'world'] }));
    const nobody = await as(() => engine.listActiveTakesForPages([pages.jane], { takesHoldersAllowList: [] }));
    const shape = (m: Map<number, Take[]>) => sorted([...m.entries()].map(([pageId, ts]) => `${names.get(pageId) ?? 'missing'}=${ts.map(t => t.claim).join('|')}`));
    return {
      byPage,
      all: await list({}),
      privacy: await list({ excludePrivate: true }),
      world: await list({ excludePrivate: true, takesHoldersAllowList: ['world'] }),
      garry: await list({ excludePrivate: true, takesHoldersAllowList: ['garry'] }),
      nobody: await list({ excludePrivate: true, takesHoldersAllowList: [] }),
      bySlug: await list({ page_slug: 'people/jane-doe', excludePrivate: true }),
      hiddenSlug: await list({ page_slug: 'people/jane-zqprivmark', excludePrivate: true }),
      readersSlug: await list({ page_slug: 'people/jane-zqreadersmark', excludePrivate: true }),
      second: await list({ sourceId: 'second', excludePrivate: true }),
      defaultSource: await list({ sourceId: 'default', excludePrivate: true }),
      federated: await list({ sourceIds: ['default', 'second'], excludePrivate: true, holder: 'garry', kind: 'bet' }),
      eligible: await list({ excludePrivate: true, eligibility: {} }),
      bets: await list({ excludePrivate: true, kind: 'bet', sortBy: 'weight', limit: 3 }),
      paged: await list({ excludePrivate: true, kind: 'bet', sortBy: 'weight', limit: 2, offset: 2 }),
      missingSlug: await list({ page_slug: 'notes/none', excludePrivate: true }),
      missingPage: await list({ page_id: missing, excludePrivate: true }),
      active: shape(active),
      activeGarry: shape(garry),
      activeNobody: shape(nobody),
      activeNone: (await as(() => engine.listActiveTakesForPages([]))).size,
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(slugsOf(await asWorld(() => engine.listTakes({ excludePrivate: true })))).toEqual(['companies/acme', 'people/jane-doe']);
  expect(answer.world.all.length).toBeGreaterThan(answer.world.privacy.length);
  for (const slug of PRIVATE_PAGES) expect(slugsOf(answer.world.privacy)).not.toContain(slug);
  expect(slugsOf(answer.alice.privacy)).toContain('people/jane-zqreadersmark');
  expect(slugsOf(answer.alice.privacy)).not.toContain('people/jane-zqprivmark');
  expect(answer.world.second.map(t => t.claim)).toEqual(['twin second-source bet']);
  expect(answer.world.missingSlug).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the scorecard and calibration curve of takes on open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'addTakesBatch', 'resolveTake', 'getScorecard', 'getCalibrationCurve'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  const { pages } = await seedTakes(engine, backend);
  const resolutions: Array<[number, number, 'correct' | 'incorrect' | 'partial']> = [
    [pages.jane, 1, 'correct'], [pages.jane, 2, 'incorrect'], [pages.priv, 1, 'correct'], [pages.priv, 2, 'incorrect'],
    [pages.readers, 1, 'correct'], [pages.readers, 2, 'partial'], [pages.acme, 1, 'incorrect'], [pages.twin, 1, 'correct'],
  ];
  for (const [pageId, row, quality] of resolutions) await engine.resolveTake(pageId, row, { quality, resolvedBy: 'garry' });
  const read = async (as: As) => {
    const card = async (opts: Parameters<BrainEngine['getScorecard']>[0], allow?: string[]) => {
      const c = await as(() => engine.getScorecard(opts, allow));
      return { ...c, accuracy: round(c.accuracy), brier: round(c.brier), partial_rate: round(c.partial_rate), unresolvable_rate: round(c.unresolvable_rate) };
    };
    const curve = async (opts: Parameters<BrainEngine['getCalibrationCurve']>[0], allow?: string[]) =>
      (await as(() => engine.getCalibrationCurve(opts, allow))).map(b => ({ lo: round(b.bucket_lo), hi: round(b.bucket_hi), n: b.n, observed: round(b.observed), predicted: round(b.predicted) }));
    return {
      card: {
        all: await card({}),
        privacy: await card({ excludePrivate: true }),
        garry: await card({ excludePrivate: true, holder: 'garry' }, ['garry']),
        alice: await card({ excludePrivate: true, holder: 'alice' }, ['alice']),
        domain: await card({ excludePrivate: true, domainPrefix: 'people/' }),
        since: await card({ excludePrivate: true, since: '2026-03-01' }),
        until: await card({ excludePrivate: true, until: '2026-03-01' }),
        second: await card({ excludePrivate: true, sourceId: 'second' }),
        defaultSource: await card({ excludePrivate: true, sourceId: 'default' }),
        federated: await card({ excludePrivate: true, sourceIds: ['default', 'second'] }, ['garry', 'alice']),
        nobody: await card({ excludePrivate: true }, []),
        noHolder: await card({ excludePrivate: true, holder: 'nobody' }),
      },
      curve: {
        all: await curve({}),
        privacy: await curve({ excludePrivate: true }),
        garry: await curve({ excludePrivate: true, holder: 'garry' }, ['garry']),
        coarse: await curve({ excludePrivate: true, bucketSize: 0.5 }),
        second: await curve({ excludePrivate: true, sourceId: 'second' }),
        defaultSource: await curve({ excludePrivate: true, sourceId: 'default' }),
        federated: await curve({ excludePrivate: true, sourceIds: ['default', 'second'] }, ['garry', 'alice']),
        nobody: await curve({ excludePrivate: true }, []),
        noHolder: await curve({ excludePrivate: true, holder: 'nobody' }),
      },
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.card.all.total_bets).toBeGreaterThan(answer.world.card.privacy.total_bets);
  expect(answer.world.card.second).toMatchObject({ total_bets: 1, resolved: 1, correct: 1 });
  expect(answer.world.card.nobody).toMatchObject({ total_bets: 0, accuracy: null });
  expect(answer.world.curve.privacy.length).toBeGreaterThan(0);
  expect(answer.world.curve.nobody).toEqual([]);
  return answer;
});

parityTest('a remote caller counts stale takes and searches take vectors over open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'addTakesBatch', 'listTakes', 'updateTakeEmbeddings', 'countStaleTakes', 'searchTakesVector'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  const { pages } = await seedTakes(engine, backend);
  const ids = new Map<string, number>();
  for (const pageId of Object.values(pages)) for (const t of await engine.listTakes({ page_id: pageId })) ids.set(t.claim, Number(t.id));
  // Each take leans at its own angle from the query (axis 0), so no two hits tie; the unlisted takes are never embedded.
  const lean: Array<[string, number]> = [
    ['private garry bet', 0.05], ['jane open bet', 0.1], ['readers garry bet', 0.15], ['jane alice bet', 0.2], ['private alice bet', 0.22],
    ['readers alice bet', 0.25], ['twin second-source bet', 0.3], ['acme open bet', 0.35],
  ];
  const written = await engine.updateTakeEmbeddings(lean.map(([claim, l], i) => {
    const embedding = basisEmbedding(0);
    embedding[2 + i] = l;
    return { take_id: ids.get(claim)!, embedding, claim, model: 'embed-m1' };
  }));
  expect(written).toBe(lean.length);
  const query = basisEmbedding(0);
  const read = async (as: As) => {
    const hits = async (opts: Parameters<BrainEngine['searchTakesVector']>[1]) => hitView(await as(() => engine.searchTakesVector(query, opts)));
    return {
      stale: await as(() => engine.countStaleTakes()),
      staleModel: await as(() => engine.countStaleTakes({ model: 'embed-m1', dims: 1536 })),
      staleOtherModel: await as(() => engine.countStaleTakes({ model: 'embed-m2', dims: 1536 })),
      staleOtherWidth: await as(() => engine.countStaleTakes({ model: 'embed-m1', dims: 768 })),
      staleSecond: await as(() => engine.countStaleTakes({ sourceId: 'second' })),
      staleDefault: await as(() => engine.countStaleTakes({ sourceId: 'default' })),
      staleNoSource: await as(() => engine.countStaleTakes({ sourceId: 'no-such-source' })),
      all: await hits(undefined),
      privacy: await hits({ excludePrivate: true }),
      limited: await hits({ excludePrivate: true, limit: 2 }),
      garry: await hits({ excludePrivate: true, takesHoldersAllowList: ['garry'] }),
      alice: await hits({ excludePrivate: true, takesHoldersAllowList: ['alice'] }),
      nobody: await hits({ excludePrivate: true, takesHoldersAllowList: [] }),
      second: await hits({ excludePrivate: true, sourceIds: ['second'] }),
      defaultSource: await hits({ excludePrivate: true, sourceId: 'default' }),
      eligible: await hits({ excludePrivate: true, eligibility: {} }),
      none: await as(async () => hitView(await engine.searchTakesVector(basisEmbedding(1), { excludePrivate: true, takesHoldersAllowList: [] }))),
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.stale).toBe(11 - 1 - lean.length); // 11 takes, one inactive, the rest of those without a vector
  expect(answer.world.privacy.map(h => h.claim)).toContain('jane open bet');
  for (const slug of PRIVATE_PAGES) expect(answer.world.privacy.map(h => h.page_slug)).not.toContain(slug);
  expect(answer.alice.privacy.map(h => h.page_slug)).toContain('people/jane-zqreadersmark');
  expect(answer.world.second.map(h => h.claim)).toEqual(['twin second-source bet']);
  expect(answer.world.nobody).toEqual([]);
  return answer;
});
