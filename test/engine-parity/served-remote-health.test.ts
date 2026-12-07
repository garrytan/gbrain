/**
 * BrainEngine parity: the aggregate reads a remote caller's operations reach (doctor, stats, health, search coverage and
 * the onboarding coach), over the served wire: the onboarding counts (countOnboardSignal), the pending-projection count and
 * the index-rebuild progress that search coverage reports (countPendingProjectionPages, projectionRebuildProgress), the
 * anomaly scan (findAnomalies), brain stats and health (getStats, getHealth) and the enrich candidates
 * (listEnrichCandidates).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller, over open, private (visibility: private), readers-only (readable_by), other-source, soft-deleted and
 *    unsealed pages, for the source scopes and the privacy flag each read takes.
 *  - Regression: a served answer that differs from the in-process one (a count that includes or drops a hidden page, a
 *    scope applied for the wrong caller, a cohort or candidate missing or added, a coverage figure that drifts) fails the
 *    harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: persistence, access-policy, embed-stale-work and collate-engine-sql call these
 *    members on the arm's own engine with no remote caller, and countOnboardSignal, getStats and getHealth have no
 *    remote-caller case (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages, tags, timeline entries, takes and activation claims are written with typed members; the reads run
 *    inside withRemoteCaller as the production callers call them (src/core/ops/admin.ts, ops/salience.ts, ops/search.ts,
 *    onboard/mcp-onboarding.ts). Page ids, times and the measured rebuild rate are per arm, so answers leave them out.
 *  - Left out of the answers, each for one reason: the rebuild's `pages_per_second` is a timing measured from the start of
 *    the rebuild, so a case keeps only whether it is rated (null or positive); and `getHealth` is read through the engine
 *    (not the op), so it carries no `computed_at` or `embedding_column`, which the op adds. No size in bytes, planner
 *    estimate or other time value is part of these answers.
 *  - listEnrichCandidates is called with the three orders a remote-reachable caller can use (inbound-links, updated,
 *    salience). The `owner-contact` order is not called: the owner anchor resolves for the trusted local caller only
 *    (identity/owner.ts), so no remote caller sends it, and the Rust store refuses it (stats.ts listEnrichCandidates).
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { CoverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import type { ProjectionReadinessScope } from '../../src/core/search/projection-readiness.ts';
import { resolveEntityTypes } from '../../src/core/schema-pack/entity-types.ts';
import type { OnboardSignal } from '../../src/core/engine-sql/health.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk } from './chunk-fixtures.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const PRIVATE = { visibility: 'private' };
const READERS = { readable_by: ['alice-example'] };
const ALL: CoverageRelevance = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };
const NONE: CoverageRelevance = { ...ALL, all: false };
const SIGNALS: OnboardSignal[] = ['stale_chunks', 'entities', 'linked_entities', 'timeline_entities', 'takes', 'pages'];

async function put(engine: BrainEngine, slug: string, body: string, frontmatter: Record<string, unknown> = {}, sourceId?: string, type = 'note') {
  return engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
}

/**
 * The entity brain (sealed pages whose chunks carry no vector, so each counts as a stale chunk) plus, per hiding rule, pages
 * the remote caller may not read, a second source, a soft-deleted page, unsealed pages, tags, timeline entries, takes and
 * emotional weights. Every kind of page exists open, private and readers-only, so a count that ignores a hiding rule differs
 * from one that applies it.
 */
async function seedHealthBrain(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  // Unsealed pages (no chunks installed): one of each hiding rule, and one in the second source.
  await put(engine, 'notes/unsealed-open', 'An open unsealed note.');
  await put(engine, 'notes/unsealed-zqprivmark', 'A private unsealed note. zqprivmark.', PRIVATE);
  await put(engine, 'notes/unsealed-zqreadersmark', 'A readers-only unsealed note. zqreadersmark.', READERS);
  await put(engine, 'notes/unsealed-second', 'A second-source unsealed note.', {}, 'second');
  // Sealed pages in the second source and a soft-deleted page.
  await put(engine, 'people/second-person', 'A person of the second source.', {}, 'second', 'person');
  await engine.sealChunks('people/second-person', [chunk(0, 'A person of the second source.')], { sourceId: 'second' });
  await put(engine, 'notes/gone', 'A deleted note.');
  await engine.softDeletePage('notes/gone');
  // Tags: three open pages, one private, one readers-only; and one tag on an open page of the second source.
  for (const slug of ['people/jane-doe', 'companies/acme', 'notes/zed-open-note', 'people/jane-zqprivmark', 'people/jane-zqreadersmark']) await engine.addTag(slug, 'probe');
  await engine.addTag('people/second-person', 'probe', { sourceId: 'second' });
  // Timeline entries: an open page, a private page and a readers-only page.
  for (const slug of ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark']) {
    await engine.addTimelineEntry(slug, { date: '2026-01-05', summary: `${slug} timeline entry`, detail: '' });
  }
  // Takes on an open page, a private page and a readers-only page.
  const id = async (slug: string) => Number((await engine.getPage(slug))!.id);
  const take = (page_id: number, row_num: number, claim: string) => ({ page_id, row_num, claim, kind: 'bet' as const, holder: 'garry', weight: 0.5 });
  await engine.addTakesBatch([
    take(await id('people/jane-doe'), 1, 'jane open bet'),
    take(await id('people/jane-zqprivmark'), 1, 'private bet'),
    take(await id('people/jane-zqreadersmark'), 1, 'readers bet'),
  ]);
  // Emotional weights: the salience order ranks by them.
  await engine.setEmotionalWeightBatch([
    { slug: 'people/jane-doe', source_id: 'default', weight: 0.2 }, { slug: 'people/jane-zqprivmark', source_id: 'default', weight: 0.9 },
    { slug: 'people/jane-zqreadersmark', source_id: 'default', weight: 0.7 }, { slug: 'people/zed-x', source_id: 'default', weight: 0.5 },
  ]);
}

parityTest('a remote caller reads the onboarding counts over open, private, readers-only, other-source and deleted pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'addTag', 'addTimelineEntry',
    'addTakesBatch', 'setEmotionalWeightBatch', 'countOnboardSignal'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedHealthBrain(engine, backend);
  const brainWide = (await resolveEntityTypes(engine, null)).filter;
  const filters = { brainWide, personOnly: { types: ['person'], per_source: [] }, none: { types: [], per_source: [] },
    perSource: { types: ['person'], per_source: [{ source_id: 'second', types: ['person', 'note'] }] } };
  const read = async (as: As) => {
    const out: Record<string, Record<string, number>> = {};
    for (const [name, filter] of Object.entries(filters)) {
      out[name] = {};
      // The production caller (onboard/mcp-onboarding.ts) passes an abort signal with every count.
      for (const signal of SIGNALS) out[name][signal] = await as(() => engine.countOnboardSignal(signal, filter as never, { signal: new AbortController().signal }));
    }
    out.noOptions = {};
    for (const signal of SIGNALS) out.noOptions[signal] = await as(() => engine.countOnboardSignal(signal, brainWide));
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  // Non-vacuous: the entity filter finds people, and the signals count something.
  expect(answer.world.personOnly!.entities).toBeGreaterThan(0);
  expect(answer.world.brainWide!.stale_chunks).toBeGreaterThan(0);
  expect(answer.world.none!.entities).toBe(0);
  // What the engines do: the counts are brain-wide, so a caller's identity and the privacy flag change nothing.
  expect(answer.alice).toEqual(answer.world);
  return answer;
});

parityTest('a remote caller reads the pending-projection count and the rebuild progress of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'addTag', 'addTimelineEntry', 'addTakesBatch', 'setEmotionalWeightBatch', 'claimSegmentedProjection', 'countPendingProjectionPages', 'projectionRebuildProgress'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedHealthBrain(engine, backend);
  const pageId = async (slug: string, sourceId = 'default') => Number((await engine.getPage(slug, { sourceId }))!.id);
  const returned = [await pageId('notes/unsealed-open'), await pageId('notes/unsealed-zqprivmark'), await pageId('notes/unsealed-second', 'second')];
  const relevances: Record<string, CoverageRelevance> = {
    all: ALL, none: NONE, notes: { ...NONE, types: ['note'] }, people: { ...NONE, types: ['person'] }, returned: { ...NONE, pageIds: returned },
    exactPrivate: { ...NONE, exactTopPageId: await pageId('notes/unsealed-zqprivmark') },
    exactOpen: { ...NONE, exactTopPageId: await pageId('notes/unsealed-open') },
  };
  const scopes: Record<string, ProjectionReadinessScope> = {
    all: {}, hidden: { excludePrivate: true }, shown: { excludePrivate: false }, default: { sourceId: 'default', excludePrivate: true },
    second: { sourceId: 'second', excludePrivate: true }, both: { sourceIds: ['default', 'second'], excludePrivate: true },
    noSources: { sourceIds: [], excludePrivate: true }, absent: { sourceId: 'absent', excludePrivate: true },
    notes: { types: ['note'], excludePrivate: true }, noUnsealed: { excludeSlugPrefixes: ['notes/unsealed'], excludePrivate: true },
  };
  // The rebuild's rate is a timing since the rebuild started, so only whether it is rated is kept.
  const progress = async (as: As, scope: ProjectionReadinessScope) => {
    const p = await as(() => engine.projectionRebuildProgress(scope));
    return p === null ? null : { done: p.done, total: p.total, rated: p.pages_per_second === null ? null : p.pages_per_second > 0 };
  };
  const read = async (as: As) => {
    const counts: Record<string, unknown> = {};
    const rebuild: Record<string, unknown> = {};
    for (const [name, scope] of Object.entries(scopes)) {
      counts[name] = await as(() => engine.countPendingProjectionPages(scope, ALL));
      rebuild[name] = await progress(as, scope);
    }
    const relevant: Record<string, unknown> = {};
    for (const [name, relevance] of Object.entries(relevances)) relevant[name] = await as(() => engine.countPendingProjectionPages({ sourceId: 'default', excludePrivate: true }, relevance));
    return { counts, relevant, rebuild };
  };
  const before = { world: await read(asWorld), alice: await read(asAlice) };
  // An index rebuild is running while an activation row waits on a text page in scope.
  for (const slug of ['notes/unsealed-open', 'notes/unsealed-zqprivmark', 'notes/unsealed-zqreadersmark']) await engine.claimSegmentedProjection({ sourceId: 'default', slug }, 'protocol_activation');
  await engine.claimSegmentedProjection({ sourceId: 'second', slug: 'notes/unsealed-second' }, 'protocol_activation');
  const during = { world: await read(asWorld), alice: await read(asAlice) };
  const answer = { before, during };
  const total = (r: { counts: Record<string, unknown> }, scope: string) => (r.counts[scope] as { total: number } | null)?.total;
  // Non-vacuous: pages wait for indexing, the rebuild runs once rows are claimed, and the privacy flag changes what a caller counts.
  expect(total(before.world, 'all')).toBeGreaterThan(0);
  expect(total(before.world, 'hidden')).toBeLessThan(total(before.world, 'all')!);
  expect(during.world.rebuild.all).not.toBeNull();
  return answer;
});

parityTest('a remote caller reads the anomaly cohorts of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'addTag', 'addTimelineEntry', 'addTakesBatch', 'setEmotionalWeightBatch', 'findAnomalies'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedHealthBrain(engine, backend);
  const today = new Date((await engine.getPage('people/jane-doe'))!.updated_at).toISOString().slice(0, 10);
  const view = (rows: Awaited<ReturnType<BrainEngine['findAnomalies']>>) => sorted(rows.map(r => ({
    kind: r.cohort_kind, value: r.cohort_value, count: r.count, mean: r.baseline_mean, stddev: r.baseline_stddev, sigma: r.sigma_observed, slugs: [...r.page_slugs].sort(),
  })), r => `${r.kind}:${r.value}`);
  const opts = { since: today, lookback_days: 1 };
  const read = async (as: As) => ({
    hidden: view(await as(() => engine.findAnomalies({ ...opts, excludePrivate: true }))),
    shown: view(await as(() => engine.findAnomalies({ ...opts, excludePrivate: false }))),
    plain: view(await as(() => engine.findAnomalies(opts))),
    default: view(await as(() => engine.findAnomalies({ ...opts, sourceIds: ['default'], excludePrivate: true }))),
    second: view(await as(() => engine.findAnomalies({ ...opts, sourceId: 'second', excludePrivate: true }))),
    idsWin: view(await as(() => engine.findAnomalies({ ...opts, sourceId: 'second', sourceIds: ['default'], excludePrivate: true }))),
    emptyIds: view(await as(() => engine.findAnomalies({ ...opts, sourceIds: [], excludePrivate: true }))),
    absent: view(await as(() => engine.findAnomalies({ ...opts, sourceId: 'absent', excludePrivate: true }))),
    strict: view(await as(() => engine.findAnomalies({ ...opts, sigma: 0.5, excludePrivate: true }))),
    past: view(await as(() => engine.findAnomalies({ since: '2020-01-01', lookback_days: 7, excludePrivate: true }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const probe = (rows: ReturnType<typeof view>) => rows.find(r => r.kind === 'tag' && r.value === 'probe');
  // Non-vacuous: the probe tag is a cohort, and the privacy flag decides which of its pages a caller sees.
  expect(probe(answer.world.shown)).toBeDefined();
  expect(probe(answer.world.hidden)?.slugs).not.toContain('people/jane-zqprivmark');
  expect(probe(answer.world.shown)?.slugs).toContain('people/jane-zqprivmark');
  // The readers-only page shows to its named reader and not to a caller with no identity.
  expect(probe(answer.alice.hidden)?.slugs).toContain('people/jane-zqreadersmark');
  expect(probe(answer.world.hidden)?.slugs).not.toContain('people/jane-zqreadersmark');
  return answer;
});

parityTest('a remote caller reads brain stats and health over open, private, readers-only, other-source and deleted pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'addTag', 'addTimelineEntry', 'addTakesBatch', 'setEmotionalWeightBatch', 'getStats', 'getHealth'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedHealthBrain(engine, backend);
  // The scopes the ops pass (ops/admin.ts diagnosticScope): none, a source, a federated list, and the sentinel that matches no source.
  const scopes: Record<string, { sourceId?: string; sourceIds?: string[] } | undefined> = {
    none: undefined, empty: {}, default: { sourceId: 'default' }, second: { sourceId: 'second' }, both: { sourceIds: ['default', 'second'] },
    idsWin: { sourceId: 'second', sourceIds: ['default'] }, noSources: { sourceIds: [] }, absent: { sourceId: 'absent' }, sentinel: { sourceId: '__all__' },
  };
  const health = (h: Awaited<ReturnType<BrainEngine['getHealth']>>) => ({ ...h, most_connected: sorted(h.most_connected, m => `${m.slug}:${m.link_count}`) });
  const read = async (as: As) => {
    const stats: Record<string, unknown> = {};
    const healths: Record<string, unknown> = {};
    for (const [name, scope] of Object.entries(scopes)) {
      stats[name] = await as(() => engine.getStats(scope));
      healths[name] = health(await as(() => engine.getHealth(scope)));
    }
    return { stats, health: healths };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const stats = answer.world.stats as Record<string, { page_count: number; tag_count: number; timeline_entry_count: number }>;
  // Non-vacuous: pages exist, the second source holds fewer than the whole, the sentinel matches nothing.
  expect(stats.none!.page_count).toBeGreaterThan(stats.second!.page_count);
  expect(stats.second!.page_count).toBeGreaterThan(0);
  expect(stats.sentinel!.page_count).toBe(0);
  // What the engines do: the counters are scoped by source only, so they include the private and the readers-only pages, and
  // a caller's identity changes nothing (each page of the entity brain and the unsealed notes counts once).
  expect(answer.alice).toEqual(answer.world);
  expect(stats.none!.page_count).toBe(stats.both!.page_count);
  // 15 entity-brain pages (two private, two readers-only among them), 4 unsealed notes (one each private and readers-only) and the second-source person; the deleted note is not counted.
  expect(stats.none!.page_count).toBe(20);
  return answer;
});

parityTest('a remote caller reads the enrich candidates of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'addTag', 'addTimelineEntry', 'addTakesBatch', 'setEmotionalWeightBatch', 'listEnrichCandidates'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedHealthBrain(engine, backend);
  // The production callers (commands/enrich.ts, learning/duplicates.ts) pass these options; rows carry no id or time.
  const view = (rows: Awaited<ReturnType<BrainEngine['listEnrichCandidates']>>) => rows.map(r => ({
    source: r.source_id, slug: r.slug, type: r.type, title: r.title, body_len: r.body_len, inbound: r.inbound_count,
  }));
  const base = { types: ['person' as const, 'company' as const, 'note' as const], thinThreshold: 100, limit: 50 };
  const read = async (as: As) => ({
    inbound: view(await as(() => engine.listEnrichCandidates({ ...base, order: 'inbound-links' }))),
    updated: view(await as(() => engine.listEnrichCandidates({ ...base, order: 'updated' }))),
    salience: view(await as(() => engine.listEnrichCandidates({ ...base, order: 'salience' }))),
    people: view(await as(() => engine.listEnrichCandidates({ ...base, types: ['person'], order: 'inbound-links' }))),
    cut: view(await as(() => engine.listEnrichCandidates({ ...base, limit: 3, order: 'inbound-links' }))),
    default: view(await as(() => engine.listEnrichCandidates({ ...base, sourceId: 'default', order: 'inbound-links' }))),
    second: view(await as(() => engine.listEnrichCandidates({ ...base, sourceId: 'second', order: 'inbound-links' }))),
    both: view(await as(() => engine.listEnrichCandidates({ ...base, sourceIds: ['default', 'second'], order: 'inbound-links' }))),
    idsWin: view(await as(() => engine.listEnrichCandidates({ ...base, sourceId: 'second', sourceIds: ['default'], order: 'inbound-links' }))),
    absent: view(await as(() => engine.listEnrichCandidates({ ...base, sourceId: 'absent', order: 'inbound-links' }))),
    thin: view(await as(() => engine.listEnrichCandidates({ ...base, thinThreshold: 0, order: 'inbound-links' }))),
    recent: view(await as(() => engine.listEnrichCandidates({ ...base, reenrichAfterMs: 86_400_000, order: 'inbound-links' }))),
    noTypes: view(await as(() => engine.listEnrichCandidates({ ...base, types: [], order: 'inbound-links' }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const slugs = (rows: Array<{ slug: string }>) => rows.map(r => r.slug);
  // Non-vacuous: thin people are candidates, the second source is its own set, and the empty type list gives nothing.
  expect(slugs(answer.world.people)).toContain('people/jane-doe');
  expect(slugs(answer.world.second)).toContain('people/second-person');
  expect(answer.world.noTypes).toEqual([]);
  // What the engines do: the read takes no privacy option, so the private and readers-only pages are candidates for every caller.
  expect(slugs(answer.world.people)).toContain('people/jane-zqprivmark');
  expect(slugs(answer.world.people)).toContain('people/jane-zqreadersmark');
  expect(answer.world.thin).toEqual([]);
  return answer;
});
