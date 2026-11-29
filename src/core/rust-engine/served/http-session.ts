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
  ownerRole?: unknown; brainMultiuser?: unknown };

/**
 * Which front with no store of its own serves this multi-user Rust brain over HTTP: `served` for a client of a brain
 * server, `owner_client` for a second process on the brain host that reaches the owning process over owner-ipc (its
 * `brainMultiuser` is the owner's answer). Null when this process owns the store, or the brain is not multi-user.
 */
function storelessFront(engine: HttpEngine): 'served' | 'owner_client' | null {
  if (servedMultiuserClient(engine)) return 'served';
  if (engine.ownerRole === 'client' && engine.brainMultiuser === true) return 'owner_client';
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

type SessionLike = import('../../../mcp/session-dispatch.ts').PrincipalSessionRunner;

/**
 * Runs one HTTP tool call of a multi-user Rust brain in a principal session opened from `bearer` (I-6 steps 1-8): the
 * store admits a live key bound to an enabled member (a front with no store: the owner's key only); every other
 * credential gets the session's one `permission_denied`, raised inside the dispatcher so it answers in the usual error envelope, before any tool runs. The session is released when
 * the call ends. Off (`rustHttpServing` false), `fn` runs with no session, exactly as before.
 */
export async function withHttpPrincipalSession<T>(engine: object, bearer: string | undefined, fn: (session: SessionLike | undefined) => Promise<T>,
  member?: { id?: unknown } | null): Promise<T> {
  const rust = engine as HttpEngine & { addon?: object };
  if (!rustHttpServing(rust)) return fn(undefined);
  const store = rust.openStoreIfOpen?.('serveHttp');
  const front = store ? null : storelessFront(rust);
  if (front) return fn(await ownerOnlyGate(engine as { getConfig(key: string): Promise<string | null> }, front, member));
  const { openPrincipalSession } = await import('../principal-session.ts');
  let opened: Awaited<ReturnType<typeof openPrincipalSession>> | null = null;
  let refusal: unknown = null;
  try { opened = await openPrincipalSession(store as Parameters<typeof openPrincipalSession>[0], bearer ?? '', rust.addon ?? {}); } catch (error) { refusal = error; }
  const session: SessionLike = opened ?? { run: () => Promise.reject(refusal) };
  try { return await fn(session); } finally { opened?.release(); }
}

/**
 * The owner-only gate on a front with no store to open a principal session in: the request's credential gets in only
 * when it is bound to the brain's owner member (`access.owner_member`, read from the store's owner). The owner's calls
 * then go on as they did before multi-user mode. Another member's key stays out here (ruled 2026-11-28): a served
 * client has no store-built record for that member (owner-ipc/frame-access.ts builds one only for the owner socket),
 * so it would read only world pages and could not read back a page it wrote; an owner's client would send that
 * member's reads across the owner socket as hand reads the owner does not yet scope by itself. Members get in on the
 * process that owns the store, which opens the store's session for them. Every other credential gets the session's one
 * `permission_denied` before a tool runs.
 */
async function ownerOnlyGate(engine: { getConfig(key: string): Promise<string | null> }, front: 'served' | 'owner_client',
  member: { id?: unknown } | null | undefined): Promise<SessionLike> {
  const owner = await engine.getConfig('access.owner_member');
  if (owner && typeof member?.id === 'string' && member.id === owner) return { run: (_member, _opts, fn) => fn() };
  const { denied } = await import('../principal-session.ts');
  const refusal = denied(`front=${front} owner_member=${owner ? 'set' : 'unset'} credential_member=${typeof member?.id === 'string' ? 'other' : 'none'}`);
  return { run: () => Promise.reject(refusal) };
}
