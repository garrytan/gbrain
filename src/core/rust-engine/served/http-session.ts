/**
 * `gbrain serve --http` on a Rust brain in multi-user mode (docs/designs/rust-engine/multi-user-server.md, I-6 "Session
 * contract for the server"). On the brain host's own server a key bound to an enabled member gets in (ruling A1 taken
 * 2026-11-28): each MCP request opens a principal session from its bearer token (principal-session.ts), runs its tool
 * call through `session.run` (the store's caller record and derivation for that member, never one the request built), and
 * releases it. A front with no store of its own (a served client, or a second process that is the owner's client)
 * still admits only the owner's key (ownerOnlyGate). Anything else refuses `permission_denied` before a tool runs. With
 * the switch off nothing here applies.
 */
import { storeMultiuser } from '../access-self-check.ts';
import { servedMultiuserClient } from './remote-whole-ops.ts';
import { ownerKeyIsLive } from './post-call-recheck.ts';
import { observedGrantRevision } from '../../grants/token-revision.ts';

type HttpEngine = { kind?: unknown; openStoreIfOpen?: (member: string) => object | null; capabilities?: ReadonlySet<string>;
  ownerRole?: unknown; ownerStoreMultiuser?: unknown; storeFor?: (member: string) => Promise<object> };

/**
 * Which front with no store of its own serves this multi-user Rust brain over HTTP: `served` for a client of a brain
 * server, `owner_client` for a second process on the brain host that reaches the owning process over owner-ipc when the
 * owner's store is multi-user (`ownerStoreMultiuser`: the owner's hello alone, so the client's own environment switch
 * does not gate a single-user brain). Null when this process owns the store, or the brain is not multi-user.
 */
function storelessFront(engine: HttpEngine): 'served' | 'owner_client' | null {
  if (servedMultiuserClient(engine)) return 'served';
  if (engine.ownerRole === 'client' && engine.ownerStoreMultiuser === true) return 'owner_client';
  return null;
}

/**
 * True when `engine` is a Rust brain this process serves over HTTP in multi-user mode. The store's resolved mode decides
 * (I-0.v2: the environment switch OR the brain's own config row), never the environment alone: a brain that is
 * multi-user only through its config row gets the member gate too. A front with no store reads the owner's answer.
 */
export function rustHttpServing(engine: HttpEngine): boolean {
  if (engine.kind !== 'rust') return false;
  const store = engine.openStoreIfOpen?.('serveHttp');
  if (store) return storeMultiuser(store);
  return storelessFront(engine) !== null;
}

/** The credential the handler's bearer check verified (AuthInfo.principal): its kind and id. */
type Credential = { kind?: unknown; id?: unknown };
type OwnerGateEngine = { getConfig(key: string): Promise<string | null>;
  readActiveAccessTokenByHash?: (hash: string, caller: 'transport') => Promise<Record<string, unknown> | null> };

type SessionLike = import('../../../mcp/session-dispatch.ts').PrincipalSessionRunner;

/**
 * Runs one HTTP tool call of a multi-user Rust brain in a principal session opened from `bearer` (I-6 steps 1-8): the
 * store admits a live key bound to an enabled member (a front with no store: the owner's key only); every other
 * credential gets the session's one `permission_denied`, raised inside the dispatcher so it answers in the usual error envelope, before any tool runs. The session is released when
 * the call ends. `grantRevision` is the public AuthInfo revision; the verified `credential` retains the exact stored
 * revision used as the fence, and `member` is the member the handler saw. A different stored revision or binding refuses
 * `permission_denied`, detail `reason=grant_moved`, before the handler can use stale authority. Off (`rustHttpServing`
 * false), `fn` runs with no session, exactly as before. A call that arrives while
 * this process takes the brain over waits for the store, so it is gated as the store decides, never let through ungated.
 */
export async function withHttpPrincipalSession<T>(engine: object, bearer: string | undefined, fn: (session: SessionLike | undefined) => Promise<T>,
  member?: { id?: unknown } | null, grantRevision?: number, credential?: Credential | null, readOnly = false): Promise<T> {
  // The public conversion-equivalent revision is not the raw row epoch (notably legacy 0 versus converted 1).
  grantRevision = observedGrantRevision(credential, grantRevision);
  const rust = engine as HttpEngine & { addon?: object };
  // A process taking the brain over is already the owner but has no store yet, so neither a store nor a storeless front
  // would decide: wait for the open, then decide on the store. A store that fails to open refuses with its own error.
  if (rust.kind === 'rust' && rust.ownerRole === 'owner' && !rust.openStoreIfOpen?.('serveHttp') && rust.storeFor) {
    try { await rust.storeFor('serveHttp'); } catch (error) { return fn({ run: () => Promise.reject(error) }); }
  }
  if (!rustHttpServing(rust)) return fn(undefined);
  const store = rust.openStoreIfOpen?.('serveHttp');
  const front = store ? null : storelessFront(rust);
  if (front) {
    const gate = await ownerOnlyGate(engine as OwnerGateEngine, front, member, bearer, grantRevision, credential);
    const result = await fn(gate.session);
    if (!gate.admitted) return result;
    // The gate decided once, when the call started: check the owner and the key again now it has ended (served/post-call-recheck.ts).
    return (await import('./post-call-recheck.ts')).withheldIfMoved(result, { engine: rust as never, bearer: bearer!, member, grantRevision, credentialId: String(credential!.id) }, readOnly);
  }
  const { openPrincipalSession } = await import('../principal-session.ts');
  let opened: Awaited<ReturnType<typeof openPrincipalSession>> | null = null;
  let refusal: unknown = null;
  try {
    opened = await openPrincipalSession(store as Parameters<typeof openPrincipalSession>[0], bearer ?? '', rust.addon ?? {});
    const seenMember = typeof member?.id === 'string' ? member.id : null;
    if (grantRevision !== undefined && (opened.grant.revision !== grantRevision || opened.memberId !== seenMember)) { opened.release(); opened = null; refusal = (await import('../principal-session.ts')).denied('reason=grant_moved'); }
  } catch (error) { refusal = error; }
  const session: SessionLike = opened ?? { run: () => Promise.reject(refusal) };
  try { return await fn(session); } finally { opened?.release(); }
}

/**
 * Runs one MCP resources/list or resources/read of a multi-user Rust brain behind the gate a tool call takes: the same principal
 * session (or, on a front with no store, the owner-only gate) decides first, so an unbound, non-owner or revoked credential
 * is refused `permission_denied` before anything is listed or read, and `fn` gets the session its own reads run in. The
 * session's check runs again once `fn` ends, as a tool call's does, so a key revoked, rescoped or unbound while the read ran
 * gets the refusal, not the result (a read: the refusal says nothing was written). An error `fn` raises passes unchanged; any
 * other fault of the gate is a `ResourceGateFault`. Off, `fn` runs with no session.
 */
export async function withHttpResourceSession<T>(engine: object, bearer: string | undefined, fn: (session: SessionLike | undefined) => Promise<T>,
  member?: { id?: unknown } | null, grantRevision?: number, credential?: Credential | null): Promise<T> {
  let readFailed = false;
  let readError: unknown;
  try {
    return await withHttpPrincipalSession(engine, bearer, async session => {
      // Only that the key is live, bound and admitted to the session: each resource read keeps its own scope check, so a
      // key with no read scope still lists the resources and reads its capabilities, as on any other engine.
      const { SESSION_CHECK_MEMBER } = await import('../principal-session.ts');
      const check = () => session?.run(SESSION_CHECK_MEMBER, { readOnly: true }, async () => undefined);
      await check();
      let result: T;
      try { result = await fn(session); } catch (error) { readFailed = true; readError = error; throw error; }
      // The key moved while the read ran: the refusal a tool call's own after-call check gives, for a read.
      try { await check(); } catch (error) { throw resourceRefusal(error) ? (await import('../principal-session.ts')).movedDuringCall(true) : error; }
      return result;
    }, member, grantRevision, credential, true);
  } catch (error) {
    if ((readFailed && Object.is(readError, error)) || resourceRefusal(error)) throw error;
    throw new ResourceGateFault(error);
  }
}

/** A fault of the resource gate that is not a refusal (a failed owner or key read): the caller answers `resourceFault`, never the fault's own text. */
export class ResourceGateFault extends Error {
  readonly fault: unknown;
  constructor(fault: unknown) { super('the resource gate failed'); this.name = 'ResourceGateFault'; this.fault = fault; }
}

/**
 * The JSON-RPC internal error a resource request answers when its gate failed: the fault's public code (a snake_case
 * `code`, such as a retryable one) and a fixed message; the fault's message and stack stay on the server.
 */
export function resourceFault(error: ResourceGateFault): { code: number; message: string; data?: { code: string } } {
  const code = codeOf(error.fault);
  const named = typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null;
  console.error(`[gbrain] a resource request's gate failed (${named ?? 'no code'}); no resource result was returned`);
  return { code: -32603, message: 'Internal error: the request could not be checked, so no resource result was returned.', ...(named ? { data: { code: named } } : {}) };
}

/** An error's `code`, read so that a throwing getter or a proxy reads as no code. */
function codeOf(error: unknown): unknown {
  try { return (error as { code?: unknown } | null)?.code; } catch { return undefined; }
}

/** The JSON-RPC error a resource request answers when the gate refused it (the shape the other refusals of a resource request use), or null for any other error. */
export function resourceRefusal(error: unknown): { code: number; message: string; data: Record<string, unknown> } | null {
  if (codeOf(error) !== 'permission_denied') return null;
  const e = error as { code?: unknown; message?: unknown; detail?: unknown };
  return { code: -32600, message: `permission_denied: ${String(e.message)}`, data: { code: 'permission_denied', message: e.message, ...(e.detail ? { detail: e.detail } : {}) } };
}

/**
 * The owner-only gate (A1) on a front with no store to open a principal session in: a served client, or a second
 * process on the brain host that is the owner's client. The request's credential gets in only when it is a legacy
 * access token (never an OAuth client's) bound to the brain's owner member (`access.owner_member`, read from the store's owner and normalized as every other owner check
 * reads it: trimmed, ill-formed is no owner; a fault reading it refuses with that fault, so a retryable error never
 * reads as `permission_denied`). The key's row is read again through the owner's store on every call, as the store's own
 * scope revalidates (Scope::revalidate): a revoked key, one bound to another member since the handler's check, or one at
 * another grant revision is refused, so no earlier verification outlives a revoke or a rebind. The owner's calls then go on as they did
 * before: a served client sends them as remote calls under the owner's narrowing record, and an owner's client runs
 * them with no session (undefined), so the dispatcher still builds the owner's caller record and sends it over the
 * owner socket; an empty session there would drop that record and leave the owner only world pages. Every other
 * credential gets the session's one `permission_denied` before a tool runs. Another member's key stays out here (ruled
 * 2026-11-28): a served client has no store-built record for that member (owner-ipc/frame-access.ts builds one only for
 * the owner socket), so it would read only world pages and could not read back a page it wrote; an owner's client would
 * send that member's reads across the owner socket as hand reads the owner does not yet scope by itself. Members get in
 * on the process that owns the store, which opens the store's session for them.
 */
async function ownerOnlyGate(engine: OwnerGateEngine, front: 'served' | 'owner_client', member: { id?: unknown } | null | undefined,
  bearer: string | undefined, grantRevision: number | undefined, credential: Credential | null | undefined): Promise<{ session: SessionLike | undefined; admitted: boolean }> {
  const { readOwnerMemberId } = await import('../../access/owner.ts');
  let owner: string | null;
  try { owner = await readOwnerMemberId(engine); } catch (error) { return { session: { run: () => Promise.reject(error) }, admitted: false }; }
  let live = false;
  if (owner && typeof member?.id === 'string' && member.id === owner && credential?.kind === 'legacy_token' && typeof credential.id === 'string' && bearer && engine.readActiveAccessTokenByHash) {
    try { live = ownerKeyIsLive(await engine.readActiveAccessTokenByHash((await import('../../utils.ts')).hashToken(bearer), 'transport'), owner, credential.id, grantRevision); }
    catch (error) { return { session: { run: () => Promise.reject(error) }, admitted: false }; }
  }
  if (live) return { session: front === 'owner_client' ? undefined : { run: (_member, _opts, fn) => fn() }, admitted: true };
  const { denied } = await import('../principal-session.ts');
  // An OAuth client is refused whoever it is bound to (the store verifies only its own access-token keys), so its detail
  // names its kind, never another member.
  const who = credential?.kind === 'oauth_client' ? 'credential_kind=oauth_client' : `credential_member=${typeof member?.id === 'string' ? 'other' : 'none'}`;
  const refusal = denied(`front=${front} owner_member=${owner ? 'set' : 'unset'} ${who}`);
  return { session: { run: () => Promise.reject(refusal) }, admitted: false };
}
