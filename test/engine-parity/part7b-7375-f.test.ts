/**
 * Part 7b parity, group f (7.5 fence and timeline scans): the page scans of the contact-rows, split-facts, atom-fence-rows,
 * connector-fences, timeline-order and timeline-comments repairs. Each case owns a positive effect and a control, reached
 * through the public BrainEngine surface only. A typed refusal on any arm is a failure (`strict`, setup and transactions included).
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageType } from '../../src/core/types.ts';
import { CONNECTOR_SOURCE_KINDS } from '../../src/core/persistence/connector-kinds.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listContactRowPages', 'listSplitFactsPages', 'listAtomFenceCandidates', 'listPageTruths', 'listConnectorFencePages',
  'listDateBulletPages', 'listMaterializedMarkerPages', 'listTimelineMarkupRows'] as const;

async function strict<T>(backend: ParityBackend, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
/** Every selected arm must have run every member through `strict`. */
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const NOTE: { type: PageType; title: string } = { type: 'note', title: 'Scan fixture' };
const at = (rows: ReadonlyArray<{ source_id: string; slug: string }>) => rows.map(row => `${row.source_id}:${row.slug}`);
const put = (engine: BrainEngine, slug: string, page: { compiled_truth?: string; timeline?: string; frontmatter?: Record<string, unknown>; type?: PageType }, sourceId = 'default') =>
  engine.putPage(slug, { ...NOTE, compiled_truth: '', ...page }, { sourceId });
const FACTS = '<!-- gbrain:facts:begin -->\n| # | claim |\n<!-- gbrain:facts:end -->';
const TAKES = '<!-- gbrain:takes:begin -->\n| # | claim |\n<!-- gbrain:takes:end -->';

/** A segmented page whose manifest holds a facts region in `regions` (truth and/or timeline), published as generation 1. */
async function publishRegions(engine: BrainEngine, slug: string, regions: Array<'truth' | 'timeline'>, sourceId = 'default'): Promise<number> {
  const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(), { sourceId });
  const texts = regions.map(region => segmentText(`${region} region of ${slug}\n`));
  const staging = stagingInput({ slug, pageId, sourceId, mode: 'create' });
  const occurrences = await engine.allocateBodyOccurrenceIds(texts.length);
  await engine.transaction(async tx => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts(sourceId, texts);
    let byteStart = 0;
    await tx.stageManifestRows(texts.map((text, seq) => {
      const row = manifestRow({ pageId, occurrenceId: occurrences[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id, sourceId, region: regions[seq] });
      byteStart += text.body.byteLength;
      return row;
    }));
  });
  await engine.transaction(async tx => {
    await tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  return pageId;
}

const contacts = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'email', value: `p${i}@example.com`, last_used: `2026-01-0${i + 1}` }));

parityTest('listContactRowPages lists live inline pages with two or more contact rows by id, past a cursor, among slugs, within a limit', {
  methods: ['putPage', 'softDeletePage', 'listContactRowPages'],
}, async (engine, backend) => strict(backend, 'listContactRowPages', async () => {
  await createSource(engine, backend, 'work');
  const two = await put(engine, 'contacts/two', { frontmatter: { contacts: contacts(2) } });
  await put(engine, 'contacts/three', { frontmatter: { contacts: contacts(3) } });
  await put(engine, 'contacts/one', { frontmatter: { contacts: contacts(1) } });
  await put(engine, 'contacts/none', { frontmatter: {} });
  await put(engine, 'contacts/not-an-array', { frontmatter: { contacts: 'a@example.com' } });
  await put(engine, 'contacts/deleted', { frontmatter: { contacts: contacts(2) } });
  await engine.softDeletePage('contacts/deleted');
  await put(engine, 'contacts/work-two', { frontmatter: { contacts: contacts(2) } }, 'work');
  const all = await engine.listContactRowPages(['default'], { afterId: 0, limit: 200, slugs: [] });
  const past = await engine.listContactRowPages(['default'], { afterId: Number(two.id), limit: 200, slugs: [] });
  const slugs = await engine.listContactRowPages(['default'], { afterId: 0, limit: 200, slugs: ['contacts/three', 'contacts/one'] });
  const limited = await engine.listContactRowPages(['default'], { afterId: 0, limit: 1, slugs: [] });
  const both = await engine.listContactRowPages(['default', 'work'], { afterId: 0, limit: 200, slugs: [] });
  const none = await engine.listContactRowPages(['missing'], { afterId: 0, limit: 200, slugs: [] });
  expect(at(all)).toEqual(['default:contacts/two', 'default:contacts/three']);
  expect(at(past)).toEqual(['default:contacts/three']);
  expect(at(slugs)).toEqual(['default:contacts/three']);
  expect(at(limited)).toEqual(['default:contacts/two']);
  expect(at(both)).toEqual(['default:contacts/two', 'default:contacts/three', 'work:contacts/work-two']);
  expect(none).toEqual([]);
  expect(all.every(row => typeof row.id === 'number')).toBe(true);
  return { all: at(all), past: at(past), slugs: at(slugs), limited: at(limited), both: at(both) };
}));

parityTest('listSplitFactsPages lists inline pages with a facts fence in both sections and segmented pages with one in both regions', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
    'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listSplitFactsPages'],
}, async (engine, backend) => strict(backend, 'listSplitFactsPages', async () => {
  await createSource(engine, backend, 'work');
  await put(engine, 'split/both', { compiled_truth: `body\n${FACTS}`, timeline: `- **2026-01-02** | x\n${FACTS}` });
  await put(engine, 'split/body-only', { compiled_truth: `body\n${FACTS}`, timeline: '- **2026-01-02** | x' });
  await put(engine, 'split/timeline-only', { compiled_truth: 'body', timeline: FACTS });
  await put(engine, 'split/deleted', { compiled_truth: `body\n${FACTS}`, timeline: FACTS });
  await engine.softDeletePage('split/deleted');
  await put(engine, 'split/work-both', { compiled_truth: FACTS, timeline: FACTS }, 'work');
  await publishRegions(engine, 'split/seg-both', ['truth', 'timeline']);
  await publishRegions(engine, 'split/seg-truth-only', ['truth']);
  const found = await engine.listSplitFactsPages(['default']);
  const wider = await engine.listSplitFactsPages(['default', 'work']);
  const none = await engine.listSplitFactsPages(['missing']);
  expect(at(found.inline)).toEqual(['default:split/both']);
  expect(found.segmented).toEqual([{ source_id: 'default', slug: 'split/seg-both' }]);
  expect(at(wider.inline)).toEqual(['default:split/both', 'work:split/work-both']);
  expect(none).toEqual({ inline: [], segmented: [] });
  return { inline: at(found.inline), segmented: found.segmented, wider: at(wider.inline) };
}));

parityTest('listAtomFenceCandidates and listPageTruths read world atoms whose source page names a fence and the compiled truth of pages', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
    'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listAtomFenceCandidates', 'listPageTruths'],
}, async (engine, backend) => {
  const origins: Record<string, number> = {};
  for (const [slug, body] of [['origin-facts', `intro\n${FACTS}`], ['origin-takes', `intro\n${TAKES}`], ['origin-plain', 'intro only'], ['origin-gone', `intro\n${FACTS}`]] as const) {
    origins[slug] = Number((await put(engine, `notes/${slug}`, { compiled_truth: body })).id);
  }
  await engine.softDeletePage('notes/origin-gone');
  origins['origin-seg'] = await publishRegions(engine, 'notes/origin-seg', ['truth']);
  const atom = (slug: string, source: string, visibility = 'world') => put(engine, `atoms/${slug}`, { type: 'atom', compiled_truth: `claim of ${slug}`,
    frontmatter: { visibility, source_slug: `notes/${source}`, source_quote: `quote ${slug}` } });
  const first = await atom('a-facts', 'origin-facts');
  await atom('a-takes', 'origin-takes');
  await atom('a-plain', 'origin-plain');
  await atom('a-seg', 'origin-seg');
  await atom('a-private', 'origin-facts', 'private');
  await atom('a-gone', 'origin-gone');
  await atom('a-orphan', 'no-such-page');
  const view = (rows: Awaited<ReturnType<BrainEngine['listAtomFenceCandidates']>>) => rows.map(row => ({ ...row, id: row.slug, origin_id: row.origin_slug, revision: row.revision ? '<revision>' : row.revision }));
  const truths = await strict(backend, 'listPageTruths', async () => {
    const rows = await engine.listPageTruths([origins['origin-facts']!, origins['origin-seg']!, origins['origin-gone']!, 987654321], { timeoutMs: 20_000 });
    const none = await engine.listPageTruths([]);
    expect(none).toEqual([]);
    return rows;
  });
  const byBody = truths.map(row => row.body).sort((a, b) => String(a).localeCompare(String(b)));
  expect(byBody).toEqual([null, `intro\n${FACTS}`, `intro\n${FACTS}`].sort((a, b) => String(a).localeCompare(String(b))));
  expect(truths.map(row => row.id).sort()).toEqual([origins['origin-facts']!, origins['origin-seg']!, origins['origin-gone']!].sort());
  return strict(backend, 'listAtomFenceCandidates', async () => {
    const all = await engine.listAtomFenceCandidates(['default'], { atomId: null, afterId: 0, limit: 500, timeoutMs: 20_000 });
    const one = await engine.listAtomFenceCandidates(['default'], { atomId: Number(first.id), afterId: 0, limit: 500 });
    const past = await engine.listAtomFenceCandidates(['default'], { atomId: null, afterId: Number(first.id), limit: 500 });
    const limited = await engine.listAtomFenceCandidates(['default'], { atomId: null, afterId: 0, limit: 1 });
    const none = await engine.listAtomFenceCandidates(['missing'], { atomId: null, afterId: 0, limit: 500 });
    expect(all.map(row => row.slug)).toEqual(['atoms/a-facts', 'atoms/a-takes', 'atoms/a-seg']);
    expect(all.find(row => row.slug === 'atoms/a-seg')).toMatchObject({ origin_unread: true });
    expect(all.find(row => row.slug === 'atoms/a-facts')).toMatchObject({ origin_unread: false, origin_slug: 'notes/origin-facts', text: 'Scan fixture\nclaim of a-facts\nquote a-facts' });
    expect(one.map(row => row.slug)).toEqual(['atoms/a-facts']);
    expect(past.map(row => row.slug)).toEqual(['atoms/a-takes', 'atoms/a-seg']);
    expect(limited.map(row => row.slug)).toEqual(['atoms/a-facts']);
    expect(none).toEqual([]);
    return { all: view(all), one: view(one), past: view(past), limited: view(limited), truths: byBody };
  });
});

parityTest('listConnectorFencePages lists live connector-source pages with a fence in the timeline, or the segmented ones', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
    'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listConnectorFencePages'],
}, async (engine, backend) => strict(backend, 'listConnectorFencePages', async () => {
  await createSource(engine, backend, 'gh', { kind: 'github' });
  await createSource(engine, backend, 'mail', { kind: 'google' });
  await createSource(engine, backend, 'plain', {});
  await put(engine, 'gh/facts', { compiled_truth: 'body', timeline: FACTS }, 'gh');
  await put(engine, 'gh/takes', { compiled_truth: 'body', timeline: TAKES }, 'gh');
  await put(engine, 'gh/clean', { compiled_truth: FACTS, timeline: '- **2026-01-02** | x' }, 'gh');
  await put(engine, 'gh/deleted', { compiled_truth: 'body', timeline: FACTS }, 'gh');
  await engine.softDeletePage('gh/deleted', { sourceId: 'gh' });
  await put(engine, 'mail/facts', { compiled_truth: 'body', timeline: FACTS }, 'mail');
  await put(engine, 'plain/facts', { compiled_truth: 'body', timeline: FACTS }, 'plain');
  await publishRegions(engine, 'gh/seg', ['truth', 'timeline'], 'gh');
  await publishRegions(engine, 'plain/seg', ['truth'], 'plain');
  const kinds = [...CONNECTOR_SOURCE_KINDS];
  const sources = ['gh', 'mail', 'plain', 'default'];
  const inline = await engine.listConnectorFencePages(sources, kinds, false);
  const segmented = await engine.listConnectorFencePages(sources, kinds, true);
  const githubOnly = await engine.listConnectorFencePages(sources, ['github'], false);
  const none = await engine.listConnectorFencePages(['plain'], [], false);
  expect(at(inline)).toEqual(['gh:gh/facts', 'gh:gh/takes', 'mail:mail/facts']);
  expect(at(segmented)).toEqual(['gh:gh/seg']);
  expect(segmented[0]).toMatchObject({ compiled_truth: null, timeline: null });
  expect(at(githubOnly)).toEqual(['gh:gh/facts', 'gh:gh/takes']);
  expect(none).toEqual([]);
  return { inline: inline.map(row => [row.source_id, row.slug, row.compiled_truth, row.timeline]), segmented: at(segmented), githubOnly: at(githubOnly) };
}));

parityTest('listDateBulletPages lists live inline pages holding a dated bullet, past a cursor, among slugs, within a limit', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
    'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listDateBulletPages'],
}, async (engine, backend) => strict(backend, 'listDateBulletPages', async () => {
  const bullet = '- **2026-01-02** | met';
  const timeline = await put(engine, 'dated/timeline', { compiled_truth: 'body', timeline: bullet });
  await put(engine, 'dated/truth', { compiled_truth: `body\n${bullet}`, timeline: '' });
  await put(engine, 'dated/undated', { compiled_truth: 'body', timeline: '- **soon** | met' });
  await put(engine, 'dated/deleted', { compiled_truth: 'body', timeline: bullet });
  await engine.softDeletePage('dated/deleted');
  await publishRegions(engine, 'dated/segmented', ['truth']);
  const all = await engine.listDateBulletPages(['default'], 0, [], 200);
  const past = await engine.listDateBulletPages(['default'], Number(timeline.id), [], 200);
  const slugs = await engine.listDateBulletPages(['default'], 0, ['dated/truth', 'dated/undated'], 200);
  const limited = await engine.listDateBulletPages(['default'], 0, [], 1);
  expect(at(all)).toEqual(['default:dated/timeline', 'default:dated/truth']);
  expect(at(past)).toEqual(['default:dated/truth']);
  expect(at(slugs)).toEqual(['default:dated/truth']);
  expect(at(limited)).toEqual(['default:dated/timeline']);
  expect(all[0]).toMatchObject({ compiled_truth: 'body', timeline: bullet });
  return { all: all.map(row => [row.source_id, row.slug, row.compiled_truth, row.timeline]), past: at(past), slugs: at(slugs), limited: at(limited) };
}));

parityTest('listMaterializedMarkerPages lists live pages whose body holds a materialized-row marker, past a cursor', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
    'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listMaterializedMarkerPages'],
}, async (engine, backend) => strict(backend, 'listMaterializedMarkerPages', async () => {
  const marker = '<!-- gbrain:materialized 0123456789abcdef -->\n- **2026-01-02** | met';
  const truth = await put(engine, 'mat/truth', { compiled_truth: `body\n${marker}`, timeline: '' });
  await put(engine, 'mat/timeline', { compiled_truth: 'body', timeline: marker });
  await put(engine, 'mat/plain', { compiled_truth: 'body', timeline: '- **2026-01-02** | met' });
  await put(engine, 'mat/deleted', { compiled_truth: marker, timeline: '' });
  await engine.softDeletePage('mat/deleted');
  await publishRegions(engine, 'mat/segmented', ['truth']);
  const all = await engine.listMaterializedMarkerPages(['default'], 0);
  const past = await engine.listMaterializedMarkerPages(['default'], Number(truth.id));
  const none = await engine.listMaterializedMarkerPages(['missing'], 0);
  expect(at(all)).toEqual(['default:mat/truth', 'default:mat/timeline']);
  expect(at(past)).toEqual(['default:mat/timeline']);
  expect(none).toEqual([]);
  return { all: all.map(row => [row.source_id, row.slug, row.compiled_truth, row.timeline]), past: at(past) };
}));

parityTest('listTimelineMarkupRows lists non-event rows with comment markup on live pages, by source scope or page, also inside a transaction', {
  methods: ['putPage', 'softDeletePage', 'addTimelineEntry', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts',
    'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'listTimelineMarkupRows'],
}, async (engine, backend) => strict(backend, 'listTimelineMarkupRows', async () => {
  await createSource(engine, backend, 'work');
  const first = await put(engine, 'tl/markup', { compiled_truth: 'body' });
  const second = await put(engine, 'tl/other', { compiled_truth: 'body' });
  await put(engine, 'tl/clean', { compiled_truth: 'body' });
  await put(engine, 'tl/deleted', { compiled_truth: 'body' });
  await put(engine, 'tl/work', { compiled_truth: 'body' }, 'work');
  await publishRegions(engine, 'tl/segmented', ['truth']);
  await engine.addTimelineEntry('tl/markup', { date: '2026-01-03', source: 'a', summary: 'Launch <!-- AUTO:x END -->', detail: 'plain' });
  await engine.addTimelineEntry('tl/markup', { date: '2026-01-02', source: 'b -->', summary: 'Earlier', detail: '' });
  await engine.addTimelineEntry('tl/markup', { date: '2026-01-04', source: 'c', summary: 'Clean row', detail: 'no markup' });
  await engine.addTimelineEntry('tl/other', { date: '2026-02-01', source: 'a', summary: 'Other', detail: '<!-- note -->' });
  await engine.addTimelineEntry('tl/clean', { date: '2026-02-01', source: 'a', summary: 'Clean page', detail: '' });
  await engine.addTimelineEntry('tl/deleted', { date: '2026-02-01', source: 'a', summary: '<!-- gone -->', detail: '' });
  await engine.addTimelineEntry('tl/work', { date: '2026-02-01', source: 'a', summary: '<!-- work -->', detail: '' }, { sourceId: 'work' });
  await engine.addTimelineEntry('tl/segmented', { date: '2026-02-01', source: 'a', summary: '<!-- big -->', detail: '' });
  await engine.softDeletePage('tl/deleted');
  const view = (rows: Awaited<ReturnType<BrainEngine['listTimelineMarkupRows']>>) => rows.map(row => ({ ...row, id: row.slug, page_id: row.slug }));
  const all = await engine.listTimelineMarkupRows({ sourceIds: ['default'], afterId: 0 });
  const past = await engine.listTimelineMarkupRows({ sourceIds: ['default'], afterId: Number(first.id) });
  const wider = await engine.listTimelineMarkupRows({ sourceIds: ['default', 'work'], afterId: 0 });
  const page = await engine.listTimelineMarkupRows({ pageId: Number(first.id) });
  const inTx = await engine.transaction(tx => tx.listTimelineMarkupRows({ pageId: Number(first.id) }));
  const cleanPage = await engine.listTimelineMarkupRows({ pageId: Number(second.id) + 1 });
  expect(all.map(row => `${row.slug}:${row.date}`)).toEqual(['tl/markup:2026-01-03', 'tl/markup:2026-01-02', 'tl/other:2026-02-01', 'tl/segmented:2026-02-01']);
  expect(all.find(row => row.slug === 'tl/segmented')).toMatchObject({ body_storage: 'segmented' });
  expect(all.find(row => row.slug === 'tl/markup' && row.date === '2026-01-03')).toMatchObject({ source: 'a', summary: 'Launch <!-- AUTO:x END -->', detail: 'plain', body_storage: 'inline' });
  expect(past.map(row => row.slug)).toEqual(['tl/other', 'tl/segmented']);
  expect(wider.map(row => row.slug)).toContain('tl/work');
  expect(page.map(row => row.date)).toEqual(['2026-01-03', '2026-01-02']);
  expect(inTx).toEqual(page);
  expect(cleanPage).toEqual([]);
  expect(typeof all[0]!.id).toBe('number');
  return { all: view(all), past: view(past), wider: wider.map(row => row.slug), page: view(page), inTx: view(inTx) };
}));

/**
 * contact-rows.ts and timeline-order.ts read their already-published requests through `listWriteRequestsByRequestIds` (a
 * master member) where master ran `SELECT request_id::text ... AND state='committed'`. The member returns the stored
 * request id, so a lookup spelled in upper case must still answer the canonical lower-case id on every arm, and
 * the callers' `state === 'committed'` filter must keep the same rows master's SQL filter kept. The brace spelling `{uuid}`
 * is a named difference (Postgres accepts it, the Rust store refuses it as not a UUID); the repairs never send it, their ids are
 * lower-case hex digests laid out as UUIDs (contact-rows.ts and timeline-order.ts `requestIdOf`), so it is not probed here.
 */
parityTest('the published-request lookup of the repairs answers canonical ids for any UUID spelling, as master\'s request_id::text did', {
  methods: ['insertWriteRequestGroup', 'listWriteRequestsByRequestIds'],
}, async (engine, backend) => {
  const one = '80000000-0000-4000-8000-00000000000a', two = '80000000-0000-4000-8000-00000000000b';
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as { openStore(member: string): { brain: { readSourceState(id: string): Promise<{ incarnation: string }>; lockPersistenceCounters(keys: string[]): Promise<void> } } }).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-published']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-published']);
  }
  await engine.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: one, operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' }, admitterVersion: 'fixture', admitterHostId: null,
    counterKeys: ['fixture-published'], items: [one, two].map((requestId, i) => ({ requestId, pageId: null, slug: `notes/p${i}`, digest: `digest-${i}`,
      intent: { body: `body-${i}` }, intentBytes: 10 + i, terminalReservation: 10000, clientRequestId: null })) });
  const idsFor = async (spellings: string[]) => (await strict(backend, 'listWriteRequestsByRequestIds', () => engine.listWriteRequestsByRequestIds(spellings)))
    .map(row => `${row.request_id}:${row.state}`);
  const canonical = await idsFor([one, two]);
  const upper = await idsFor([one.toUpperCase(), two.toUpperCase()]);
  const missing = await idsFor(['80000000-0000-4000-8000-0000000000ff']);
  expect(canonical).toEqual([`${one}:queued`, `${two}:queued`]);
  expect(upper).toEqual(canonical);
  expect(missing).toEqual([]);
  return { canonical, upper, missing };
});
