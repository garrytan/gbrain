/**
 * BrainEngine parity: the member reads behind the remote write-receipt tools over the served wire (readRequestIndexStates,
 * readRequestEffects, readWriteWatermarkRow, listDriftConflictGroups, readDriftConflictBounds, readDriftConflictDetails
 * and readRowAttribution), called through dispatchToolCall with a remote stdio caller: get_write_request, list_write_requests,
 * list_write_conflicts and get_write_attribution.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote caller reads its own
 *    receipts and nobody else's: its own receipt by id (a foreign id and a missing id answer the same not_found), the checkpoint
 *    timeout hint on a receipt that ended in checkpoint_validation_timeout, the write watermark on a settled failed or cancelled
 *    receipt asked with applied: true, its receipt list newest first, a conflict pile with the live-page filter and no request ids,
 *    and the attribution of a fact on a page it may read.
 *  - Regression: on the served arm (GBRAIN_TEST_RUST_SERVED=1, multi-user) none of these members was on
 *    OWNER_IPC_REMOTE_TYPED_READS, so each tool ended in a typed engine_capability_missing refusal at the first member it reached.
 *    ops/persistence.ts swallows an applied read failure with `.catch(() => null)`, so a refused watermark read made get_write_request
 *    answer without `applied` and no error: each applied case asserts the `applied` value itself.
 *  - Why existing coverage misses it: write-request-reads.test.ts calls the receipt handlers with a bare context and stops at an unknown
 *    id; collate-persistence-a.test.ts calls auditDriftConflicts directly as a trusted caller; no case ran any of them as a remote caller.
 *  - Not proved here: the `applied: true` answer for a pending or a committed receipt. Those branches run raw SQL
 *    (persistence/write-applied.ts's pending count; persistence/page-searchability.ts), which the Rust arm does not serve, so the
 *    served arm still refuses them; the settled failed and cancelled branches read only the typed watermark.
 *  - Seam: GBRAIN_HOME through withEnv (the stdio writer registration lives under it). Receipts are seeded through the typed journal
 *    members (test/helpers/persistence-typed-seed.ts), as the stdio caller's own principal or as another one. Journal ids, sequences
 *    and times are compared by shape, never by value.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, recordingEngine } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { seedTypedRequest, type TypedRequest } from '../helpers/persistence-typed-seed.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { CHECKPOINT_VALIDATION_TIMEOUT } from '../../src/core/persistence/checkpoint-validation.ts';
import { FILE_DRIFT_MESSAGE } from '../../src/core/persistence/drift-conflicts.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { requestPrincipalForContext } from '../../src/core/persistence/page-mutations.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { STDIO, remoteCall, seedNova } from './served-remote-read-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const OWN = 'b0000000-0000-4000-8000-0000000000c1';
const OWN_2 = 'b0000000-0000-4000-8000-0000000000c2';
const OWN_3 = 'b0000000-0000-4000-8000-0000000000c3';
const FOREIGN = 'b0000000-0000-4000-8000-0000000000c4';
const MISSING = 'b0000000-0000-4000-8000-0000000000c5';

async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-served-receipts-'));
  try { return await withEnv({ GBRAIN_HOME: home }, fn); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

const remote = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } }) as OperationContext;

/** The stdio caller's own writer id, registered under the throwaway home. */
async function stdioWriter(engine: BrainEngine): Promise<string> {
  await registerServeLocalWriters(engine);
  const principal = await requestPrincipalForContext(remote(engine));
  expect(principal.kind).toBe('local_stdio');
  return principal.id;
}

/** A put_page receipt of the stdio writer `writer`, with the authority its own admission would have stored. */
async function ownReceipt(engine: BrainEngine, writer: string, r: Pick<TypedRequest, 'slug' | 'state' | 'errorCode' | 'errorMessage' | 'requestId'>): Promise<void> {
  const source = await engine.readSourceMembership('default');
  const authority = await submissionAuthority(remote(engine), 'put_page', 'default', source!.incarnation, r.slug as string);
  await seedTypedRequest(engine, { ...r, source: 'default', principalKind: 'local_stdio', principalId: writer, authority, intent: { kind: 'put_page', slug: r.slug } });
}

/** The recording proxy: the members called and the typed refusals. */
function watched(engine: BrainEngine) {
  const calls = new Set<string>();
  const refusals: unknown[] = [];
  return { engine: recordingEngine(engine, calls, refusals), calls, refused: () => refusals.map(e => String((e as { message?: unknown }).message ?? e).slice(0, 120)) };
}

const codeOf = (reply: Awaited<ReturnType<typeof remoteCall>>) => (reply.error ? String(reply.body.code ?? reply.body.error ?? reply.text.slice(0, 80)) : null);

parityTest('a remote get_write_request answers the caller\'s own receipt and one not_found for a foreign and a missing id', {
  methods: ['readRequestEffects', 'readLocalWriterRow', 'readWriteRequest'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const writer = await stdioWriter(engine);
  await ownReceipt(engine, writer, { slug: 'notes/own', state: 'committed', requestId: OWN });
  await seedTypedRequest(engine, { source: 'default', slug: 'notes/theirs', state: 'committed', principalId: 'someone-else-example', requestId: FOREIGN });
  const w = watched(engine);
  const own = await remoteCall(w.engine, 'get_write_request', { request_id: OWN });
  const foreign = await remoteCall(w.engine, 'get_write_request', { request_id: FOREIGN });
  const missing = await remoteCall(w.engine, 'get_write_request', { request_id: MISSING });
  const view = {
    own: { error: own.error, state: own.body.state, slug: own.body.slug, operation: own.body.operation, effects: own.body.effects },
    foreign: codeOf(foreign), missing: codeOf(missing), refused: w.refused(),
  };
  expect(view).toEqual({ own: { error: false, state: 'committed', slug: 'notes/own', operation: 'put_page', effects: [] }, foreign: 'not_found', missing: 'not_found', refused: [] });
  expect(foreign.text).toBe(missing.text);
  expect(w.calls.has('readRequestEffects')).toBe(true);
  return view;
}));

parityTest('a remote get_write_request adds the checkpoint timeout hint to a receipt that ended in checkpoint_validation_timeout', {
  methods: ['readRequestIndexStates', 'readRequestEffects'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const writer = await stdioWriter(engine);
  await ownReceipt(engine, writer, { slug: 'notes/synced', state: 'failed', errorCode: CHECKPOINT_VALIDATION_TIMEOUT, errorMessage: 'The checkpoint validation timed out.', requestId: OWN });
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'get_write_request', { request_id: OWN });
  const view = { error: reply.error, state: reply.body.state, detail: reply.body.detail, retries: String(reply.body.suggestion ?? '').includes('gbrain sync --source default'), refused: w.refused() };
  expect(view).toEqual({ error: false, state: 'failed', detail: 'indexes_valid', retries: true, refused: [] });
  expect(w.calls.has('readRequestIndexStates')).toBe(true);
  return view;
}));

parityTest('a remote get_write_request with applied: true carries the watermark and not_written for a failed and a cancelled receipt', {
  methods: ['readWriteWatermarkRow'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const writer = await stdioWriter(engine);
  await ownReceipt(engine, writer, { slug: 'notes/failed', state: 'failed', errorCode: 'internal_error', errorMessage: 'The write failed.', requestId: OWN });
  await ownReceipt(engine, writer, { slug: 'notes/cancelled', state: 'cancelled', errorCode: 'cancelled', errorMessage: 'Cancelled.', requestId: OWN_2 });
  const w = watched(engine);
  const failed = await remoteCall(w.engine, 'get_write_request', { request_id: OWN, applied: true });
  const cancelled = await remoteCall(w.engine, 'get_write_request', { request_id: OWN_2, applied: true });
  const shape = (reply: typeof failed) => ({ error: reply.error, state: reply.body.state, applied: reply.body.applied === undefined ? null : {
    state: reply.body.applied.state, searchable: reply.body.applied.searchable, searchable_yet: reply.body.applied.searchable_yet,
    gap: reply.body.applied.gap, page: reply.body.applied.page,
    watermark: { ...reply.body.applied.watermark, committed_through_request: typeof reply.body.applied.watermark?.committed_through_request === 'number' } } });
  const view = { failed: shape(failed), cancelled: shape(cancelled), refused: w.refused() };
  const settled = (state: string) => ({ error: false, state, applied: { state: 'not_written', searchable: false, searchable_yet: false, gap: { requests_ahead: 0, unembedded_chunks: 0 }, page: null,
    watermark: { source_id: 'default', indexed_through: { commit: null, synced_at: null }, committed_through_request: true, requests_pending: { count: 0, oldest_age_seconds: null } } } });
  expect(view).toEqual({ failed: settled('failed'), cancelled: settled('cancelled'), refused: [] });
  // Every request of the source has settled, so the watermark is the newest sequence: the cancelled receipt's own.
  expect(cancelled.body.applied.watermark.committed_through_request).toBe(cancelled.body.applied.sequence);
  expect(w.calls.has('readWriteWatermarkRow')).toBe(true);
  return view;
}));

parityTest('a remote list_write_requests answers the caller\'s own receipts newest first and none another principal holds', {
  methods: ['listWriteRequestRows', 'readRequestEffects'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const writer = await stdioWriter(engine);
  await ownReceipt(engine, writer, { slug: 'notes/first', state: 'committed', requestId: OWN });
  await seedTypedRequest(engine, { source: 'default', slug: 'notes/theirs', state: 'committed', principalId: 'someone-else-example', requestId: FOREIGN });
  await ownReceipt(engine, writer, { slug: 'notes/second', state: 'failed', errorCode: 'internal_error', errorMessage: 'The write failed.', requestId: OWN_2 });
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'list_write_requests', {});
  const requests = (reply.body.requests ?? []) as Array<Record<string, any>>;
  const view = { error: reply.error, requests: requests.map(r => ({ id: r.request_id, slug: r.slug, state: r.state, effects: r.effects })), next: reply.body.next, refused: w.refused() };
  expect(view).toEqual({ error: false, requests: [
    { id: OWN_2, slug: 'notes/second', state: 'failed', effects: [] },
    { id: OWN, slug: 'notes/first', state: 'committed', effects: [] },
  ], next: null, refused: [] });
  expect(w.calls.has('readRequestEffects')).toBe(true);
  return view;
}));

parityTest('a remote list_write_conflicts groups the source_changed receipts of a live page and carries no request id', {
  methods: ['putPage', 'readDriftConflictBounds', 'listDriftConflictGroups', 'readDriftConflictDetails'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  await engine.putPage('notes/drifted', { type: 'note' as never, title: 'Drifted', compiled_truth: 'A page whose file changed.', timeline: '', frontmatter: {} });
  const conflict = (slug: string, message: string) => seedTypedRequest(engine, { source: 'default', slug, state: 'conflict', errorCode: 'source_changed', errorMessage: message });
  await conflict('notes/drifted', FILE_DRIFT_MESSAGE);
  await conflict('notes/drifted', 'The source changed under the write.');
  // A page that no longer exists is not listed to a remote caller; a committed receipt is the page's last_committed.
  await conflict('notes/gone', FILE_DRIFT_MESSAGE);
  await seedTypedRequest(engine, { source: 'default', slug: 'notes/drifted', state: 'committed' });
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'list_write_conflicts', {});
  const rows = (reply.body.conflicts ?? []) as Array<Record<string, any>>;
  const view = {
    error: reply.error, totals: reply.body.totals, complete: reply.body.complete, next: reply.body.next,
    conflicts: rows.map(r => ({ slug: r.slug, receipts: r.receipts, drift_receipts: r.drift_receipts, producers: r.producers,
      last_committed: r.last_committed ? { has_request_id: 'request_id' in r.last_committed, has_time: typeof r.last_committed.completed_at === 'string' } : null,
      still_present: r.still_present })),
    refused: w.refused(),
  };
  expect(view).toEqual({
    error: false, totals: { slugs: 1, receipts: 2, still_present: 0, checked: 0 }, complete: true, next: null,
    conflicts: [{ slug: 'notes/drifted', receipts: 2, drift_receipts: 1, producers: ['put_page'], last_committed: { has_request_id: false, has_time: true },
      still_present: { value: null, reason: 'remote_caller' } }],
    refused: [],
  });
  for (const member of ['readDriftConflictBounds', 'listDriftConflictGroups', 'readDriftConflictDetails']) expect(w.calls.has(member), member).toBe(true);
  return view;
}));

parityTest('a remote get_write_attribution of a fact answers who wrote it, and finds no fact that does not exist', {
  methods: ['putPage', 'sealChunks', 'insertFacts', 'readRowAttribution'], timeout: 240_000,
}, async (engine: BrainEngine) => {
  await seedNova(engine);
  const { ids } = await engine.insertFacts([{ fact: 'Nova Example attributed fact', kind: 'fact', visibility: 'world', source: 'fence', entity_slug: 'people/nova-example',
    source_markdown_slug: 'people/nova-example', row_num: 1, valid_from: new Date(Date.UTC(2026, 5, 9)) }] as never, { source_id: 'default' });
  const w = watched(engine);
  const found = await remoteCall(w.engine, 'get_write_attribution', { slug: 'people/nova-example', fact: ids[0] });
  const none = await remoteCall(w.engine, 'get_write_attribution', { slug: 'people/nova-example', fact: 987654 });
  const view = {
    found: { error: found.error, kind: found.body.target?.kind, slug: found.body.target?.slug, hasId: typeof found.body.target?.id === 'number', createdKeys: Object.keys(found.body.created ?? {}).sort() },
    none: { error: none.error, code: codeOf(none) },
    refused: w.refused(),
  };
  expect(view.found).toMatchObject({ error: false, kind: 'fact', slug: 'people/nova-example', hasId: true });
  expect(view.none).toEqual({ error: true, code: 'fact_not_found' });
  expect(view.refused).toEqual([]);
  expect(w.calls.has('readRowAttribution')).toBe(true);
  return view;
});
