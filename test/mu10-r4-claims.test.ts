/** Round-4 caller authority regressions. SQL/embedded run the same verifier; served routes send the whole wire call. */
import { expect, test } from 'bun:test';
import { parityArms, resetArm, createSource } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { servedOwnerOf } from './engine-parity/rust-arm.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { verifyRemoteClaim } from '../src/core/rust-engine/served/remote-claim.ts';
import { operationsByName } from '../src/core/operations.ts';
import { addMember, addGroup, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { withCallerAccess, withoutCallerAccess, callerAccessRecord, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { assertCallerSnapshotLive, submissionAuthority } from '../src/core/persistence/authority.ts';
import { seedTypedRequest } from './helpers/persistence-typed-seed.ts';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const { arms } = parityArms(testBackends());
const SRC = 'work';
const OWNER = 'alice-example';
const OTHER = 'bob-example';

type Fixture = { engine: BrainEngine; store: BrainEngine; auth: AuthInfo };
async function fixture(engine: BrainEngine, backend: 'pglite' | 'postgres' | 'rust', kind: 'token' | 'client' = 'token', bound = true, privateGranted = false): Promise<Fixture> {
  const store = (servedOwnerOf(engine) as BrainEngine | undefined) ?? engine;
  await createSource(store, backend, SRC);
  await addMember(store, OWNER);
  await addMember(store, OTHER);
  await setOwner(store, OWNER);
  await store.setConfig('mcp.publish_skills', 'true');
  let id: string;
  if (kind === 'token') id = (await mintLegacyToken(store, { name: 'round-four', scopes: ['read', 'write'], sourceGrant: [SRC], takesHolders: ['world'], ...(allowedOperations ? { allowedOperations } : {}) })).id;
  else { id = 'round-four-client'; await store.insertOauthClient({ client_id: id, client_name: id, scope: 'read write', source_id: SRC, ...(allowedOperations ? { allowed_operations: allowedOperations } : {}), ...(privateGranted ? { private_pages: 'granted_sources', private_facts: 'granted_sources' } : {}) } as never); }
  if (bound) await bindCredential(store, { kind, id }, { member: OWNER });
  return { engine, store, auth: { token: '', clientId: id, principal: { kind: kind === 'token' ? 'legacy_token' : 'oauth_client', id },
    scopes: ['read', 'write'], sourceId: SRC, allowedSources: [SRC], member: bound ? { id: OWNER, groups: [] } : null } as AuthInfo };
}

type Patchable = 'readOauthClient' | 'readAccessTokenWriteGrant' | 'readLiveMember';

/** Run `run` with one store member wrapped on the engine the claim check reads (the served owner's engine on a served arm). */
async function patchAround<T>(f: Fixture, method: Patchable, wrap: (orig: (...args: never[]) => Promise<unknown>) => (...args: never[]) => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const target = (servedConnectionOf(f.engine) ? servedOwnerOf(f.engine) : f.engine) as BrainEngine;
  const slot = target as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const hadOwn = Object.prototype.hasOwnProperty.call(slot, method);
  const own = slot[method];
  const orig = own!.bind(target);
  slot[method] = wrap(orig);
  try { return await run(); } finally { if (hadOwn) slot[method] = own!; else delete slot[method]; }
}

async function record(f: Fixture): Promise<CallerAccess> {
  const access = await remoteCallerAccess(f.store, f.auth, undefined, 'http', null, undefined, true);
  return withCallerAccess(access, () => callerAccessRecord()!);
}

type Conn = { request(kind: 'call' | 'fn', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown> };

async function check(f: Fixture, auth: AuthInfo, access: CallerAccess | null, name = 'list_skills', params: Record<string, unknown> = { schema_version: 2 }): Promise<unknown> {
  const conn = servedConnectionOf(f.engine) as Conn | null;
  const run = () => withRemoteCaller(true, async () => {
    if (conn) return conn.request('fn', OWNER_RUN_OPERATION, [name, params, { sourceId: SRC }, { auth, transport: 'http', sourceId: SRC }]);
    return verifyRemoteClaim(f.engine, name, operationsByName[name]!, auth, 'http');
  });
  return access === null ? withoutCallerAccess(run) : withCallerAccess(access, run);
}

async function denied(fn: () => Promise<unknown>, reason = 'member_mismatch') {
  let error: unknown;
  try { await fn(); } catch (e) { error = e; }
  expect(error).toMatchObject({ code: 'permission_denied', reason });
}

async function onArms(run: (arm: ReturnType<typeof arms>[number]) => Promise<void>) {
  const failures: unknown[] = [];
  for (const arm of arms()) {
    try { await run(arm); console.error(`[mu10-r4 ${arm.backend}] PASS`); }
    catch (error) { console.error(`[mu10-r4 ${arm.backend}] FAIL`, error); failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} engine arms failed`);
}

for (const kind of ['token', 'client'] as const) {
  test(`N3-1 ${kind}: a valid narrowed record remains narrow; unchanged calls do not warn`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const access = await record(f);
      const narrowed = { ...access, ownerReads: false, owner: false, hidePrivate: true, lineage: false, ownerReadsRestricted: false, audienceKindMembers: [] };
      const result = await check(f, f.auth, narrowed) as { access?: CallerAccess; logs?: Array<[string, string]> };
      if (servedConnectionOf(f.engine)) expect(result.logs?.filter(([level]) => level === 'warn')).toEqual([]);
      else expect(result.access).toEqual(narrowed);
    });
  });
  test(`N3-1 ${kind}: narrowed owner cannot overwrite a private page`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      await f.store.putPage('notes/owner-secret', { type: 'note', title: 'Secret', compiled_truth: 'Keep unchanged.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      const page = await f.store.getPage('notes/owner-secret', { sourceId: SRC });
      const access = { ...await record(f), owner: false, ownerReads: false, hidePrivate: true, lineage: false, ownerReadsRestricted: false, audienceKindMembers: [] };
      const params = { slug: 'notes/owner-secret', content: '---\ntitle: Secret\n---\nChanged.', expected_revision: page!.knowledge_revision };
      let refused = false;
      try {
        const result = servedConnectionOf(f.engine) ? await check(f, f.auth, access, 'put_page', params)
          : await withCallerAccess(access, () => operationsByName.put_page!.handler({ engine: f.engine, auth: f.auth, remote: true, sourceId: SRC,
            config: {}, dryRun: false, writeWaitMs: 5000, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, params));
        refused = /permission_denied|page_not_found|not_found/.test(JSON.stringify(result));
      } catch (error) { refused = ['permission_denied', 'page_not_found', 'not_found'].includes((error as { code: string }).code); }
      expect(refused).toBe(true);
      expect((await f.store.getPage('notes/owner-secret', { sourceId: SRC }))!.compiled_truth).toBe('Keep unchanged.');
    });
  });
  test(`N3-1 ${kind}: an honest record-less call emits no replacement warning`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const result = (await check(f, f.auth, null)) as { access?: unknown; logs?: Array<[string, string]> };
      if (servedConnectionOf(f.engine)) expect(result.logs?.filter(([level]) => level === 'warn')).toEqual([]);
      else expect(result && typeof result === 'object').toBe(true);
    });
  });
  test(`N3-2 ${kind}: explicit null/null binding succeeds but a forged owner record refuses`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind, false);
      const access = await record(f);
      await check(f, f.auth, access);
      await denied(() => check(f, f.auth, { ...access, owner: true, ownerReads: true }), 'access_mismatch');
    });
  });
  test(`N3-3 ${kind}: group additions and removals refuse with and without a record`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const before = await record(f);
      await addGroup(f.store, 'team-example', [OWNER]);
      for (const access of [before, null]) await denied(() => check(f, f.auth, access));
      const current = { ...f.auth, member: { id: OWNER, groups: ['team-example'] } } as AuthInfo;
      await f.store.removeAccessGroupMembers('team-example', [OWNER]);
      for (const access of [before, null]) await denied(() => check(f, current, access));
    });
  });
  test(`C3-10 ${kind}: omitted member cannot become the replacement owner`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const omitted = { ...f.auth }; delete omitted.member;
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      // A remote frame with no member claim is refused on every arm; a trusted-local call without one keeps its early return.
      await denied(() => check(f, omitted, null));
      const local = { engine: f.engine, auth: omitted, remote: false } as unknown as OperationContext;
      await assertCallerSnapshotLive(local);
      const remote = { engine: f.engine, auth: omitted, remote: true } as unknown as OperationContext;
      await denied(() => assertCallerSnapshotLive(remote));
    });
  });
  test(`R1 ${kind}: a falsy non-boolean hidePrivate flag cannot disable private-page filtering`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      await f.store.putPage('notes/owner-secret', { type: 'note', title: 'Secret', compiled_truth: 'Keep unchanged.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      // A plain member's stored record keeps private pages hidden, so a claimed record with
      // hidePrivate: 0 (falsy, not the boolean false) is a widening the check used to miss.
      const memberAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      const own = await record({ ...f, auth: memberAuth });
      const widens = { ...own, owner: false, ownerReads: false, lineage: false, ownerReadsRestricted: false, audienceKindMembers: [] } as unknown as CallerAccess;
      (widens as unknown as { hidePrivate: number }).hidePrivate = 0;
      await denied(() => check(f, memberAuth, widens, 'list_skills'), 'access_mismatch');
      expect((await f.store.getPage('notes/owner-secret', { sourceId: SRC }))!.compiled_truth).toBe('Keep unchanged.');
    });
  });
  test(`N3-9 ${kind}: malformed member claims produce the typed authority refusal`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      for (const member of [false, 0, '', [], {}, { id: OWNER, groups: [4] }, { id: OWNER }, { id: '', groups: [] }]) {
        const auth = { ...f.auth, member } as unknown as AuthInfo;
        await denied(() => check(f, auth, null));
        if (!servedConnectionOf(f.engine)) await denied(() => assertCallerSnapshotLive({ engine: f.engine, auth, remote: true } as OperationContext));
      }
    });
  });
  test(`C3-2 ${kind}: a stored private-source grant reads the private page it names`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind, true, true);
      if (kind === 'token') {
        await f.store.writeAccessTokenPrivateGrant(f.auth.principal!.id, 'private_pages', 'granted_sources');
        await f.store.writeAccessTokenPrivateGrant(f.auth.principal!.id, 'private_facts', 'granted_sources');
      }
      await f.store.putPage('notes/owner-secret', { type: 'note', title: 'Secret', compiled_truth: 'Member may read.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      // The credential belongs to a plain member, so only the stored grant can expose the private page.
      const memberAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      const base = await record({ ...f, auth: memberAuth });
      const access = { ...base, privateReadableSources: [SRC], privateFactSources: [SRC] };
      // The fix under test: a whole-op frame whose record carries the stored grant's private sources is accepted.
      await check(f, memberAuth, access);
      // Control: the same credential reads the private page through the ordinary read path (MCP dispatch on served arms),
      // carrying the private_pages/private_facts fields token verification would set from the same stored grant.
      const dispatchAuth = { ...memberAuth, privatePages: { mode: 'granted_sources', sources: [SRC] }, privateFacts: { mode: 'granted_sources', sources: [SRC] } } as AuthInfo;
      const read = await (servedConnectionOf(f.engine)
        ? dispatchToolCall(f.engine, 'get_page', { slug: 'notes/owner-secret' }, { remote: true, transport: 'http', sourceId: SRC, takesHoldersAllowList: ['world'], auth: dispatchAuth } as never)
        : withCallerAccess(access, () => operationsByName.get_page!.handler({ engine: f.engine, auth: memberAuth, remote: true, sourceId: SRC,
          config: {}, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, { slug: 'notes/owner-secret' })));
      expect(JSON.stringify(read)).toContain('Member may read.');
      await denied(() => check(f, memberAuth, { ...access, privateReadableSources: ['ungranted'] }), 'access_mismatch');
      await denied(() => check(f, memberAuth, { ...access, privateFactSources: ['ungranted'] }), 'access_mismatch');
    });
  });
  test(`C3-3 ${kind}: stale receipt snapshots refuse existing receipts, missing IDs and empty lists`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const access = await record(f);
      // A receipt the credential owned while it was still bound to OWNER, admitted with that binding's authority.
      const source = await f.store.readSourceMembership(SRC);
      const authority = await submissionAuthority({ engine: f.store, auth: f.auth, remote: true, sourceId: SRC,
        config: {}, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, 'put_page', SRC, source!.incarnation, 'notes/receipt-page');
      const seeded = await seedTypedRequest(f.store, { source: SRC, slug: 'notes/receipt-page', state: 'failed',
        principalKind: (kind === 'client' ? 'oauth_client' : 'legacy_token') as never, principalId: f.auth.principal!.id, authority,
        intent: { kind: 'put_page', slug: 'notes/receipt-page' } });
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      for (const [name, params] of [['get_write_request', { request_id: seeded.requestId }], ['get_write_request', { request_id: '00000000-0000-4000-8000-000000000001' }], ['list_write_requests', {}]] as const) {
        if (servedConnectionOf(f.engine)) await denied(() => check(f, f.auth, access, name, params));
        else await denied(() => withCallerAccess(access, () => operationsByName[name]!.handler({ engine: f.engine, auth: f.auth, remote: true, sourceId: SRC,
          config: {}, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, params)));
      }
    });
  });
}
