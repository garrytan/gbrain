/**
 * Part 7b (7.5 page scans) parity: the nine members of group s answer the same on every engine arm.
 * Each case owns a positive effect and a control, reached through the public BrainEngine surface; seeds no typed member
 * can write (a journal request, a page origin) go through the fixture seams the other parity files use.
 * The strict wrapper turns an `engine_capability_missing` refusal into a failure and the afterAll proves every arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { parityArms, createSource, setPageOrigin, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['countLiveFileBackedPages', 'listOriginTwinGroups', 'listLegacyOriginPairs', 'countSegmentedOriginPages', 'listSegmentedSourcePageSlugs',
  'countUnfilledAttribution', 'listProvenAttributionTargets', 'listFailedWriteRequests', 'listAccessReaderDrift', 'listSourceIncarnations'] as const;
const onlyMember = process.env.PART7B_S_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

/** The store behind a Rust arm, for the seeds no typed member writes. */
const native = (e: BrainEngine, backend: string) => backend === 'rust' ? (e as RustEngine).openStore('part7b-7375-s seed').brain : null;
const note = (title: string, body = 'body') => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });
const idsOf = async (e: BrainEngine, slugs: string[], sourceId = 'default') => new Map(await Promise.all(slugs.map(async slug => [Number((await e.getPage(slug, { sourceId }))!.id), slug] as const)));
const PRINCIPAL = { kind: 'local_cli', id: 'part7b-s-writer' };
const KEYS = ['principal:local_cli:part7b-s-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000000c5';

/** A journal request in the given state: queued, or finished as `done` (`outcome` for committed, `error` for refused). */
async function journal(e: BrainEngine, backend: string, spec: {
  operation: string; sourceId?: string; pageId?: number | null; slug?: string; intent?: unknown;
  done?: { state: 'committed' | 'failed' | 'conflict'; outcome?: unknown; errorCode?: string; errorMessage?: string };
}): Promise<string> {
  const sourceId = spec.sourceId ?? 'default';
  const brain = native(e, backend) ?? e;
  const source = backend === 'rust' ? await brain.readSourceState(sourceId) : await e.readSourceMembership(sourceId);
  await brain.lockPersistenceCounters(KEYS);
  const row = await brain.insertWriteRequest({
    principalKind: PRINCIPAL.kind, principalId: PRINCIPAL.id, requestId: randomUUID(), operation: spec.operation, sourceId, sourceIncarnation: source!.incarnation,
    pageId: spec.pageId ?? null, slug: spec.slug ?? null, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: spec.intent ?? { requested: spec.operation },
    authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null,
    counterKeys: KEYS, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  if (spec.done) {
    if (backend === 'rust') await brain.stampWriteClaim({ id: row.id, token: TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
    else await brain.stampWriteClaim(row.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await brain.completeWriteRow({
      id: row.id, state: spec.done.state, outcome: spec.done.outcome ?? null, errorCode: spec.done.errorCode ?? null, errorMessage: spec.done.errorMessage ?? null,
      consumerVersion: 'parity', consumerHostId: null, errorDetail: null, resultBytes: 1200, counterKeys: KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false,
    });
  }
  return row.id;
}

async function origin(e: BrainEngine, b: ParityBackend, slug: string, sourceId: string, sourcePath: string) {
  await e.putPage(slug, note(slug), { sourceId });
  await setPageOrigin(e, b, slug, { sourceId, sourcePath });
}

parityTest('countLiveFileBackedPages counts the live pages of one source that record an origin', { methods: ['countLiveFileBackedPages', 'putPage', 'softDeletePage'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'other');
  await origin(e, b, 'notes/a', 'work', 'docs/a.md');
  await origin(e, b, 'notes/b', 'work', 'docs/b.md');
  await origin(e, b, 'notes/gone', 'work', 'docs/gone.md');
  await e.putPage('notes/plain', note('plain'), { sourceId: 'work' });
  await origin(e, b, 'notes/o', 'other', 'docs/o.md');
  await e.softDeletePage('notes/gone', { sourceId: 'work' });
  const all = await strict(b, 'countLiveFileBackedPages', () => e.countLiveFileBackedPages('work'));
  const nonBlank = await strict(b, 'countLiveFileBackedPages', () => e.countLiveFileBackedPages('work', { nonBlank: true }));
  const none = await strict(b, 'countLiveFileBackedPages', () => e.countLiveFileBackedPages('missing'));
  expect({ all, nonBlank, none, other: await e.countLiveFileBackedPages('other') }).toEqual({ all: 2, nonBlank: 2, none: 0, other: 1 });
  return { all, nonBlank, none };
});

parityTest('listOriginTwinGroups lists the origins two live pages record, by origin and bounded by the limit', { methods: ['listOriginTwinGroups', 'putPage'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'other');
  for (const slug of ['notes/a1', 'notes/a2', 'notes/b1', 'notes/solo']) await e.putPage(slug, note(slug), { sourceId: 'work' });
  await setPageOrigin(e, b, 'notes/a1', { sourceId: 'work', sourcePath: 'docs/a.md' });
  await setPageOrigin(e, b, 'notes/b1', { sourceId: 'work', sourcePath: 'docs/b.md' });
  await setPageOrigin(e, b, 'notes/solo', { sourceId: 'work', sourcePath: 'docs/solo.md' });
  await origin(e, b, 'notes/o', 'other', 'docs/a.md');
  // A brain whose pages_live_origin_key index exists (a PGLite or Postgres brain once no source holds a twin) and the Rust store both refuse a second live claimant, so no arm can list a group here;
  // the SQL arms list one once the index is dropped (test/part7b-7375-s-sql-scans.test.ts).
  let refused = false;
  try { await setPageOrigin(e, b, 'notes/a2', { sourceId: 'work', sourcePath: 'docs/a.md' }); } catch { refused = true; }
  const groups = await strict(b, 'listOriginTwinGroups', () => e.listOriginTwinGroups('work', 10));
  expect({ refused, groups }).toEqual({ refused: true, groups: [] });
  return { refused, groups };
});

parityTest('listLegacyOriginPairs pairs a page recording prefix+origin with the live page recording the origin', { methods: ['listLegacyOriginPairs', 'putPage', 'softDeletePage'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'other');
  await origin(e, b, 'notes/a', 'work', 'docs/a.md');
  await origin(e, b, 'notes/a-legacy', 'work', 'x/docs/a.md');
  await origin(e, b, 'notes/b', 'work', 'docs/b.md');
  await origin(e, b, 'notes/b-legacy', 'work', 'x/docs/b.md');
  await origin(e, b, 'notes/c', 'work', 'docs/c.md');
  await origin(e, b, 'notes/c-legacy', 'work', 'x/docs/c.md');
  await origin(e, b, 'notes/o', 'other', 'docs/z.md');
  await origin(e, b, 'notes/o-legacy', 'other', 'x/docs/z.md');
  await e.softDeletePage('notes/c', { sourceId: 'work' });
  const ids = await idsOf(e, ['notes/a', 'notes/a-legacy', 'notes/b', 'notes/b-legacy'], 'work');
  const pairs = await strict(b, 'listLegacyOriginPairs', () => e.listLegacyOriginPairs('work', 'x/', 10));
  expect(pairs.map(p => p.legacy_slug).sort()).toEqual(['notes/a-legacy', 'notes/b-legacy']);
  const bounded = await strict(b, 'listLegacyOriginPairs', () => e.listLegacyOriginPairs('work', 'x/', 1));
  const none = await strict(b, 'listLegacyOriginPairs', () => e.listLegacyOriginPairs('work', 'nope/', 10));
  expect([bounded.length, none]).toEqual([1, []]);
  return pairs.map(p => ({ legacy: ids.get(p.legacy_id), legacy_path: p.legacy_path, legacy_slug: p.legacy_slug, origin: p.origin })).sort((x, y) => x.origin.localeCompare(y.origin));
});

/**
 * Named difference "byte-order on non-C Postgres": `listSegmentedSourcePageSlugs` keeps master's `ORDER BY slug`, which a
 * Postgres cluster with an en_US collation sorts by locale (punctuation weighed after letters) while PGLite and the Rust
 * store sort by byte. The slugs below are chosen so both orders agree; slugs that differ in `-`, `_` or case could not.
 */
parityTest('countSegmentedOriginPages and listSegmentedSourcePageSlugs read the live segmented pages', {
  methods: ['countSegmentedOriginPages', 'listSegmentedSourcePageSlugs', 'createSegmentedPageShell', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'putPage', 'softDeletePage'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'other');
  for (const [slug, sourceId] of [['notes/seg-a', 'work'], ['notes/seg-b', 'work'], ['notes/seg-gone', 'work'], ['notes/seg-o', 'other']] as const) {
    await publishSegmentedPage(e, slug, [segmentText(`${slug}\n`)], { sourceId });
    await setPageOrigin(e, b, slug, { sourceId, sourcePath: `docs/${slug.split('/')[1]}.md` });
  }
  await publishSegmentedPage(e, 'notes/seg-noorigin', [segmentText('no origin\n')], { sourceId: 'work' });
  await e.putPage('notes/inline', note('inline'), { sourceId: 'work' });
  await setPageOrigin(e, b, 'notes/inline', { sourceId: 'work', sourcePath: 'docs/inline.md' });
  await e.softDeletePage('notes/seg-gone', { sourceId: 'work' });
  const counted = await strict(b, 'countSegmentedOriginPages', () => e.countSegmentedOriginPages(['work']));
  const both = await strict(b, 'countSegmentedOriginPages', () => e.countSegmentedOriginPages(['work', 'other']));
  const none = await strict(b, 'countSegmentedOriginPages', () => e.countSegmentedOriginPages([]));
  const slugs = await strict(b, 'listSegmentedSourcePageSlugs', () => e.listSegmentedSourcePageSlugs('work'));
  const noSlugs = await strict(b, 'listSegmentedSourcePageSlugs', () => e.listSegmentedSourcePageSlugs('missing'));
  expect({ counted, both, none, slugs, noSlugs }).toEqual({ counted: 2, both: 3, none: 0, slugs: ['notes/seg-a', 'notes/seg-b', 'notes/seg-noorigin'], noSlugs: [] });
  return { counted, both, none, slugs };
});

parityTest('listProvenAttributionTargets and countUnfilledAttribution read the rows a committed request proves', {
  methods: ['listProvenAttributionTargets', 'countUnfilledAttribution', 'putPage', 'createVersion', 'insertFacts'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  const proven = await e.putPage('notes/proven', note('proven', 'one'), { sourceId: 'work' });
  const twice = await e.putPage('notes/twice', note('twice', 'one'), { sourceId: 'work' });
  const never = await e.putPage('notes/never', note('never', 'one'), { sourceId: 'work' });
  const elsewhere = await e.putPage('notes/other', note('other', 'one'), { sourceId: 'default' });
  const versioned = await e.putPage('notes/versioned', note('versioned', 'one'), { sourceId: 'work' });
  await e.createVersion('notes/versioned', { sourceId: 'work' });
  await e.putPage('notes/versioned', note('versioned', 'two'), { sourceId: 'work' });
  const ok = (revision: unknown) => ({ state: 'committed' as const, outcome: { status: 'created_or_updated', revision } });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/proven', done: ok(proven.knowledge_revision) });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/twice', done: ok(twice.knowledge_revision) });
  await journal(e, b, { operation: 'edit_page', sourceId: 'work', slug: 'notes/twice', done: ok(twice.knowledge_revision) });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/never', done: { state: 'committed', outcome: { status: 'created_or_updated', noop: true, revision: never.knowledge_revision } } });
  await journal(e, b, { operation: 'put_page', sourceId: 'default', slug: 'notes/other', done: ok(elsewhere.knowledge_revision) });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/versioned', done: ok(versioned.knowledge_revision) });
  const fact = (text: string) => ({ fact: text, entity_slug: 'people/s', source: 'part7b-s', kind: 'fact' as const, visibility: 'world' as const, attributed_to: 'user' as const, row_num: 1, source_markdown_slug: 'people/s' });
  const { ids: [claimed, doubled, orphan] } = await e.insertFacts([{ ...fact('claimed'), row_num: 1 }, { ...fact('doubled'), row_num: 2 }, { ...fact('orphan'), row_num: 3 }], { source_id: 'work' });
  const remembered = (id: number | undefined) => ({ state: 'committed' as const, outcome: { status: 'inserted', id: String(id) } });
  await journal(e, b, { operation: 'remember', sourceId: 'work', slug: 'people/s', done: remembered(claimed) });
  await journal(e, b, { operation: 'remember', sourceId: 'work', slug: 'people/s', done: remembered(doubled) });
  await journal(e, b, { operation: 'remember', sourceId: 'work', slug: 'people/s', done: remembered(doubled) });
  const ids = await idsOf(e, ['notes/proven', 'notes/twice', 'notes/never', 'notes/versioned'], 'work');
  const pages = await strict(b, 'listProvenAttributionTargets', () => e.listProvenAttributionTargets('pages', ['work']));
  expect(pages.map(id => ids.get(id))).toEqual(['notes/proven']);
  const versions = await strict(b, 'listProvenAttributionTargets', () => e.listProvenAttributionTargets('page_versions', ['work']));
  const facts = await strict(b, 'listProvenAttributionTargets', () => e.listProvenAttributionTargets('facts', ['work']));
  expect(versions).toHaveLength(1);
  expect(facts).toEqual([claimed!]);
  const none = await strict(b, 'listProvenAttributionTargets', () => e.listProvenAttributionTargets('pages', ['missing']));
  const unfilled = {
    pages: await strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('pages', ['work'])),
    pagesBoth: await strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('pages', ['work', 'default'])),
    versions: await strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('page_versions', ['work'])),
    facts: await strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('facts', ['work'])),
    missing: await strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('pages', ['missing'])),
  };
  expect(unfilled).toEqual({ pages: 4, pagesBoth: 5, versions: 1, facts: 3, missing: 0 });
  expect(orphan).toBeGreaterThan(doubled!);
  expect(none).toEqual([]);
  return { pages: pages.map(id => ids.get(id)), versions: versions.length, facts: facts.length, unfilled };
});

parityTest('listProvenAttributionTargets refuses a table attribution-backfill does not fill, before any read', { methods: ['listProvenAttributionTargets', 'countUnfilledAttribution'] }, async (e, b) => {
  const errors: unknown[] = [];
  for (const run of [() => e.listProvenAttributionTargets('takes' as never, ['default']), () => e.countUnfilledAttribution('takes' as never, ['default'])]) {
    try { await run(); } catch (error) { errors.push((error as Error).message); }
  }
  expect(errors).toEqual(['attribution-backfill: unknown table takes', 'attribution-backfill: unknown table takes']);
  reached.add(`${b}:listProvenAttributionTargets`); reached.add(`${b}:countUnfilledAttribution`);
  return errors;
});

parityTest('listFailedWriteRequests lists the refused requests of a source, by sequence, and one by id', {
  methods: ['listFailedWriteRequests'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  const guard = await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/guard', done: { state: 'failed', errorCode: 'writer_coordinator_required', errorMessage: 'a writer holds the key' } });
  const publication = await journal(e, b, { operation: 'edit_page', sourceId: 'work', slug: 'notes/publication', done: { state: 'failed', errorCode: 'storage_error', errorMessage: 'Publication failed (P0001): guard' } });
  const drift = await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/drift', intent: { kind: 'owner_job' }, done: { state: 'conflict', errorCode: 'source_changed', errorMessage: 'the file changed' } });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/fine', done: { state: 'committed', outcome: { status: 'created_or_updated' } } });
  await journal(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/other-error', done: { state: 'failed', errorCode: 'storage_error', errorMessage: 'disk full' } });
  await journal(e, b, { operation: 'put_page', sourceId: 'default', slug: 'notes/elsewhere', done: { state: 'failed', errorCode: 'writer_coordinator_required', errorMessage: 'x' } });
  const replayable = ['put_page', 'edit_page'];
  const rows = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work'], { replayable }));
  expect(rows.map(r => r.slug)).toEqual(['notes/guard', 'notes/publication', 'notes/drift']);
  expect(rows.map(r => r.producer)).toEqual([null, null, 'put_page:owner_job']);
  const both = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work', 'default'], { replayable }));
  const byId = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work'], { replayable, id: publication }));
  const wrongSource = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['default'], { replayable, id: publication }));
  const missing = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['missing'], { replayable }));
  expect([both.length, byId.map(r => r.id), wrongSource, missing]).toEqual([4, [publication], [], []]);
  expect(guard).not.toBe(drift);
  const shape = (r: (typeof rows)[number]) => ({ operation: r.operation, source_id: r.source_id, slug: r.slug, state: r.state, intent: r.intent, error_code: r.error_code, producer: r.producer, origin: r.origin, page_id: r.page_id, sequenceIsText: typeof r.sequence, created: typeof r.created_at });
  return { rows: rows.map(shape), both: both.map(r => r.slug), byId: byId.map(shape) };
});

parityTest('listFailedWriteRequests lists a moved-entity fact request only when asked, and drops one a later request recovered', {
  methods: ['listFailedWriteRequests'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  const MOVED = 'The page changed during preparation.';
  const refused = (slug: string, batchKey: string) => journal(e, b, { operation: 'extract_facts', sourceId: 'work', slug, intent: { inputDigest: 'dig-1', batchKey },
    done: { state: 'conflict', errorCode: 'revision_conflict', errorMessage: MOVED } });
  await refused('people/recovered', 'batch-1');
  await journal(e, b, { operation: 'extract_facts', sourceId: 'work', slug: 'people/recovered', intent: { inputDigest: 'dig-1', batchKey: 'batch-2' }, done: { state: 'committed', outcome: { status: 'inserted' } } });
  await refused('people/stays', 'batch-1');
  await journal(e, b, { operation: 'extract_facts', sourceId: 'work', slug: 'people/other-error', intent: { inputDigest: 'dig-2', batchKey: 'batch-1' },
    done: { state: 'conflict', errorCode: 'revision_conflict', errorMessage: 'some other conflict' } });
  const plain = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work'], { replayable: [] }));
  const withFacts = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work'], { replayable: [], factsMovedMessages: [MOVED, 'another moved message'] }));
  const unmatched = await strict(b, 'listFailedWriteRequests', () => e.listFailedWriteRequests(['work'], { replayable: [], factsMovedMessages: ['no such message'] }));
  expect([plain, unmatched]).toEqual([[], []]);
  expect(withFacts.map(r => r.slug)).toEqual(['people/stays']);
  return { plain, unmatched, withFacts: withFacts.map(r => ({ slug: r.slug, producer: r.producer, error_code: r.error_code })) };
});

parityTest('listAccessReaderDrift lists no page whose stored readers differ from its frontmatter, on every arm', { methods: ['listAccessReaderDrift', 'putPage'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/shared', { ...note('shared'), frontmatter: { readable_by: ['alice', 'bob'] } }, { sourceId: 'work' });
  await e.putPage('notes/open', note('open'), { sourceId: 'work' });
  const drift = await strict(b, 'listAccessReaderDrift', () => e.listAccessReaderDrift(['work'], 0));
  const after = await strict(b, 'listAccessReaderDrift', () => e.listAccessReaderDrift(['work', 'default'], 1_000_000));
  const none = await strict(b, 'listAccessReaderDrift', () => e.listAccessReaderDrift([], 0));
  expect([drift, after, none]).toEqual([[], [], []]);
  return { drift, after, none };
});

parityTest('listSourceIncarnations lists the named sources that exist by id, with the incarnation the source reads', { methods: ['listSourceIncarnations', 'readSourceIncarnation'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'other');
  const rows = await strict(b, 'listSourceIncarnations', () => e.listSourceIncarnations(['work', 'missing', 'other', 'work']));
  const work = (await e.readSourceIncarnation('work'))!.incarnation;
  const other = (await e.readSourceIncarnation('other'))!.incarnation;
  expect(rows).toEqual([{ id: 'other', incarnation: other }, { id: 'work', incarnation: work }]);
  expect(await strict(b, 'listSourceIncarnations', () => e.listSourceIncarnations([]))).toEqual([]);
  expect(await strict(b, 'listSourceIncarnations', () => e.listSourceIncarnations(['missing']))).toEqual([]);
  return { ids: rows.map(row => row.id), same: rows.every(row => row.incarnation === (row.id === 'work' ? work : other)) };
});
