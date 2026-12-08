/**
 * BrainEngine parity — the typed members a page purge reads and writes (engine-sql/page-purge.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listPurgeClaimFacts, listPurgeClaimTakes, listPurgeSegmentClaims, listQueuedPagePurges,
 *    listPageLinkStreams, insertPageFactPurges, listPageVersionBodiesForPurge, readPurgePageBody, listPageMirrorFacts,
 *    listPageMirrorTakeHashes, countPageCascadeRows, listPageVersionSourcePaths and deletePurgedPageFacts answer the same
 *    on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) over one
 *    seeded page with facts (filed on it, extracted from it, an outcome marker, one about another page, one in another
 *    source), takes, links both ways, saved versions and tombstones.
 *  - Regression: an engine that answers one of these differently changes which claims a page purge searches the
 *    journal for, which belief streams it locks and which facts it tombstones or deletes.
 *  - Seam: the engine members, called with the arm's engine. Every row is seeded through typed members. Generated
 *    values (fact, take and request ids) are compared by label or shape, never by value.
 *  - Not covered: the persistence/page-purge.ts callers still run their own statements; they move onto these members later.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { TERMINAL_AUDIT_SOURCE } from '../../src/core/facts/audit-sources.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const REQ = 'a0000000-0000-4000-8000-0000000000a1';
const REQ2 = 'a0000000-0000-4000-8000-0000000000a2';
const JOURNAL_KEYS = ['principal:local_cli:parity-writer', 'brain'];

const note = (title: string, body: string, source_path?: string) => ({ type: 'note' as const, title, compiled_truth: body, frontmatter: {}, ...(source_path ? { source_path } : {}) });


/** The next fence row number of each engine, so every arm numbers its rows alike. */
const rows = new WeakMap<BrainEngine, number>();
function nextRow(engine: BrainEngine): number {
  const n = (rows.get(engine) ?? 0) + 1;
  rows.set(engine, n);
  return n;
}

/** What each seeded fact is called, by id, per engine: ids differ between arms, labels do not. */
const labels = new WeakMap<BrainEngine, Map<number, string>>();
const label = (engine: BrainEngine, id: number | string) => labels.get(engine)?.get(Number(id)) ?? '<unknown-id>';

/** A fact held by a page's fence (`insertFacts` keeps `row_num` and `source_markdown_slug`). */
async function fenced(engine: BrainEngine, name: string, text: string, extra: Record<string, unknown> = {}, sourceId = SRC): Promise<number> {
  const res = await engine.insertFacts([{ fact: text, entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence', row_num: nextRow(engine), ...extra }] as never, { source_id: sourceId });
  const id = Number(res.ids[0]);
  labels.set(engine, (labels.get(engine) ?? new Map()).set(id, name));
  return id;
}

/** A fact filed on no page (`insertFact`): the page-extraction backstop's rows carry the page as their context head. */
async function loose(engine: BrainEngine, name: string, text: string, extra: Record<string, unknown> = {}, sourceId = SRC): Promise<number> {
  const out = await engine.insertFact({ fact: text, entity_slug: null, visibility: 'private', source: 'mcp:put_page', embedding: null, ...extra } as NewFact, { source_id: sourceId });
  expect(out.status).toBe('inserted');
  labels.set(engine, (labels.get(engine) ?? new Map()).set(Number(out.id), name));
  return Number(out.id);
}

/**
 * The page under test with facts, takes, links both ways, two saved versions (each with its own source path) and
 * tombstones of two requests; a second page, another source and another page's rows around it.
 */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1], purges = true): Promise<{ doomed: number; keeper: number }> {
  await createSource(engine, backend, 'other');
  const doomed = await engine.putPage('notes/doomed', note('Doomed', 'The harbor ledger starts here.', 'notes/doomed.md'));
  const keeper = await engine.putPage('notes/keeper', note('Keeper', 'Keeper notes.', 'notes/keeper.md'));
  await engine.putPage('notes/third', note('Third', 'Third notes.'));
  await engine.putPage('notes/unrelated', note('Unrelated', 'Unrelated notes.'));
  await engine.putPage('notes/unrelated-two', note('Unrelated Two', 'Unrelated notes two.'));
  // Facts: filed on the page (two visibilities, one with an entity), a short one, an outcome marker, one extracted from the
  // page and filed on none, one extracted from another page, one about another page, and one in another source.
  await fenced(engine, 'filed-world', 'Doomed harbor ledger fact', { source_markdown_slug: 'notes/doomed' });
  await fenced(engine, 'filed-entity', 'Alice keeps the harbor keys', { source_markdown_slug: 'notes/doomed', entity_slug: 'people/alice', visibility: 'private' });
  await fenced(engine, 'filed-short', 'tiny', { source_markdown_slug: 'notes/doomed' });
  await fenced(engine, 'filed-marker', 'EXTRACTION_COMPLETE', { source_markdown_slug: 'notes/doomed', source: TERMINAL_AUDIT_SOURCE });
  await loose(engine, 'extracted', 'Extracted harbor ledger fact', { context: 'notes/doomed — first paragraph' });
  await loose(engine, 'extracted-elsewhere', 'Extracted from another page entirely', { context: 'notes/unrelated — first paragraph' });
  await loose(engine, 'extracted-other-source', 'Extracted harbor ledger fact', { context: 'notes/doomed — first paragraph' }, 'other');
  await fenced(engine, 'other-page', 'Keeper harbor fact', { source_markdown_slug: 'notes/keeper' });
  await fenced(engine, 'other-source', 'Doomed harbor ledger fact', { source_markdown_slug: 'notes/doomed' }, 'other');
  // Takes: two on the page (one repeats a fact's text), one on the keeper.
  await engine.addTakesBatch([
    { page_id: doomed.id, row_num: 1, claim: 'Doomed harbor ledger fact', kind: 'take', holder: 'people/alice', weight: 0.6 },
    { page_id: doomed.id, row_num: 2, claim: 'The harbor will reopen in spring', kind: 'take', holder: 'people/bob', weight: 0.7 },
    { page_id: keeper.id, row_num: 1, claim: 'The keeper outlasts the harbor', kind: 'take', holder: 'people/alice', weight: 0.5 },
  ]);
  // Two saved versions, each of a different body and source path.
  await engine.createVersion('notes/doomed');
  await engine.putPage('notes/doomed', note('Doomed', 'The harbor ledger, second draft.', 'notes/doomed-old.md'));
  await engine.createVersion('notes/doomed');
  await engine.putPage('notes/doomed', note('Doomed', 'The harbor ledger, third draft.', 'notes/doomed.md'));
  // Links both ways, one recorded by another page's stream (origin notes/third), and one that does not touch the page.
  await engine.addLink('notes/doomed', 'notes/keeper', 'the doomed page cites the keeper', 'mentions');
  await engine.addLink('notes/keeper', 'notes/doomed', 'the keeper cites the doomed page', 'mentions');
  await engine.addLink('notes/unrelated', 'notes/doomed', 'recorded on the third page', 'mentions', 'frontmatter', 'notes/third', 'related');
  await engine.addLink('notes/unrelated', 'notes/unrelated-two', 'not about the doomed page', 'mentions');
  // Tombstones of two page purges: the page's own, and another slug's. A case that reads none of them leaves them out, so
  // it runs on the Rust arm too (its store keeps no purge tombstones yet).
  if (!purges) return { doomed: doomed.id, keeper: keeper.id };
  const target = backend === 'rust' ? (engine as RustEngine).openStore('insertPageFactPurges').brain : engine;
  await target.upsertPagePurges({ sourceId: SRC, contentHashes: ['hash-doomed-1', 'hash-doomed-2'], slug: 'notes/doomed', requestId: REQ });
  await target.upsertPagePurges({ sourceId: SRC, contentHashes: ['hash-gone-1'], slug: 'notes/gone', requestId: REQ2 });
  await target.upsertPagePurges({ sourceId: 'other', contentHashes: ['hash-doomed-1'], slug: 'notes/doomed', requestId: null });
  await target.insertFactPurge({ sourceId: SRC, visibility: 'world', subject: '*', factHash: 'fact-hash-1', requestId: REQ, actor: 'parity', reason: 'page purge' });
  await target.insertFactPurge({ sourceId: SRC, visibility: 'private', subject: 'people/alice', factHash: 'fact-hash-2', requestId: REQ, actor: 'parity', reason: 'page purge' });
  await target.insertFactPurge({ sourceId: SRC, visibility: 'world', subject: '*', factHash: 'fact-hash-3', requestId: REQ2, actor: 'parity', reason: 'page purge' });
  await target.insertTakePurge({ sourceId: SRC, subject: 'notes/doomed', claimHash: 'take-hash-1', requestId: REQ });
  await target.insertTakePurge({ sourceId: SRC, subject: 'notes/gone', claimHash: 'take-hash-2', requestId: REQ2 });
  return { doomed: doomed.id, keeper: keeper.id };
}

describe('engine parity: page purge members, called directly', () => {
  parityTest('listPurgeClaimFacts, listPurgeClaimTakes, listPurgeSegmentClaims, listPageMirrorFacts and listPageMirrorTakeHashes answer for a page, an empty page, another source and an unknown id', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'addTakesBatch', 'listPurgeClaimFacts', 'listPurgeClaimTakes', 'listPurgeSegmentClaims', 'listPageMirrorFacts', 'listPageMirrorTakeHashes'],
  }, async (engine, backend) => {
    const { doomed, keeper } = await seed(engine, backend, false);
    const facts = async (sourceId: string, slug: string) => (await engine.listPurgeClaimFacts(sourceId, slug)).map(f => ({ id: label(engine, f.id), fact: f.fact, source: f.source }));
    const takes = async (pageId: number) => (await engine.listPurgeClaimTakes(pageId)).map(t => t.claim);
    const out = {
      facts: await facts(SRC, 'notes/doomed'),
      factsOtherSource: await facts('other', 'notes/doomed'),
      factsKeeper: await facts(SRC, 'notes/keeper'),
      factsNone: await facts(SRC, 'notes/never'),
      takes: await takes(doomed),
      takesKeeper: await takes(keeper),
      takesUnknown: [await takes(987654), await takes(-1)],
      segment: await engine.listPurgeSegmentClaims(SRC, 'notes/doomed', doomed),
      segmentNone: await engine.listPurgeSegmentClaims(SRC, 'notes/never', 987654),
      mirror: await engine.listPageMirrorFacts(SRC, 'notes/doomed'),
      mirrorOtherSource: await engine.listPageMirrorFacts('other', 'notes/doomed'),
      mirrorNone: await engine.listPageMirrorFacts(SRC, 'notes/never'),
      mirrorTakes: await engine.listPageMirrorTakeHashes(doomed),
      mirrorTakesNone: [await engine.listPageMirrorTakeHashes(987654), await engine.listPageMirrorTakeHashes(-1)],
    };
    // Five facts of the page (the outcome marker among them); the mirror drops the marker, and the two takes hash to two claims.
    expect(out.facts).toHaveLength(5);
    expect(out.takes).toEqual(['Doomed harbor ledger fact', 'The harbor will reopen in spring']);
    expect(out.mirror.map(m => m.subject).sort()).toEqual(['*', '*', '*', 'people/alice']);
    expect(out.mirrorTakes).toHaveLength(2);
    expect(out.mirrorNone).toEqual([]);
    expect(out.factsOtherSource.map(f => f.id)).toEqual(['extracted-other-source', 'other-source']);
    return out;
  });

  parityTest('listQueuedPagePurges lists the queued purge requests of a source after a sequence, by sequence, each with its page', {
    methods: ['putPage', 'listQueuedPagePurges'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const doomed = await engine.putPage('notes/doomed', note('Doomed', 'Doomed notes.'));
    const sequences: Record<string, string> = {};
    const admit = async (requestId: string, over: { operation?: string; slug?: string; intent?: unknown; sourceId?: string }, name: string) => {
      const sourceId = over.sourceId ?? SRC;
      const native = backend === 'rust' ? (engine as RustEngine).openStore('listQueuedPagePurges').brain : engine;
      const source = backend === 'rust' ? await native.readSourceState(sourceId) : await engine.readSourceMembership(sourceId);
      await native.lockPersistenceCounters(JOURNAL_KEYS);
      const slug = over.slug ?? 'notes/doomed';
      const row = await native.insertWriteRequest({
        principalKind: 'local_cli', principalId: 'parity-writer', requestId, operation: over.operation ?? 'delete_page', sourceId,
        sourceIncarnation: source!.incarnation, pageId: null, slug, worktreeId: null, topologyGeneration: null,
        digest: 'd'.repeat(64), intent: over.intent ?? { kind: 'delete_page', slug, purge: true }, authority: { scopes: ['write'] }, intentBytes: 100,
        terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: JOURNAL_KEYS,
        clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
      sequences[name] = String(row.sequence);
    };
    await admit('b0000000-0000-4000-8000-0000000000b1', {}, 'first');
    await admit('b0000000-0000-4000-8000-0000000000b2', { slug: 'notes/no-page' }, 'no-page');
    await admit('b0000000-0000-4000-8000-0000000000b3', { intent: { kind: 'delete_page', purge: false } }, 'soft');
    await admit('b0000000-0000-4000-8000-0000000000b4', { operation: 'put_page' }, 'put');
    await admit('b0000000-0000-4000-8000-0000000000b5', { intent: { kind: 'delete_page' } }, 'plain');
    await admit('b0000000-0000-4000-8000-0000000000b6', { sourceId: 'other' }, 'other');
    await admit('b0000000-0000-4000-8000-0000000000b7', { slug: 'notes/doomed' }, 'last');
    const view = async (sourceId: string, after: string, limit: number) =>
      (await engine.listQueuedPagePurges(sourceId, after, limit)).map(r => ({ idIsUuid: /^[0-9a-f-]{36}$/.test(r.id), slug: r.slug, page: r.page_id === null ? null : r.page_id === doomed.id ? 'doomed' : 'other' }));
    const out = {
      all: await view(SRC, '0', 32),
      afterFirst: await view(SRC, sequences.first!, 32),
      afterLast: await view(SRC, sequences.last!, 32),
      limited: await view(SRC, '0', 1),
      zero: await view(SRC, '0', 0),
      otherSource: await view('other', '0', 32),
      noSource: await view('nobody', '0', 32),
    };
    expect(out.all.map(r => r.slug)).toEqual(['notes/doomed', 'notes/no-page', 'notes/doomed']);
    expect(out.all.map(r => r.page)).toEqual(['doomed', null, 'doomed']);
    expect(out.afterLast).toEqual([]);
    expect(out.limited).toHaveLength(1);
    return out;
  });

  parityTest('readPurgePageBody, listPageVersionBodiesForPurge, listPageVersionSourcePaths and countPageCascadeRows read the page\'s stored body, versions and cascade', {
    methods: ['putPage', 'createVersion', 'upsertChunks', 'addTimelineEntry', 'addTakesBatch', 'readPurgePageBody', 'listPageVersionBodiesForPurge', 'listPageVersionSourcePaths', 'countPageCascadeRows'],
  }, async (engine, backend) => {
    const { doomed, keeper } = await seed(engine, backend, false);
    await engine.upsertChunks('notes/doomed', [{ chunk_index: 0, chunk_text: 'The harbor ledger', chunk_source: 'compiled_truth' }, { chunk_index: 1, chunk_text: 'starts here', chunk_source: 'compiled_truth' }]);
    await engine.addTimelineEntry('notes/doomed', { date: '2026-01-02', summary: 'first entry' });
    await engine.addTimelineEntry('notes/doomed', { date: '2026-01-03', summary: 'second entry' });
    const versions = (await engine.listPageVersionBodiesForPurge(doomed)).map(v => ({
      title: v.title, type: v.type, compiled_truth: v.compiled_truth, timeline: v.timeline, frontmatter: v.frontmatter, tags: v.tags,
      body_storage: v.body_storage, body_generation: v.body_generation ?? null, hashIsText: typeof v.content_hash === 'string' }));
    const body = await engine.readPurgePageBody(doomed);
    const out = {
      body: body && { hashIsText: typeof body.content_hash === 'string', body_generation: body.body_generation },
      bodyKeeper: (await engine.readPurgePageBody(keeper))?.body_generation,
      bodyUnknown: [await engine.readPurgePageBody(987654), await engine.readPurgePageBody(-1)],
      versions,
      versionsUnknown: [await engine.listPageVersionBodiesForPurge(987654), await engine.listPageVersionBodiesForPurge(-1)],
      paths: await engine.listPageVersionSourcePaths(doomed),
      pathsKeeper: await engine.listPageVersionSourcePaths(keeper),
      pathsUnknown: await engine.listPageVersionSourcePaths(987654),
      cascade: await engine.countPageCascadeRows(doomed),
      cascadeKeeper: await engine.countPageCascadeRows(keeper),
      cascadeUnknown: [await engine.countPageCascadeRows(987654), await engine.countPageCascadeRows(-1)],
    };
    expect(out.versions.map(v => v.compiled_truth)).toEqual(['The harbor ledger, second draft.', 'The harbor ledger starts here.']);
    expect(out.paths).toEqual(['notes/doomed-old.md', 'notes/doomed.md']);
    expect(out.cascade).toEqual({ chunks: 2, versions: 2, takes: 2, timeline: 2 });
    expect(out.cascadeKeeper).toEqual({ chunks: 0, versions: 0, takes: 1, timeline: 0 });
    return out;
  });

  parityTest('insertPageFactPurges tombstones each distinct claim with canonical, compact, and braced UUID request ids, outcome markers apart', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'insertPageFactPurges', 'isFactPurged'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    // Fingerprints of purge tombstones are of the normalized claim: a differently written repeat is purged with it.
    await fenced(engine, 'repeat', 'doomed HARBOR ledger fact.', { source_markdown_slug: 'notes/doomed' });
    const purged = async (sourceId: string, visibility: 'private' | 'world', claim: string, entity: string | null) => engine.isFactPurged(sourceId, visibility, claim, entity);
    const probe = async () => ({
      filed: await purged(SRC, 'world', 'Doomed harbor ledger fact', null),
      repeat: await purged(SRC, 'world', 'DOOMED harbor ledger fact', null),
      entity: await purged(SRC, 'private', 'Alice keeps the harbor keys', 'people/alice'),
      entityOtherSubject: await purged(SRC, 'private', 'Alice keeps the harbor keys', 'people/bob'),
      extracted: await purged(SRC, 'private', 'Extracted harbor ledger fact', null),
      marker: await purged(SRC, 'private', 'EXTRACTION_COMPLETE', null),
      otherPage: await purged(SRC, 'world', 'Keeper harbor fact', null),
      otherSource: await purged('other', 'world', 'Doomed harbor ledger fact', null),
    });
    const before = await probe();
    await engine.insertPageFactPurges(SRC, 'notes/doomed', REQ.replaceAll('-', ''), 'owner:local');
    await engine.insertPageFactPurges(SRC, 'notes/doomed', `{${REQ2}}`, 'owner:other');
    const after = await probe();
    await engine.insertPageFactPurges(SRC, 'notes/empty', REQ, 'owner:local');
    await engine.insertPageFactPurges('nobody', 'notes/empty', REQ, 'owner:local');
    const refused = await engine.insertPageFactPurges(SRC, 'notes/doomed', 'not-a-uuid', 'owner:local')
      .then(() => 'allowed', error => ({ code: error.code, message: error.message }));
    expect(Object.values(before).some(Boolean)).toBe(false);
    expect(after).toEqual({ filed: true, repeat: true, entity: true, entityOtherSubject: false, extracted: true, marker: false, otherPage: false, otherSource: false });
    expect(refused).toMatchObject({ code: '22P02' });
    return { before, after, refused };
  });

  parityTest('listPageLinkStreams names the stream of every link to or from the page, the origin page\'s slug when it has one', {
    methods: ['putPage', 'addLink', 'listPageLinkStreams'],
  }, async (engine, backend) => {
    const { doomed, keeper } = await seed(engine, backend, false);
    const out = { streams: [await engine.listPageLinkStreams(SRC, doomed), await engine.listPageLinkStreams(SRC, keeper), await engine.listPageLinkStreams('other', doomed), await engine.listPageLinkStreams(SRC, 987654), await engine.listPageLinkStreams(SRC, -1)] };
    expect(out.streams[0]).toEqual(['notes/doomed', 'notes/keeper', 'notes/third']);
    expect(out.streams[2]).toEqual([]);
    return out;
  });

  parityTest('deletePurgedPageFacts deletes the page\'s facts, filed or extracted and the outcome marker too, in its source only', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'deletePurgedPageFacts', 'listPurgeClaimFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend, false);
    const facts = async (sourceId: string, slug: string) => (await engine.listPurgeClaimFacts(sourceId, slug)).map(f => label(engine, f.id));
    const out = {
      deleted: await engine.deletePurgedPageFacts(SRC, 'notes/doomed'),
      again: await engine.deletePurgedPageFacts(SRC, 'notes/doomed'),
      none: await engine.deletePurgedPageFacts('nobody', 'notes/doomed'),
      left: await facts(SRC, 'notes/doomed'),
      keeper: await facts(SRC, 'notes/keeper'),
      otherSource: await facts('other', 'notes/doomed'),
    };
    expect(out).toEqual({ deleted: 5, again: 0, none: 0, left: [], keeper: ['other-page'], otherSource: ['extracted-other-source', 'other-source'] });
    return out;
  });
});
