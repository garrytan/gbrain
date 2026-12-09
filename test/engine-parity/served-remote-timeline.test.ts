/**
 * BrainEngine parity: the Life Chronicle timeline reads a remote caller's operations reach, over the served wire: the rows
 * of a day or its week (getTimelineForDate), the rows on or after a day (getSince), the rows of this month-day in prior
 * years (getOnThisDay) and when an entity was last seen (getLastSeen).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: over timeline entries and event projections on open pages, private pages, readers-only pages and pages
 *    in another source, with and without the privacy flag, with the options the chronicle operations pass (readPolicyOpts),
 *    with a source scope, and for a day, an entity or a limit that holds no rows.
 *  - Regression: a served answer that differs from the in-process one (a hidden page's row shown or an open page's dropped,
 *    a last-seen date taken from a hidden event, a row ordered or limited differently) fails the harness comparison; a
 *    refusal fails the case.
 *  - Why existing coverage misses it: timeline.test.ts calls these members on the arm's own engine with no remote caller or
 *    privacy flag, and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and rows are written with typed members (putPage, addTimelineEntry, upsertEventProjection); the
 *    reads run inside withRemoteCaller as chronicle_day, chronicle_since, chronicle_on_this_day and chronicle_last_seen call
 *    them. Every date is fixed and passed explicitly (getTimelineForDate, getSince, getOnThisDay take a date; getLastSeen
 *    takes asof), so no answer depends on the run time. Page and entry ids are per arm and are left out of the answer.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { ChronicleTimelineRow } from '../../src/core/types.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

parityTest('chronicle source mentions do not consume the visible row limit', {
  methods: ['putPage', 'updateSlug', 'setConfig', 'addTimelineEntry', 'getTimelineForDate', 'getSince', 'getOnThisDay'],
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const entity = 'people/chronicle-example';
  const hidden = 'notes/chronicle-hidden';
  const put = (slug: string, frontmatter = {}, sourceId = 'default') => engine.putPage(slug, {
    type: 'note', title: slug, compiled_truth: 'Body.', timeline: '', frontmatter,
  }, { sourceId });
  await put(entity);
  await put(entity, {}, 'second');
  await put('notes/chronicle-old', { readable_by: ['member:bob-example'] });
  await engine.updateSlug('notes/chronicle-old', hidden, { sourceId: 'default' });
  await put(hidden, {}, 'second');
  for (const source of [hidden, 'notes/chronicle-old', 'manual']) {
    await engine.addTimelineEntry(entity, { date: '2025-06-18', source, summary: source });
  }
  await engine.addTimelineEntry(entity, { date: '2025-06-18', source: hidden, summary: 'second visible' }, { sourceId: 'second' });
  const opts = { sourceId: 'default', excludePrivate: true, hideSourceMentions: 'read' as const, limit: 1 };
  const result = await asAlice(async () => ({
    day: await engine.getTimelineForDate('2025-06-18', opts),
    week: await engine.getTimelineForDate('2025-06-18', { ...opts, week: true }),
    since: await engine.getSince('2025-06-18', opts),
    prior: await engine.getOnThisDay({ ...opts, date: '2026-06-18' }),
    second: await engine.getTimelineForDate('2025-06-18', { ...opts, sourceId: 'second' }),
  }));
  for (const name of ['day', 'week', 'since', 'prior'] as const) {
    expect(result[name].map(row => row.summary)).toEqual(['manual']);
  }
  expect(result.second.map(row => row.summary)).toEqual(['second visible']);
  expect((await engine.getTimelineForDate('2025-06-18', { sourceId: 'default', limit: 1 }))[0]!.summary).toBe(hidden);
  return Object.fromEntries(Object.entries(result).map(([name, list]) => [name, rows(list)]));
});

/** What the chronicle operations pass beside the scope (readPolicyOpts): the privacy flag, safe chunks and the holder allow-list. */
const PROD = { excludePrivate: true, requireSafeChunks: true, takesHoldersAllowList: ['world'] };

/** A chronicle row without its per-arm page ids. */
const rows = (list: ChronicleTimelineRow[]) =>
  sorted(list.map(({ page_id: _p, event_page_id: _e, ...r }) => r), r => `${r.date}|${r.effective_date ?? ''}|${r.page_slug}|${r.event_slug ?? ''}|${r.summary}`);

/** The brain the chronicle reads work over; see the comments for which row is open, hidden or in the second source. */
async function seedTimeline(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const put = (slug: string, type: 'person' | 'note' | 'event', frontmatter: Record<string, unknown> = {}, sourceId?: string, extra: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type, title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter, ...extra }, sourceId ? { sourceId } : undefined);
  const event = (slug: string, at: string, kind: string, who: string[], hide: Record<string, unknown> = {}, sourceId?: string) =>
    put(slug, 'event', { event: { kind, who }, ...hide }, sourceId, { effective_date: new Date(at), effective_date_source: 'event_date' });
  const entry = (slug: string, date: string, summary: string, sourceId?: string) =>
    engine.addTimelineEntry(slug, { date, source: 'cal', summary, detail: `${summary} detail` }, sourceId ? { sourceId } : undefined);
  const project = (depthSlug: string, eventSlug: string, date: string, summary: string, sourceId?: string) =>
    engine.upsertEventProjection({ depthSlug, eventSlug, date, summary, detail: `${summary} detail`, ...(sourceId ? { sourceId } : {}) });

  // The entities' own timelines: an open page, an owner-private page, a readers-only page and the same slug in the second source.
  await put('people/jane-doe', 'person', {}, 'second');
  for (const [slug, tag] of [['people/jane-doe', 'jane'], ['people/jane-zqprivmark', 'zqprivmark'], ['people/jane-zqreadersmark', 'zqreadersmark']] as const) {
    await entry(slug, '2024-06-18', `${tag} two years ago`);
    await entry(slug, '2025-06-18', `${tag} last year`);
    await entry(slug, '2026-06-18', `${tag} this year`);
    await entry(slug, '2026-06-22', `${tag} later`);
  }
  await entry('people/jane-doe', '2025-06-18', 'second source last year', 'second');
  await entry('people/jane-doe', '2026-06-28', 'second source later', 'second');

  // Depth pages: open, owner-private and readers-only; events: open, private, readers-only, one under the private depth page and one in the second source.
  await put('life/diary/2026-06-18', 'note');
  await put('life/diary/2026-06-19-zqprivmark', 'note', { visibility: 'private' });
  await put('life/diary/2026-06-23', 'note', {}, 'second');
  await event('life/events/2026-06-18-001', '2026-06-18T09:00:00Z', 'meeting', ['people/jane-doe']);
  await event('life/events/2026-06-18-002-zqprivmark', '2026-06-18T15:00:00Z', 'commitment', ['people/jane-doe'], { visibility: 'private' });
  await event('life/events/2026-06-19-001', '2026-06-19T10:00:00Z', 'meeting', ['people/jane-doe']);
  await event('life/events/2026-06-20-zqreadersmark', '2026-06-20T10:00:00Z', 'meeting', ['people/jane-doe'], { readable_by: ['alice-example'] });
  await event('life/events/2026-06-21-001', '2026-06-21T10:00:00Z', 'commitment', ['people/jane-zqprivmark']);
  await event('life/events/2026-06-23-001', '2026-06-23T10:00:00Z', 'meeting', ['people/jane-doe'], {}, 'second');
  // The later event is projected first: the reads order by event time, not insertion.
  await project('life/diary/2026-06-18', 'life/events/2026-06-18-002-zqprivmark', '2026-06-18', 'Private commitment zqprivmark');
  await project('life/diary/2026-06-18', 'life/events/2026-06-18-001', '2026-06-18', 'Met Jane');
  await project('life/diary/2026-06-19-zqprivmark', 'life/events/2026-06-19-001', '2026-06-19', 'Meeting under a private depth page zqprivmark');
  await project('life/diary/2026-06-18', 'life/events/2026-06-20-zqreadersmark', '2026-06-20', 'Readers meeting zqreadersmark');
  await project('life/diary/2026-06-18', 'life/events/2026-06-21-001', '2026-06-21', 'Sighting of the private page');
  await project('life/diary/2026-06-23', 'life/events/2026-06-23-001', '2026-06-23', 'Second source meeting', 'second');
}

parityTest('a remote caller reads a day, its week and the rows since a day, as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'addTimelineEntry', 'upsertEventProjection', 'getTimelineForDate', 'getSince'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedTimeline(engine, backend);
  const read = async (as: As) => {
    const day = async (date: string, opts: Record<string, unknown> = {}) => ({
      plain: rows(await as(() => engine.getTimelineForDate(date, opts))),
      privacy: rows(await as(() => engine.getTimelineForDate(date, { ...opts, excludePrivate: true }))),
      prod: rows(await as(() => engine.getTimelineForDate(date, { ...opts, ...PROD, sourceId: 'default' }))),
      second: rows(await as(() => engine.getTimelineForDate(date, { ...opts, excludePrivate: true, sourceId: 'second' }))),
      federated: rows(await as(() => engine.getTimelineForDate(date, { ...opts, excludePrivate: true, sourceIds: ['default', 'second'] }))),
    });
    const since = async (date: string, opts: Record<string, unknown> = {}) => ({
      plain: rows(await as(() => engine.getSince(date, opts))),
      privacy: rows(await as(() => engine.getSince(date, { ...opts, excludePrivate: true }))),
      prod: rows(await as(() => engine.getSince(date, { ...opts, ...PROD, sourceId: 'default' }))),
      second: rows(await as(() => engine.getSince(date, { ...opts, excludePrivate: true, sourceId: 'second' }))),
      federated: rows(await as(() => engine.getSince(date, { ...opts, excludePrivate: true, sourceIds: ['default', 'second'] }))),
    });
    return {
      day18: await day('2026-06-18'),
      day19: await day('2026-06-19'),
      day20: await day('2026-06-20'),
      week: await day('2026-06-18', { week: true }),
      weekLimited: await day('2026-06-18', { week: true, limit: 3 }),
      empty: await day('2026-06-30'),
      since17: await since('2026-06-17'),
      sinceLimited: await since('2026-06-17', { limit: 2 }),
      commitments: await since('2026-06-17', { kind: 'commitment' }),
      meetings: await since('2026-06-17', { kind: 'meeting' }),
      future: await since('2030-01-01'),
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  // Not vacuous: the open day shows the open event, the privacy flag hides the private event, a private depth page drops its row.
  expect(answer.world.day18.privacy.map(r => r.summary)).toContain('Met Jane');
  expect(JSON.stringify(answer.world.day18.privacy)).not.toContain('zqprivmark');
  expect(answer.world.day19.privacy).toEqual([]);
  expect(answer.world.since17.privacy.length).toBeGreaterThan(2);
  expect(answer.world.empty.plain).toEqual([]);
  expect(answer.alice.day20.privacy.map(r => r.summary)).toEqual(['Readers meeting zqreadersmark']);
  expect(answer.world.day20.privacy).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the rows of this day in prior years and when an entity was last seen, as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'addTimelineEntry', 'upsertEventProjection', 'getOnThisDay', 'getLastSeen'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedTimeline(engine, backend);
  const read = async (as: As) => {
    const onThisDay = async (opts: Record<string, unknown>) => ({
      plain: rows(await as(() => engine.getOnThisDay(opts))),
      privacy: rows(await as(() => engine.getOnThisDay({ ...opts, excludePrivate: true }))),
      prod: rows(await as(() => engine.getOnThisDay({ ...opts, ...PROD, sourceId: 'default' }))),
      second: rows(await as(() => engine.getOnThisDay({ ...opts, excludePrivate: true, sourceId: 'second' }))),
      federated: rows(await as(() => engine.getOnThisDay({ ...opts, excludePrivate: true, sourceIds: ['default', 'second'] }))),
    });
    const lastSeen = async (entity: string, asof: string) => ({
      plain: await as(() => engine.getLastSeen(entity, { asof })),
      privacy: await as(() => engine.getLastSeen(entity, { asof, excludePrivate: true })),
      prod: await as(() => engine.getLastSeen(entity, { asof, ...PROD, sourceId: 'default' })),
      second: await as(() => engine.getLastSeen(entity, { asof, excludePrivate: true, sourceId: 'second' })),
      federated: await as(() => engine.getLastSeen(entity, { asof, excludePrivate: true, sourceIds: ['default', 'second'] })),
    });
    const out: Record<string, unknown> = {
      onThisDay: await onThisDay({ date: '2026-06-18' }),
      onThisDayLimited: await onThisDay({ date: '2026-06-18', limit: 2 }),
      onThisDayNone: await onThisDay({ date: '2026-12-25' }),
    };
    for (const entity of ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'people/nobody']) {
      out[`lastSeen:${entity}`] = await lastSeen(entity, '2026-06-30');
    }
    // An as-of day before the later rows: the answer is the latest row on or before it.
    out['lastSeen:jane-doe-early'] = await lastSeen('people/jane-doe', '2026-06-19');
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  type Pair = { privacy: Array<{ summary: string }> };
  type Seen = { prod: { last_date: string | null }; second: { last_date: string | null }; privacy: { last_date: string | null } };
  // Not vacuous: prior-year rows of the open page come back (never this year's), and the open entity was last seen on a fixed day.
  expect((answer.world.onThisDay as Pair).privacy.map(r => r.summary)).toContain('jane last year');
  expect((answer.world.onThisDay as Pair).privacy.map(r => r.summary)).not.toContain('jane this year');
  expect((answer.world['lastSeen:people/jane-doe'] as Seen).prod.last_date).toBe('2026-06-22');
  expect((answer.world['lastSeen:people/jane-doe'] as Seen).second.last_date).toBe('2026-06-28');
  expect((answer.world['lastSeen:people/nobody'] as Seen).privacy.last_date).toBeNull();
  return answer;
});
