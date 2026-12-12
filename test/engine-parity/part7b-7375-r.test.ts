/**
 * Part 7b parity, group r (the statements the repair and purge-replay callers ran through executeRaw): each member answers
 * the same on PGLite, Postgres and the Rust store, through the public BrainEngine surface only. A typed refusal on any arm is
 * a failure (`strict`, setup included). Every case seeds positive rows and controls; a row's generated ids and sequences are
 * compared by the label of the seed they name. Fixtures a SQL arm writes through a member the Rust engine does not serve yet
 * (tombstones, belief events, compaction) go through the store's own native on Rust (test/helpers/part7b-7375-seed.ts).
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { PRINCIPAL, journalRequest, seedRequests } from '../helpers/part7b-7375-journal.ts';
import { createSource } from './harness.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { AUDIT_ROW_SOURCES } from '../../src/core/facts/audit-sources.ts';
import { compactRequest, coverageRestored, seedBeliefEvent, seedFact, seedFactPurge, seedPartialPage, seedPageLifetime, seedPagePurge, seedTakePurge, stampShape } from '../helpers/part7b-7375-seed.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor', 'readJournalCounterTotals', 'listRequestStates',
  'readLivePageIdText', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listRequestStatesByIds', 'listAdmittedRequestIds',
  'listFactExtractionRequests', 'readFactsAbsorbRun', 'listLostCallerWrites', 'countCompactedCallerRefusals', 'listCommittedSlugSpans', 'listCommittedDigestSpans',
  'listLaterRequestCounts', 'listSupersedingRequests', 'readPageUpdatedAfter', 'readPlannerNestLoop', 'disablePlannerNestLoop', 'restorePlannerNestLoop',
  'countUnfilledAttribution', 'listProvenAttributionBatch', 'fillProvenAttribution', 'readReplayedPage', 'setWriteSources', 'listFactsByFingerprint',
  'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'readKnownFactBeliefKey', 'hasPurgeTombstoneForRequest', 'hasCoverageBeliefEvent',
  'listRestoreCoverageEvents', 'listFactPurgeTombstones', 'listTakePurgeTombstones', 'listPagePurgeTombstones', 'listAllSourceIncarnations'] as const;

async function strict<T>(backend: ParityBackend, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
/** Every selected arm must have run every member through `strict`. */
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const A = '80000000-0000-4000-8000-0000000000a1', B = '80000000-0000-4000-8000-0000000000a2', C = '80000000-0000-4000-8000-0000000000a3';

parityTest('the repair cursor is written, replaced, read and dropped under its fingerprint', {
  methods: ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor'],
}, async (e, b) => {
  const none = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-two', { kind: 'k', cursor: null, run_id: 'run-2' }));
  const first = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }));
  const replaced = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-never'));
  const dropped = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  const kept = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-two'));
  expect({ none, dropped }).toEqual({ none: null, dropped: null });
  expect(first).toEqual([{ kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }]);
  expect(replaced).toEqual([{ kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }]);
  expect(kept).toEqual([{ kind: 'k', cursor: null, run_id: 'run-2' }]);
  return { none, first, replaced, dropped, kept };
});

parityTest('readJournalCounterTotals and listRequestStates read the counters and states the journal holds', {
  methods: ['readJournalCounterTotals', 'listRequestStates', 'insertWriteRequestGroup'],
}, async (e, b) => {
  await seedRequests(e, b, [{ requestId: A, slug: 'notes/a' }, { requestId: B, slug: 'notes/b' }]);
  const totals = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals(['fixture-r', 'absent']));
  const none = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals([]));
  const states = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, [A, B, C]));
  const other = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', '80000000-0000-4000-8000-0000000000bb', [A]));
  const empty = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, []));
  const byId = (rows: Array<{ request_id: string; state: string }>) => rows.map(r => `${r.request_id}:${r.state}`).sort();
  expect(totals.map(t => t.key)).toEqual(['fixture-r']);
  expect(none).toEqual([]);
  expect(byId(states)).toEqual([`${A}:queued`, `${B}:queued`]);
  expect([other, empty]).toEqual([[], []]);
  return { totals: totals.map(t => ({ key: t.key, ids: Number(t.lifetime_ids), bytes: Number(t.terminal_bytes) })), states: byId(states) };
});

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '' });
const D = ['80000000-0000-4000-8000-0000000000d1', '80000000-0000-4000-8000-0000000000d2', '80000000-0000-4000-8000-0000000000d3'];

parityTest('page and journal lookups by slug and by request id answer the same: id, revision, row, states, admitted ids', {
  methods: ['readLivePageIdText', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listRequestStatesByIds', 'listAdmittedRequestIds', 'putPage', 'softDeletePage'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  await e.putPage('notes/gone', note('gone'), { sourceId: 'work' });
  await e.softDeletePage('notes/gone', { sourceId: 'work' });
  await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', requestId: D[0]!, done: { state: 'committed', outcome: { status: 'created_or_updated' } } });
  await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', requestId: D[1]! });
  const id = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('work', 'notes/live'));
  const gone = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('work', 'notes/gone'));
  const other = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('default', 'notes/live'));
  const revision = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/live'));
  const noRevision = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/gone'));
  const row = await strict(b, 'readWriteRequestRowByRequestId', () => e.readWriteRequestRowByRequestId(D[0]!));
  const missing = await strict(b, 'readWriteRequestRowByRequestId', () => e.readWriteRequestRowByRequestId(D[2]!));
  const states = await strict(b, 'listRequestStatesByIds', () => e.listRequestStatesByIds([D[0]!, D[1]!, D[2]!]));
  const noStates = await strict(b, 'listRequestStatesByIds', () => e.listRequestStatesByIds([]));
  const admitted = await strict(b, 'listAdmittedRequestIds', () => e.listAdmittedRequestIds([D[1]!, D[2]!]));
  expect({ gone, other, noRevision, missing, noStates }).toEqual({ gone: null, other: null, noRevision: null, missing: null, noStates: [] });
  expect(typeof id).toBe('string');
  expect(admitted).toEqual([D[1]!]);
  // The revision is a random uuid per page: arms agree on its shape and that a second read returns the same one.
  const again = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/live'));
  return { idIsText: typeof id, revisionIsUuid: /^[0-9a-f-]{36}$/.test(revision ?? ''), revisionStable: revision === again, row: row && { request_id: String(row.request_id), operation: row.operation, state: row.state, slug: row.slug, source_id: row.source_id },
    states: states.map(r => `${r.request_id}:${r.state}`).sort(), admitted };
});

/** Labels a seeded request by its generated id, so a result names the seed and not the arm's uuid or sequence. */
class Labels {
  private readonly by = new Map<string, string>();
  add(label: string, row: WriteRequest): WriteRequest { this.by.set(`id:${row.id}`, label); this.by.set(`request:${row.request_id}`, label); this.by.set(`seq:${String(row.sequence)}`, label); return row; }
  id(id: string): string { return this.by.get(`id:${id}`) ?? `unknown-id:${id}`; }
  request(id: string): string { return this.by.get(`request:${id}`) ?? `unknown-request:${id}`; }
  sequence(sequence: string | null): string | null { return sequence === null ? null : this.by.get(`seq:${String(sequence)}`) ?? `unknown-sequence:${sequence}`; }
}
const uuid = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sha = (c: string) => c.repeat(64);

/** Seeds one request and labels it; `done` finishes it, `compact` leaves it as the consumer does a finished one. */
async function seed(e: BrainEngine, b: ParityBackend, labels: Labels, label: string, n: number, spec: Parameters<typeof journalRequest>[2], compact = false): Promise<WriteRequest> {
  const row = labels.add(label, await journalRequest(e, b, { ...spec, requestId: uuid(n) }));
  if (compact) await compactRequest(e, b, row);
  return row;
}

parityTest('listFactExtractionRequests lists the managed entity requests of the given input digests, in the given sources', { methods: ['listFactExtractionRequests'] }, async (e, b) => {
  await createSource(e, b, 'work');
  const managed = (digest: string, batch: string) => ({ kind: 'managed_facts_entity', inputDigest: digest, batchKey: batch });
  const labels = new Labels();
  await seed(e, b, labels, 'conflict', 1, { operation: 'extract_facts', sourceId: 'work', slug: 'people/x', intent: managed('dig-1', 'batch-1'), done: { state: 'conflict', errorCode: 'revision_conflict', errorMessage: 'moved' } });
  await seed(e, b, labels, 'queued', 2, { operation: 'extract_facts', sourceId: 'work', slug: 'people/y', intent: managed('dig-1', 'batch-2') });
  await seed(e, b, labels, 'other-digest', 3, { operation: 'extract_facts', sourceId: 'work', slug: 'people/z', intent: managed('dig-2', 'batch-1'), done: { state: 'committed', outcome: { status: 'ok' } } });
  await seed(e, b, labels, 'other-source', 4, { operation: 'extract_facts', sourceId: 'default', slug: 'people/x', intent: managed('dig-1', 'batch-1'), done: { state: 'committed', outcome: { status: 'ok' } } });
  await seed(e, b, labels, 'other-kind', 5, { operation: 'extract_facts', sourceId: 'work', slug: 'people/k', intent: { kind: 'something_else', inputDigest: 'dig-1' } });
  await seed(e, b, labels, 'other-operation', 6, { operation: 'put_page', sourceId: 'work', slug: 'people/o', intent: managed('dig-1', 'batch-1') });
  await seed(e, b, labels, 'compacted', 7, { operation: 'extract_facts', sourceId: 'work', slug: 'people/c', intent: managed('dig-1', 'batch-1'), done: { state: 'committed', outcome: { status: 'ok' } } }, true);
  const view = (rows: Awaited<ReturnType<BrainEngine['listFactExtractionRequests']>>) => rows.map(r => ({ ...r })).sort((x, y) => `${x.source_id}/${x.slug}`.localeCompare(`${y.source_id}/${y.slug}`));
  const one = view(await strict(b, 'listFactExtractionRequests', () => e.listFactExtractionRequests(['work'], ['dig-1'])));
  const both = view(await strict(b, 'listFactExtractionRequests', () => e.listFactExtractionRequests(['work', 'default'], ['dig-1', 'dig-2'])));
  const none = await strict(b, 'listFactExtractionRequests', () => e.listFactExtractionRequests(['work'], ['dig-none']));
  const noSource = await strict(b, 'listFactExtractionRequests', () => e.listFactExtractionRequests([], ['dig-1']));
  expect(one.map(r => r.slug)).toEqual(['people/x', 'people/y']);
  expect(both.map(r => `${r.source_id}:${r.slug}`)).toEqual(['default:people/x', 'work:people/x', 'work:people/y', 'work:people/z']);
  expect([none, noSource]).toEqual([[], []]);
  return { one, both };
});

parityTest('readFactsAbsorbRun reads the newest facts-absorb job under a key, and none for another key or name', { methods: ['readFactsAbsorbRun'] }, async (e, b) => {
  const spec = (name: string, key: string, data: Record<string, unknown>) => ({
    insert: { name, queue: 'default', status: 'waiting', priority: 0, data, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000, backoff_jitter: 0.2, delay_until: null,
      parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null, lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false,
      idempotency_key: key, quiet_hours: null, stagger_key: null, private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
      submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null },
    paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
  } satisfies AdmitJobSpec);
  const admit = (name: string, key: string, data: Record<string, unknown>) => e.admitJob(spec(name, key, data), { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
  const none = await strict(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun('facts-absorb:k1'));
  await admit('facts-absorb', 'facts-absorb:k1', { which: 'first' });
  await admit('facts-absorb', 'facts-absorb:k2', { which: 'other-key' });
  await admit('some-other-job', 'facts-absorb:k3', { which: 'other-name' });
  const run = await strict(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun('facts-absorb:k1'));
  const other = await strict(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun('facts-absorb:k2'));
  const wrongName = await strict(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun('facts-absorb:k3'));
  const missing = await strict(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun('facts-absorb:none'));
  expect({ none, wrongName, missing }).toEqual({ none: null, wrongName: null, missing: null });
  return { run, other };
});

parityTest('listLostCallerWrites and countCompactedCallerRefusals census the refused caller writes, with their pin and revision verdicts', { methods: ['listLostCallerWrites', 'countCompactedCallerRefusals'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  await e.putPage('notes/default', note('default'), { sourceId: 'default' });
  const revision = (await e.readLivePageRevisionText('work', 'notes/live'))!;
  const labels = new Labels();
  const guard = { state: 'failed' as const, errorCode: 'writer_coordinator_required', errorMessage: 'a writer holds the key' };
  const publication = { state: 'failed' as const, errorCode: 'storage_error', errorMessage: 'Publication failed (P0001): the gate refused' };
  const drift = { state: 'conflict' as const, errorCode: 'source_changed', errorMessage: 'the source changed' };
  const at = (operation: string, intent: unknown, done: Parameters<typeof journalRequest>[2]['done'], over: { sourceId?: string; slug?: string } = {}) => ({ operation, sourceId: 'work', slug: 'notes/live', intent, done, ...over });
  await seed(e, b, labels, 'stale', 1, at('put_page', { expected_revision: 'not-the-revision' }, guard));
  await seed(e, b, labels, 'current', 2, at('put_page', { expected_revision: revision }, guard));
  await seed(e, b, labels, 'no-revision', 3, at('put_page', { body: 'x' }, publication));
  await seed(e, b, labels, 'number-revision', 4, at('put_page', { expected_revision: 5 }, guard));
  await seed(e, b, labels, 'absent-page', 5, at('put_page', { expected_revision: 'x' }, guard, { slug: 'notes/absent' }));
  await seed(e, b, labels, 'absent-page-no-revision', 6, at('put_page', {}, guard, { slug: 'notes/absent' }));
  await seed(e, b, labels, 'owner-write', 7, at('put_page', { kind: 'owner' }, guard));
  await seed(e, b, labels, 'remember-pinned', 8, at('remember', { entity_slug: 'people/x' }, drift, { slug: 'people/x' }));
  await seed(e, b, labels, 'remember-unpinned', 9, at('remember', { fact: 'f' }, drift, { slug: 'people/y' }));
  await seed(e, b, labels, 'remember-number-pin', 10, at('remember', { entity_slug: 5 }, drift, { slug: 'people/z' }));
  await seed(e, b, labels, 'edit', 11, at('edit_page', { find: 'a' }, guard));
  await seed(e, b, labels, 'other-source', 12, at('put_page', { expected_revision: 'x' }, guard, { sourceId: 'default', slug: 'notes/default' }));
  await seed(e, b, labels, 'other-code', 13, at('put_page', { expected_revision: 'x' }, { state: 'failed', errorCode: 'storage_error', errorMessage: 'disk full' }));
  await seed(e, b, labels, 'other-state', 14, at('put_page', { expected_revision: 'x' }, { state: 'committed', outcome: { status: 'created_or_updated' } }));
  await seed(e, b, labels, 'queued', 15, at('put_page', { expected_revision: 'x' }, undefined));
  await seed(e, b, labels, 'compacted-guard', 16, at('put_page', { expected_revision: 'x' }, guard), true);
  await seed(e, b, labels, 'compacted-drift', 17, at('remember', { fact: 'f' }, drift, { slug: 'people/c' }), true);
  await seed(e, b, labels, 'compacted-committed', 18, at('put_page', { expected_revision: 'x' }, { state: 'committed', outcome: { status: 'created_or_updated' } }), true);
  await seed(e, b, labels, 'compacted-other-source', 19, at('put_page', { expected_revision: 'x' }, guard, { sourceId: 'default', slug: 'notes/default' }), true);
  const view = (rows: Awaited<ReturnType<BrainEngine['listLostCallerWrites']>>) => rows.map(r => ({ request: labels.request(r.request_id), id: labels.id(r.id), slug: r.slug, operation: r.operation, reason: r.reason, unpinned: r.unpinned, stale: r.stale_revision, sequence: labels.sequence(r.sequence) }));
  const lost = view(await strict(b, 'listLostCallerWrites', () => e.listLostCallerWrites(['work'], ['put_page', 'remember'])));
  const edits = view(await strict(b, 'listLostCallerWrites', () => e.listLostCallerWrites(['work', 'default'], ['edit_page'])));
  const none = await strict(b, 'listLostCallerWrites', () => e.listLostCallerWrites([], ['put_page']));
  const noOperation = await strict(b, 'listLostCallerWrites', () => e.listLostCallerWrites(['work'], []));
  const compacted = await strict(b, 'countCompactedCallerRefusals', () => e.countCompactedCallerRefusals(['work'], ['put_page', 'remember']));
  const compactedPut = await strict(b, 'countCompactedCallerRefusals', () => e.countCompactedCallerRefusals(['work'], ['put_page']));
  const compactedBoth = await strict(b, 'countCompactedCallerRefusals', () => e.countCompactedCallerRefusals(['work', 'default'], ['put_page', 'remember']));
  const noCompacted = await strict(b, 'countCompactedCallerRefusals', () => e.countCompactedCallerRefusals([], ['put_page']));
  expect(lost.map(r => r.request)).toEqual(['stale', 'current', 'no-revision', 'number-revision', 'absent-page', 'absent-page-no-revision', 'remember-pinned', 'remember-unpinned', 'remember-number-pin']);
  expect(lost.map(r => r.stale)).toEqual([true, false, null, false, true, false, false, false, false]);
  expect(lost.map(r => r.unpinned)).toEqual([false, false, false, false, false, false, false, true, true]);
  expect(edits.map(r => r.request)).toEqual(['edit']);
  expect([none, noOperation, noCompacted]).toEqual([[], [], 0]);
  expect({ compacted, compactedPut, compactedBoth }).toEqual({ compacted: 2, compactedPut: 1, compactedBoth: 3 });
  return { lost, edits, compacted, compactedPut, compactedBoth };
});

parityTest('listCommittedSlugSpans and listCommittedDigestSpans span the committed requests of a slug', { methods: ['listCommittedSlugSpans', 'listCommittedDigestSpans'] }, async (e, b) => {
  await createSource(e, b, 'work');
  const labels = new Labels();
  const committed = { state: 'committed' as const, outcome: { status: 'created_or_updated' } };
  const w = (operation: string, slug: string, digest: string, done: Parameters<typeof journalRequest>[2]['done'] = committed, sourceId = 'work') => ({ operation, sourceId, slug, digest, done });
  await seed(e, b, labels, 'write-1', 1, w('put_page', 'notes/live', sha('a')));
  await seed(e, b, labels, 'delete', 2, w('delete_page', 'notes/live', sha('c')));
  await seed(e, b, labels, 'write-2', 3, w('put_page', 'notes/live', sha('b')));
  await seed(e, b, labels, 'refused', 4, w('put_page', 'notes/live', sha('a'), { state: 'failed', errorCode: 'writer_coordinator_required', errorMessage: 'held' }));
  await seed(e, b, labels, 'other-slug', 5, w('put_page', 'notes/other', sha('a')));
  await seed(e, b, labels, 'only-delete', 6, w('delete_page', 'notes/gone', sha('d')));
  await seed(e, b, labels, 'other-source', 7, w('put_page', 'notes/live', sha('a'), committed, 'default'));
  const slugs = await strict(b, 'listCommittedSlugSpans', () => e.listCommittedSlugSpans(['work'], ['notes/live', 'notes/other', 'notes/gone', 'notes/none'], ['delete_page']));
  const noRemovals = await strict(b, 'listCommittedSlugSpans', () => e.listCommittedSlugSpans(['work'], ['notes/live'], []));
  const noSlugs = await strict(b, 'listCommittedSlugSpans', () => e.listCommittedSlugSpans(['work'], [], ['delete_page']));
  const digests = await strict(b, 'listCommittedDigestSpans', () => e.listCommittedDigestSpans(['work'], ['notes/live', 'notes/other'], [sha('a'), sha('b'), sha('z')]));
  const noDigests = await strict(b, 'listCommittedDigestSpans', () => e.listCommittedDigestSpans(['work'], ['notes/live'], []));
  const slugView = (rows: typeof slugs) => rows.map(s => ({ source: s.source_id, slug: s.slug, removal: labels.sequence(s.removal), write: labels.sequence(s.write) })).sort((x, y) => x.slug.localeCompare(y.slug));
  const digestView = digests.map(d => ({ source: d.source_id, slug: d.slug, digest: d.digest[0], same: labels.sequence(d.same) })).sort((x, y) => `${x.slug}${x.digest}`.localeCompare(`${y.slug}${y.digest}`));
  expect(slugView(slugs)).toEqual([
    { source: 'work', slug: 'notes/gone', removal: 'only-delete', write: 'only-delete' },
    { source: 'work', slug: 'notes/live', removal: 'delete', write: 'write-2' },
    { source: 'work', slug: 'notes/other', removal: null, write: 'other-slug' },
  ]);
  expect(slugView(noRemovals)).toEqual([{ source: 'work', slug: 'notes/live', removal: null, write: 'write-2' }]);
  expect(digestView).toEqual([
    { source: 'work', slug: 'notes/live', digest: 'a', same: 'write-1' },
    { source: 'work', slug: 'notes/live', digest: 'b', same: 'write-2' },
    { source: 'work', slug: 'notes/other', digest: 'a', same: 'other-slug' },
  ]);
  expect([noSlugs, noDigests]).toEqual([[], []]);
  return { slugs: slugView(slugs), noRemovals: slugView(noRemovals), digests: digestView };
});

parityTest('listLaterRequestCounts and listSupersedingRequests count and name what came after a refused request', { methods: ['listLaterRequestCounts', 'listSupersedingRequests'] }, async (e, b) => {
  await createSource(e, b, 'work');
  const labels = new Labels();
  const guard = { state: 'failed' as const, errorCode: 'writer_coordinator_required', errorMessage: 'held' };
  const committed = { state: 'committed' as const, outcome: { status: 'created_or_updated' } };
  const r = (operation: string, slug: string, digest: string, done: Parameters<typeof journalRequest>[2]['done']) => ({ operation, sourceId: 'work', slug, digest, done });
  const aR = await seed(e, b, labels, 'a-refused', 1, r('put_page', 'notes/a', sha('a'), guard));
  await seed(e, b, labels, 'a-other', 2, r('put_page', 'notes/a', sha('b'), committed));
  await seed(e, b, labels, 'a-same', 3, r('put_page', 'notes/a', sha('a'), committed));
  const bR = await seed(e, b, labels, 'b-refused', 4, r('put_page', 'notes/b', sha('a'), guard));
  await seed(e, b, labels, 'b-other', 5, r('put_page', 'notes/b', sha('c'), committed));
  const cR = await seed(e, b, labels, 'c-refused', 6, r('put_page', 'notes/c', sha('a'), guard));
  const dR = await seed(e, b, labels, 'd-refused', 7, r('remember', 'notes/d', sha('a'), guard));
  await seed(e, b, labels, 'd-later', 8, r('put_page', 'notes/d', sha('b'), committed));
  const eR = await seed(e, b, labels, 'e-refused', 9, r('put_page', 'notes/e', sha('a'), guard));
  await seed(e, b, labels, 'e-purge', 10, r('purge_page', 'notes/e', sha('f'), { state: 'failed', errorCode: 'x', errorMessage: 'x' }));
  await seed(e, b, labels, 'e-queued', 11, r('delete_page', 'notes/e', sha('g'), undefined));
  const ids = [aR, bR, cR, dR, eR].map(r => r.id);
  const later = await strict(b, 'listLaterRequestCounts', () => e.listLaterRequestCounts(ids));
  const superseding = await strict(b, 'listSupersedingRequests', () => e.listSupersedingRequests(ids));
  const noLater = await strict(b, 'listLaterRequestCounts', () => e.listLaterRequestCounts([]));
  const noSuperseding = await strict(b, 'listSupersedingRequests', () => e.listSupersedingRequests([]));
  const laterView = later.map(l => ({ source: l.source_id, slug: l.slug, later: Number(l.later) })).sort((x, y) => x.slug.localeCompare(y.slug));
  const supersedingView = superseding.map(s => ({ refused: labels.id(s.id), state: s.state, operation: s.operation, same_intent: s.same_intent })).sort((x, y) => x.refused.localeCompare(y.refused));
  expect(laterView).toEqual([
    { source: 'work', slug: 'notes/a', later: 2 }, { source: 'work', slug: 'notes/b', later: 1 }, { source: 'work', slug: 'notes/d', later: 1 }, { source: 'work', slug: 'notes/e', later: 2 },
  ]);
  expect(supersedingView.map(s => s.refused)).toEqual(['a-refused', 'b-refused', 'e-refused']);
  expect(supersedingView.find(s => s.refused === 'a-refused')).toMatchObject({ same_intent: true, state: 'committed' });
  expect([noLater, noSuperseding]).toEqual([[], []]);
  return { later: laterView, superseding: supersedingView };
});

parityTest('readPageUpdatedAfter says whether a page changed after a moment, for a live, a deleted and a missing page', { methods: ['readPageUpdatedAfter'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  await e.putPage('notes/gone', note('gone'), { sourceId: 'work' });
  await e.softDeletePage('notes/gone', { sourceId: 'work' });
  const updated = new Date((await e.getPage('notes/live', { sourceId: 'work' }))!.updated_at as unknown as string);
  const around = (ms: number) => new Date(updated.getTime() + ms).toISOString();
  const read = (slug: string, at: string) => strict(b, 'readPageUpdatedAfter', () => e.readPageUpdatedAfter('work', slug, at));
  const out = {
    before: await read('notes/live', around(-60_000)), after: await read('notes/live', around(60_000)), past: await read('notes/live', '2000-01-01T00:00:00Z'),
    future: await read('notes/live', '2999-01-01T00:00:00Z'), deleted: await read('notes/gone', '2000-01-01T00:00:00Z'), missing: await read('notes/none', '2000-01-01T00:00:00Z'),
    otherSource: await strict(b, 'readPageUpdatedAfter', () => e.readPageUpdatedAfter('default', 'notes/live', '2000-01-01T00:00:00Z')),
  };
  expect(out).toEqual({ before: { later: true }, after: { later: false }, past: { later: true }, future: { later: false }, deleted: { later: true }, missing: null, otherSource: null });
  return out;
});

parityTest('the planner nested-loop setting is read, turned off and put back inside a transaction', { methods: ['readPlannerNestLoop', 'disablePlannerNestLoop', 'restorePlannerNestLoop'] }, async (e, b) => {
  return e.transaction(async tx => {
    const prior = await strict(b, 'readPlannerNestLoop', () => tx.readPlannerNestLoop());
    await strict(b, 'disablePlannerNestLoop', () => tx.disablePlannerNestLoop());
    const off = await strict(b, 'readPlannerNestLoop', () => tx.readPlannerNestLoop());
    await strict(b, 'restorePlannerNestLoop', () => tx.restorePlannerNestLoop(prior));
    const back = await strict(b, 'readPlannerNestLoop', () => tx.readPlannerNestLoop());
    await strict(b, 'restorePlannerNestLoop', () => tx.restorePlannerNestLoop('off'));
    const forced = await strict(b, 'readPlannerNestLoop', () => tx.readPlannerNestLoop());
    expect({ prior, off, back, forced }).toEqual({ prior: 'on', off: 'off', back: 'on', forced: 'off' });
    return { prior, off, back, forced };
  });
});

const committedPut = (revision: string, extra: Record<string, unknown> = {}) => ({ state: 'committed' as const, outcome: { status: 'created_or_updated', revision, ...extra } });

parityTest('listProvenAttributionBatch and fillProvenAttribution fill the pages and facts one committed request proves, once, inside the id range', {
  methods: ['countUnfilledAttribution', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'second');
  const labels = new Labels();
  const slugs = ['notes/a-proved', 'notes/b-ambiguous', 'notes/c-unproved', 'notes/d-noop', 'notes/e-proved-later', 'notes/f-refused'];
  for (const slug of slugs) await e.putPage(slug, note(slug), { sourceId: 'work' });
  await e.putPage('notes/g-other-source', note('g'), { sourceId: 'second' });
  const revision = async (slug: string, sourceId = 'work') => (await e.readLivePageRevisionText(sourceId, slug))!;
  const ids = Object.fromEntries(await Promise.all(slugs.map(async slug => [slug, Number((await e.readLivePageIdText('work', slug))!)])));
  const put = (n: number, slug: string, done: Parameters<typeof journalRequest>[2]['done'], sourceId = 'work') => seed(e, b, labels, `request-${n}`, n, { operation: 'put_page', sourceId, slug, done });
  await put(1, 'notes/a-proved', committedPut(await revision('notes/a-proved')));
  await put(2, 'notes/b-ambiguous', committedPut(await revision('notes/b-ambiguous')));
  await put(3, 'notes/b-ambiguous', committedPut(await revision('notes/b-ambiguous')));
  await put(4, 'notes/d-noop', committedPut(await revision('notes/d-noop'), { noop: true }));
  await put(5, 'notes/e-proved-later', committedPut(await revision('notes/e-proved-later')));
  await put(6, 'notes/f-refused', { state: 'failed', errorCode: 'writer_coordinator_required', errorMessage: 'held' });
  await put(7, 'notes/g-other-source', committedPut(await revision('notes/g-other-source', 'second')), 'second');
  const slugOf = (id: number) => slugs.find(slug => ids[slug] === id) ?? `unknown-id:${id}`;
  const batch = async (table: 'pages' | 'facts', first: number, last: number, sources = ['work']) =>
    (await strict(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch(table, sources, first, last))).map(r => `${r.source_id}:${r.slug}`).sort();
  const unfilled = (table: 'pages' | 'facts', sources = ['work']) => strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution(table, sources));
  const lo = ids['notes/a-proved']!, hi = ids['notes/f-refused']!;
  const pages = {
    unfilled: await unfilled('pages'), unfilledSecond: await unfilled('pages', ['second']),
    narrow: await batch('pages', lo, lo), wide: await batch('pages', lo, hi), outside: await batch('pages', hi, hi), otherSource: await batch('pages', lo, hi, ['second']),
    filledNarrow: (await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('pages', ['work'], lo, lo))).map(slugOf),
    again: await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('pages', ['work'], lo, lo)),
    afterNarrow: await unfilled('pages'), wideAfter: await batch('pages', lo, hi),
    filledWide: (await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('pages', ['work'], lo, hi))).map(slugOf).sort(),
    afterWide: await unfilled('pages'), wideDone: await batch('pages', lo, hi),
    filledNoSource: await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('pages', [], lo, hi)),
  };
  expect(pages).toMatchObject({ unfilled: 6, unfilledSecond: 1, narrow: ['work:notes/a-proved'], filledNarrow: ['notes/a-proved'], again: [], afterNarrow: 5, filledWide: ['notes/e-proved-later'], afterWide: 4, wideDone: [], filledNoSource: [], otherSource: [] });

  // Facts: a remember request names the fact it inserted.
  const fact = async (text: string, sourceId = 'work') => (await e.insertFact({ fact: text, source: 'fixture', visibility: 'world', entity_slug: 'people/x' }, { source_id: sourceId })).id;
  const [proven, twice, bare, uncommitted, otherSource] = [await fact('proven fact'), await fact('twice fact'), await fact('bare fact'), await fact('uncommitted fact'), await fact('second fact', 'second')];
  const factSlugs = new Map<number, string>([[proven, 'proven'], [twice, 'twice'], [bare, 'bare'], [uncommitted, 'uncommitted'], [otherSource, 'second-source']]);
  const remember = (n: number, id: number, status: string, done: 'committed' | 'failed', sourceId = 'work') => seed(e, b, labels, `request-${n}`, n, { operation: 'remember', sourceId, slug: `facts/${factSlugs.get(id)}-${n}`,
    done: done === 'committed' ? { state: 'committed', outcome: { status, id } } : { state: 'failed', errorCode: 'x', errorMessage: 'x' } });
  await remember(21, proven, 'inserted', 'committed');
  await remember(22, twice, 'inserted', 'committed');
  await remember(23, twice, 'superseded', 'committed');
  await remember(24, uncommitted, 'inserted', 'failed');
  await remember(25, otherSource, 'inserted', 'committed', 'second');
  const lowest = Math.min(proven, twice, bare, uncommitted), highest = Math.max(proven, twice, bare, uncommitted);
  const factName = (id: number) => factSlugs.get(id) ?? `unknown-fact:${id}`;
  const facts = {
    unfilled: await unfilled('facts'),
    batch: await batch('facts', lowest, highest),
    outside: await batch('facts', highest + 1000, highest + 2000),
    filled: (await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('facts', ['work'], lowest, highest))).map(factName),
    again: await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('facts', ['work'], lowest, highest)),
    afterFill: await unfilled('facts'), otherSourceUnfilled: await unfilled('facts', ['second']),
  };
  expect(facts).toMatchObject({ unfilled: 4, batch: ['work:facts/proven-21'], filled: ['proven'], again: [], afterFill: 3, outside: [], otherSourceUnfilled: 1 });
  return { pages, facts };
});

parityTest('the purge tombstone reads list what names a request, and hasPurgeTombstoneForRequest finds each kind', {
  methods: ['listFactPurgeTombstones', 'listTakePurgeTombstones', 'listPagePurgeTombstones', 'hasPurgeTombstoneForRequest', 'listAllSourceIncarnations'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  const factRequest = uuid(31), takeRequest = uuid(32), pageRequest = uuid(33), unknown = uuid(39);
  await seedFactPurge(e, b, { sourceId: 'work', visibility: 'world', subject: 'people/x', factHash: 'fact-hash-1', requestId: factRequest, actor: 'operator', reason: 'asked' });
  await seedFactPurge(e, b, { sourceId: 'default', visibility: 'private', subject: '*', factHash: 'fact-hash-2', requestId: factRequest, actor: null, reason: null });
  await seedFactPurge(e, b, { sourceId: 'work', visibility: 'world', subject: '*', factHash: 'fact-hash-3', requestId: null, actor: 'operator', reason: 'no request' });
  await seedTakePurge(e, b, { sourceId: 'work', subject: 'people/x', claimHash: 'take-hash-1', requestId: takeRequest });
  await seedTakePurge(e, b, { sourceId: 'work', subject: '*', claimHash: 'take-hash-2', requestId: null });
  await seedPagePurge(e, b, { sourceId: 'work', contentHashes: ['page-hash-1', 'page-hash-2'], slug: 'notes/purged', requestId: pageRequest });
  await seedPagePurge(e, b, { sourceId: 'default', contentHashes: ['page-hash-3'], slug: 'notes/unnamed', requestId: null });
  const facts = (await strict(b, 'listFactPurgeTombstones', () => e.listFactPurgeTombstones())).map(r => ({ ...r, at: stampShape(r.at) })).sort((x, y) => x.fact_hash.localeCompare(y.fact_hash));
  const takes = (await strict(b, 'listTakePurgeTombstones', () => e.listTakePurgeTombstones())).map(r => ({ ...r, at: stampShape(r.at) })).sort((x, y) => x.claim_hash.localeCompare(y.claim_hash));
  const pages = (await strict(b, 'listPagePurgeTombstones', () => e.listPagePurgeTombstones())).map(r => ({ ...r, at: stampShape(r.at) })).sort((x, y) => x.content_hash.localeCompare(y.content_hash));
  const has = {
    fact: await strict(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(factRequest)), take: await strict(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(takeRequest)),
    page: await strict(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(pageRequest)), unknown: await strict(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(unknown)),
  };
  const sources = await strict(b, 'listAllSourceIncarnations', () => e.listAllSourceIncarnations());
  const incarnations = await Promise.all(sources.map(async s => ({ id: s.id, matches: s.incarnation === (await e.readSourceMembership(s.id))?.incarnation && /^[0-9a-f-]{36}$/.test(s.incarnation) }))) ;
  incarnations.sort((x, y) => x.id.localeCompare(y.id));
  expect(facts.map(f => f.fact_hash)).toEqual(['fact-hash-1', 'fact-hash-2']);
  expect(takes.map(t => t.claim_hash)).toEqual(['take-hash-1']);
  expect(pages.map(p => p.content_hash)).toEqual(['page-hash-1', 'page-hash-2']);
  expect(has).toEqual({ fact: true, take: true, page: true, unknown: false });
  expect(incarnations).toEqual([{ id: 'default', matches: true }, { id: 'work', matches: true }]);
  expect([...facts, ...takes, ...pages].every(t => t.at === 'timestamp')).toBe(true);
  return { facts, takes, pages, has, incarnations };
});

/** Every spelling the `uuid` input reads (case, no hyphens, braces, hyphens after any group of four digits), and the ones it refuses. */
function uuidSpellings(id: string): Record<string, string> {
  const bare = id.replace(/-/g, '');
  return {
    canonical: id, upper: id.toUpperCase(), bare, bareUpper: bare.toUpperCase(), braced: `{${id}}`, bracedBare: `{${bare}}`, bracedUpper: `{${id.toUpperCase()}}`,
    grouped: `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8, 12)}-${bare.slice(12, 16)}-${bare.slice(16, 20)}-${bare.slice(20, 24)}-${bare.slice(24, 28)}-${bare.slice(28)}`,
    notHex: `${bare.slice(0, 31)}g`, short: bare.slice(1), unclosedBrace: `{${id}`, padded: ` ${id}`, empty: '', words: 'not-a-uuid',
  };
}
const REFUSED_SPELLINGS = ['notHex', 'short', 'unclosedBrace', 'padded', 'empty', 'words'];

parityTest('hasPurgeTombstoneForRequest reads a request id spelled in any form the uuid input takes, and refuses the rest with the SQL error', {
  methods: ['hasPurgeTombstoneForRequest'],
}, async (e, b) => {
  const request = uuid(41);
  await seedFactPurge(e, b, { sourceId: 'default', visibility: 'world', subject: 'people/x', factHash: 'fact-hash-41', requestId: request, actor: 'operator', reason: 'asked' });
  const ask = async (spelled: string) => settleRejectionExact(() => strict(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(spelled)));
  const out: Record<string, unknown> = {};
  for (const [name, spelled] of Object.entries(uuidSpellings(request))) out[name] = await ask(spelled);
  const other = uuidSpellings(uuid(49));
  for (const name of ['upper', 'bare', 'braced']) out[`unknown ${name}`] = await ask(other[name]!);
  for (const [name, answer] of Object.entries(out)) {
    if (REFUSED_SPELLINGS.includes(name)) expect(answer, name).toMatchObject({ rejected: true, code: '22P02', message: `invalid input syntax for type uuid: "${uuidSpellings(request)[name]}"` });
    else expect(answer, name).toEqual({ value: !name.startsWith('unknown') });
  }
  return out;
});

parityTest('listLaterRequestCounts and listSupersedingRequests read request ids spelled in any form the uuid input takes, answer the stored spelling, and refuse the rest with the SQL error', {
  methods: ['listLaterRequestCounts', 'listSupersedingRequests'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  const labels = new Labels();
  const guard = { state: 'failed' as const, errorCode: 'writer_coordinator_required', errorMessage: 'held' };
  const committed = { state: 'committed' as const, outcome: { status: 'created_or_updated' } };
  const r = (digest: string, done: Parameters<typeof journalRequest>[2]['done']) => ({ operation: 'put_page', sourceId: 'work', slug: 'notes/spelled', digest, done });
  const refused = await seed(e, b, labels, 'refused', 1, r(sha('a'), guard));
  await seed(e, b, labels, 'later', 2, r(sha('b'), committed));
  const spellings = uuidSpellings(refused.id);
  const later = (ids: string[]) => settleRejectionExact(() => strict(b, 'listLaterRequestCounts', () => e.listLaterRequestCounts(ids)));
  const superseding = (ids: string[]) => settleRejectionExact(() => strict(b, 'listSupersedingRequests', () => e.listSupersedingRequests(ids)));
  const view = (answer: Awaited<ReturnType<typeof superseding>>) => 'value' in answer ? answer.value.map(s => ({ ...s, id: labels.id(s.id) })) : answer;
  const out: Record<string, unknown> = {};
  for (const [name, spelled] of Object.entries(spellings)) {
    out[`later ${name}`] = await later([spelled]);
    out[`superseding ${name}`] = view(await superseding([spelled]));
  }
  out['later mixed'] = await later([spellings.canonical!, spellings.bracedBare!, spellings.upper!]);
  out['superseding mixed'] = view(await superseding([spellings.canonical!, spellings.bracedBare!, spellings.upper!]));
  out['later accepted then refused'] = await later([spellings.canonical!, spellings.words!]);
  out['superseding accepted then refused'] = view(await superseding([spellings.canonical!, spellings.words!]));
  const wantLater = { value: [{ source_id: 'work', slug: 'notes/spelled', later: 1 }] };
  const wantSuperseding = [{ id: 'refused', state: 'committed', operation: 'put_page', same_intent: false }];
  for (const name of Object.keys(spellings)) {
    const refusedText = { rejected: true, code: '22P02', message: `invalid input syntax for type uuid: "${spellings[name]}"` };
    expect(out[`later ${name}`], `later ${name}`).toMatchObject(REFUSED_SPELLINGS.includes(name) ? refusedText : wantLater);
    expect(out[`superseding ${name}`], `superseding ${name}`).toMatchObject(REFUSED_SPELLINGS.includes(name) ? refusedText : wantSuperseding);
  }
  expect(out['later mixed']).toMatchObject(wantLater);
  expect(out['superseding mixed']).toEqual(wantSuperseding);
  expect(out['later accepted then refused']).toMatchObject({ rejected: true, code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' });
  // The refused spellings quote a request id each engine minted for itself: compare them with the id masked.
  for (const name of REFUSED_SPELLINGS) {
    for (const kind of ['later', 'superseding']) {
      const answer = out[`${kind} ${name}`] as { message: string };
      out[`${kind} ${name}`] = { ...answer, message: answer.message.split(`"${spellings[name]}"`).join(`"<${name}>"`) };
    }
  }
  return out;
});

parityTest('the restore coverage reads list the newest restored event of each source and tell whether an incarnation has coverage', {
  methods: ['listRestoreCoverageEvents', 'hasCoverageBeliefEvent', 'readKnownFactBeliefKey'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'bare');
  await seedBeliefEvent(e, b, 'work', coverageRestored({ restore: 'first' }));
  await seedBeliefEvent(e, b, 'work', coverageRestored({ restore: 'second' }));
  await seedBeliefEvent(e, b, 'work', { eventType: 'coverage.partial', subjectKind: 'coverage', subjectKey: '["coverage"]', cause: { restore: 'not-restored' } });
  await seedBeliefEvent(e, b, 'default', { eventType: 'coverage.partial', subjectKind: 'coverage', subjectKey: '["coverage"]', cause: { restore: 'only-partial' } });
  await seedBeliefEvent(e, b, 'bare', { eventType: 'fact.asserted', subjectKind: 'fact', subjectKey: '["fact","other"]', slug: 'notes/f', claimFp: 'fp-other' });
  const incarnation = async (id: string) => (await e.readSourceMembership(id))!.incarnation;
  const events = (await strict(b, 'listRestoreCoverageEvents', () => e.listRestoreCoverageEvents())).map(r => ({ source_id: r.source_id, cause: r.cause, recorded: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.recorded_at) }));
  const covered = {
    work: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('work', await incarnation('work'))),
    default: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('default', await incarnation('default'))),
    bare: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('bare', await incarnation('bare'))),
    wrongIncarnation: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('work', await incarnation('bare'))),
  };
  expect(events).toEqual([{ source_id: 'work', cause: { restore: 'second' }, recorded: true }]);
  expect(covered).toEqual({ work: true, default: true, bare: false, wrongIncarnation: false });

  // The newest recorded event of a fact fingerprint names its key, slug and page lifetime.
  await createSource(e, b, 'ledger');
  const page = await e.putPage('notes/f', note('f'), { sourceId: 'ledger' });
  const lifetime = await seedPageLifetime(e, b, 'ledger', 'notes/f', Number(page.id));
  await seedBeliefEvent(e, b, 'ledger', { eventType: 'fact.asserted', subjectKind: 'fact', subjectKey: '["fact","old"]', slug: 'notes/old', claimFp: 'fp-1' });
  await seedBeliefEvent(e, b, 'ledger', { eventType: 'fact.asserted', subjectKind: 'fact', subjectKey: '["fact","new"]', slug: 'notes/f', claimFp: 'fp-1', pageLifetime: lifetime });
  await seedBeliefEvent(e, b, 'ledger', { eventType: 'page.created', subjectKind: 'page', subjectKey: '["page"]', slug: 'notes/p', claimFp: 'fp-1' });
  await seedBeliefEvent(e, b, 'work', { eventType: 'fact.asserted', subjectKind: 'fact', subjectKey: '["fact","elsewhere"]', slug: 'notes/w', claimFp: 'fp-1' });
  const known = await strict(b, 'readKnownFactBeliefKey', () => e.readKnownFactBeliefKey('ledger', 'fp-1'));
  const unknown = await strict(b, 'readKnownFactBeliefKey', () => e.readKnownFactBeliefKey('ledger', 'fp-none'));
  const otherSource = await strict(b, 'readKnownFactBeliefKey', () => e.readKnownFactBeliefKey('bare', 'fp-1'));
  expect({ known: known && { ...known, page_lifetime: known.page_lifetime === lifetime }, unknown, otherSource }).toEqual({ known: { subject_key: '["fact","new"]', slug: 'notes/f', page_lifetime: true }, unknown: null, otherSource: null });
  return { events, covered, known: known && { subject_key: known.subject_key, slug: known.slug, hasLifetime: known.page_lifetime === lifetime } };
});

parityTest('the purge replay reads find the page, facts, takes and pages an intent names, and setWriteSources scopes the transaction', {
  methods: ['readReplayedPage', 'listFactsByFingerprint', 'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'setWriteSources'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await createSource(e, b, 'second');
  const claim = 'Fixture purge claim.', other = 'Another claim.';
  const first = await e.putPage('notes/first', note('first'), { sourceId: 'work' });
  const second = await e.putPage('notes/second', { ...note('second'), compiled_truth: 'different body' }, { sourceId: 'work' });
  const elsewhere = await e.putPage('notes/first', note('first'), { sourceId: 'second' });
  const hashOf = async (slug: string, sourceId = 'work') => (await e.getPage(slug, { sourceId }))!.content_hash!;
  const [fp, otherFp] = await e.computeFactFingerprints([claim, other]);
  const insert = (fact: string, entity: string | null, visibility: 'world' | 'private', sourceId = 'work', source = 'fixture') => e.insertFact({ fact, source, visibility, ...(entity ? { entity_slug: entity } : {}) }, { source_id: sourceId });
  const names = new Map<number, string>();
  const keep = async (name: string, made: Promise<{ id: number }>) => { const { id } = await made; names.set(Number(id), name); };
  await keep('world-x', insert(claim, 'people/x', 'world'));
  await keep('world-y', insert(claim, 'people/y', 'world'));
  await keep('private-x', insert(claim, 'people/x', 'private'));
  await keep('other-source', insert(claim, 'people/x', 'world', 'second'));
  await keep('other-claim', insert(other, 'people/x', 'world'));
  // An outcome marker row (an audit source and the marker text) is not a fact a purge can name; the same text from another source is.
  const [markerFp] = await e.computeFactFingerprints(['EXTRACTION_COMPLETE']);
  await keep('marker-text', insert('EXTRACTION_COMPLETE', 'people/x', 'world'));
  await keep('outcome-marker', insert('EXTRACTION_COMPLETE', 'people/x', 'world', 'work', AUDIT_ROW_SOURCES[0]));
  const takes = new Map<number, string>();
  await e.addTakesBatch([{ page_id: Number(first.id), row_num: 1, claim, kind: 'belief', holder: 'world' }, { page_id: Number(second.id), row_num: 1, claim, kind: 'belief', holder: 'world' },
    { page_id: Number(first.id), row_num: 2, claim: other, kind: 'belief', holder: 'world' }, { page_id: Number(elsewhere.id), row_num: 1, claim, kind: 'belief', holder: 'world' }]);
  for (const page of [first, second, elsewhere]) for (const t of await e.listTakes({ page_id: Number(page.id) })) takes.set(Number(t.id), `${page === first ? 'first' : page === second ? 'second' : 'elsewhere'}:${t.row_num}`);
  const pageName = (id: number) => id === Number(first.id) ? 'first' : id === Number(second.id) ? 'second' : `unknown-page:${id}`;
  const factNames = (rows: Array<{ id: number }>) => rows.map(r => names.get(Number(r.id)) ?? `unknown:${r.id}`).sort();

  const lifetime = await seedPageLifetime(e, b, 'work', 'notes/second', Number(second.id));
  const replayed = async (intent: Parameters<BrainEngine['readReplayedPage']>[0], ledger: boolean) => {
    const page = await strict(b, 'readReplayedPage', () => e.readReplayedPage(intent, ledger));
    return page && { slug: page.slug, idIsPage: [Number(first.id), Number(second.id)].includes(Number(page.id)), source_path: page.source_path };
  };
  const hash = await hashOf('notes/first');
  const pages = {
    byHash: await replayed({ source_id: 'work', content_hashes: [hash], lifetimes: [], slug: 'notes/first' }, false),
    noHash: await replayed({ source_id: 'work', content_hashes: ['nope'], lifetimes: [], slug: 'notes/first' }, false),
    otherSource: await replayed({ source_id: 'second', content_hashes: [await hashOf('notes/second')], lifetimes: [], slug: 'notes/second' }, false),
    byLifetime: await replayed({ source_id: 'work', content_hashes: [], lifetimes: [lifetime], slug: 'notes/second' }, true),
    lifetimeNoLedger: await replayed({ source_id: 'work', content_hashes: [], lifetimes: [lifetime], slug: 'notes/second' }, false),
    namedFirst: await replayed({ source_id: 'work', content_hashes: [hash, await hashOf('notes/second')], lifetimes: [], slug: 'notes/second' }, false),
    otherLifetime: await replayed({ source_id: 'work', content_hashes: [], lifetimes: [uuid(77)], slug: 'notes/second' }, true),
  };
  const facts = {
    all: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', fp!, 'world', '*'))),
    subject: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', fp!, 'world', 'people/y'))),
    privateOnly: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', fp!, 'private', '*'))),
    otherClaim: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', otherFp!, 'world', '*'))),
    marker: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', markerFp!, 'world', '*'))),
    none: factNames(await strict(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint('work', 'none', 'world', '*'))),
  };
  const takeNames = (rows: Array<{ id: number }>) => rows.map(r => takes.get(Number(r.id)) ?? `unknown:${r.id}`).sort();
  const takesOut = {
    all: takeNames(await strict(b, 'listTakesByFingerprint', () => e.listTakesByFingerprint('work', fp!, '*'))),
    subject: takeNames(await strict(b, 'listTakesByFingerprint', () => e.listTakesByFingerprint('work', fp!, 'notes/second'))),
    otherSource: takeNames(await strict(b, 'listTakesByFingerprint', () => e.listTakesByFingerprint('second', fp!, '*'))),
    none: takeNames(await strict(b, 'listTakesByFingerprint', () => e.listTakesByFingerprint('work', 'none', '*'))),
  };
  const revised = async (slugs: string[], ids: number[], sourceId = 'work') => (await strict(b, 'listPagesBySlugsOrIds', () => e.listPagesBySlugsOrIds(sourceId, slugs, ids)))
    .map(p => ({ slug: p.slug, page: pageName(Number(p.page_id)), revision: p.revision === undefined ? 'missing' : /^[0-9a-f-]{36}$/.test(p.revision) ? 'uuid' : p.revision })).sort((x, y) => x.slug.localeCompare(y.slug));
  const listed = {
    bySlug: await revised(['notes/first', 'notes/none'], []), byId: await revised([], [Number(second.id)]), both: await revised(['notes/first'], [Number(second.id)]),
    otherSource: await revised(['notes/second'], [Number(second.id)], 'second'), none: await revised([], []),
  };
  const settings = await e.transaction(async tx => {
    const before = (await tx.readTransactionSettings(['gbrain.write_sources']))[0] || null;
    await strict(b, 'setWriteSources', () => tx.setWriteSources(['work', 'second']));
    const within = (await tx.readTransactionSettings(['gbrain.write_sources']))[0] || null;
    return { before, within };
  });
  const after = (await e.readTransactionSettings(['gbrain.write_sources']))[0] || null;
  expect(pages.byHash).toMatchObject({ slug: 'notes/first' });
  expect(pages.noHash).toBeNull();
  expect(pages.byLifetime).toMatchObject({ slug: 'notes/second' });
  expect(pages.lifetimeNoLedger).toBeNull();
  expect(pages.namedFirst).toMatchObject({ slug: 'notes/second' });
  expect(facts).toEqual({ all: ['world-x', 'world-y'], subject: ['world-y'], privateOnly: ['private-x'], otherClaim: ['other-claim'], marker: ['marker-text'], none: [] });
  expect(takesOut).toEqual({ all: ['first:1', 'second:1'], subject: ['second:1'], otherSource: ['elsewhere:1'], none: [] });
  expect(listed.bySlug.map(p => p.slug)).toEqual(['notes/first']);
  expect(listed.both.map(p => p.slug)).toEqual(['notes/first', 'notes/second']);
  expect(listed.otherSource).toEqual([]);
  expect(JSON.parse(settings.within ?? 'null')).toEqual(['work', 'second']);
  return { pages, facts, takesOut, listed, settings: { before: settings.before, within: JSON.parse(settings.within ?? 'null'), after } };
});

parityTest('fillProvenAttribution reports a row that holds only a principal id as filled and leaves its attribution as it was', {
  methods: ['countUnfilledAttribution', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e, b) => {
  const labels = new Labels();
  // The Rust arm imports its fixtures, which a store takes only before its first other write.
  await seedPartialPage(e, b, { sourceId: 'default', slug: 'notes/partial-page', title: 'partial page' });
  const partialFact = await seedFact(e, b, { sourceId: 'default', text: 'partial fact', partial: true });
  const bareFact = await seedFact(e, b, { sourceId: 'default', text: 'bare fact', id: '900000003' });
  await e.putPage('notes/bare-page', note('bare'), { sourceId: 'default' });
  const revision = async (slug: string) => (await e.readLivePageRevisionText('default', slug))!;
  await seed(e, b, labels, 'page-partial', 1, { operation: 'put_page', sourceId: 'default', slug: 'notes/partial-page', done: committedPut(await revision('notes/partial-page')) });
  await seed(e, b, labels, 'page-bare', 2, { operation: 'put_page', sourceId: 'default', slug: 'notes/bare-page', done: committedPut(await revision('notes/bare-page')) });
  const pageNames = new Map<number, string>();
  for (const slug of ['notes/partial-page', 'notes/bare-page']) pageNames.set(Number((await e.readLivePageIdText('default', slug))!), slug);
  await seed(e, b, labels, 'fact-partial', 3, { operation: 'remember', sourceId: 'default', slug: 'facts/partial', done: { state: 'committed', outcome: { status: 'inserted', id: partialFact } } });
  await seed(e, b, labels, 'fact-bare', 4, { operation: 'remember', sourceId: 'default', slug: 'facts/bare', done: { state: 'committed', outcome: { status: 'inserted', id: bareFact } } });
  const factNames = new Map<number, string>([[Number(partialFact), 'partial'], [Number(bareFact), 'bare']]);
  const unfilled = (table: 'pages' | 'facts') => strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution(table, ['default']));
  const listed = async (table: 'pages' | 'facts') => (await strict(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch(table, ['default'], 1, 1_000_000_000))).map(r => r.slug).sort();
  const fill = async (table: 'pages' | 'facts', names: Map<number, string>) =>
    (await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution(table, ['default'], 1, 1_000_000_000))).map(id => names.get(Number(id)) ?? `unknown-id:${id}`).sort();
  const out = {
    pages: { unfilled: await unfilled('pages'), listed: await listed('pages'), filled: await fill('pages', pageNames), after: await unfilled('pages'), listedAfter: await listed('pages'), again: await fill('pages', pageNames) },
    facts: { unfilled: await unfilled('facts'), listed: await listed('facts'), filled: await fill('facts', factNames), after: await unfilled('facts'), listedAfter: await listed('facts'), again: await fill('facts', factNames) },
  };
  // The statement's trigger keeps a row's whole old triple while any field of it is set: both rows come back as filled, only the bare one is.
  expect(out).toMatchObject({ pages: { unfilled: 2, filled: ['notes/bare-page', 'notes/partial-page'], after: 1 }, facts: { unfilled: 2, filled: ['bare', 'partial'], after: 1 } });
  return out;
});

parityTest('fillProvenAttribution refuses a list with a NUL byte in any source id as a whole, fills no row of the other sources, and fills them once the list is clean', {
  methods: ['countUnfilledAttribution', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e, b) => {
  const NUL = '\u0000';
  const labels = new Labels();
  await e.putPage('notes/nul-fill', note('nul fill'), { sourceId: 'default' });
  await seed(e, b, labels, 'put', 1, { operation: 'put_page', sourceId: 'default', slug: 'notes/nul-fill', done: committedPut((await e.readLivePageRevisionText('default', 'notes/nul-fill'))!) });
  const unfilled = () => strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('pages', ['default']));
  const fill = (sources: string[]) => settleRejectionExact(() => strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('pages', sources, 1, 1_000_000_000)));
  const list = (sources: string[]) => settleRejectionExact(() => strict(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch('pages', sources, 1, 1_000_000_000)));
  const out = {
    before: await unfilled(),
    listedMixed: await list(['default', 'de' + NUL + 'fault']),
    mixed: await fill(['default', 'de' + NUL + 'fault']),
    afterMixed: await unfilled(),
    reversed: await fill(['x' + NUL, 'default']),
    afterReversed: await unfilled(),
    onlyNul: await fill(['de' + NUL + 'fault']),
    afterOnlyNul: await unfilled(),
    clean: await fill(['default']),
    afterClean: await unfilled(),
  };
  const refused = { rejected: true, code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
  expect(out).toMatchObject({ before: 1, listedMixed: refused, mixed: refused, afterMixed: 1, reversed: refused, afterReversed: 1, onlyNul: refused, afterOnlyNul: 1, afterClean: 0 });
  expect('value' in out.clean && out.clean.value.length).toBe(1);
  return { ...out, clean: 'value' in out.clean ? out.clean.value.length : out.clean };
});

parityTest('listProvenAttributionBatch and fillProvenAttribution read an id bound past 2^53 as the digits JavaScript prints for it', {
  methods: ['countUnfilledAttribution', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e, b) => {
  const labels = new Labels();
  const id = await seedFact(e, b, { sourceId: 'default', text: 'a fact far up the id range', id: '288230376151711742' });
  await seed(e, b, labels, 'remember', 1, { operation: 'remember', sourceId: 'default', slug: 'facts/far', done: { state: 'committed', outcome: { status: 'inserted', id } } });
  // 2**58 prints as 288230376151711740, two below the fact, though the double holds ...744.
  const [first, last] = [2 ** 58, 2 ** 59];
  const unfilled = () => strict(b, 'countUnfilledAttribution', () => e.countUnfilledAttribution('facts', ['default']));
  const out = {
    unfilled: await unfilled(),
    listed: (await strict(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch('facts', ['default'], first, last))).map(r => r.slug),
    below: (await strict(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch('facts', ['default'], 2 ** 55, 2 ** 56))).map(r => r.slug),
    filled: (await strict(b, 'fillProvenAttribution', () => e.fillProvenAttribution('facts', ['default'], first, last))).length,
    after: await unfilled(),
  };
  expect(out).toEqual({ unfilled: 1, listed: ['facts/far'], below: [], filled: 1, after: 0 });
  return out;
});

parityTest('the restore coverage reads count a coverage event under any subject key, and pick the newest restored event of the source by id', {
  methods: ['listRestoreCoverageEvents', 'hasCoverageBeliefEvent'],
}, async (e, b) => {
  await createSource(e, b, 'alt');
  await createSource(e, b, 'mixed');
  await createSource(e, b, 'plain');
  const otherKey = '["coverage","other"]';
  // `alt` holds coverage events only under a key other than the plain coverage key.
  await seedBeliefEvent(e, b, 'alt', { eventType: 'coverage.partial', subjectKind: 'coverage', subjectKey: otherKey, cause: { restore: 'alt-partial' } });
  await seedBeliefEvent(e, b, 'alt', { eventType: 'coverage.restored', subjectKind: 'coverage', subjectKey: otherKey, cause: { restore: 'alt-restored' } });
  // `mixed` records its newest restored event under another key: the newest by id wins, whichever key it sits under.
  await seedBeliefEvent(e, b, 'mixed', coverageRestored({ restore: 'mixed-older' }));
  await seedBeliefEvent(e, b, 'mixed', { eventType: 'coverage.restored', subjectKind: 'coverage', subjectKey: otherKey, cause: { restore: 'mixed-newest' } });
  await seedBeliefEvent(e, b, 'mixed', { eventType: 'coverage.partial', subjectKind: 'coverage', subjectKey: otherKey, cause: { restore: 'mixed-not-restored' } });
  // `plain` holds a restored event under the plain key only, as before.
  await seedBeliefEvent(e, b, 'plain', coverageRestored({ restore: 'plain-restored' }));
  const incarnation = async (id: string) => (await e.readSourceMembership(id))!.incarnation;
  const events = (await strict(b, 'listRestoreCoverageEvents', () => e.listRestoreCoverageEvents())).map(r => ({ source_id: r.source_id, cause: r.cause }));
  const covered = {
    alt: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('alt', await incarnation('alt'))),
    mixed: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('mixed', await incarnation('mixed'))),
    plain: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('plain', await incarnation('plain'))),
    default: await strict(b, 'hasCoverageBeliefEvent', async () => e.hasCoverageBeliefEvent('default', await incarnation('default'))),
  };
  expect(events).toEqual([
    { source_id: 'alt', cause: { restore: 'alt-restored' } },
    { source_id: 'mixed', cause: { restore: 'mixed-newest' } },
    { source_id: 'plain', cause: { restore: 'plain-restored' } },
  ]);
  expect(covered).toEqual({ alt: true, mixed: true, plain: true, default: false });
  return { events, covered };
});
