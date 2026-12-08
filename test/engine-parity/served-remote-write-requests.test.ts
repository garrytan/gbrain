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
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, type ParityBackend } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { seedTypedRequest, type TypedRequest } from '../helpers/persistence-typed-seed.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { CHECKPOINT_VALIDATION_TIMEOUT } from '../../src/core/persistence/checkpoint-validation.ts';
import { FILE_DRIFT_MESSAGE } from '../../src/core/persistence/drift-conflicts.ts';
import { submissionAuthority, authorizeStoredRequest } from '../../src/core/persistence/authority.ts';
import { requestPrincipalForContext } from '../../src/core/persistence/page-mutations.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { addMember, bindCredential, disableMember, enableMember, getMember, removeMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { rawServedPeer } from './served-raw-peer.ts';
import { recordServedCalls } from './rust-arm.ts';
import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { OWNER_RUN_OPERATION } from '../../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { STDIO, remoteCall, seedNova, watched } from './served-remote-read-fixtures.ts';

const { parityTest, arms } = parityArms(testBackends());

type Conn = { request(kind: 'call' | 'fn', member: string, args: unknown[], opts?: { txn: string }): Promise<unknown>; txn(op: 'begin' | 'commit' | 'rollback', opts: { txn?: string }): Promise<unknown> };

/**
 * Served routes only: each of `frames` sent as a raw remote client call frame, outside a transaction and inside one the client
 * holds, ends in the same typed engine_capability_missing refusal, so the member lookups of a whole operation were not opened as
 * served reads. The control that the frame is well formed is the in-process answer on the other arms (the member runs there).
 */
async function rawFrameOutcomes(engine: BrainEngine, frames: Array<[string, unknown[]]>): Promise<Record<string, string>> {
  const conn = servedConnectionOf(engine) as unknown as Conn;
  const outcome = async (member: string, args: unknown[], txn?: string): Promise<string> => {
    try { await withRemoteCaller(true, () => conn.request('call', member, args, txn === undefined ? undefined : { txn })); return 'ok'; }
    catch (error) { return (error as { code?: string }).code ?? 'error'; }
  };
  const seen: Record<string, string> = {};
  for (const [member, args] of frames) seen[`${member} outside`] = await outcome(member, args);
  const ref = String(await conn.txn('begin', {}));
  try { for (const [member, args] of frames) seen[`${member} inside`] = await outcome(member, args, ref); }
  finally { await conn.txn('rollback', { txn: ref }).catch(() => undefined); }
  return seen;
}

/**
 * Whether the client process itself sends the receipt members of get_write_request and list_write_requests: on a served
 * route both operations cross whole (served/remote-whole-ops.ts), so the brain server reads the receipt, effect, index and
 * watermark members and the client sends none of them (its member lookups, readLiveMember among them, never leave the server).
 */
const sentByClient = (backend: ParityBackend): boolean => !(backend === 'rust' && rustServedRequested());

/**
 * What the same two callers get in process, pinned (the served route must give exactly this, never more): a member who is not the
 * owner reads none of the stdio writer's receipts (not_found, the same text as a missing id; an empty list, also for another source),
 * and a token bound to no member is refused with requester_scope_required on every call.
 */
const NO_MORE_THAN_IN_PROCESS = {
  refused: [],
  seen: {
    'non-owner member': { get: 'not_found', missing: 'not_found', sameText: true, listed: [], elsewhere: [] },
    'unbound token': { get: 'requester_scope_required', missing: 'requester_scope_required', sameText: true,
      listed: expect.stringContaining('requester_scope_required'), elsewhere: 'requester_scope_required' },
  },
};
const OWN = 'b0000000-0000-4000-8000-0000000000c1';
const OWN_2 = 'b0000000-0000-4000-8000-0000000000c2';
const OWN_3 = 'b0000000-0000-4000-8000-0000000000c3';
const OWN_4 = 'b0000000-0000-4000-8000-0000000000c6';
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

const codeOf = (reply: Awaited<ReturnType<typeof remoteCall>>) => (reply.error ? String(reply.body.code ?? reply.body.error ?? reply.text.slice(0, 80)) : null);

/** alice-example owns the brain (a no-op once it does); dana-member is a member who does not. */
async function ensureMembers(engine: BrainEngine): Promise<void> {
  if ((await getMember(engine, 'alice-example')) === null) { await addMember(engine, 'alice-example'); await setOwner(engine, 'alice-example'); }
  if ((await getMember(engine, 'dana-member')) === null) await addMember(engine, 'dana-member');
}

/** A legacy token of `scopes` on the default source, bound to `member` when given, as the server verifies it (the verified grant). */
async function tokenAuth(engine: BrainEngine, name: string, member: string | null): Promise<Record<string, unknown>> {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  if (member !== null) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as Record<string, unknown>;
}

/** A token caller (read, write) bound to `member`: its dispatch context and the verified grant whose principal owns its receipts. */
async function tokenCaller(engine: BrainEngine, name: string, member: string | null): Promise<{ ctx: Record<string, unknown>; auth: Record<string, unknown> }> {
  await ensureMembers(engine);
  const auth = await tokenAuth(engine, name, member);
  return { ctx: { ...STDIO, transport: 'http', auth }, auth };
}

/** A put_page receipt of the token caller `who`, with the authority its own admission would have stored (its principal is the token's). */
async function tokenReceipt(engine: BrainEngine, who: { auth: Record<string, unknown> }, r: Pick<TypedRequest, 'slug' | 'state' | 'errorCode' | 'errorMessage' | 'requestId'>): Promise<void> {
  const source = await engine.readSourceMembership('default');
  const principal = who.auth.principal as { kind: 'legacy_token'; id: string };
  const authority = await submissionAuthority({ ...remote(engine), auth: who.auth } as unknown as OperationContext, 'put_page', 'default', source!.incarnation, r.slug as string);
  await seedTypedRequest(engine, { ...r, source: 'default', principalKind: principal.kind, principalId: principal.id, authority, intent: { kind: 'put_page', slug: r.slug } });
}

test('L3 credential rebound to another enabled member cannot inherit its queued receipt', async () => {
  for (const arm of arms()) await inFreshHome(async () => {
    const engine = arm.engine;
    await addMember(engine, 'rebound-member');
    const rebound = await tokenCaller(engine, 'token-rebound-member', 'alice-example');
    await tokenReceipt(engine, rebound, { slug: 'notes/rebound', state: 'queued', requestId: OWN_3 });
    const id = (rebound.auth.principal as { id: string }).id;
    await bindCredential(engine, { kind: 'token', id }, { member: 'rebound-member' });
    const answers = await Promise.all([
      remoteCall(engine, 'get_write_request', { request_id: OWN_3 }, rebound.ctx),
      remoteCall(engine, 'list_write_requests', {}, rebound.ctx),
      remoteCall(engine, 'cancel_write_request', { request_id: OWN_3 }, rebound.ctx),
    ]);
    // The snapshot no longer matches the stored binding, so it is nobody: the reads stop at the requester-scope gate
    // (access/caller.ts memberIdentityFor) and the cancel finds no receipt of its own.
    expect(answers.map(codeOf)).toEqual(['requester_scope_required', 'requester_scope_required', 'not_found']);
    expect(answers[1].body.requests).toBeUndefined();
    expect((await engine.readWriteRequest('legacy_token', id, OWN_3))?.state).toBe('queued');
  });
}, 240_000);

// Value: protects=receipt ownership follows the admitted member, not a reusable credential id; fails_when=a rebound credential reads or cancels the former member's request; why_new=existing cases only change the page readers or the credential's live status.
test('credential binding at receipt admission survives get list cancel and stored authorization', async () => {
  const failures: unknown[] = [];
  for (const arm of arms()) try { await inFreshHome(async () => {
    const engine = arm.engine;
    const me = await tokenCaller(engine, 'receipt-binding-example', 'alice-example');
    const target = { kind: 'token' as const, id: (me.auth.principal as { id: string }).id };
    await tokenReceipt(engine, me, { slug: 'notes/binding', state: 'queued', requestId: OWN_4 });
    const row = (await engine.readWriteRequest('legacy_token', target.id, OWN_4))!;
    const read = async () => {
      const get = await remoteCall(engine, 'get_write_request', { request_id: OWN_4 }, me.ctx);
      const list = await remoteCall(engine, 'list_write_requests', {}, me.ctx);
      return { get: codeOf(get), ids: (list.body.requests ?? []).map((r: { request_id: string }) => r.request_id) };
    };
    expect(await read()).toEqual({ get: null, ids: [OWN_4] });
    await bindCredential(engine, target, { member: 'dana-member' });
    expect(await read()).toEqual({ get: 'requester_scope_required', ids: [] });
    const cancel = await remoteCall(engine, 'cancel_write_request', { request_id: OWN_4 }, me.ctx);
    expect(codeOf(cancel)).toBe('not_found');
    await expect(authorizeStoredRequest(engine, row)).rejects.toMatchObject({ code: 'permission_denied' });
    expect((await engine.readWriteRequest('legacy_token', target.id, OWN_4))?.state).toBe('queued');
    // Identity equality, not binding history: an unbound interval hides it; restoring the original member restores access.
    await bindCredential(engine, target, { member: null });
    await expect(authorizeStoredRequest(engine, row)).rejects.toMatchObject({ code: 'permission_denied' });
    await bindCredential(engine, target, { member: 'alice-example' });
    expect(await read()).toEqual({ get: null, ids: [OWN_4] });
    await authorizeStoredRequest(engine, row);
    // Old rows without a binding fail closed for a credential that is bound now.
    const legacy = structuredClone(row);
    delete legacy.authority.boundMember;
    await expect(authorizeStoredRequest(engine, legacy)).rejects.toMatchObject({ code: 'permission_denied' });
    const restored = await remoteCall(engine, 'cancel_write_request', { request_id: OWN_4, dry_run: true }, me.ctx);
    expect(codeOf(restored)).toBeNull();
    expect(restored.body.action).toBe('cancel_write_request');
  }); console.log(`binding arm ${arm.backend}: PASS`); } catch (error) { console.error(`binding arm ${arm.backend}: FAIL`, error); failures.push(error); }
  expect(failures).toEqual([]);
}, 240_000);

parityTest('a remote get_write_request answers the caller\'s own receipt and one not_found for a foreign and a missing id', {
  methods: ['readRequestEffects', 'readWriteRequest'], timeout: 240_000,
}, (engine: BrainEngine, backend: ParityBackend) => inFreshHome(async () => {
  const me = await tokenCaller(engine, 'token-alice-example', 'alice-example');
  await tokenReceipt(engine, me, { slug: 'notes/own', state: 'committed', requestId: OWN });
  await seedTypedRequest(engine, { source: 'default', slug: 'notes/theirs', state: 'committed', principalId: 'someone-else-example', requestId: FOREIGN });
  const w = watched(engine);
  const own = await remoteCall(w.engine, 'get_write_request', { request_id: OWN }, me.ctx);
  const foreign = await remoteCall(w.engine, 'get_write_request', { request_id: FOREIGN }, me.ctx);
  const missing = await remoteCall(w.engine, 'get_write_request', { request_id: MISSING }, me.ctx);
  const view = {
    own: { error: own.error, state: own.body.state, slug: own.body.slug, operation: own.body.operation, effects: own.body.effects },
    foreign: codeOf(foreign), missing: codeOf(missing), refused: w.refused(),
  };
  expect(view).toEqual({ own: { error: false, state: 'committed', slug: 'notes/own', operation: 'put_page', effects: [] }, foreign: 'not_found', missing: 'not_found', refused: [] });
  expect(foreign.text).toBe(missing.text);
  expect(w.calls.has('readRequestEffects')).toBe(sentByClient(backend));
  return view;
}));

parityTest('a remote get_write_request adds the checkpoint timeout hint to a receipt that ended in checkpoint_validation_timeout', {
  methods: ['readRequestIndexStates', 'readRequestEffects'], timeout: 240_000,
}, (engine: BrainEngine, backend: ParityBackend) => inFreshHome(async () => {
  const me = await tokenCaller(engine, 'token-alice-example', 'alice-example');
  await tokenReceipt(engine, me, { slug: 'notes/synced', state: 'failed', errorCode: CHECKPOINT_VALIDATION_TIMEOUT, errorMessage: 'The checkpoint validation timed out.', requestId: OWN });
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'get_write_request', { request_id: OWN }, me.ctx);
  const view = { error: reply.error, state: reply.body.state, detail: reply.body.detail, retries: String(reply.body.suggestion ?? '').includes('gbrain sync --source default'), refused: w.refused() };
  expect(view).toEqual({ error: false, state: 'failed', detail: 'indexes_valid', retries: true, refused: [] });
  expect(w.calls.has('readRequestIndexStates')).toBe(sentByClient(backend));
  return view;
}));

parityTest('a remote get_write_request with applied: true carries the watermark and not_written for a failed and a cancelled receipt', {
  methods: ['readWriteWatermarkRow'], timeout: 240_000,
}, (engine: BrainEngine, backend: ParityBackend) => inFreshHome(async () => {
  const me = await tokenCaller(engine, 'token-alice-example', 'alice-example');
  await tokenReceipt(engine, me, { slug: 'notes/failed', state: 'failed', errorCode: 'internal_error', errorMessage: 'The write failed.', requestId: OWN });
  await tokenReceipt(engine, me, { slug: 'notes/cancelled', state: 'cancelled', errorCode: 'cancelled', errorMessage: 'Cancelled.', requestId: OWN_2 });
  const w = watched(engine);
  const failed = await remoteCall(w.engine, 'get_write_request', { request_id: OWN, applied: true }, me.ctx);
  const cancelled = await remoteCall(w.engine, 'get_write_request', { request_id: OWN_2, applied: true }, me.ctx);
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
  expect(w.calls.has('readWriteWatermarkRow')).toBe(sentByClient(backend));
  return view;
}));

parityTest('a disabled or removed bound token cannot read, list, or cancel its own receipt with stale verified auth', {
  methods: ['readWriteRequest', 'readCredentialMemberId', 'readLiveMember'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const disabled = await tokenCaller(engine, 'token-disabled-member', 'alice-example');
  await tokenReceipt(engine, disabled, { slug: 'notes/disabled', state: 'queued', requestId: OWN });
  await disableMember(engine, 'alice-example');
  try {
    const answers = await Promise.all([
      remoteCall(engine, 'get_write_request', { request_id: OWN }, disabled.ctx),
      remoteCall(engine, 'list_write_requests', {}, disabled.ctx),
      remoteCall(engine, 'cancel_write_request', { request_id: OWN }, disabled.ctx),
    ]);
    expect(answers.map(codeOf)).toEqual(['permission_denied', 'permission_denied', 'permission_denied']);
    expect((await engine.readWriteRequest((disabled.auth.principal as { kind: string }).kind, (disabled.auth.principal as { id: string }).id, OWN))?.state).toBe('queued');
  } finally { await enableMember(engine, 'alice-example'); }

  await addMember(engine, 'removed-member');
  const removed = await tokenCaller(engine, 'token-removed-member', 'removed-member');
  await tokenReceipt(engine, removed, { slug: 'notes/removed', state: 'queued', requestId: OWN_2 });
  await removeMember(engine, 'removed-member');
  const answers = await Promise.all([
    remoteCall(engine, 'get_write_request', { request_id: OWN_2 }, removed.ctx),
    remoteCall(engine, 'list_write_requests', {}, removed.ctx),
    remoteCall(engine, 'cancel_write_request', { request_id: OWN_2 }, removed.ctx),
  ]);
  // A removed member's credential has no stored binding left, so its reads stop at the requester-scope gate.
  expect(answers.map(codeOf)).toEqual(['requester_scope_required', 'requester_scope_required', 'permission_denied']);
  expect((await engine.readWriteRequest((removed.auth.principal as { kind: string }).kind, (removed.auth.principal as { id: string }).id, OWN_2))?.state).toBe('queued');

  return { disabled: 3, removed: 3 };
}));

parityTest('a remote list_write_requests answers the caller\'s own receipts newest first and none another principal holds', {
  methods: ['listWriteRequestRows', 'readRequestEffects'], timeout: 240_000,
}, (engine: BrainEngine, backend: ParityBackend) => inFreshHome(async () => {
  const me = await tokenCaller(engine, 'token-alice-example', 'alice-example');
  await tokenReceipt(engine, me, { slug: 'notes/first', state: 'committed', requestId: OWN });
  await seedTypedRequest(engine, { source: 'default', slug: 'notes/theirs', state: 'committed', principalId: 'someone-else-example', requestId: FOREIGN });
  await tokenReceipt(engine, me, { slug: 'notes/second', state: 'failed', errorCode: 'internal_error', errorMessage: 'The write failed.', requestId: OWN_2 });
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'list_write_requests', {}, me.ctx);
  const requests = (reply.body.requests ?? []) as Array<Record<string, any>>;
  const view = { error: reply.error, requests: requests.map(r => ({ id: r.request_id, slug: r.slug, state: r.state, effects: r.effects })), next: reply.body.next, refused: w.refused() };
  expect(view).toEqual({ error: false, requests: [
    { id: OWN_2, slug: 'notes/second', state: 'failed', effects: [] },
    { id: OWN, slug: 'notes/first', state: 'committed', effects: [] },
  ], next: null, refused: [] });
  expect(w.calls.has('readRequestEffects')).toBe(sentByClient(backend));
  return view;
}));

parityTest('a remote non-owner member token and a token bound to no member read none of the stdio writer\'s receipts: no more than the same caller in process', {
  methods: ['readWriteRequest', 'listWriteRequestRows'], timeout: 240_000,
}, (engine: BrainEngine, backend: ParityBackend) => inFreshHome(async () => {
  const writer = await stdioWriter(engine);
  await ownReceipt(engine, writer, { slug: 'notes/own', state: 'committed', requestId: OWN });
  await ensureMembers(engine);
  const nonOwner = { ...STDIO, transport: 'http', auth: await tokenAuth(engine, 'token-dana-member', 'dana-member') };
  const unbound = { ...STDIO, transport: 'http', auth: await tokenAuth(engine, 'token-unbound-bob-example', null) };
  const w = watched(engine);
  const seen: Record<string, unknown> = {};
  for (const [who, ctx] of [['non-owner member', nonOwner], ['unbound token', unbound]] as const) {
    const get = await remoteCall(w.engine, 'get_write_request', { request_id: OWN }, ctx);
    const missing = await remoteCall(w.engine, 'get_write_request', { request_id: MISSING }, ctx);
    const list = await remoteCall(w.engine, 'list_write_requests', {}, ctx);
    const elsewhere = await remoteCall(w.engine, 'list_write_requests', { source_id: 'widget-co' }, ctx);
    expect(JSON.stringify([get.text, list.text, elsewhere.text])).not.toContain('notes/own');
    seen[who] = { get: codeOf(get), missing: codeOf(missing), sameText: get.text === missing.text, listed: list.body.requests ?? list.text.slice(0, 80),
      elsewhere: elsewhere.error ? codeOf(elsewhere) : elsewhere.body.requests ?? null };
  }
  const view = { seen, refused: w.refused() };
  expect(view).toEqual(NO_MORE_THAN_IN_PROCESS);
  expect(w.calls.has('readWriteRequest')).toBe(sentByClient(backend));
  return view;
}));

test('the member lookups behind get_write_request and list_write_requests are not served reads: a raw remote readLiveMember frame still refuses, in and out of a held transaction', async () => {
  for (const arm of arms()) {
    if (arm.backend !== 'rust' || !rustServedRequested()) continue;
    const seen = await rawFrameOutcomes(arm.engine, [['readLiveMember', ['token', 'token-dana-member']]]);
    const refused = 'engine_capability_missing';
    expect(seen).toEqual({ 'readLiveMember outside': refused, 'readLiveMember inside': refused });
  }
}, 240_000);

const STDIO_OWN = 'b0000000-0000-4000-8000-0000000000d1';
const RECEIPT_MEMBERS = ['readWriteRequest', 'listWriteRequestRows', 'readRequestEffects', 'readLocalWriterRow'];

/** What a raw remote whole-operation frame (no claim: a null `auth`, or no claim object at all) ends in on the served wire. */
async function rawWholeOutcome(engine: BrainEngine, name: string, params: Record<string, unknown>, claim: unknown[]): Promise<Record<string, unknown>> {
  const conn = servedConnectionOf(engine) as unknown as Conn;
  const context = { sourceId: 'default', transport: 'stdio', admissionOrigin: 'interactive' };
  try {
    const value = await withRemoteCaller(true, () => conn.request('fn', OWNER_RUN_OPERATION, [name, params, context, ...claim]));
    return { ok: true, text: JSON.stringify(value ?? null) };
  } catch (error) { const e = error as { code?: string; reason?: string }; return { ok: false, code: e.code, reason: e.reason }; }
}

// Value: protects=a served client never lets a caller with no credential read receipts: the brain server would resolve that caller as ITS OWN stdio writer (or its configured stdio member) and answer another installation's receipts; fails_when=a no-claim or explicit-stdio-member receipt read crosses and answers, or a raw whole frame with no claim runs on the server; why_new=the crossing sent no-claim stdio callers whole, and the harness client and owner share one persistence home, so no test told the two registrations apart
test('on a served client a caller with no credential, and a stdio caller naming a member, are refused every receipt read; in process the stdio caller still reads its own receipts', async () => {
  const refusal = { error: true, code: 'permission_denied', reason: 'credential_required', leaked: false };
  const seen: Record<string, unknown> = {};
  for (const arm of arms()) await inFreshHome(async () => {
    const served = arm.backend === 'rust' && rustServedRequested();
    const engine = arm.engine;
    // On the harness the client and the owner share this one home: the writer registered here stands for the SERVER's stdio writer,
    // and the caller below stands for a stdio client of another machine, which has no credential the server could check.
    const writer = await stdioWriter(engine);
    await ownReceipt(engine, writer, { slug: 'notes/stdio-own', state: 'committed', requestId: STDIO_OWN });
    const w = watched(engine);
    const asked = async (ctx: Record<string, unknown>) => {
      const out: Record<string, unknown> = {};
      for (const [op, params] of [['get_write_request', { request_id: STDIO_OWN }], ['list_write_requests', {}]] as const) {
        const reply = await remoteCall(w.engine, op, params, ctx);
        out[op] = { error: reply.error, code: reply.error ? String(reply.body.code ?? reply.body.error) : null, reason: reply.body.reason ?? null, leaked: reply.text.includes('notes/stdio-own') };
      }
      return out;
    };
    const bare = await asked(STDIO);
    const named = await asked({ ...STDIO, stdioMember: 'dana-member' });
    if (!served) {
      expect(bare).toMatchObject({ get_write_request: { error: false, leaked: true }, list_write_requests: { error: false, leaked: true } });
      return;
    }
    seen[`${arm.backend} bare`] = bare; seen[`${arm.backend} named`] = named;
    for (const op of ['get_write_request', 'list_write_requests']) {
      expect({ [`bare ${op}`]: bare[op], [`named ${op}`]: named[op] }).toEqual({ [`bare ${op}`]: refusal, [`named ${op}`]: refusal });
    }
    // The client refused before it sent any receipt member, and a raw frame with no claim is refused by the server itself.
    expect(RECEIPT_MEMBERS.filter(m => w.calls.has(m))).toEqual([]);
    for (const claim of [[{ auth: null }], [], [{}]]) {
      for (const [op, params] of [['get_write_request', { request_id: STDIO_OWN }], ['list_write_requests', {}]] as const) {
        const outcome = await rawWholeOutcome(engine, op, params, claim);
        expect({ op, claim: claim.length, outcome }).toEqual({ op, claim: claim.length, outcome: { ok: false, code: 'permission_denied', reason: 'credential_required' } });
      }
    }
    // A grant with write scope and NO credential principal (omitted, null or malformed) is not a credential either: it would resolve to the
    // server's stdio writer the same way (receipt lookup, verifyRemoteClaim returns early for it), so every such frame is refused too.
    const scopes = ['read', 'write'];
    const principals: Array<[string, Record<string, unknown>]> = [
      ['omitted', {}], ['null', { principal: null }], ['empty', { principal: {} }], ['no id', { principal: { kind: 'legacy_token' } }],
      ['stdio writer', { principal: { kind: 'local_stdio', id: writer } }], ['string', { principal: `local_stdio:${writer}` }],
    ];
    for (const [label, extra] of principals) {
      for (const [op, params] of [['get_write_request', { request_id: STDIO_OWN }], ['list_write_requests', {}]] as const) {
        const outcome = await rawWholeOutcome(engine, op, params, [{ auth: { token: '', clientId: 'relay', scopes, ...extra } }]);
        expect({ op, principal: label, outcome }).toEqual({ op, principal: label, outcome: { ok: false, code: 'permission_denied', reason: 'credential_required' } });
      }
    }
  });
}, 240_000);

parityTest('a token caller reads its own receipt on a page it may read, and once the page is no longer readable to it the same receipt is not_found and unlisted (the per-page fence, not only the principal-keyed lookup)', {
  methods: ['readWriteRequest', 'listWriteRequestRows'], timeout: 240_000,
}, (engine: BrainEngine) => inFreshHome(async () => {
  const dana = await tokenCaller(engine, 'token-dana-member', 'dana-member');
  const page = (frontmatter: Record<string, unknown>) => engine.putPage('notes/dana-page', { type: 'note' as never, title: 'Dana page', compiled_truth: 'A page dana-member writes.', timeline: '', frontmatter });
  await page({});
  await tokenReceipt(engine, dana, { slug: 'notes/dana-page', state: 'committed', requestId: OWN });
  const read = async () => {
    const get = await remoteCall(engine, 'get_write_request', { request_id: OWN }, dana.ctx);
    const list = await remoteCall(engine, 'list_write_requests', {}, dana.ctx);
    return { get: get.error ? codeOf(get) : get.body.state, listed: (list.body.requests ?? []).map((r: { request_id: string }) => r.request_id) };
  };
  const readable = await read();
  // The receipt is the caller's own (same principal) throughout; only the page's readers change, to alice-example alone.
  await page({ readable_by: ['alice-example'] });
  const unreadable = await read();
  const view = { readable, unreadable };
  expect(view).toEqual({ readable: { get: 'committed', listed: [OWN] }, unreadable: { get: 'not_found', listed: [] } });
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

// Value: protects=unbound single-user stored authority has no new JSON key; fails_when=admission writes boundMember:null; why_new=rebind fixtures all bind a member.
test('unbound-token receipt authority JSON retains the pre-binding shape', async () => {
  for (const arm of arms()) await inFreshHome(async () => {
    const me = await tokenCaller(arm.engine, 'unbound-shape-example', null);
    await tokenReceipt(arm.engine, me, { slug: 'notes/unbound-shape', state: 'queued', requestId: OWN_4 });
    const row = (await arm.engine.readWriteRequest('legacy_token', (me.auth.principal as { id: string }).id, OWN_4))!;
    const { boundMember, ...priorShape } = row.authority;
    expect(JSON.stringify(row.authority)).toBe(JSON.stringify(priorShape));
    expect(boundMember).toBeUndefined();
  });
}, 240_000);

// T-C3: the raw member frame the served client refuses before sending (served/client.ts request) is refused by the
// server itself too, and the owner member never runs (recordServedCalls): a client that skipped its own check gains nothing.
test('T-C3 the server itself refuses the raw readLiveMember frame and the owner never runs it', async () => {
  for (const arm of arms()) {
    if (arm.backend !== 'rust' || !rustServedRequested()) continue;
    const engine = arm.engine;
    const peer = await rawServedPeer(engine);
    expect(peer).toBeDefined();
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    recordServedCalls(engine, calls, refusals);
    try {
      const answers: string[] = [];
      for (const [member, args] of [['readLiveMember', ['token', 'token-dana-member']]] as Array<[string, unknown[]]>) {
        const answer = await peer!.call(member, args);
        answers.push(answer.ok ? 'ok' : answer.code ?? 'error');
      }
      expect(answers.every(code => code === 'engine_capability_missing')).toBe(true);
      expect(calls.size).toBe(0);
    } finally {
      peer!.close();
      recordServedCalls(engine, new Set(), []);
    }
  }
}, 240_000);
