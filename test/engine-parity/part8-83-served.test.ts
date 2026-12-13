/**
 * BrainEngine parity: the 8.3 members (managed sync, sources and topology) are SERVED on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member this cut moved off raw SQL (the files commands, the sources and sync reads and stamps, the
 *    git-gap census, the head-blocker probe, the carried 5/6 caller statements) answers the same bytes on PGLite,
 *    Postgres and the Rust engine, and the Rust engine answers it instead of refusing it.
 *  - Regression: a member the Rust engine stops serving (a lost registration, a store adapter that throws the typed
 *    `engine_capability_missing` refusal). A plain parityTest passes on that refusal (the harness counts it as a stopped
 *    case), so every call here goes through `served`, which turns a refusal into an ordinary failure on every arm, and
 *    the closing test pins that each member was reached.
 *  - Why existing coverage misses it: the per-area parity files compare answers, and a typed refusal ends a Rust case
 *    as `refused`, which the harness accepts for a served member that declines an option.
 *  - Seam: none. Fixtures come from putPage, sealChunks, insertFact and the typed members.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected, arms, resetArm } = parityArms(testBackends());
const reached = new Set<string>();

async function served<T>(backend: string, name: string, call: () => Promise<T>): Promise<T> {
  try {
    const result = await call();
    reached.add(`${backend}:${name}`);
    return result;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

const MEMBERS = [
  'advanceSourcePurgeEpoch', 'claimFilePage', 'countFilesRegisteredElsewhere', 'countGitGapFactsOnPages', 'countGitGapLivePages',
  'countGitGapTimelineOnPages', 'countGitGapUnreadFacts', 'countTakes', 'countUnreadableFilesAt', 'hasFileWithHash',
  'insertReasonPurgeTombstones', 'listGitGapNewestPages', 'listOwnedContentRows', 'listReadableFilePaths', 'listReadableFileRows',
  'listSourcePathPages', 'listSourcePathRows', 'markTransactionReadOnly', 'readFileOwner', 'readFirstSourceId', 'readGitGapPageBatch',
  'readGitGapSourceRow', 'readGitGapSourceRows', 'readHeadBlockerRows', 'readPlainSyncSource', 'readReadableFileForUrl',
  'readReadableFileForVerify', 'readReadablePageId', 'readRecoveringHeadRow', 'readSourceLocalPathForVerify', 'readSourcesNotReadable',
  'registerFileRow', 'sourceIdExists', 'upsertCliFileRow', 'upsertOpFileRow', 'upsertRawFileRow', 'upsertSyncFileRow',
  'writeConnectorDbCursor', 'writeSourceSyncHeartbeat',
  'countDatedMeetingPages', 'countEntityPages', 'entityFeatureCoverage', 'listAliasTargets', 'listEmailAliasPages', 'listFactsForPage',
  'listFileRowsForVerify', 'listOpenTwinRows', 'listPageTypePairs', 'listQualifiedSymbolNames', 'listSupportedChunkIds',
  'listSymbolLanguages', 'probeSlugSources', 'readCanonicalTwin', 'readDoctorSources', 'readImageSealProbe', 'readMeetingPage',
  'readPageIdInSource', 'readRetiredChunkVectors', 'readSoleSourceId', 'readTextMentionPages', 'writeOpCheckpointRecord',
];

afterAll(() => {
  for (const backend of selected()) for (const name of MEMBERS) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/**
 * A file row in full, its generated id and instant as shapes (ids come from a per-engine sequence, instants from the clock) and its
 * byte size as a number (a bigint column answers a bigint on Postgres and a number elsewhere).
 */
const fileShape = (r: Record<string, unknown>) => ({
  ...r, size_bytes: Number(r.size_bytes), id: typeof r.id === 'number' || typeof r.id === 'string' ? 'id' : r.id, created_at: !Number.isNaN(Date.parse(String(r.created_at))) ? 'instant' : r.created_at,
});

const note = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '', frontmatter });
const fileRow = (storage_path: string, over: Record<string, unknown> = {}) => ({
  page_slug: null as string | null, filename: storage_path.split('/').at(-1)!, storage_path, mime_type: 'text/plain' as string | null,
  size_bytes: 5, content_hash: `h-${storage_path}`, ...over,
});

describe('engine parity: 8.3 members are served', () => {
  parityTest('the files members', { methods: [
    'upsertCliFileRow', 'upsertRawFileRow', 'upsertSyncFileRow', 'upsertOpFileRow', 'registerFileRow', 'claimFilePage', 'readFileOwner',
    'countFilesRegisteredElsewhere', 'hasFileWithHash', 'listReadableFileRows', 'listReadableFilePaths', 'readReadableFileForUrl',
    'readReadableFileForVerify', 'readReadablePageId', 'countUnreadableFilesAt', 'listFileRowsForVerify', 'readSourceLocalPathForVerify',
    'sourceIdExists', 'readPageIdInSource', 'putPage',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'files83', {}, '/var/brain/files83');
    await engine.putPage('notes/open', note('Open'));
    await engine.putPage('notes/hidden', note('Hidden', { visibility: 'private' }));
    await engine.putPage('notes/open', note('Open there'), { sourceId: 'files83' });
    const here = await served(backend, 'readPageIdInSource', () => engine.readPageIdInSource('notes/open', 'default'));
    const there = await served(backend, 'readPageIdInSource', () => engine.readPageIdInSource('notes/open', 'files83'));
    // Page ids come from a per-engine sequence, so identity is checked inside each arm: the id is the page getPage returns for that
    // (slug, source), the two sources' pages differ, and everything below names them by `source:slug`, never by a number.
    expect(here).toBe((await engine.getPage('notes/open', { sourceId: 'default' }))!.id);
    expect(there).toBe((await engine.getPage('notes/open', { sourceId: 'files83' }))!.id);
    expect(here).not.toBe(there);
    const pageLabel = (id: number | null) => (id === null ? null : id === here ? 'default:notes/open' : id === there ? 'files83:notes/open' : `unknown page ${id}`);
    await served(backend, 'upsertCliFileRow', () => engine.upsertCliFileRow(fileRow('cli/a.txt', { page_slug: 'notes/open' }), { storage: 'local' }));
    await served(backend, 'upsertRawFileRow', () => engine.upsertRawFileRow({ ...fileRow('raw/b.txt'), source_id: 'default' }, { storage: 'git', type: 'txt' }));
    await served(backend, 'upsertSyncFileRow', () => engine.upsertSyncFileRow(fileRow('sync/c.txt'), { storage: 's3' }));
    await served(backend, 'upsertOpFileRow', () => engine.upsertOpFileRow({ ...fileRow('op/d.txt', { page_slug: 'notes/open' }), source_id: 'default', page_id: here }, { storage: 'local' }));
    await served(backend, 'upsertOpFileRow', () => engine.upsertOpFileRow({ ...fileRow('hidden/e.txt', { page_slug: 'notes/hidden' }), source_id: 'default', page_id: null }, { storage: 'local' }));
    const registered = await served(backend, 'registerFileRow', () => engine.registerFileRow({ ...fileRow('reg/f.txt', { page_slug: 'notes/open' }), source_id: 'files83', page_id: there }, { storage: 'local' }));
    await served(backend, 'claimFilePage', () => engine.claimFilePage('op/d.txt', 'files83', there!));
    const owner = await served(backend, 'readFileOwner', () => engine.readFileOwner('op/d.txt'));
    const elsewhere = await served(backend, 'countFilesRegisteredElsewhere', () => engine.countFilesRegisteredElsewhere({ storage_path: 'op/d.txt', page_slug: 'notes/open', filename: 'd.txt', source_id: 'default', page_id: here }));
    const out = {
      registered, owner: owner === null ? null : { ...owner, page_id: pageLabel(owner.page_id) }, elsewhere,
      hashed: await served(backend, 'hasFileWithHash', () => engine.hasFileWithHash('h-cli/a.txt', 'cli/a.txt')),
      rows: (await served(backend, 'listReadableFileRows', () => engine.listReadableFileRows(undefined, true))).map(fileShape),
      allRows: (await served(backend, 'listReadableFileRows', () => engine.listReadableFileRows(undefined, false))).map(fileShape),
      paths: (await served(backend, 'listReadableFilePaths', () => engine.listReadableFilePaths(undefined, true))).map(r => ({ ...r })),
      url: (await served(backend, 'readReadableFileForUrl', () => engine.readReadableFileForUrl('hidden/e.txt', true)))?.storage_path ?? null,
      urlOpen: (await served(backend, 'readReadableFileForUrl', () => engine.readReadableFileForUrl('cli/a.txt', true)))?.storage_path ?? null,
      // The whole row as returned; only the bigint size is normalised (a bigint column answers a bigint on Postgres and a number elsewhere).
      verify: await served(backend, 'readReadableFileForVerify', async () => { const r = await engine.readReadableFileForVerify('cli/a.txt', true); return r === null ? null : { ...r, size_bytes: Number(r.size_bytes) }; }),
      pageId: [await served(backend, 'readReadablePageId', () => engine.readReadablePageId('notes/hidden', 'default', true)), (await served(backend, 'readReadablePageId', () => engine.readReadablePageId('notes/open', 'default', true))) === undefined],
      unreadable: await served(backend, 'countUnreadableFilesAt', () => engine.countUnreadableFilesAt('hidden/e.txt', true)),
      verifyList: (await served(backend, 'listFileRowsForVerify', () => engine.listFileRowsForVerify())).map(r => r.storage_path),
      localPath: await served(backend, 'readSourceLocalPathForVerify', () => engine.readSourceLocalPathForVerify('files83')),
      exists: [await served(backend, 'sourceIdExists', () => engine.sourceIdExists('files83')), await served(backend, 'sourceIdExists', () => engine.sourceIdExists('nowhere'))],
    };
    expect(out).toMatchObject({ registered: true, hashed: true, unreadable: 1, localPath: '/var/brain/files83', exists: [true, false], url: null, urlOpen: 'cli/a.txt' });
    // claimFilePage moved op/d.txt to the other source's page; the owner row is exactly that, with the hash the row was written with.
    expect(out.owner).toEqual({ source_id: 'files83', page_id: 'files83:notes/open', content_hash: 'h-op/d.txt' });
    expect(out.verify).toEqual({ size_bytes: 5, content_hash: 'h-cli/a.txt' });
    return out;
  });

  parityTest('the sources, sync heartbeat and bookkeeping members', { methods: [
    'readFirstSourceId', 'readSoleSourceId', 'readDoctorSources', 'listSourcePathRows', 'listSourcePathPages', 'readPlainSyncSource',
    'readSourcesNotReadable', 'writeSourceSyncHeartbeat', 'advanceSourcePurgeEpoch', 'insertReasonPurgeTombstones', 'writeConnectorDbCursor',
    'writeOpCheckpointRecord', 'readOpCheckpointRecord', 'getSource', 'putPage',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'sync83', {}, '/var/brain/sync83');
    await engine.putPage('notes/synced', { ...note('Synced'), source_path: 'notes/synced.md' } as never, { sourceId: 'sync83' });
    const out = {
      first: await served(backend, 'readFirstSourceId', () => engine.readFirstSourceId()),
      sole: await served(backend, 'readSoleSourceId', () => engine.readSoleSourceId()),
      doctor: await served(backend, 'readDoctorSources', async () => ({ ids: (await engine.readDoctorSources('all_ids')).map(r => ({ ...r })), pathless: (await engine.readDoctorSources('pathless_live')).map(r => ({ ...r })) })),
      pathRows: await served(backend, 'listSourcePathRows', async () => (await engine.listSourcePathRows()).map(r => ({ ...r }))),
      pathPages: await served(backend, 'listSourcePathPages', async () => (await engine.listSourcePathPages('sync83')).map(r => ({ ...r }))),
      plain: await served(backend, 'readPlainSyncSource', async () => { const r = await engine.readPlainSyncSource('sync83'); return r === null ? null : { ...r }; }),
      plainMissing: await served(backend, 'readPlainSyncSource', () => engine.readPlainSyncSource('nowhere')),
      notReadable: [
        await served(backend, 'readSourcesNotReadable', () => engine.readSourcesNotReadable(['sync83'], { facts: false, excludePrivate: false })),
        await served(backend, 'readSourcesNotReadable', () => engine.readSourcesNotReadable(['default'], { facts: true, excludePrivate: true })),
      ],
    };
    const before = await engine.getSource('sync83');
    await served(backend, 'writeSourceSyncHeartbeat', () => engine.writeSourceSyncHeartbeat('sync83'));
    const after = await engine.getSource('sync83');
    const epoch1 = await served(backend, 'advanceSourcePurgeEpoch', () => engine.advanceSourcePurgeEpoch('sync83'));
    const epoch2 = await served(backend, 'advanceSourcePurgeEpoch', () => engine.advanceSourcePurgeEpoch('sync83'));
    const epochMissing = await served(backend, 'advanceSourcePurgeEpoch', () => engine.advanceSourcePurgeEpoch('nowhere'));
    const tombstones = await served(backend, 'insertReasonPurgeTombstones', () => engine.insertReasonPurgeTombstones('sync83', ['c1', 'c2'], ['a.md', 'b.md']));
    const tombstonesAgain = await served(backend, 'insertReasonPurgeTombstones', () => engine.insertReasonPurgeTombstones('sync83', ['c1'], ['a.md']));
    await served(backend, 'writeConnectorDbCursor', () => engine.writeConnectorDbCursor('cursor83', [{ version: 1, state: { n: 1 } }]));
    await served(backend, 'writeOpCheckpointRecord', () => engine.writeOpCheckpointRecord('op83', 'fp83', [{ version: 1, k: 'v' }]));
    const record = await engine.readOpCheckpointRecord('op83', 'fp83');
    const cursor = await engine.readOpCheckpointRecord('connector-db-cursor', 'cursor83');
    const result = {
      ...out,
      stamped: { before: before?.last_sync_at ?? null, after: after?.last_sync_at instanceof Date },
      epochs: [Number(epoch1), Number(epoch2), epochMissing],
      tombstones: [tombstones, tombstonesAgain],
      record: record === null ? null : record.completed_keys,
      cursor: cursor === null ? null : cursor.completed_keys,
    };
    expect(result).toMatchObject({ first: 'default', stamped: { after: true }, plain: { local_path: '/var/brain/sync83' }, plainMissing: null });
    expect(Number(epoch2) - Number(epoch1)).toBe(1);
    expect(epochMissing).toBeNull();
    return result;
  });

  parityTest('an empty brain answers the owned-content, take count, read-only mark and head-blocker members', { methods: [
    'listOwnedContentRows', 'countTakes', 'readHeadBlockerRows', 'readRecoveringHeadRow', 'markTransactionReadOnly', 'transaction',
  ] }, async (engine: BrainEngine, backend) => {
    const out = {
      owned: await served(backend, 'listOwnedContentRows', () => engine.listOwnedContentRows(null, false)),
      takes: await served(backend, 'countTakes', () => engine.countTakes()),
      blockers: await served(backend, 'readHeadBlockerRows', () => engine.readHeadBlockerRows([], null)),
      recovering: await served(backend, 'readRecoveringHeadRow', () => engine.readRecoveringHeadRow('b0000000-0000-4000-8000-0000000000b1')),
    };
    await engine.transaction(async tx => { await served(backend, 'markTransactionReadOnly', () => tx.markTransactionReadOnly()); });
    expect(out).toEqual({ owned: [], takes: 0, blockers: [], recovering: null });
    return out;
  });

  // Gemini paths r1 MF-1. An effect's data with a reserved key beside longer keys is stored as written; the claim stamp
  // reads it back, orders it (jsonb key order puts the 30-character reserved name before every longer key) and writes it
  // again, so the head-blocker probe and the git-gap census then read a stored object whose first key is the reserved
  // name. Both reads must answer on every arm.
  const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
  const RESERVED = '$serde_json::private::RawValue';
  async function reservedEffectReads(engine: BrainEngine, backend: string, requestId: string, data: Record<string, unknown>) {
    const source = await engine.readSourceMembership('default');
    const [row] = await engine.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: requestId, operation: 'put',
      sourceId: 'default', sourceIncarnation: source!.incarnation, worktreeId: null, topologyGeneration: null,
      authority: { attestedOp: 'fixture' }, admitterVersion: 'fixture', admitterHostId: null, counterKeys: [], items: [{
        requestId, pageId: null, slug: 'notes/reserved-effect', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
        terminalReservation: 1000, clientRequestId: null }] });
    await engine.insertRemirrorEffects(row!.id, 'default', data);
    const claimable = await engine.selectClaimableEffect<{ id: string | number; kind: string }>('c1000000-0000-4000-8000-0000000000e1', []);
    const claimed = await engine.stampEffectClaim({ id: String(claimable!.id), token: 'b1000000-0000-4000-8000-0000000000e1', ownerJson: '{}' });
    expect(claimed?.state).toBe('running');
    // Each read runs even when the other fails, so a red run names both.
    const settle = <T,>(p: Promise<T>) => p.then(value => ({ value }), (error: Error) => ({ error: error.message }));
    const blockers = await settle(served(backend, 'readHeadBlockerRows', () => engine.readHeadBlockerRows([row!.id], null)));
    const census = await settle(served(backend, 'readGitGapSourceRows', () => engine.readGitGapSourceRows('default', [], 'sync-hold')));
    expect({ blockers: 'error' in blockers ? blockers.error : 'read', census: 'error' in census ? census.error : 'read' })
      .toEqual({ blockers: 'read', census: 'read' });
    if ('error' in blockers || 'error' in census) throw new Error('unreachable');
    return { claimedKind: claimable!.kind, blockers: blockers.value.map(b => ({ request_id: b.request_id, claimable: b.claimable })),
      parked: census.value.parked, holds: census.value.holds };
  }

  parityTest('Part8 reserved effect data beside longer keys reads back after a claim stamp', {
    methods: ['readSourceMembership', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim',
      'readHeadBlockerRows', 'readGitGapSourceRows'],
  }, async (engine: BrainEngine, backend) => {
    const requestId = 'a1000000-0000-4000-8000-0000000000e1';
    const out = await reservedEffectReads(engine, backend, requestId, { [LONG_KEY]: 1, [RESERVED]: 'not JSON' });
    expect(out.blockers.map(b => b.request_id)).toEqual([requestId]);
    expect(out.parked).toEqual([]);
    return out;
  });

  parityTest('Part8 a parked target with a reserved key beside longer keys feeds the git-gap census after a claim stamp', {
    methods: ['readSourceMembership', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim',
      'readHeadBlockerRows', 'readGitGapSourceRows'],
  }, async (engine: BrainEngine, backend) => {
    const requestId = 'a1000000-0000-4000-8000-0000000000e2';
    const out = await reservedEffectReads(engine, backend, requestId, { parked: [{ [LONG_KEY]: 1, [RESERVED]: 'not JSON' }] });
    expect(out.blockers.map(b => b.request_id)).toEqual([requestId]);
    expect(out.parked).toEqual([{ kind: 'git', code: null, targets: 1 }, { kind: 'withdrawal-mirror', code: null, targets: 1 }]);
    return out;
  });

  parityTest('Part8 reserved checkpoint record feeds the git-gap hold census', {
    methods: ['readSourceMembership', 'writeOpCheckpointRecord', 'readGitGapSourceRows'],
  }, async engine => {
    const source = await engine.readSourceMembership('default');
    const record = { source_id: 'default', incarnation: source!.incarnation, code: 'reserved-probe',
      data: { nested: [{ '$serde_json::private::RawValue': 'not JSON' }] } };
    await engine.writeOpCheckpointRecord('sync-hold', 'reserved', [record]);
    const got = await engine.readGitGapSourceRows('default', [], 'sync-hold');
    expect(got.holds).toEqual([{ code: 'reserved-probe', n: 1 }]);
    return got.holds;
  });

  parityTest('the git-gap census members', { methods: [
    'readGitGapSourceRow', 'readGitGapSourceRows', 'countGitGapLivePages', 'listGitGapNewestPages', 'readGitGapPageBatch',
    'countGitGapUnreadFacts', 'countGitGapFactsOnPages', 'countGitGapTimelineOnPages', 'putPage',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'gap83', {}, '/var/brain/gap83');
    await engine.putPage('notes/one', note('One'), { sourceId: 'gap83' });
    await engine.putPage('notes/two', note('Two'), { sourceId: 'gap83' });
    const source = await served(backend, 'readGitGapSourceRow', () => engine.readGitGapSourceRow('gap83'));
    const batch = await served(backend, 'readGitGapPageBatch', () => engine.readGitGapPageBatch('gap83', { after: '0' }));
    const ids = batch.map(r => r.id);
    const slugOf = new Map(batch.map(r => [r.id, r.slug]));
    const byIds = await served(backend, 'readGitGapPageBatch', () => engine.readGitGapPageBatch('gap83', { ids }));
    const out = {
      source: source === null ? null : { local_path: source.local_path, incarnation: typeof source.incarnation },
      missing: await served(backend, 'readGitGapSourceRow', () => engine.readGitGapSourceRow('nowhere')),
      rows: await served(backend, 'readGitGapSourceRows', async () => { const r = await engine.readGitGapSourceRows('gap83', ['frontmatter'], 'sync-hold'); return JSON.parse(JSON.stringify(r)); }),
      live: await served(backend, 'countGitGapLivePages', () => engine.countGitGapLivePages('gap83')),
      liveHidden: await served(backend, 'countGitGapLivePages', () => engine.countGitGapLivePages('gap83', { includeRederiveHidden: true })),
      // Newest first: the page created last, as its slug (ids are per-engine); the update time is to the second in UTC.
      newest: (await served(backend, 'listGitGapNewestPages', () => engine.listGitGapNewestPages('gap83', 5))).map(r => ({ slug: slugOf.get(r.id), updated_at: ISO_SECOND.test(r.updated_at) })),
      newestOne: (await served(backend, 'listGitGapNewestPages', () => engine.listGitGapNewestPages('gap83', 1))).map(r => slugOf.get(r.id)),
      batch: batch.map(r => ({ ...r, id: typeof r.id, revision: UUID.test(String(r.revision)) })),
      byIds: byIds.map(r => r.slug),
      unreadFacts: await served(backend, 'countGitGapUnreadFacts', () => engine.countGitGapUnreadFacts('gap83', ids)),
      factsOn: await served(backend, 'countGitGapFactsOnPages', () => engine.countGitGapFactsOnPages('gap83', ['notes/one', 'notes/two'])),
      timelineOn: await served(backend, 'countGitGapTimelineOnPages', () => engine.countGitGapTimelineOnPages(ids.map(Number))),
    };
    expect(out.newest.map(r => r.slug)).toEqual(['notes/two', 'notes/one']);
    expect(out.newestOne).toEqual(['notes/two']);
    expect(out).toMatchObject({ live: 2, source: { local_path: '/var/brain/gap83' }, missing: null });
    return out;
  });

  // Astra 6.3 P8-G1-1. The source-wide census statements (fence page missing, link groups) carry no rederive filter, so a
  // live page awaiting re-derivation still counts as a page and its links still count; only the newest/unread/batch reads
  // hide it. The Rust arm counted such a page as missing and dropped its links.
  parityTest('the git-gap source-wide rows keep a live page that awaits re-derivation', { methods: [
    'readGitGapSourceRows', 'countGitGapLivePages', 'putPage', 'getPage', 'addLink', 'insertFacts', 'deletePage',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'gaprd', {}, '/var/brain/gaprd');
    const opts = { sourceId: 'gaprd' };
    for (const slug of ['notes/marked', 'notes/visible', 'notes/gone', 'notes/anchor']) await engine.putPage(slug, note(slug), opts);
    for (const from of ['notes/marked', 'notes/visible', 'notes/gone']) await engine.addLink(from, 'notes/anchor', 'manual ref', 'references', 'manual', undefined, undefined, { fromSourceId: 'gaprd', toSourceId: 'gaprd' });
    for (const slug of ['notes/marked', 'notes/visible', 'notes/gone', 'notes/nowhere']) {
      await engine.insertFacts([{ fact: `fenced on ${slug}`, entity_slug: null, visibility: 'world', source: 'test', embedding: null, row_num: 1, source_markdown_slug: slug }], { source_id: 'gaprd' });
    }
    await engine.deletePage('notes/gone', opts);
    const read = async () => JSON.parse(JSON.stringify(await served(backend, 'readGitGapSourceRows', () => engine.readGitGapSourceRows('gaprd', ['frontmatter'], 'sync-hold'))));
    const before = await read();
    const marked = (await engine.getPage('notes/marked', opts))!;
    // The Rust arm holds the typed markNeedsRederive on its native store (retention-purge-direct.test.ts does the same).
    if (backend === 'rust') await (engine as unknown as RustEngine).openStore('readGitGapSourceRows').brain.markNeedsRederive({ table: 'pages', ids: [String(marked.id)], sourceId: 'gaprd', requestId: null, reason: 'input_purged', hiddenNow: [] });
    else await engine.markNeedsRederive('pages', [String(marked.id)], 'gaprd', null, 'input_purged', []);
    const live = await served(backend, 'countGitGapLivePages', () => engine.countGitGapLivePages('gaprd', { includeRederiveHidden: true }));
    const after = await read();
    const out = { live, before: { fencePageMissing: before.fencePageMissing, links: before.links }, after: { fencePageMissing: after.fencePageMissing, links: after.links } };
    // Two pages (marked, visible) are live and link out; the deleted page and the missing slug are the two missing fence pages.
    expect(live).toEqual({ n: 2, hidden: 1 });
    expect(out.before).toEqual({ fencePageMissing: 2, links: [{ link_source: 'manual', n: 2 }] });
    expect(out.after).toEqual(out.before);
    return out;
  });

  // Astra 6.3 P8-G1-2. `ORDER BY updated_at DESC, id DESC` binds to the OUTPUT columns: the timestamp text cut to the second,
  // then `id::text`. A page updated later in the same second with a lower id does not win, and "9" sorts above "10".
  parityTest('the git-gap newest pages order by the output columns before the limit', { methods: [
    'listGitGapNewestPages', 'readGitGapPageBatch', 'putPage',
  ] }, async (engine: BrainEngine, backend) => {
    const slugs = Array.from({ length: 12 }, (_, i) => `notes/p${String(i + 1).padStart(2, '0')}`);
    for (const slug of slugs) await engine.putPage(slug, note(slug));
    await engine.putPage(slugs[0]!, { ...note(slugs[0]!), compiled_truth: 'changed last' });
    const batch = await served(backend, 'readGitGapPageBatch', () => engine.readGitGapPageBatch('default', { after: '0' }));
    const slugOf = new Map(batch.map(r => [r.id, r.slug]));
    const all = await served(backend, 'listGitGapNewestPages', () => engine.listGitGapNewestPages('default', 50));
    const byText = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
    const expected = [...all].sort((a, b) => byText(a.updated_at, b.updated_at) || byText(a.id, b.id)).map(r => r.id);
    expect(all.map(r => r.id)).toEqual(expected);
    expect(all).toHaveLength(12);
    for (const limit of [1, 3, 7]) {
      const top = await served(backend, 'listGitGapNewestPages', () => engine.listGitGapNewestPages('default', limit));
      expect(top.map(r => r.id)).toEqual(expected.slice(0, limit));
    }
    // The order itself is checked per backend against the output-column oracle above. Which page lands in which second depends
    // on how fast each engine runs the writes, so the cross-backend value is the set of pages, not their time-dependent order.
    return { all: all.map(r => slugOf.get(r.id)).sort() };
  });

  parityTest('the carried 5/6 caller reads', { methods: [
    'countDatedMeetingPages', 'countEntityPages', 'entityFeatureCoverage', 'listAliasTargets', 'listEmailAliasPages', 'listFactsForPage',
    'listOpenTwinRows', 'listPageTypePairs', 'listQualifiedSymbolNames', 'listSymbolLanguages', 'listSupportedChunkIds', 'probeSlugSources',
    'readCanonicalTwin', 'readImageSealProbe', 'readMeetingPage', 'readRetiredChunkVectors', 'readTextMentionPages', 'readPageIdInSource',
    'putPage', 'sealChunks', 'insertFacts', 'getChunks',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'carry83');
    await engine.putPage('notes/alpha', note('Alpha'));
    await engine.putPage('notes/alpha', note('Alpha elsewhere'), { sourceId: 'carry83' });
    await engine.putPage('meetings/2026-01-02-standup', { type: 'meeting' as never, title: 'Standup', compiled_truth: 'notes', timeline: '', frontmatter: { meeting_id: 'm-83' } });
    await engine.putPage('src/run', { type: 'code', page_kind: 'code', title: 'run (typescript)', compiled_truth: 'function run() {}', timeline: '' } as never);
    const code = [
      chunk(0, 'function run() {}', { language: 'typescript', symbol_name: 'run', symbol_type: 'function', symbol_name_qualified: 'run' }),
      chunk(1, 'def other(): pass', { language: 'python', symbol_name: 'other', symbol_type: 'function', symbol_name_qualified: 'other' }),
    ];
    await installChunks(engine, 'src/run', code);
    const chunkIds = (await engine.getChunks('src/run')).map(c => c.id);
    expect(chunkIds).toHaveLength(2);
    // Chunk and page ids come from a per-engine sequence: compare them by their position in the seeded chunk list / by `source:slug`.
    const chunkPositions = (ids: number[]) => ids.map(id => chunkIds.indexOf(id));
    await engine.insertFacts([{ fact: 'alpha fact', entity_slug: null, visibility: 'world', source: 'test', embedding: null, row_num: 1, source_markdown_slug: 'notes/alpha' }], { source_id: 'default' });
    const pageId = await engine.readPageIdInSource('notes/alpha', 'default');
    expect(pageId).toBe((await engine.getPage('notes/alpha', { sourceId: 'default' }))!.id);
    const filter = { types: ['note'], per_source: [] };
    const out = {
      datedMeetings: await served(backend, 'countDatedMeetingPages', () => engine.countDatedMeetingPages()),
      entities: [await served(backend, 'countEntityPages', () => engine.countEntityPages(filter)), await served(backend, 'countEntityPages', () => engine.countEntityPages(filter, { sourceId: 'carry83', excludeQuarantined: true }))],
      coverage: [await served(backend, 'entityFeatureCoverage', () => engine.entityFeatureCoverage(filter, 'links')), await served(backend, 'entityFeatureCoverage', () => engine.entityFeatureCoverage(filter, 'timeline', { samplePercent: 100 }))],
      aliasTargets: [await served(backend, 'listAliasTargets', () => engine.listAliasTargets(null)), await served(backend, 'listAliasTargets', () => engine.listAliasTargets([]))],
      emailAlias: await served(backend, 'listEmailAliasPages', () => engine.listEmailAliasPages('nobody@example.com', 'default')),
      facts: (await served(backend, 'listFactsForPage', () => engine.listFactsForPage('default', 'notes/alpha'))).map(f => f.fact),
      twins: await served(backend, 'listOpenTwinRows', async () => (await engine.listOpenTwinRows([{ source_id: 'default', slug: 'notes/alpha' }], [{ identity: [], satisfied: [] }])).map(r => ({ source_id: r.source_id, slug: r.slug, twin_of: r.twin_of }))),
      // Every (source, type) pair, in source then type order.
      typePairs: (await served(backend, 'listPageTypePairs', () => engine.listPageTypePairs())).map(r => ({ ...r })),
      qualified: [await served(backend, 'listQualifiedSymbolNames', () => engine.listQualifiedSymbolNames('default', 'run', { match: 'exact', limit: 25 })), await served(backend, 'listQualifiedSymbolNames', () => engine.listQualifiedSymbolNames('default', 'ru', { match: 'contains', limit: 5 }))],
      languages: await served(backend, 'listSymbolLanguages', () => engine.listSymbolLanguages('default', 'run')),
      // Which chunks (by position in the seeded list), in id order.
      supported: chunkPositions(await served(backend, 'listSupportedChunkIds', () => engine.listSupportedChunkIds(chunkIds, ['typescript']))),
      supportedPython: chunkPositions(await served(backend, 'listSupportedChunkIds', () => engine.listSupportedChunkIds(chunkIds, ['python']))),
      supportedBoth: chunkPositions(await served(backend, 'listSupportedChunkIds', () => engine.listSupportedChunkIds(chunkIds, ['python', 'typescript']))),
      unsupported: chunkPositions(await served(backend, 'listSupportedChunkIds', () => engine.listSupportedChunkIds(chunkIds, ['go']))),
      slugSources: await served(backend, 'probeSlugSources', async () => (await engine.probeSlugSources(['notes/alpha', 'notes/missing'], 'carry83')).map(r => ({ ...r }))),
      canonical: await served(backend, 'readCanonicalTwin', async () => (await engine.readCanonicalTwin('default', 'notes/alpha')).map(r => ({ ...r }))),
      seal: await served(backend, 'readImageSealProbe', () => engine.readImageSealProbe('default', 'images/none.png')),
      meeting: await served(backend, 'readMeetingPage', async () => { const r = await engine.readMeetingPage('default', 'm-83'); return r === null ? null : { slug: r.slug, source_path: r.source_path }; }),
      pageIds: [await served(backend, 'readPageIdInSource', async () => (await engine.readPageIdInSource('notes/alpha', 'default')) === pageId), await served(backend, 'readPageIdInSource', () => engine.readPageIdInSource('notes/none', 'default'))],
      pageIdOtherSource: await served(backend, 'readPageIdInSource', async () => (await engine.readPageIdInSource('notes/alpha', 'carry83')) === (await engine.getPage('notes/alpha', { sourceId: 'carry83' }))!.id && pageId !== (await engine.readPageIdInSource('notes/alpha', 'carry83'))),
      retired: [await served(backend, 'readRetiredChunkVectors', () => engine.readRetiredChunkVectors(pageId!, [], 'embedding')), await served(backend, 'readRetiredChunkVectors', () => engine.readRetiredChunkVectors(pageId!, [1], 'embedding'))],
      // The read has no set order, so the rows are ordered by (source, slug) here; each row is compared whole. Only `date`
      // (COALESCE(effective_date, updated_at), the write clock) is normalised, to the fact that it is an instant.
      mentions: await served(backend, 'readTextMentionPages', async () => (await engine.readTextMentionPages(['default', 'carry83'], ['notes/alpha']))
        .map(r => ({ ...r, date: r.date !== null && !Number.isNaN(Date.parse(String(r.date))) ? 'instant' : r.date }))
        .sort((a, b) => (a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : 0))),
    };
    expect(out.typePairs).toEqual([{ source_id: 'carry83', type: 'note' }, { source_id: 'default', type: 'code' }, { source_id: 'default', type: 'meeting' }, { source_id: 'default', type: 'note' }]);
    expect(out).toMatchObject({ facts: ['alpha fact'], languages: ['typescript'], supported: [0], supportedPython: [1], supportedBoth: [0, 1], unsupported: [], meeting: { slug: 'meetings/2026-01-02-standup' }, pageIds: [true, null], pageIdOtherSource: true });
    expect(out.mentions).toEqual([
      { slug: 'notes/alpha', source_id: 'carry83', title: 'Alpha elsewhere', type: 'note', frontmatter: {}, date: 'instant' },
      { slug: 'notes/alpha', source_id: 'default', title: 'Alpha', type: 'note', frontmatter: {}, date: 'instant' },
    ]);
    return out;
  });
});

/**
 * DECISION (listOwnedContentRows on a populated brain): the Rust engine does not serve the owned-content read when a live,
 * path-bearing source could carry a row. The SQL joins the persistence worktree, host binding, source binding, receipt and
 * request/effect counts in one statement's snapshot; separate store reads cannot reproduce that snapshot or the SQL NULL
 * versus JSON null of the recovery counts. It refuses with the typed `engine_capability_missing` refusal naming the member
 * (it never answers a wrong list), and this case pins that refusal. PGLite and Postgres answer `[]` on the same fixture
 * (no worktree binding), so the case checks each arm against its own pinned answer, not against the others.
 */
describe('engine parity: 8.3 members are served > populated owned content', () => {
  test('a live path-bearing source makes the Rust engine refuse listOwnedContentRows by name; the SQL engines answer []', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      await createSource(arm.engine, arm.backend, 'owned83', {}, '/var/brain/owned83');
      const outcome = await arm.engine.listOwnedContentRows(null, true).then(
        (rows) => ({ rows }),
        (error: { code?: string; message?: string }) => ({ code: error.code, member: /listOwnedContentRows/.test(error.message ?? '') }),
      );
      seen[arm.backend] = outcome;
    }
    for (const [backend, outcome] of Object.entries(seen)) {
      expect(outcome, backend).toEqual(backend === 'rust' ? { code: 'engine_capability_missing', member: true } : { rows: [] });
    }
  });
});
