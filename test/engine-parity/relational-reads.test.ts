/**
 * Contract: the page reads of the relational recall arm and the evidence date header answer the same rows on every
 * engine: which refs a read policy admits (source scope, the private-page filter, the live filter: soft-deleted,
 * needs_rederive, quarantined, archived source), the date inputs of the admitted refs and of page ids (a soft-deleted
 * page included), the title and bounded body prefix of each visible page (pinned questions hidden, the 65536 code
 * point cut), and the title seed (types, the meeting clause, retired pages, at most two). The SQL sets no row order,
 * so each answer is compared sorted; a ref listed twice answers twice.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageRefRow } from '../../src/core/engine-sql/relational-reads.ts';
import type { PageReadPolicy } from '../../src/core/types.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest } = parityArms(testBackends());

const LONG_BODY = 'a'.repeat(65_536) + 'TAIL';

/** Seeds the fixture; answers the id of the soft-deleted person page. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<number> {
  await createSource(engine, backend, 'acme-b');
  await createSource(engine, backend, 'acme-old');
  const page = async (slug: string, title: string, frontmatter: Record<string, unknown> = {}, opts: { sourceId?: string; type?: string; body?: string; importFilename?: string } = {}) => {
    const sourceId = opts.sourceId ?? 'default';
    await engine.putPage(slug, {
      type: opts.type ?? 'person', title, compiled_truth: opts.body ?? `Synthetic page ${slug}.`, timeline: '', frontmatter,
      ...(opts.importFilename ? { import_filename: opts.importFilename } : {}),
    } as never, { sourceId });
    // A synopsis shows only a page whose text projection is sealed.
    await engine.sealChunks(slug, [{ chunk_index: 0, chunk_text: `${slug} chunk`, chunk_source: 'compiled_truth' }], { sourceId });
  };
  await page('people/alice-example', 'Alice Example', { date: '2026-03-04' }, { importFilename: '2026-03-04-alice' });
  await page('people/alice-example', 'Alice Example', {}, { sourceId: 'acme-b' });
  await page('people/bob-example', 'Bob Example', {}, { body: LONG_BODY });
  await page('people/dana-example', 'Dana Example', { quarantine: { reason: 'fixture' } });
  await page('people/erin-example', 'Erin Example', { visibility: 'private' });
  await page('people/gone-example', 'Gone Example', { date: '2025-01-02' });
  await page('people/marked-example', 'Marked Example');
  await page('people/old-example', 'Old Example', {}, { sourceId: 'acme-old' });
  await page('questions/pinned-example', 'Pinned Example', { pinned_question: 'What is pinned?' }, { type: 'note' });
  await page('meetings/standup-example', 'Weekly Standup', {}, { type: 'source' });
  await page('notes/standup-legacy', 'weekly STANDUP', { legacy_type: 'Meeting' }, { type: 'note' });
  await page('notes/standup-plain', 'Weekly Standup', {}, { type: 'note' });
  await page('events/offsite-example', 'Offsite Plan', {}, { type: 'event' });
  await page('events/offsite-retired', 'Offsite Plan', { status: 'redirect' }, { type: 'event' });
  await page('events/offsite-gone', 'Offsite Plan', {}, { type: 'event' });
  await page('events/review-a', 'Quarterly Review', {}, { type: 'event' });
  await page('events/review-b', 'Quarterly Review', {}, { type: 'event' });
  await page('events/review-c', 'Quarterly Review', {}, { type: 'event' });
  const goneId = (await engine.getPage('people/gone-example', { sourceId: 'default' }))!.id;
  await engine.softDeletePage('people/gone-example', { sourceId: 'default' });
  await engine.softDeletePage('events/offsite-gone', { sourceId: 'default' });
  const marked = await engine.getPage('people/marked-example', { sourceId: 'default' });
  // The Rust engine does not yet build markNeedsRederive; the native store writes the same mark.
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('readAdmittedPageRefs').brain
      .markNeedsRederive({ table: 'pages', ids: [String(marked!.id)], sourceId: 'default', requestId: null, reason: 'test', hiddenNow: [] });
  } else await engine.markNeedsRederive('pages', [String(marked!.id)], 'default', null, 'test', []);
  expect(await engine.archiveSource('acme-old', 24)).not.toBeNull();
  return goneId;
}

const ref = (key: string): PageRefRow => {
  const [source_id, slug] = key.split(':');
  return { source_id, slug };
};
const REFS = [
  'default:people/alice-example', 'acme-b:people/alice-example', 'default:people/bob-example', 'default:people/dana-example',
  'default:people/erin-example', 'default:people/gone-example', 'default:people/marked-example', 'acme-old:people/old-example',
  'default:questions/pinned-example', 'default:people/missing-example', 'default:people/alice-example',
].map(ref);
const keys = (rows: PageRefRow[]) => rows.map(r => `${r.source_id}:${r.slug}`).sort();

async function admitted(engine: BrainEngine, policy: PageReadPolicy) {
  return keys(await engine.readAdmittedPageRefs(REFS, policy));
}

parityTest('readAdmittedPageRefs admits by source scope, privacy and the live filter alike', {
  methods: ['readAdmittedPageRefs', 'putPage', 'sealChunks', 'softDeletePage', 'getPage', 'archiveSource'],
  timeout: 60_000,
}, async (engine, backend) => {
  await seed(engine, backend);
  const all = ['acme-b:people/alice-example', 'default:people/alice-example', 'default:people/alice-example', 'default:people/bob-example',
    'default:people/erin-example', 'default:questions/pinned-example'];
  expect({
    none: await admitted(engine, {}),
    oneSource: await admitted(engine, { sourceId: 'acme-b' }),
    sources: await admitted(engine, { sourceIds: ['default'], requireSafeChunks: true }),
    sourcesOverSource: await admitted(engine, { sourceIds: ['acme-b'], sourceId: 'default' }),
    private: await admitted(engine, { excludePrivate: true }),
    callerPrivate: await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => admitted(engine, { excludePrivate: true })),
    empty: await engine.readAdmittedPageRefs([], {}),
  }).toEqual({
    none: all,
    oneSource: ['acme-b:people/alice-example'],
    sources: all.filter(k => k.startsWith('default:')),
    sourcesOverSource: ['acme-b:people/alice-example'],
    // The private-page filter also hides a pinned question.
    private: all.filter(k => k !== 'default:people/erin-example' && k !== 'default:questions/pinned-example'),
    callerPrivate: all.filter(k => k !== 'default:people/erin-example' && k !== 'default:questions/pinned-example'),
    empty: [],
  });
});

parityTest('readAdmittedPageDateFields and readPageDateFieldsByIds answer the same date inputs', {
  methods: ['readAdmittedPageDateFields', 'readPageDateFieldsByIds', 'putPage', 'sealChunks', 'softDeletePage', 'getPage', 'archiveSource'],
  timeout: 60_000,
}, async (engine, backend) => {
  const goneId = await seed(engine, backend);
  const fields = async (policy: PageReadPolicy) => (await engine.readAdmittedPageDateFields(REFS, policy))
    .map(r => ({ key: `${r.source_id}:${r.slug}`, date: (r.frontmatter as Record<string, unknown>)?.date ?? null, import_filename: r.import_filename }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  expect(await fields({ sourceIds: ['default'], excludePrivate: true })).toEqual([
    { key: 'default:people/alice-example', date: '2026-03-04', import_filename: '2026-03-04-alice' },
    { key: 'default:people/alice-example', date: '2026-03-04', import_filename: '2026-03-04-alice' },
    { key: 'default:people/bob-example', date: null, import_filename: null },
  ]);
  const [row] = await engine.readAdmittedPageDateFields([ref('default:people/alice-example')], {});
  expect(row).toEqual({ source_id: 'default', slug: 'people/alice-example', frontmatter: { date: '2026-03-04' }, import_filename: '2026-03-04-alice' });
  expect(await engine.readAdmittedPageDateFields([], {})).toEqual([]);

  const alice = (await engine.getPage('people/alice-example', { sourceId: 'default' }))!.id;
  const ids = [alice, goneId, 2_000_000_000];
  const byId = (await engine.readPageDateFieldsByIds(ids)).sort((a, b) => a.id - b.id);
  expect(byId[0]).toEqual({ id: alice, slug: 'people/alice-example', frontmatter: { date: '2026-03-04' }, import_filename: '2026-03-04-alice' });
  expect(byId.map(r => r.slug)).toEqual(['people/alice-example', 'people/gone-example']);
  expect(await engine.readPageDateFieldsByIds([])).toEqual([]);
});

parityTest('readPageSynopses shows visible pages with the bounded body prefix alike', {
  methods: ['readPageSynopses', 'putPage', 'sealChunks', 'softDeletePage', 'getPage', 'archiveSource'],
  timeout: 60_000,
}, async (engine, backend) => {
  await seed(engine, backend);
  const synopses = async (policy?: PageReadPolicy) => (await engine.readPageSynopses(REFS, policy))
    .map(r => ({ key: `${r.source_id}:${r.slug}`, title: r.title, type: r.type, chars: [...(r.synopsis ?? '')].length, tail: (r.synopsis ?? '').slice(-4), id: typeof r.page_id as string }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const alice = (source: string) => ({ key: `${source}:people/alice-example`, title: 'Alice Example', type: 'person', chars: 36, tail: 'ple.', id: 'number' });
  const bob = { key: 'default:people/bob-example', title: 'Bob Example', type: 'person', chars: 65_536, tail: 'aaaa', id: 'number' };
  const erin = { key: 'default:people/erin-example', title: 'Erin Example', type: 'person', chars: 35, tail: 'ple.', id: 'number' };
  expect({
    none: await synopses(),
    private: await synopses({ excludePrivate: true }),
    oneSource: await synopses({ sourceIds: ['acme-b'] }),
  }).toEqual({
    none: [alice('acme-b'), alice('default'), alice('default'), bob, erin],
    private: [alice('acme-b'), alice('default'), alice('default'), bob],
    oneSource: [alice('acme-b')],
  });
  const [row] = await engine.readPageSynopses([ref('acme-b:people/alice-example')]);
  expect(row).toEqual({
    page_id: (await engine.getPage('people/alice-example', { sourceId: 'acme-b' }))!.id,
    slug: 'people/alice-example', source_id: 'acme-b', title: 'Alice Example', type: 'person', synopsis: 'Synthetic page people/alice-example.',
  });
  expect(await engine.readPageSynopses([])).toEqual([]);
});

parityTest('readSeedTitleSlugs matches typed, meeting-like, live, unretired titles alike', {
  methods: ['readSeedTitleSlugs', 'putPage', 'sealChunks', 'softDeletePage', 'getPage', 'archiveSource'],
  timeout: 60_000,
}, async (engine, backend) => {
  await seed(engine, backend);
  const seedSlugs = async (types: string[], title: string, sourceId = 'default') => (await engine.readSeedTitleSlugs(sourceId, types, title)).sort();
  const meetingTypes = ['meeting', 'event', 'transcript', 'conversation', 'call'];
  expect({
    meeting: await seedSlugs(meetingTypes, 'Weekly standup'),
    noMeeting: await seedSlugs(['event'], 'Weekly Standup'),
    note: await seedSlugs(['note'], 'WEEKLY STANDUP'),
    event: await seedSlugs(['event'], 'offsite plan'),
    person: await seedSlugs(['person'], 'Marked Example'),
    otherSource: await seedSlugs(['person'], 'Alice Example', 'acme-b'),
    archived: await seedSlugs(['person'], 'Old Example', 'acme-old'),
    none: await seedSlugs([], 'Alice Example'),
  }).toEqual({
    meeting: ['meetings/standup-example', 'notes/standup-legacy'],
    noMeeting: [],
    note: ['notes/standup-legacy', 'notes/standup-plain'],
    event: ['events/offsite-example'],
    person: [],
    otherSource: ['people/alice-example'],
    archived: ['people/old-example'],
    none: [],
  });
  const three = await engine.readSeedTitleSlugs('default', ['event'], 'Quarterly Review');
  expect(three.length).toBe(2);
  for (const slug of three) expect(['events/review-a', 'events/review-b', 'events/review-c']).toContain(slug);
});
