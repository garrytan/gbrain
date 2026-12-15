/**
 * BrainEngine parity — the write-journal members (engine-sql/persistence-journal.ts and persistence-claims.ts): the
 * limit read, the hold reads (held pages, held coverage, git sync holds, held fence results), one request's admission, claim and completion (in a transaction and member by member),
 * the publication's effects insert and the receipt's read of them, the claim upkeep (renewal, expiry, the claimable probe, the FIFO head read) and the admission reads (source membership, topology changes,
 * the ledger's source view), and the head-blocker probe (the earlier head a queued request waits behind).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the journal limit rows, the held-page and held-coverage reads, and the request lifecycle (lock the
 *    counters, insert the request, read it by request id and by journal id, stamp the claim, lock it, complete it)
 *    return the same observable result on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm
 *    through test/engine-parity/harness.ts).
 *  - Regression: an engine that answers one of these differently (a limit key outside the prefix, a missing sentinel
 *    row, a counter that is not charged or not released, a claim that does not stamp the state) changes which writes a
 *    brain admits and when they finish; the Rust engine has no SQL, so each statement has to exist as a typed member.
 *  - Why existing coverage misses it: these statements ran through `executeRaw` inside journal.ts, limits.ts and
 *    held-reads.ts, which the parity cases cannot call (D18), so no case compared them across engines.
 *  - Seam: none in the cases. Typed members only (no executeRaw: D18). Generated values (the request's journal id, its
 *    sequence, time stamps, the source incarnation) are compared by shape or left out of the returned value.
 */
import { describe, expect } from 'bun:test';
import { basisEmbedding, createSource, parityArms } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { fenceHoldEntries, fenceReadOf } from '../../src/core/generations/fence.ts';
import { projectFactFenceGeneration } from '../../src/core/generations/adapters/fact-rows.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import type { ClaimHeadSpec, TopologyChange } from '../../src/core/engine-sql/persistence-claims.ts';
import type { QueuedPublicationEffect } from '../../src/core/engine-sql/persistence-journal.ts';
import { assertPageRequestIdentity, completeWrite, releaseUnpublishedClaim } from '../../src/core/persistence/journal.ts';
import { countPendingProjections, countProjectionRebuild, type CoverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import { CONSUMER_LIVE_MS, listHostConsumers, probeLiveFullConsumer, RESIDENT_CONSUMER_KINDS, startConsumerHeartbeat } from '../../src/core/persistence/consumer-heartbeat.ts';

const { parityTest } = parityArms(testBackends());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRINCIPAL = { kind: 'local_cli', id: 'parity-writer' };
const KEYS = ['principal:local_cli:parity-writer', 'brain'];
const REQUEST = 'b0000000-0000-4000-8000-0000000000b1';
const TOKEN = 'c0000000-0000-4000-8000-0000000000c1';

/** The counters as numbers, keyed by counter key. */
const counters = (rows: Array<{ key: string; outstanding_count: number | string; intent_bytes: number | string; lifetime_ids: number | string; terminal_bytes: number | string }>) =>
  Object.fromEntries(rows.map(r => [r.key, { outstanding: Number(r.outstanding_count), intentBytes: Number(r.intent_bytes), lifetimeIds: Number(r.lifetime_ids), terminalBytes: Number(r.terminal_bytes) }]));

/** The request columns every arm stores the same way. */
const view = (row: WriteRequest | null) => row && {
  principal: `${row.principal_kind}:${row.principal_id}`, requestId: row.request_id, operation: row.operation, source: row.source_id,
  slug: row.slug, state: row.state, digest: row.digest, intent: row.intent, authority: row.authority, targetKind: row.target_kind,
  protocol: row.protocol_version, intentBytes: Number(row.intent_bytes), terminalReservation: Number(row.terminal_reservation),
  outcome: row.outcome ?? null, errorCode: row.error_code ?? null, idIsUuid: UUID.test(row.id), completed: row.completed_at != null,
};

const HOST = 'e0000000-0000-4000-8000-0000000000e1';
const OTHER_TOKEN = 'c0000000-0000-4000-8000-0000000000c2';

/** The insert one parity request uses; `requestId` and `state` vary per case. */
const insertRow = (incarnation: string, requestId = REQUEST) => ({
  principalKind: PRINCIPAL.kind, principalId: PRINCIPAL.id, requestId, operation: 'put_page', sourceId: 'default',
  sourceIncarnation: incarnation, pageId: null, slug: 'notes/parity-example', worktreeId: null, topologyGeneration: null,
  digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/parity-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
  terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
  clientRequestId: null, state: 'queued' as const, deferredRefreshId: null,
});

/** Admits one queued request outside a transaction, as each member runs on its own; returns its journal id. */
async function admitDirect(engine: BrainEngine, requestId = REQUEST): Promise<string> {
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(KEYS);
  return (await engine.insertWriteRequest(insertRow(source!.incarnation, requestId))).id;
}

const WRITER = 'd0000000-0000-4000-8000-0000000000d1';
const OTHER_WRITER = 'd0000000-0000-4000-8000-0000000000d2';

/** A source-remove receipt of WRITER under REQUEST. */
const lifecycleRow = (incarnation: string) => ({
  principalId: WRITER, requestId: REQUEST, digest: 'e'.repeat(64), operation: 'remove', sourceId: 'default', sourceIncarnation: incarnation,
  worktreeIds: [], state: 'recovering' as const, recovery: { step: 1 }, recoveryBytes: 12, intentBytes: 34, terminalBytes: 4096,
  outcome: { operation: 'remove', source_id: 'default' },
});

/** The receipt columns every arm stores the same way. */
const topologyView = (row: TopologyChange | null, incarnation: string) => row && {
  idIsUuid: UUID.test(row.id), principal: row.principal_id, request: row.request_id, digest: row.digest, operation: row.operation,
  source: row.source_id, incarnation: row.source_incarnation === incarnation, worktrees: row.worktree_ids, state: row.state,
  recovery: row.recovery, recoveryBytes: Number(row.recovery_bytes), intentBytes: Number(row.intent_bytes),
  terminalBytes: Number(row.terminal_bytes), outcome: row.outcome,
};

async function lifecycle(engine: BrainEngine) {
  const source = await engine.readLedgerSource('default');
  expect(source?.incarnation).toMatch(UUID);
  return engine.transaction(async (tx) => {
    const locked = counters(await tx.lockPersistenceCounters(KEYS));
    const inserted = await tx.insertWriteRequest({
      principalKind: PRINCIPAL.kind, principalId: PRINCIPAL.id, requestId: REQUEST, operation: 'put_page', sourceId: 'default',
      sourceIncarnation: source!.incarnation, pageId: null, slug: 'notes/parity-example', worktreeId: null, topologyGeneration: null,
      digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/parity-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
      terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
      clientRequestId: null, state: 'queued', deferredRefreshId: null,
    });
    const charged = counters(await tx.lockPersistenceCounters(KEYS));
    const byRequest = await tx.readWriteRequest(PRINCIPAL.kind, PRINCIPAL.id, REQUEST);
    const byId = await tx.readWriteRequestById(inserted.id);
    const unknown = await tx.readWriteRequest(PRINCIPAL.kind, PRINCIPAL.id, 'b0000000-0000-4000-8000-0000000000b2');
    const claimed = await tx.stampWriteClaim(inserted.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const claim = claimed && { ...view(claimed), passedSync: claimed.passed_sync, seenSequence: claimed.seen_sequence, token: claimed.execution_token };
    const lockedRow = view(await tx.lockWriteRequest(inserted.id));
    const done = await tx.completeWriteRow({
      id: inserted.id, state: 'committed', outcome: { status: 'parity' }, errorCode: null, errorMessage: null, consumerVersion: 'parity',
      consumerHostId: null, errorDetail: null, resultBytes: 1200, counterKeys: KEYS, intentBytes: 100, retainedBytes: 1500,
      terminalReservation: 4096, probePurges: true,
    });
    const completed = done && { ...view(done), purgeFacts: done.purge_has_facts, purgePages: done.purge_has_pages };
    const released = counters(await tx.lockPersistenceCounters(KEYS));
    return { locked, inserted: view(inserted), charged, byRequest: view(byRequest), sameRow: byId?.id === inserted.id, unknown, claim, lockedRow, completed, released };
  });
}

describe('engine parity: write journal', () => {
  parityTest('readJournalLimitRows returns the persistence.limits.* and page-body config rows, then the segmented-page row', { methods: ['setConfig', 'readJournalLimitRows'] }, async (engine) => {
    await engine.setConfig('persistence.limits.principal_lifetime_ids', '10');
    await engine.setConfig('persistence.limits.brain_outstanding', '50');
    await engine.setConfig('pages.max_bytes', '2000000');
    await engine.setConfig('persistence.limitsx', 'not a limit');
    await engine.setConfig('parity.journal.other', 'not a limit');
    const rows = await engine.readJournalLimitRows();
    const keyed = rows.filter(r => r.key !== null).sort((a, b) => a.key!.localeCompare(b.key!));
    const sentinel = rows.filter(r => r.key === null);
    expect(keyed).toEqual([
      { key: 'pages.max_bytes', value: '2000000' },
      { key: 'persistence.limits.brain_outstanding', value: '50' },
      { key: 'persistence.limits.principal_lifetime_ids', value: '10' },
    ]);
    expect(sentinel).toEqual([{ key: null, value: null }]);
    expect(rows.at(-1)).toEqual({ key: null, value: null });
    return { keyed, sentinel };
  });

  parityTest('readGitHoldRecords finds no git sync holds on a brain with no held files, for every source, one source or one run', { methods: ['readGitHoldRecords'] }, async (engine) => {
    const everySource = await engine.readGitHoldRecords();
    const oneSource = await engine.readGitHoldRecords({ sourceIds: ['default'] });
    const oneRun = await engine.readGitHoldRecords({ sourceIds: ['default', 'other'], runId: 'run-1' });
    const answers = { everySource, oneSource, oneRun };
    expect(answers).toEqual({ everySource: [], oneSource: [], oneRun: [] });
    return answers;
  });

  parityTest('readGitHoldRetryRequest finds no pending retry-held request on a brain that never asked for one', { methods: ['readGitHoldRetryRequest'] }, async (engine) => {
    const request = await engine.readGitHoldRetryRequest('default:1');
    expect(request).toBeNull();
    return { request };
  });

  parityTest('readGitHoldReportInputs finds no hold summary and reads the source mirror flag as text', { methods: ['readGitHoldReportInputs'] }, async (engine, backend) => {
    const before = await engine.readGitHoldReportInputs('default', 'default:1');
    expect(before).toEqual({ summary: null, mirror: null });
    const absent = await engine.readGitHoldReportInputs('no-such-source', 'no-such-source:1');
    expect(absent).toEqual({ summary: null, mirror: null });
    await createSource(engine, backend, 'mirror-flag', { mirror_read_only: true });
    const mirrored = await engine.readGitHoldReportInputs('mirror-flag', 'mirror-flag:1');
    expect(mirrored).toEqual({ summary: null, mirror: 'true' });
    return { before, absent, mirrored };
  });

  parityTest('readWriteWatermarkRow reads the sync point and the outstanding requests of the source incarnation', {
    methods: ['readWriteWatermarkRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (engine) => {
    const read = async (id: string) => {
      const row = await engine.readWriteWatermarkRow(id);
      return { ...row, pending_min: row.pending_min == null ? null : Number(row.pending_min), pending_count: Number(row.pending_count),
        pending_since: row.pending_since != null, newest_sequence: row.newest_sequence == null ? null : Number(row.newest_sequence) };
    };
    const empty = { last_commit: null, last_sync_at: null, pending_min: null, pending_count: 0, pending_since: false, newest_sequence: null };
    const before = await read('default');
    const absent = await read('no-such-source');
    expect(before).toEqual(empty);
    expect(absent).toEqual(empty);
    await admitDirect(engine);
    const queued = await read('default');
    const absentAfter = await read('no-such-source');
    expect(queued).toMatchObject({ pending_count: 1, pending_since: true, newest_sequence: null });
    expect(queued.pending_min).not.toBeNull();
    expect(absentAfter).toEqual({ ...empty, newest_sequence: queued.pending_min });
    return { before, absent, queued, absentAfter };
  });

  parityTest('readSourceCheckoutRoot reads the source incarnation and its own path when this host binds no checkout', {
    methods: ['readSourceCheckoutRoot', 'readSourceMembership'],
  }, async (engine, backend) => {
    const membership = await engine.readSourceMembership('default');
    const own = await engine.readSourceCheckoutRoot('default', null);
    expect(own).toEqual({ incarnation: membership!.incarnation, root: null });
    await createSource(engine, backend, 'rooted', {}, '/var/tmp/parity-rooted');
    const rooted = await engine.readSourceCheckoutRoot('rooted', '00000000-0000-4000-8000-000000000001');
    expect(rooted?.root).toBe('/var/tmp/parity-rooted');
    const absent = await engine.readSourceCheckoutRoot('no-such-source', null);
    expect(absent).toBeNull();
    return { own: own && { root: own.root }, rooted: rooted && { root: rooted.root }, absent };
  });

  parityTest('readUnembeddedPageSummary counts the live pages of one source with a chunk that has no vector, skipping embed_skip', {
    methods: ['readUnembeddedPageSummary', 'putPage', 'sealChunks'],
  }, async (engine, backend) => {
    const read = async (id: string) => {
      const row = await engine.readUnembeddedPageSummary(id, 'embedding');
      return { pages: Number(row.pages), oldest: row.oldest instanceof Date, held: Number(row.held) };
    };
    const before = await read('default');
    expect(before).toEqual({ pages: 0, oldest: false, held: 0 });
    const note = (slug: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) =>
      engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
    await createSource(engine, backend, 'elsewhere');
    await note('notes/waiting');
    await engine.sealChunks('notes/waiting', [{ chunk_index: 0, chunk_text: 'waiting', chunk_source: 'compiled_truth' }]);
    await note('notes/skipped', { embed_skip: { reason: 'manual' } });
    await engine.sealChunks('notes/skipped', [{ chunk_index: 0, chunk_text: 'skipped', chunk_source: 'compiled_truth' }]);
    await note('notes/other', {}, 'elsewhere');
    await engine.sealChunks('notes/other', [{ chunk_index: 0, chunk_text: 'other', chunk_source: 'compiled_truth' }], { sourceId: 'elsewhere' });
    const after = await read('default');
    expect(after).toEqual({ pages: 1, oldest: true, held: 0 });
    const absent = await read('no-such-source');
    expect(absent).toEqual({ pages: 0, oldest: false, held: 0 });
    return { before, after, absent };
  });

  parityTest('the held fence read is empty on a brain with no held fence result', { methods: ['listFenceHoldRows'] }, async (engine) => {
    const kinds = ['fact_fence', 'take_fence'];
    const everyOwner = await engine.listFenceHoldRows(['default'], kinds);
    const oneOwner = await engine.listFenceHoldRows(['default', 'other'], kinds, 'page:people/alice-example');
    const noSources = await engine.listFenceHoldRows([], kinds);
    const answers = { everyOwner, oneOwner, noSources };
    expect(answers).toEqual({ everyOwner: [], oneOwner: [], noSources: [] });
    return answers;
  });

  parityTest('readSourcePurgeEpoch reads a fresh source as 0 and an unknown source as null; readReasonPurgeTombstones finds none', {
    methods: ['readSourcePurgeEpoch', 'readReasonPurgeTombstones'],
  }, async (engine) => {
    const seen = {
      epoch: String(await engine.readSourcePurgeEpoch('default')),
      absent: await engine.readSourcePurgeEpoch('no-such-source'),
      tombstones: await engine.readReasonPurgeTombstones('default'),
      absentTombstones: await engine.readReasonPurgeTombstones('no-such-source'),
    };
    expect(seen).toEqual({ epoch: '0', absent: null, tombstones: [], absentTombstones: [] });
    return seen;
  });

  // Leak case: one source's tombstones never answer for another, and a bumped epoch is read as stored. The epoch moves
  // through the purge's typed bump (three purges) and the tombstones through the typed write a purge makes.
  parityTest('readReasonPurgeTombstones reads only the named source; readSourcePurgeEpoch reads a bumped epoch', {
    methods: ['bumpSourcePurgeEpoch', 'insertReasonPurgeTombstones', 'readSourcePurgeEpoch', 'readReasonPurgeTombstones'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'purged');
    for (let i = 0; i < 3; i++) await engine.bumpSourcePurgeEpoch('purged');
    await engine.insertReasonPurgeTombstones('purged', ['c1', 'c2'], ['notes/a.md', 'notes/b.md']);
    await engine.insertReasonPurgeTombstones('default', ['c3'], ['notes/c.md']);
    const order = (rows: Array<{ commit_sha: string; path: string }>) => rows.map(r => ({ commit_sha: r.commit_sha, path: r.path })).sort((a, b) => a.commit_sha.localeCompare(b.commit_sha));
    const seen = {
      epoch: String(await engine.readSourcePurgeEpoch('purged')),
      defaultEpoch: String(await engine.readSourcePurgeEpoch('default')),
      purged: order(await engine.readReasonPurgeTombstones('purged')),
      other: order(await engine.readReasonPurgeTombstones('default')),
    };
    expect(seen).toEqual({ epoch: '3', defaultEpoch: '0', purged: [{ commit_sha: 'c1', path: 'notes/a.md' }, { commit_sha: 'c2', path: 'notes/b.md' }], other: [{ commit_sha: 'c3', path: 'notes/c.md' }] });
    return seen;
  });

  parityTest('a readable fence clears its page\'s hold under the generation key lock', {
    methods: ['transaction', 'lockGenerationKey', 'clearFenceHoldRows', 'listFenceHoldRows'],
  }, async (engine) => {
    const key = { sourceId: 'default', kind: 'fact_fence', ownerKey: 'page:people/alice-example' };
    const held = await engine.transaction(async tx => {
      await tx.lockGenerationKey('fact_fence:default:page:people/alice-example');
      await tx.clearFenceHoldRows(key);
      return tx.listFenceHoldRows(['default'], ['fact_fence', 'take_fence'], key.ownerKey);
    });
    expect(held).toEqual([]);
    return held;
  });

  parityTest('one request is admitted, read, claimed, locked and completed, and its counters are charged then released', {
    methods: ['readLedgerSource', 'transaction', 'lockPersistenceCounters', 'insertWriteRequest', 'readWriteRequest', 'readWriteRequestById', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow'],
  }, async (engine) => {
    const result = await lifecycle(engine);
    expect(result.locked).toEqual({ brain: { outstanding: 0, intentBytes: 0, lifetimeIds: 0, terminalBytes: 0 }, [KEYS[0]!]: { outstanding: 0, intentBytes: 0, lifetimeIds: 0, terminalBytes: 0 } });
    expect(result.charged.brain).toEqual({ outstanding: 1, intentBytes: 100, lifetimeIds: 1, terminalBytes: 4096 });
    expect(result.inserted?.state).toBe('queued');
    expect(result.byRequest).toEqual(result.inserted);
    expect(result.sameRow).toBe(true);
    expect(result.unknown).toBeNull();
    expect(result.claim).toMatchObject({ state: 'running', passedSync: false, seenSequence: null, token: TOKEN });
    expect(result.lockedRow?.state).toBe('running');
    expect(result.completed).toMatchObject({ state: 'committed', outcome: { status: 'parity' }, completed: true, purgeFacts: false, purgePages: false });
    expect(result.released.brain).toMatchObject({ outstanding: 0, intentBytes: 0, lifetimeIds: 1 });
    return result;
  });

  parityTest('readSourcePurgeEpoch reads a fresh source as 0 and an unknown source as null; readReasonPurgeTombstones finds none', {
    methods: ['readSourcePurgeEpoch', 'readReasonPurgeTombstones'],
  }, async (engine) => {
    const seen = {
      epoch: String(await engine.readSourcePurgeEpoch('default')),
      absent: await engine.readSourcePurgeEpoch('no-such-source'),
      tombstones: await engine.readReasonPurgeTombstones('default'),
      absentTombstones: await engine.readReasonPurgeTombstones('no-such-source'),
    };
    expect(seen).toEqual({ epoch: '0', absent: null, tombstones: [], absentTombstones: [] });
    return seen;
  });

  // Leak case: one source's tombstones never answer for another, and a bumped epoch is read as stored. The Rust store
  // purges nothing (0 and none above), so the tombstone write stops on the raw_sql refusal.
  parityTest('each journal member works on its own, outside a transaction', {
    methods: ['readLedgerSource', 'lockPersistenceCounters', 'insertWriteRequest', 'readWriteRequest', 'readWriteRequestById', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow'],
  }, async (engine) => {
    const source = await engine.readLedgerSource('default');
    const locked = counters(await engine.lockPersistenceCounters(KEYS));
    const inserted = await engine.insertWriteRequest(insertRow(source!.incarnation));
    const charged = counters(await engine.lockPersistenceCounters(KEYS));
    const byRequest = view(await engine.readWriteRequest(PRINCIPAL.kind, PRINCIPAL.id, REQUEST));
    const byId = view(await engine.readWriteRequestById(inserted.id));
    const claimed = await engine.stampWriteClaim(inserted.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const lockedRow = view(await engine.lockWriteRequest(inserted.id));
    const missing = await engine.lockWriteRequest('a0000000-0000-4000-8000-0000000000a9');
    const done = await engine.completeWriteRow({
      id: inserted.id, state: 'failed', outcome: null, errorCode: 'parity_error', errorMessage: 'parity', consumerVersion: 'parity',
      consumerHostId: null, errorDetail: { reason: 'parity' }, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
      terminalReservation: 4096, probePurges: false,
    });
    const released = counters(await engine.lockPersistenceCounters(KEYS));
    const result = { locked, inserted: view(inserted), charged, byRequest, byId, claim: claimed && { ...view(claimed), passedSync: claimed.passed_sync, token: claimed.execution_token },
      lockedRow, missing, done: done && { ...view(done), detail: done.error_detail }, released };
    expect(result.byRequest).toEqual(result.inserted);
    expect(result.byId).toEqual(result.inserted);
    expect(result.claim).toMatchObject({ state: 'running', passedSync: false, token: TOKEN });
    expect(result.lockedRow?.state).toBe('running');
    expect(result.missing).toBeNull();
    expect(result.done).toMatchObject({ state: 'failed', errorCode: 'parity_error', completed: true, detail: { reason: 'parity' } });
    expect(result.released.brain).toMatchObject({ outstanding: 0, intentBytes: 0, lifetimeIds: 1 });
    return result;
  });

  parityTest('readWriteRequestProgress returns the progress columns of a queued, running and finished request, and null for an unknown id', {
    methods: ['readWriteRequestProgress', 'stampWriteClaim', 'completeWriteRow'],
  }, async (engine) => {
    const id = await admitDirect(engine);
    const progress = async () => {
      const row = await engine.readWriteRequestProgress(id);
      return row && { keys: Object.keys(row).sort(), state: row.state, errorCode: row.error_code ?? null, errorMessage: row.error_message ?? null,
        outcome: row.outcome ?? null, blocked: row.blocked_reason ?? null, deferredRefresh: row.deferred_refresh_id ?? null,
        deferredImport: row.deferred_import_from ?? null, completed: row.completed_at != null, updated: row.updated_at != null };
    };
    const queued = await progress();
    await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const running = await progress();
    await engine.completeWriteRow({
      id, state: 'failed', outcome: null, errorCode: 'parity_error', errorMessage: 'parity', consumerVersion: 'parity',
      consumerHostId: null, errorDetail: { reason: 'parity' }, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
      terminalReservation: 4096, probePurges: false,
    });
    const finished = await progress();
    const missing = await engine.readWriteRequestProgress('a0000000-0000-4000-8000-0000000000a9');
    expect(queued).toMatchObject({ state: 'queued', completed: false, errorCode: null });
    expect(queued?.keys).toEqual(['blocked_reason', 'completed_at', 'deferred_import_from', 'deferred_refresh_id', 'error_code', 'error_message', 'outcome', 'state', 'updated_at']);
    expect(running).toMatchObject({ state: 'running', completed: false });
    expect(finished).toMatchObject({ state: 'failed', errorCode: 'parity_error', errorMessage: 'parity', completed: true });
    expect(missing).toBeNull();
    return { queued, running, finished, missing };
  });

  // PGLite admits one process, so its callers answer without an engine call; the Postgres and Rust arms reach every
  // consumer row member. The row read after the stop goes to the engine on every arm.
  // Rust serves the host consumer list (a constant [], its store keeps no consumer rows); the case then stops at
  // probeLiveFullConsumer's elected-owner read, which stays raw SQL (consumer-heartbeat.ts probeLiveConsumerRows).
  parityTest('a consumer heartbeat renews and stops without a failure, and leaves the host with no live owner',
    { methods: ['listHostConsumerRows'], requires: 'raw_sql' }, async (engine) => {
    const host = 'e0000000-0000-4000-8000-0000000000e8';
    const listed = await listHostConsumers(engine, host);
    const owner = await probeLiveFullConsumer(engine, host);
    const heartbeat = startConsumerHeartbeat(engine, host, { kind: 'serve', mode: 'full', everyMs: 3_600_000,
      report: () => ({ restart_required: false, root_barrier_age_ms: null }), paths: { host_json_path: '/parity/host.json', persistence_home: '/parity', minted_under: null } });
    await heartbeat.renew();
    const failures = heartbeat.failures;
    await heartbeat.stop();
    const afterStop = await listHostConsumers(engine, host);
    const rowsAfterStop = await engine.listHostConsumerRows(host);
    expect(listed).toEqual([]);
    expect(owner).toBeNull();
    expect(failures).toBe(0);
    expect(afterStop).toEqual([]);
    expect(rowsAfterStop).toEqual([]);
    return { listed, owner, failures, afterStop, rowsAfterStop };
  });

  parityTest('countOutstandingBySource counts one principal\'s unfinished requests per source, most first and a tie in byte order', {
    methods: ['countOutstandingBySource', 'insertWriteRequest', 'stampWriteClaim', 'completeWriteRow'],
  }, async (engine, backend) => {
    // `a-c` sorts before `ab` in byte order and after it in a linguistic collation, which skips the hyphen.
    for (const id of ['ab', 'a-c']) await createSource(engine, backend, id);
    const admit = async (sourceId: string, requestId: string, principalId = PRINCIPAL.id) => {
      const source = await engine.readSourceMembership(sourceId);
      const keys = [`principal:local_cli:${principalId}`, 'brain'];
      await engine.lockPersistenceCounters(keys);
      return (await engine.insertWriteRequest({ ...insertRow(source!.incarnation, requestId), sourceId, principalId, counterKeys: keys })).id;
    };
    const empty = await engine.countOutstandingBySource(PRINCIPAL.kind, PRINCIPAL.id);
    await admit('ab', 'b0000000-0000-4000-8000-0000000000c1');
    await admit('default', 'b0000000-0000-4000-8000-0000000000c2');
    await admit('a-c', 'b0000000-0000-4000-8000-0000000000c3');
    await admit('default', 'b0000000-0000-4000-8000-0000000000c4');
    await admit('ab', 'b0000000-0000-4000-8000-0000000000c5', 'other-writer');
    const finished = await admit('a-c', 'b0000000-0000-4000-8000-0000000000c6');
    await engine.stampWriteClaim(finished, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await engine.completeWriteRow({
      id: finished, state: 'failed', outcome: null, errorCode: 'parity_error', errorMessage: 'parity', consumerVersion: 'parity',
      consumerHostId: null, errorDetail: { reason: 'parity' }, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
      terminalReservation: 4096, probePurges: false,
    });
    const result = {
      empty,
      writer: await engine.countOutstandingBySource(PRINCIPAL.kind, PRINCIPAL.id),
      other: await engine.countOutstandingBySource(PRINCIPAL.kind, 'other-writer'),
      otherKind: await engine.countOutstandingBySource('mcp', PRINCIPAL.id),
    };
    expect(result.empty).toEqual([]);
    expect(result.writer).toEqual([{ source_id: 'default', n: 2 }, { source_id: 'a-c', n: 1 }, { source_id: 'ab', n: 1 }]);
    expect(result.other).toEqual([{ source_id: 'ab', n: 1 }]);
    expect(result.otherKind).toEqual([]);
    return result;
  });

  parityTest('the managed-worktree admission reads answer no worktree, no refresh and no held write on a brain with none', {
    methods: ['readWorktreeAdmission', 'completeSyncedRefresh', 'hasDeferralRoom', 'readRefreshTiming', 'countHeldBehindImport'],
  }, async (engine) => {
    const worktreeId = 'f0000000-0000-4000-8000-0000000000a1';
    const refreshId = 'f0000000-0000-4000-8000-0000000000a2';
    const source = await engine.readSourceMembership('default');
    const key = { worktreeId, sourceId: 'default', sourceIncarnation: source!.incarnation, topologyGeneration: 0 };
    const result = {
      admission: await engine.readWorktreeAdmission(key),
      barrier: await engine.readWorktreeAdmission(key, { lockRefresh: true }),
      completed: await engine.completeSyncedRefresh(refreshId),
      room: await engine.hasDeferralRoom(worktreeId, 'import_deferral', 30_000),
      timing: await engine.readRefreshTiming(refreshId),
      held: await engine.countHeldBehindImport('default', null),
      heldByWriter: await engine.countHeldBehindImport('default', PRINCIPAL),
    };
    expect(result).toEqual({
      admission: { worktree: null, refresh: null, bound: false }, barrier: { worktree: null, refresh: null, bound: false },
      completed: false, room: true, timing: null, held: { count: 0, bytes: 0 }, heldByWriter: { count: 0, bytes: 0 },
    });
    return result;
  });

  parityTest('readCounterRows reads the existing counter rows in key byte order without creating or locking any', {
    methods: ['readCounterRows', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (engine) => {
    const empty = await engine.readCounterRows(KEYS);
    await admitDirect(engine);
    // `principal:a-c` sorts before `principal:ab` in byte order and after it in a linguistic collation.
    await engine.lockPersistenceCounters(['principal:ab', 'principal:a-c']);
    const rows = await engine.readCounterRows([...KEYS, 'brain', 'principal:ab', 'principal:a-c', 'principal:local_cli:missing']);
    const missing = await engine.readCounterRows(['principal:local_cli:missing']);
    expect(empty).toEqual([]);
    expect(rows.map(r => r.key)).toEqual(['brain', 'principal:a-c', 'principal:ab', 'principal:local_cli:parity-writer']);
    expect(missing).toEqual([]);
    return { empty, keys: rows.map(r => r.key), counters: counters(rows), missing };
  });

  parityTest('readAdmissionRate samples the latest admissions of one principal or the brain, with the brain\'s first request id', {
    methods: ['readAdmissionRate', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'completeWriteRow'],
  }, async (engine) => {
    const empty = await engine.readAdmissionRate(null);
    const source = await engine.readSourceMembership('default');
    const admit = async (requestId: string, principalId = PRINCIPAL.id, clientRequestId: string | null = null) => {
      const keys = [`principal:local_cli:${principalId}`, 'brain'];
      await engine.lockPersistenceCounters(keys);
      return (await engine.insertWriteRequest({ ...insertRow(source!.incarnation, requestId), principalId, counterKeys: keys, clientRequestId })).id;
    };
    const first = await admit('b0000000-0000-4000-8000-0000000000d1');
    await admit('b0000000-0000-4000-8000-0000000000d2', PRINCIPAL.id, 'client-d2');
    const failed = await admit('b0000000-0000-4000-8000-0000000000d3', 'other-writer');
    await engine.stampWriteClaim(failed, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await engine.completeWriteRow({
      id: failed, state: 'failed', outcome: null, errorCode: 'parity_error', errorMessage: 'parity', consumerVersion: 'parity',
      consumerHostId: null, errorDetail: { reason: 'parity', step: 2 }, resultBytes: 0, counterKeys: ['principal:local_cli:other-writer', 'brain'],
      intentBytes: 100, retainedBytes: 800, terminalReservation: 4096, probePurges: false,
    });
    const shape = (rate: Awaited<ReturnType<BrainEngine['readAdmissionRate']>>) => ({
      first: rate.first_request_id === first, admissions: rate.admissions, gross: rate.gross, net: rate.net,
      recent: rate.age_seconds !== null && rate.age_seconds >= 0 && rate.age_seconds < 3600,
    });
    const result = {
      empty,
      brain: shape(await engine.readAdmissionRate(null)),
      writer: shape(await engine.readAdmissionRate(PRINCIPAL)),
      other: shape(await engine.readAdmissionRate({ kind: PRINCIPAL.kind, id: 'other-writer' })),
      nobody: await engine.readAdmissionRate({ kind: 'mcp', id: PRINCIPAL.id }),
    };
    expect(result.empty).toEqual({ first_request_id: null, admissions: 0, age_seconds: null, gross: null, net: null });
    expect(result.brain).toMatchObject({ first: true, admissions: 3, recent: true });
    expect(result.writer).toMatchObject({ first: true, admissions: 2, gross: 4096, recent: true });
    expect(result.nobody).toMatchObject({ first_request_id: first, admissions: 0, age_seconds: null, gross: null, net: null });
    return { ...result, nobody: { ...result.nobody, first_request_id: result.nobody.first_request_id === first } };
  });

  parityTest('readSourceMembership returns the incarnation and archive flag, locked or not, and null for an unknown source', { methods: ['readSourceMembership'] }, async (engine) => {
    const plain = await engine.readSourceMembership('default');
    const locked = await engine.readSourceMembership('default', { lock: true });
    const unknown = await engine.readSourceMembership('parity-no-such-source');
    expect(plain?.incarnation).toMatch(UUID);
    expect(locked).toEqual(plain);
    expect(unknown).toBeNull();
    return { archived: plain?.archived, sameAsLocked: locked?.incarnation === plain?.incarnation, unknown };
  });

  parityTest('readLedgerSource reports no purges or coverage on a fresh brain, and the batch view adds the managed rows and plan mode', { methods: ['readLedgerSource'] }, async (engine) => {
    const plain = await engine.readLedgerSource('default');
    const batch = await engine.readLedgerSource('default', { batch: true });
    const unknown = await engine.readLedgerSource('parity-no-such-source');
    expect(batch?.incarnation).toBe(plain?.incarnation);
    expect(unknown).toBeNull();
    const strip = (s: typeof plain) => s && { ...s, incarnation: UUID.test(s.incarnation) };
    return { plain: strip(plain), batch: strip(batch), unknown };
  });

  parityTest('findTopologyChanges finds nothing for requests that changed no topology', { methods: ['findTopologyChanges'] }, async (engine) => {
    const one = await engine.findTopologyChanges(WRITER, [REQUEST]);
    const many = await engine.findTopologyChanges(WRITER, [REQUEST, OTHER_TOKEN]);
    expect({ one, many }).toEqual({ one: [], many: [] });
    return { one, many };
  });

  parityTest('a lifecycle receipt is stored, read back by (writer, request id), and a second one with the same id is refused', {
    methods: ['readLedgerSource', 'insertTopologyChange', 'readTopologyChange'],
  }, async (engine) => {
    const before = await engine.readTopologyChange(WRITER, REQUEST);
    const source = await engine.readLedgerSource('default');
    const inserted = await engine.insertTopologyChange(lifecycleRow(source!.incarnation));
    const read = await engine.readTopologyChange(WRITER, REQUEST);
    const otherWriter = await engine.readTopologyChange(OTHER_WRITER, REQUEST);
    const otherRequest = await engine.readTopologyChange(WRITER, OTHER_TOKEN);
    const duplicate = await engine.insertTopologyChange(lifecycleRow(source!.incarnation)).then(() => 'stored', (error: { code?: unknown; constraint?: unknown; constraint_name?: unknown }) =>
      ({ code: error.code, constraint: error.constraint_name ?? error.constraint }));
    const answers = { before, inserted: topologyView(inserted, source!.incarnation), read: topologyView(read, source!.incarnation),
      sameRow: read?.id === inserted.id, otherWriter, otherRequest, duplicate };
    expect(answers).toMatchObject({ before: null, sameRow: true, otherWriter: null, otherRequest: null, duplicate: { code: '23505', constraint: 'persistence_topology_changes_principal_id_request_id_key' } });
    expect(answers.read).toEqual(answers.inserted);
    expect(answers.inserted).toMatchObject({ idIsUuid: true, incarnation: true, state: 'recovering', recoveryBytes: 12, intentBytes: 34, terminalBytes: 4096 });
    return answers;
  });

  parityTest('readTopologyChangeDigest reads the digest a request id recorded for a source, whichever writer recorded it', {
    methods: ['readLedgerSource', 'insertTopologyChange', 'readTopologyChangeDigest'],
  }, async (engine) => {
    const before = await engine.readTopologyChangeDigest(REQUEST, 'default');
    const source = await engine.readLedgerSource('default');
    await engine.insertTopologyChange(lifecycleRow(source!.incarnation));
    const answers = {
      before,
      stored: await engine.readTopologyChangeDigest(REQUEST, 'default'),
      upperCase: await engine.readTopologyChangeDigest(REQUEST.toUpperCase(), 'default'),
      otherSource: await engine.readTopologyChangeDigest(REQUEST, 'parity-no-such-source'),
      otherRequest: await engine.readTopologyChangeDigest(OTHER_TOKEN, 'default'),
    };
    expect(answers).toEqual({ before: null, stored: 'e'.repeat(64), upperCase: 'e'.repeat(64), otherSource: null, otherRequest: null });
    return answers;
  });

  parityTest('findTopologyChanges finds the request id a lifecycle receipt of the same writer used', {
    methods: ['readLedgerSource', 'insertTopologyChange', 'findTopologyChanges'],
  }, async (engine) => {
    const source = await engine.readLedgerSource('default');
    await engine.insertTopologyChange(lifecycleRow(source!.incarnation));
    const answers = {
      used: await engine.findTopologyChanges(WRITER, [OTHER_TOKEN, REQUEST]),
      otherWriter: await engine.findTopologyChanges(OTHER_WRITER, [REQUEST]),
      unused: await engine.findTopologyChanges(WRITER, [OTHER_TOKEN]),
    };
    expect(answers).toEqual({ used: [{ request_id: REQUEST }], otherWriter: [], unused: [] });
    return answers;
  });

  parityTest('hasClaimableWrite is false on an empty journal and true once a queued request waits', { methods: ['hasClaimableWrite', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim'] }, async (engine) => {
    const empty = await engine.hasClaimableWrite(HOST, []);
    const id = await admitDirect(engine);
    const queued = { config: await engine.hasClaimableWrite(HOST, []), on: await engine.hasClaimableWrite(HOST, [], { priority: true }),
      off: await engine.hasClaimableWrite(HOST, [], { priority: false }), excluded: await engine.hasClaimableWrite(HOST, ['/parity/elsewhere']) };
    await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const claimed = await engine.hasClaimableWrite(HOST, []);
    const answers = { empty, queued, claimed };
    expect(answers).toEqual({ empty: false, queued: { config: true, on: true, off: true, excluded: true }, claimed: false });
    return answers;
  });

  parityTest('readHeadBlockerRows names the earlier head a queued request waits behind, queued then running, readRecoveringHeadRow finds no recovering head, and a malformed uuid refuses', {
    methods: ['readHeadBlockerRows', 'readRecoveringHeadRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim'],
  }, async (engine) => {
    const b1 = 'b0000000-0000-4000-8000-0000000000b1';
    const b2 = 'b0000000-0000-4000-8000-0000000000b2';
    const unknown = 'a0000000-0000-4000-8000-0000000000a9';
    const probe = async (ids: string[], priority?: boolean) => (await engine.readHeadBlockerRows(ids, HOST, priority === undefined ? {} : { priority }))
      .map(row => ({
        request: row.request_id, worktree: row.worktree_id, owner: row.owner_host_id, worktreeState: row.worktree_state, backoff: row.backoff_until,
        claimable: row.claimable, fence: row.fence, effectRecovery: row.effect_recovery, mirrors: row.mirrors, requestRecovery: row.request_recovery,
        earlier: row.earlier?.map(e => ({ request: e.request_id, state: e.state, token: e.execution_token, lapsed: e.claim_lapsed,
          publication: e.publication_started, recovery: e.recovery, principal: `${e.principal_kind}:${e.principal_id}` })) ?? null,
        ahead: row.ahead,
      }))
      .sort((a, b) => a.request.localeCompare(b.request));
    const empty = await probe([unknown]);
    const first = await admitDirect(engine, b1);
    const second = await admitDirect(engine, b2);
    const queued = { config: await probe([first, second, unknown]), on: await probe([second], true), off: await probe([second], false) };
    await engine.stampWriteClaim(first, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const behindRunning = await probe([first, second]);
    const recovering = { queued: await engine.readRecoveringHeadRow(second), unknown: await engine.readRecoveringHeadRow(unknown) };
    const refusal = (run: () => Promise<unknown>) => run().then(() => 'answered', (e: Error) => /invalid input syntax for type uuid/.test(e.message) ? 'uuid refusal' : e.message);
    const malformed = { host: await refusal(() => engine.readHeadBlockerRows([second], 'not-a-uuid')), id: await refusal(() => engine.readHeadBlockerRows(['not-a-uuid'], HOST)),
      recovering: await refusal(() => engine.readRecoveringHeadRow('not-a-uuid')) };
    const answers = { empty, queued, behindRunning, recovering, malformed };
    const ref = (request: string, state: string, token: string | null) => ({ request, state, token, lapsed: false, publication: false, recovery: false,
      principal: `${PRINCIPAL.kind}:${PRINCIPAL.id}` });
    const row = (request: string, claimable: boolean, earlier: ReturnType<typeof ref>[] | null) => ({ request, worktree: null, owner: null, worktreeState: null, backoff: null,
      claimable, fence: null, effectRecovery: null, mirrors: null, requestRecovery: null, earlier, ahead: null });
    const waiting = row(b2, false, [ref(b1, 'queued', null)]);
    expect(answers).toEqual({
      empty: [],
      queued: { config: [row(b1, true, null), waiting], on: [waiting], off: [waiting] },
      behindRunning: [row(b2, false, [ref(b1, 'running', TOKEN)])],
      recovering: { queued: null, unknown: null },
      malformed: { host: 'uuid refusal', id: 'uuid refusal', recovering: 'uuid refusal' },
    });
    return answers;
  });

  parityTest('a withdrawal queued under an uppercase request id is stored and found by the mirror gate as Postgres reads a uuid', {
    methods: ['insertWithdrawalEffects', 'transaction', 'readRequestEffects', 'readMirrorGateRows', 'readSourceMembership', 'lockPersistenceCounters',
      'insertWriteRequest'],
  }, async (engine) => {
    const id = await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b6');
    const upper = id.toUpperCase();
    const targets = [{ slug: 'people/a', page_id: 1, revision: 'e0000000-0000-4000-8000-0000000000e1' }];
    await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: upper, sourceId: 'default', targets }));
    await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: id, sourceId: 'default', targets }));
    // The id itself differs per arm, so each row says whether it carries the stored lowercase id.
    const gate = async (requestId: string) => (await engine.readMirrorGateRows([requestId])).map(row => ({ lowercase_id: row.request_id === id, state: row.state }));
    const answers = { lowercase: id === id.toLowerCase(), effects: (await engine.readRequestEffects(id)).map(e => e.kind), lower: await gate(id), upper: await gate(upper) };
    expect(answers).toEqual({ lowercase: true, effects: ['embedding', 'git', 'withdrawal-mirror'], lower: [{ lowercase_id: true, state: 'queued' }],
      upper: [{ lowercase_id: true, state: 'queued' }] });
    return answers;
  });

  parityTest('completeWrite with no lock held asks for synchronous commit, declares, locks and ends the claimed request', {
    methods: ['requireSynchronousCommit', 'declarePersistence', 'transaction', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest',
      'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow', 'readWriteRequestById'],
  }, async (engine) => {
    const id = await admitDirect(engine);
    const claimed = await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const done = await engine.transaction((tx) => completeWrite(tx, claimed as WriteRequest, 'failed', { status: 'parity' }, { code: 'parity_error', message: 'parity' }));
    const outside = await engine.requireSynchronousCommit();
    const stored = view(await engine.readWriteRequestById(id));
    const released = counters(await engine.lockPersistenceCounters(KEYS));
    const result = { done: view(done), stored, outside: outside ?? null, released: released.brain };
    expect(result.done).toMatchObject({ state: 'failed', errorCode: 'parity_error', completed: true });
    expect(result.stored).toEqual(result.done);
    expect(result.released).toMatchObject({ outstanding: 0, intentBytes: 0, lifetimeIds: 1 });
    return result;
  });

  parityTest('renewWriteClaim extends a claim held under its token and refuses any other token', { methods: ['renewWriteClaim', 'stampWriteClaim', 'readWriteRequestById'] }, async (engine) => {
    const id = await admitDirect(engine);
    await engine.stampWriteClaim(id, TOKEN, 1_000, JSON.stringify({ phase: 'preparing', token: TOKEN }));
    const before = await engine.readWriteRequestById(id);
    const held = await engine.renewWriteClaim({ id, token: TOKEN, leaseMs: 3_600_000, phaseJson: JSON.stringify({ phase: 'publishing', token: TOKEN }) });
    const renewed = await engine.readWriteRequestById(id);
    const keptPhase = await engine.renewWriteClaim({ id, token: TOKEN, leaseMs: 3_600_000, phaseJson: null });
    const kept = await engine.readWriteRequestById(id);
    const stranger = await engine.renewWriteClaim({ id, token: OTHER_TOKEN, leaseMs: 3_600_000, phaseJson: null });
    const unknown = await engine.renewWriteClaim({ id: 'a0000000-0000-4000-8000-0000000000a9', token: TOKEN, leaseMs: 1_000, phaseJson: null });
    const extended = new Date(renewed!.claim_expires_at!).getTime() - new Date(before!.claim_expires_at!).getTime() > 3_000_000;
    const answers = { held, phase: renewed?.claim_phase, keptPhase, keptPhaseValue: kept?.claim_phase, stranger, unknown, extended };
    expect(answers).toMatchObject({ held: true, phase: { phase: 'publishing' }, keptPhase: true, keptPhaseValue: { phase: 'publishing' }, stranger: false, unknown: false, extended: true });
    return answers;
  });

  parityTest('releaseUnpublishedClaim returns a claim to queued under its token so the writer claims it again', { methods: ['releaseUnpublishedClaim', 'stampWriteClaim', 'readWriteRequestById'] }, async (engine) => {
    const id = await admitDirect(engine);
    const pick = (row: Record<string, unknown> | null) => row && ({ state: row.state, token: row.execution_token ?? null, lease: row.claim_expires_at ?? null,
      blocked: row.blocked_reason ?? null, attempts: Number(row.preparation_attempts), phase: row.claim_phase ?? null });
    const first = await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'preparing', token: TOKEN }));
    // A release under another token changes nothing: the claim is still this writer's.
    await releaseUnpublishedClaim(engine, { ...(first as WriteRequest), execution_token: OTHER_TOKEN }, 'claim_lost');
    const strangerRow = pick(await engine.readWriteRequestById(id) as Record<string, unknown> | null);
    const stranger = strangerRow && { state: strangerRow.state, token: strangerRow.token, leased: strangerRow.lease !== null };
    // A transient failure (a lock timeout) releases the claim uncharged: queued, no token, no lease, no phase.
    await releaseUnpublishedClaim(engine, first as WriteRequest, 'database_contention');
    const released = pick(await engine.readWriteRequestById(id) as Record<string, unknown> | null);
    // The writer retries it: a second claim takes it, and a charged release counts one attempt and keeps the phase.
    const retry = await engine.stampWriteClaim(id, OTHER_TOKEN, 60_000, JSON.stringify({ phase: 'preparing', token: OTHER_TOKEN }));
    await releaseUnpublishedClaim(engine, retry as WriteRequest, 'preparation_deadline', { charge: true });
    const charged = pick(await engine.readWriteRequestById(id) as Record<string, unknown> | null);
    const result = { stranger, released, retried: (retry as WriteRequest | null)?.state ?? null, charged };
    expect(result).toEqual({
      stranger: { state: 'running', token: TOKEN, leased: true },
      released: { state: 'queued', token: null, lease: null, blocked: 'database_contention', attempts: 0, phase: null },
      retried: 'running',
      charged: { state: 'queued', token: null, lease: null, blocked: 'preparation_deadline', attempts: 1, phase: { phase: 'preparing', token: OTHER_TOKEN } },
    });
    return result;
  });

  parityTest('expireStaleWriteClaims returns an expired claim to queued, charges a preparing one when asked, and frees a dead owner\'s claim', {
    methods: ['expireStaleWriteClaims', 'stampWriteClaim', 'readWriteRequestById', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (engine) => {
    const expired = await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b1');
    const live = await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b2');
    const dead = await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b3');
    await engine.stampWriteClaim(expired, TOKEN, -60_000, JSON.stringify({ phase: 'preparing', token: TOKEN }));
    await engine.stampWriteClaim(live, OTHER_TOKEN, 3_600_000, JSON.stringify({ phase: 'preparing', token: OTHER_TOKEN }));
    const deadToken = 'c0000000-0000-4000-8000-0000000000c3';
    await engine.stampWriteClaim(dead, deadToken, 3_600_000, JSON.stringify({ phase: 'publishing', token: deadToken, owner: { pid: 4242, nonce: 'n1', start: 's1' } }));
    await engine.expireStaleWriteClaims({ hostId: HOST, charge: true, deadOwners: [] });
    const afterExpiry = await Promise.all([expired, live, dead].map(id => engine.readWriteRequestById(id)));
    await engine.expireStaleWriteClaims({ hostId: HOST, charge: true, deadOwners: ['4242:n1:s1'] });
    const afterDead = await engine.readWriteRequestById(dead);
    const state = (r: WriteRequest | null) => r && { state: r.state, token: r.execution_token ?? null, leased: r.claim_expires_at != null, attempts: Number(r.preparation_attempts) };
    const answers = { afterExpiry: afterExpiry.map(state), afterDead: state(afterDead) };
    expect(answers).toEqual({
      afterExpiry: [{ state: 'queued', token: null, leased: false, attempts: 1 }, { state: 'running', token: OTHER_TOKEN, leased: true, attempts: 0 },
        { state: 'running', token: deadToken, leased: true, attempts: 0 }],
      afterDead: { state: 'queued', token: null, leased: false, attempts: 0 },
    });
    return answers;
  });
});

/** Admits a queued request and completes it as committed outside a transaction; returns its journal id. */
async function completeDirect(engine: BrainEngine, requestId: string): Promise<string> {
  return completeAdmitted(engine, await admitDirect(engine, requestId));
}

/** Completes an admitted request as committed outside a transaction; returns its journal id. */
async function completeAdmitted(engine: BrainEngine, id: string): Promise<string> {
  await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
  await engine.completeWriteRow({
    id, state: 'committed', outcome: { status: 'parity' }, errorCode: null, errorMessage: null, consumerVersion: 'parity',
    consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
    terminalReservation: 4096, probePurges: false,
  });
  return id;
}

const TURN = { op: 'parity-housekeeping', hostId: HOST, leaseMs: 3_600_000, consumerKinds: ['serve', 'sync', 'jobs', 'autopilot', 'mcp'], consumerLiveMs: 30_000 };

describe('engine parity: write-journal housekeeping', () => {
  parityTest('claimHousekeepingTurn leases a free turn once, and completeHousekeepingTurn frees it after its interval', {
    methods: ['claimHousekeepingTurn', 'completeHousekeepingTurn'],
  }, async (engine) => {
    const first = await engine.claimHousekeepingTurn({ ...TURN, intervalMs: 3_600_000 });
    const leased = await engine.claimHousekeepingTurn({ ...TURN, intervalMs: 3_600_000 });
    const otherHost = await engine.claimHousekeepingTurn({ ...TURN, hostId: 'e0000000-0000-4000-8000-0000000000e2', intervalMs: 3_600_000 });
    await engine.completeHousekeepingTurn({ op: TURN.op, hostId: HOST });
    const inInterval = await engine.claimHousekeepingTurn({ ...TURN, intervalMs: 3_600_000 });
    const afterInterval = await engine.claimHousekeepingTurn({ ...TURN, intervalMs: -60_000 });
    const answers = { first, leased, otherHost, inInterval, afterInterval };
    expect(answers).toEqual({ first: true, leased: false, otherHost: true, inInterval: false, afterInterval: true });
    return answers;
  });

  parityTest('readReceiptBudget reads the retention setting, the brain\'s reserved terminal bytes and the cutoff', {
    methods: ['readReceiptBudget', 'setConfig', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (engine) => {
    const unset = await engine.readReceiptBudget('persistence.receipts.parity_retention_days', 30);
    await engine.setConfig('persistence.receipts.parity_retention_days', '45');
    await admitDirect(engine);
    const set = await engine.readReceiptBudget('persistence.receipts.parity_retention_days', 30);
    const cutoffShape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
    const days = (Date.now() - Date.parse(set.cutoff)) / 86_400_000;
    const answers = { unsetRetention: unset.retention, retention: set.retention, used: Number(set.used), cutoffShape: cutoffShape.test(set.cutoff), cutoffDays: Math.round(days) };
    expect(answers).toEqual({ unsetRetention: null, retention: '45', used: 4096, cutoffShape: true, cutoffDays: 30 });
    return answers;
  });

  parityTest('listCompactableReceipts lists finished receipts older than the retention, oldest first', {
    methods: ['listCompactableReceipts', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'completeWriteRow'],
  }, async (engine) => {
    const first = await completeDirect(engine, 'b0000000-0000-4000-8000-0000000000b1');
    const second = await completeDirect(engine, 'b0000000-0000-4000-8000-0000000000b2');
    await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b3');
    const retained = await engine.listCompactableReceipts<{ id: string }>(30);
    const due = await engine.listCompactableReceipts<{ id: string; state: string }>(-1);
    const answers = { retained: retained.length, due: due.map(r => ({ which: [first, second].indexOf(r.id), state: r.state })) };
    expect(answers).toEqual({ retained: 0, due: [{ which: 0, state: 'committed' }, { which: 1, state: 'committed' }] });
    return answers;
  });

  parityTest('readCapacityForecastInputs buckets the window per writer and day, with the history and what compaction frees', {
    methods: ['readCapacityForecastInputs', 'readLedgerSource', 'insertTopologyChange', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'completeWriteRow'],
  }, async (engine) => {
    const empty = await engine.readCapacityForecastInputs({ light: true });
    const first = await completeDirect(engine, 'b0000000-0000-4000-8000-0000000000b1');
    await admitDirect(engine, 'b0000000-0000-4000-8000-0000000000b2');
    const source = await engine.readLedgerSource('default');
    await engine.insertTopologyChange(lifecycleRow(source!.incarnation));
    const full = await engine.readCapacityForecastInputs();
    const light = await engine.readCapacityForecastInputs({ light: true });
    const day = new Date().toISOString().slice(0, 10);
    const days = (inputs: typeof full) => inputs.days.map(d => ({ ...d, today: d.day === day, day: undefined })).sort((a, b) => a.scope.localeCompare(b.scope));
    const answers = {
      emptyDays: empty.days, emptyHistory: empty.history && { ...empty.history, age_days: empty.history.age_days === null ? null : 'set' },
      counters: full.counters.map(c => ({ key: c.key, lifetimeIds: c.lifetime_ids })),
      days: days(full),
      history: full.history && { firstIsOldest: full.history.first_id === first, ageDays: Math.round(full.history.age_days ?? -1), compactionAgeDays: Math.round(full.history.compaction_age_days ?? -1) },
      reclaimScopes: full.reclaim.map(r => r.scope),
      lightReclaim: light.reclaim, lightTableBytes: light.tableBytes, lightDays: days(light),
    };
    expect(answers).toMatchObject({
      emptyDays: [], counters: [{ key: 'brain', lifetimeIds: '2' }, { key: 'principal:local_cli:parity-writer', lifetimeIds: '2' }],
      history: { firstIsOldest: true, ageDays: 0, compactionAgeDays: 0 }, reclaimScopes: ['principal:local_cli:parity-writer'], lightReclaim: [], lightTableBytes: null,
    });
    expect(answers.days.map(d => [d.scope, d.ids, d.gross, d.recent_ids, d.today])).toEqual([
      ['principal:local_cli:d0000000-0000-4000-8000-0000000000d1', '1', '4096', '1', true],
      ['principal:local_cli:parity-writer', '2', '4896', '2', true],
    ]);
    expect(answers.lightDays).toEqual(answers.days);
    return answers;
  });

  parityTest('readCapacityForecastInputs lists the counters in byte order of their keys, whatever the server locale', {
    methods: ['readCapacityForecastInputs', 'lockPersistenceCounters'],
  }, async (engine) => {
    // en_US.utf8 sorts a before B and ignores the punctuation of 'a-b' against 'ab'; byte order puts B first and '-' before 'b'.
    const keys = ['principal:local_cli:ab', 'principal:local_cli:a', 'principal:local_cli:B', 'principal:local_cli:a-b', 'brain'];
    await engine.lockPersistenceCounters(keys);
    const read = (await engine.readCapacityForecastInputs({ light: true })).counters.map(c => c.key);
    expect(read).toEqual(['brain', 'principal:local_cli:B', 'principal:local_cli:a', 'principal:local_cli:a-b', 'principal:local_cli:ab']);
    return read;
  });
});
