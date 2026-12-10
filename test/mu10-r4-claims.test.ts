/** Round-4 caller authority regressions. SQL/embedded run the same verifier; served routes send the whole wire call. */
import { expect, test } from 'bun:test';
import { parityArms, resetArm, createSource } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { servedOwnerOf } from './engine-parity/rust-arm.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { verifyRemoteClaim } from '../src/core/rust-engine/served/remote-claim.ts';
import { operationsByName } from '../src/core/operations.ts';
import { addMember, addGroup, bindCredential, disableMember } from '../src/core/access/members.ts';
import { linkMember, storedActorIdentity } from '../src/core/access/actor.ts';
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
async function fixture(engine: BrainEngine, backend: 'pglite' | 'postgres' | 'rust', kind: 'token' | 'client' = 'token', bound = true, privateGranted = false, allowedOperations?: string[], scopes: string[] = ['read', 'write']): Promise<Fixture> {
  const store = (servedOwnerOf(engine) as BrainEngine | undefined) ?? engine;
  await createSource(store, backend, SRC);
  await addMember(store, OWNER);
  await addMember(store, OTHER);
  await setOwner(store, OWNER);
  await store.setConfig('mcp.publish_skills', 'true');
  let id: string;
  if (kind === 'token') id = (await mintLegacyToken(store, { name: 'round-four', scopes, sourceGrant: [SRC], takesHolders: ['world'], ...(allowedOperations ? { allowedOperations } : {}) })).id;
  else { id = 'round-four-client'; await store.insertOauthClient({ client_id: id, client_name: id, scope: scopes.join(' '), source_id: SRC, ...(allowedOperations ? { allowed_operations: allowedOperations } : {}), ...(privateGranted ? { private_pages: 'granted_sources', private_facts: 'granted_sources' } : {}) } as never); }
  if (bound) await bindCredential(store, { kind, id }, { member: OWNER });
  return { engine, store, auth: { token: '', clientId: id, principal: { kind: kind === 'token' ? 'legacy_token' : 'oauth_client', id },
    scopes: [...scopes], sourceId: SRC, allowedSources: [SRC], member: bound ? { id: OWNER, groups: [] } : null } as AuthInfo };
}

/** The engine the claim check reads on this arm: the served owner's on a served arm, the case's own elsewhere. */
function claimEngine(f: Fixture): BrainEngine {
  return (servedConnectionOf(f.engine) ? servedOwnerOf(f.engine) : f.engine) as BrainEngine;
}

type Patchable = 'readOauthClient' | 'readAccessTokenWriteGrant' | 'readLiveMember' | 'readAccessMembers' | 'readOAuthClientMemberGrant' | 'readAccessTokenMemberGrant' | 'readOAuthClientWriteGrant';

/** Run `run` with one store member wrapped on the engine the claim check reads (the served owner's engine on a served arm). */
async function patchAround<T>(f: Fixture, method: Patchable, wrap: (orig: (...args: never[]) => Promise<unknown>) => (...args: never[]) => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const target = claimEngine(f);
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
      // A frame with no member claim is refused on the served wire on every arm; the in-process authority
      // path resolves an omitted claim live (ops/contract.ts AuthInfo.member), so it keeps its early return
      // there whatever the caller, and an omitted claim never runs as a replacement owner.
      await denied(() => check(f, omitted, null));
      for (const remote of [false, true]) {
        await assertCallerSnapshotLive({ engine: f.engine, auth: omitted, remote } as unknown as OperationContext);
      }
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
  test(`N3-5 ${kind}: a disabled member's credential answers member_mismatch with any claim on every arm`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const auth = { ...f.auth, member: null } as AuthInfo;
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      await disableMember(f.store, OTHER);
      // One refusal shape on every arm, before any receipt lookup or parameter validation: an empty
      // request id answers member_mismatch, not invalid_params.
      const ctx = () => ({ engine: f.engine, auth, remote: true, sourceId: SRC,
        config: {}, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext);
      if (servedConnectionOf(f.engine)) {
        await denied(() => check(f, auth, null, 'get_write_request', { request_id: '' }));
        await denied(() => check(f, auth, null, 'list_write_requests', {}));
      } else {
        await denied(() => withoutCallerAccess(() => withRemoteCaller(true, () => operationsByName.get_write_request!.handler(ctx(), { request_id: '' }))));
        await denied(() => withoutCallerAccess(() => withRemoteCaller(true, () => operationsByName.list_write_requests!.handler(ctx(), {}))));
      }
    });
  });
  test(`M2 ${kind}: the credential's stored operation list governs served whole operations`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const restricted = await fixture(arm.engine, arm.backend, kind, true, false, ['get_page'], ['read', 'write', 'admin']);
      for (const [name, params] of [['run_doctor', { tier: 'ops' }], ['list_jobs', {}], ['get_job_stats', {}], ['request_tools', { surface: 'full' }]] as const) {
        // The frame omits allowedOperations; the stored list decides, on every arm. The same credential's
        // unrestricted twin (an unset list) is the honest record-less call the earlier cases run.
        await denied(() => check(restricted, restricted.auth, null, name, params), 'operation_not_granted');
      }
    });
  });
  test(`M3-2A ${kind}: a double rebind around the store record never promotes a record-less frame to the owner`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const auth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      // The credential is bound to a plain member; the frame claims that member with no access record.
      // Rebind it to the owner when the store record re-reads the credential, and back to the claimed member
      // while the record build reads the member grant: the double rebind is the window the claim check must close.
      let grantReads = 0;
      let rebound = false;
      let reboundBack = false;
      let promoted: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, () => patchAround(f, kind === 'client' ? 'readOAuthClientMemberGrant' : 'readAccessTokenMemberGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        if (rebound && !reboundBack) {
          reboundBack = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
        }
        return row;
      }, async () => {
        try { promoted = await check(f, auth, null); } catch (error) { promoted = error; }
      }));
      expect(rebound).toBe(true);
      expect(reboundBack).toBe(true);
      expect(promoted).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`M3-2B ${kind}: a rebind to the owner followed by a disable never answers owner access`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind, false);
      const credId = f.auth.principal!.id;
      const via = kind === 'token' ? 'legacy_token' : 'oauth_client';
      // An unbound frame (member: null) is bound to the owner while the store record re-reads the
      // credential, and the owner is disabled once the store record has read its live row.
      let grantReads = 0;
      let liveReads = 0;
      let rebound = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, () => patchAround(f, 'readLiveMember', orig => async (viaKey: never, key: never) => {
        const row = await orig(viaKey, key);
        if (viaKey === via && key === credId) {
          liveReads++;
          if (liveReads === 2) await disableMember(f.store, OWNER);
        }
        return row;
      }, async () => {
        try { answered = await check(f, f.auth, null); } catch (error) { answered = error; }
      }));
      expect(rebound).toBe(true);
      expect(liveReads).toBeGreaterThanOrEqual(2);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`M3-2C ${kind}: a single rebind to the owner never accepts a forged owner record`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      // The forged record is the owner's own record (the fixture binds the credential to the owner):
      // a caller whose credential is bound to a plain member sends it with the owner's identity and flags.
      const forged = await record(f);
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const bobAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      // Rebind the credential to the owner while the store record re-reads it, and never rebind back.
      let grantReads = 0;
      let rebound = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, async () => {
        try { answered = await check(f, bobAuth, forged); answered = 'ran'; } catch (error) { answered = error; }
      });
      expect(rebound).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`M3-2D ${kind}: a double rebind never promotes a forged owner record`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      const via = kind === 'token' ? 'legacy_token' : 'oauth_client';
      const forged = await record(f);
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const bobAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      // Rebind to the owner while the store record re-reads the credential, and back to the claimed member
      // while the record build reads the member grant: the double rebind must not hand the forged owner
      // record the call, whatever the binding reads answer by the time the guards run.
      let grantReads = 0;
      let rebound = false;
      let reboundBack = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, () => patchAround(f, kind === 'client' ? 'readOAuthClientMemberGrant' : 'readAccessTokenMemberGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        if (rebound && !reboundBack) {
          reboundBack = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
        }
        return row;
      }, async () => {
        try { answered = await check(f, bobAuth, forged); answered = 'ran'; } catch (error) { answered = error; }
      }));
      expect(rebound).toBe(true);
      expect(reboundBack).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
      void via;
    });
  });
  test(`M3-2H ${kind}: a double rebind never runs a claimed plain record either`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      // A plain (empty-identity) claimed record, not a forged owner one: the double rebind must refuse it too.
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const plainAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      const plain = await record({ ...f, auth: plainAuth });
      let grantReads = 0;
      let rebound = false;
      let reboundBack = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, () => patchAround(f, kind === 'client' ? 'readOAuthClientMemberGrant' : 'readAccessTokenMemberGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        if (rebound && !reboundBack) {
          reboundBack = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
        }
        return row;
      }, async () => {
        try { answered = await check(f, plainAuth, plain); answered = 'ran'; } catch (error) { answered = error; }
      }));
      expect(rebound).toBe(true);
      expect(reboundBack).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`M3-2E ${kind}: a single rebind to the owner never promotes a record-less frame`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const bobAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      // Rebind to the owner while the store record re-reads the credential, and never rebind back.
      let grantReads = 0;
      let rebound = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, async () => {
        try { answered = await check(f, bobAuth, null); answered = 'ran'; } catch (error) { answered = error; }
      });
      expect(rebound).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`M3-2F ${kind}: a mid-call demotion from the owner never keeps the owner's record`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      // The forged record is the owner's own; the credential is bound to the owner and demoted after the
      // store record read its live member row, to a plain member and to no member.
      const forged = await record(f);
      for (const to of [{ member: OTHER }, { member: null }]) {
        await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        let demoted = false;
        let answered: unknown = undefined;
        await patchAround(f, 'readAccessMembers', orig => async (...args: never[]) => {
          const rows = await orig(...args);
          const lookup = args[0] as { id?: unknown } | undefined;
          if (!demoted && lookup && typeof lookup === 'object' && lookup.id === OWNER) {
            demoted = true;
            await bindCredential(f.store, { kind, id: credId }, to);
          }
          return rows;
        }, async () => {
          try { answered = await check(f, f.auth, forged); answered = 'ran'; } catch (error) { answered = error; }
        });
        expect(demoted).toBe(true);
        expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
      }
    });
  });
  test(`M3-2G ${kind}: a rebind that returns inside the store record build never runs the call`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
      const bobAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      // Rebind to the owner while the store record re-reads the credential, and back to the claimed member
      // while the record build checks the member grant: the binding matches again by the final read, so only
      // the record-vs-binding check answers the window.
      let grantReads = 0;
      let rebound = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        grantReads++;
        if (!rebound && grantReads === (kind === 'client' ? 1 : 2)) {
          await bindCredential(f.store, { kind, id: credId }, { member: OWNER });
        }
        return row;
      }, () => patchAround(f, kind === 'client' ? 'readOAuthClientMemberGrant' : 'readAccessTokenMemberGrant', orig => async (...args: never[]) => {
        const row = await orig(...args);
        if (!rebound) {
          rebound = true;
          await bindCredential(f.store, { kind, id: credId }, { member: OTHER });
        }
        return row;
      }, async () => {
        try { answered = await check(f, bobAuth, null); answered = 'ran'; } catch (error) { answered = error; }
      }));
      expect(rebound).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'member_mismatch' });
    });
  });
  test(`R2 ${kind}: a credential revoked between the claim check's two grant reads fails closed`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const credId = f.auth.principal!.id;
      let reads = 0;
      let revoked = false;
      let answered: unknown = undefined;
      await patchAround(f, kind === 'client' ? 'readOauthClient' : 'readAccessTokenWriteGrant', orig => async (...args: never[]) => {
        reads++;
        if (!revoked && reads === (kind === 'client' ? 1 : 2)) {
          revoked = true;
          if (kind === 'client') await f.store.softDeleteOauthClient(credId);
          else await f.store.revokeAccessToken(credId);
        }
        return orig(...args);
      }, async () => {
        try { await check(f, f.auth, null); answered = 'ran'; } catch (error) { answered = error; }
      });
      expect(revoked).toBe(true);
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'credential_revoked' });
    });
  });
  test(`R3 ${kind}: a claimed ownerReads or hidePrivate wider than the store record refuses`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OTHER });
      const memberAuth = { ...f.auth, member: { id: OTHER, groups: [] } } as AuthInfo;
      const own = await record({ ...f, auth: memberAuth });
      // A plain member's stored record has ownerReads false and private pages hidden; a claimed
      // record that widens either flag is not the record the store built.
      await denied(() => check(f, memberAuth, { ...own, ownerReads: true } as CallerAccess), 'access_mismatch');
      await denied(() => check(f, memberAuth, { ...own, hidePrivate: false } as CallerAccess), 'access_mismatch');
      await check(f, memberAuth, own);
    });
  });
  test(`R4 ${kind}: a self-audience owner frame never carries owner reads`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      // The credential may act for its own member, so an audience of that member is an honest frame.
      await bindCredential(f.store, { kind, id: f.auth.principal!.id }, { member: OWNER, mayActFor: [`member:${OWNER}`] });
      const own = await record(f);
      const audience = [`member:${OWNER}`] as [`member:${string}`];
      // An audience frame of only the owner is still an audience frame: its record never carries
      // owner reads, so a claimed ownerReads flag wider than that is refused.
      await denied(() => check(f, f.auth, { ...own, audience, ownerReads: true } as unknown as CallerAccess), 'access_mismatch');
      await check(f, f.auth, { ...own, audience } as unknown as CallerAccess);
    });
  });
  test(`R5 ${kind}: a stdio frame never yields owner reads`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const resolved = await withoutCallerAccess(() => withRemoteCaller(true, () =>
        verifyRemoteClaim(claimEngine(f), 'list_skills', operationsByName['list_skills']!, f.auth, 'stdio'))) as { access?: { owner?: boolean; ownerReads?: boolean } };
      expect(resolved?.access?.owner).toBe(true);
      expect(resolved?.access?.ownerReads).toBe(false);
      const http = await withoutCallerAccess(() => withRemoteCaller(true, () =>
        verifyRemoteClaim(claimEngine(f), 'list_skills', operationsByName['list_skills']!, f.auth, 'http'))) as { access?: { ownerReads?: boolean } };
      expect(http?.access?.ownerReads).toBe(true);
    });
  });
  test(`R6 ${kind}: the store's remote policy governs the session when the claimed record omits it`, async () => {
    await onArms(async arm => {
      await resetArm(arm);
      const f = await fixture(arm.engine, arm.backend, kind);
      const own = await record(f);
      const claimed = { ...own, remotePolicy: null } as unknown as CallerAccess;
      // Direct claim-check on every arm (the served owner's engine there), so the resolved record is
      // observable on the served wire's arm too, not only where check() runs in process.
      const result = await withCallerAccess(claimed, () => withRemoteCaller(true, () =>
        verifyRemoteClaim(claimEngine(f), 'list_skills', operationsByName['list_skills']!, f.auth, 'http'))) as unknown as { access?: CallerAccess };
      expect(result.access?.remotePolicy).toEqual(own.remotePolicy);
      // The wire path agrees: the same claimed record runs over the served connection.
      await check(f, f.auth, claimed);
    });
  });
}

test('M2-r3 client: a stored operation list that is not a string array grants nothing', async () => {
  await onArms(async arm => {
    await resetArm(arm);
    const f = await fixture(arm.engine, arm.backend, 'client');
    // A client row whose allowed_operations column is not a string array (here a bare string) grants no
    // whole operation: the claim check reads it fail-closed, as the write path reads the same column, so a
    // garbled list can never read as unrestricted.
    await patchAround(f, 'readOAuthClientWriteGrant', orig => async (...args: never[]) => {
      const row = await orig(...args) as Record<string, unknown> | null;
      if (row) row.allowed_operations = 'get_page';
      return row;
    }, async () => {
      let answered: unknown;
      try { await check(f, f.auth, null, 'list_skills', { schema_version: 2 }); answered = 'ran'; } catch (error) { answered = error; }
      expect(answered).toMatchObject({ code: 'permission_denied', reason: 'operation_not_granted' });
    });
  });
});

test('R7 token: an attested actor frame accepts only its own member as its claimed audience', async () => {
  await onArms(async arm => {
    await resetArm(arm);
    const f = await fixture(arm.engine, arm.backend, 'token');
    const credId = f.auth.principal!.id;
    // The credential holds the attest right (an unbound token may name the people a trusted system serves)
    // and the actor links to the plain member.
    await bindCredential(f.store, { kind: 'token', id: credId }, { member: null, attestActor: 'qm', attestOps: ['list_skills'] });
    await linkMember(f.store, OTHER, 'qm', 'bob-qm-id');
    const actorAuth = { ...f.auth, member: null } as AuthInfo;
    const actor = { system: 'qm', external_id: 'bob-qm-id', member: OTHER };
    // The record the actor branch of the check builds for this frame, mirrored from the same helpers: its
    // audience is the actor's own member, so it is the honest claimed record.
    const claimAuth = { token: '', clientId: credId, scopes: [], principal: f.auth.principal, member: null } as unknown as AuthInfo;
    const base = await remoteCallerAccess(f.store, claimAuth, undefined, 'http', null, undefined, false);
    const identity = await storedActorIdentity(f.store, f.auth.principal!, actor, 'list_skills');
    const own = { ...base, identity, audience: [`member:${OTHER}`], audienceIdentities: [], actor, owner: false, lineage: false,
      hidePrivate: true, privateReadableSources: [], ownerReadsRestricted: false, audienceKindMembers: [] } as unknown as CallerAccess;
    // A claimed audience naming the owner, and a malformed one, are records the store did not build for this actor.
    await denied(() => check(f, actorAuth, { ...own, audience: [`member:${OWNER}`] }, 'list_skills', { schema_version: 2 }), 'access_mismatch');
    await denied(() => check(f, actorAuth, { ...own, audience: ['bogus'] as never }, 'list_skills', { schema_version: 2 }), 'access_mismatch');
    // The actor's own member as the audience is the record the store builds, so the frame runs.
    await check(f, actorAuth, own, 'list_skills', { schema_version: 2 });
  });
});
