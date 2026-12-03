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
 * the call ends. `grantRevision` is the revision the handler's own bearer check saw (AuthInfo.grantRevision; the callers pass it for access-token keys only, whose row the session reads too), and `member` the member it saw: a session whose grant is at another revision (the token was rescoped between that check and this open) or whose token is now bound to another member (a rebind writes the binding, not the grant, so the revision stays) refuses `permission_denied`, detail `reason=grant_moved`, so the handler never serves a call under a grant or a member it no longer holds. Off (`rustHttpServing` false), `fn` runs with no session, exactly as before. A call that arrives while
 * this process takes the brain over waits for the store, so it is gated as the store decides, never let through ungated.
 */
export async function withHttpPrincipalSession<T>(engine: object, bearer: string | undefined, fn: (session: SessionLike | undefined) => Promise<T>,
  member?: { id?: unknown } | null, grantRevision?: number, credential?: Credential | null): Promise<T> {
  const rust = engine as HttpEngine & { addon?: object };
  // A front with no store of its own checks the owner and the key again when the call ends (served/post-call-recheck.ts).
  const gated = fn;
  fn = async session => (await import('./post-call-recheck.ts')).withheldIfMoved(await gated(session),
    { engine: rust as never, bearer, member, grantRevision, storeless: () => !rust.openStoreIfOpen?.('serveHttp') && storelessFront(rust) !== null });
  // A process taking the brain over is already the owner but has no store yet, so neither a store nor a storeless front
  // would decide: wait for the open, then decide on the store. A store that fails to open refuses with its own error.
  if (rust.kind === 'rust' && rust.ownerRole === 'owner' && !rust.openStoreIfOpen?.('serveHttp') && rust.storeFor) {
    try { await rust.storeFor('serveHttp'); } catch (error) { return fn({ run: () => Promise.reject(error) }); }
  }
  if (!rustHttpServing(rust)) return fn(undefined);
  const store = rust.openStoreIfOpen?.('serveHttp');
  const front = store ? null : storelessFront(rust);
  if (front) return fn(await ownerOnlyGate(engine as OwnerGateEngine, front, member, bearer, grantRevision, credential));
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
 * is refused `permission_denied` before anything is listed or read, and `fn` gets the session its own reads run in. Off, `fn` runs with no session.
 */
export async function withHttpResourceSession<T>(engine: object, bearer: string | undefined, fn: (session: SessionLike | undefined) => Promise<T>,
  member?: { id?: unknown } | null, grantRevision?: number, credential?: Credential | null): Promise<T> {
  return withHttpPrincipalSession(engine, bearer, async session => { await session?.run('whoami', { readOnly: true }, async () => undefined); return fn(session); },
    member, grantRevision, credential);
}

/** The JSON-RPC error a resource request answers when the gate refused it (the shape the other refusals of a resource request use), or null for any other error. */
export function resourceRefusal(error: unknown): { code: number; message: string; data: Record<string, unknown> } | null {
  const e = error as { code?: unknown; message?: unknown; detail?: unknown } | null;
  if (e?.code !== 'permission_denied') return null;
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
  bearer: string | undefined, grantRevision: number | undefined, credential: Credential | null | undefined): Promise<SessionLike | undefined> {
  const { readOwnerMemberId } = await import('../../access/owner.ts');
  let owner: string | null;
  try { owner = await readOwnerMemberId(engine); } catch (error) { return { run: () => Promise.reject(error) }; }
  let live = false;
  if (owner && typeof member?.id === 'string' && member.id === owner && credential?.kind === 'legacy_token' && typeof credential.id === 'string' && bearer && engine.readActiveAccessTokenByHash) {
    try { live = ownerKeyIsLive(await engine.readActiveAccessTokenByHash((await import('../../utils.ts')).hashToken(bearer), 'transport'), owner, credential.id, grantRevision); }
    catch (error) { return { run: () => Promise.reject(error) }; }
  }
  if (live) return front === 'owner_client' ? undefined : { run: (_member, _opts, fn) => fn() };
  const { denied } = await import('../principal-session.ts');
  const refusal = denied(`front=${front} owner_member=${owner ? 'set' : 'unset'} credential_member=${typeof member?.id === 'string' ? 'other' : 'none'}`);
  return { run: () => Promise.reject(refusal) };
}

/** Whether the key's row, just read, is still the owner's own live key: the id the handler saw, not revoked, bound to the owner, at the revision the handler saw. */
function ownerKeyIsLive(row: Record<string, unknown> | null, owner: string, id: string, grantRevision: number | undefined): boolean {
  return row !== null && String(row.id) === id && (row.revoked_at ?? null) === null && row.member_id === owner
    && (grantRevision === undefined || Number(row.grant_revision ?? 0) === grantRevision);
}
