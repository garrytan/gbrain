/**
 * Remote whole operations over the served wire (multi-user lane L3; design docs/designs/rust-engine/multi-user-server.md,
 * "Remote writes over the served wire"; approach (a), ruled 2026-11-26; run_doctor ruled 2026-11-28).
 *
 * An agent-facing (remote) caller of a served client sends a write, or run_doctor, as ONE whole operation
 * (`runOperation`), never as single engine members: the brain server then runs the operation's own handler, the same
 * contract as in process, with `ctx.remote` true and the remote caller mark on, under the access record B3 proved for
 * the connection. Remote single member writes stay refused (owner-ipc/routes.ts OWNER_IPC_REMOTE_READS).
 *
 * Who may send what:
 *  - Only the operations of REMOTE_WHOLE_OPERATIONS cross; the server refuses any other whole operation of a remote
 *    caller before it decodes its parameters.
 *  - Only the brain owner's floor (an owner server token, or the local owner) and a member key may send one: any
 *    other principal is refused. A member key's operation runs under the grant and record the store holds for it
 *    (served/session.ts memberWholeOperation), so a remote whole operation never runs on a record or an authority a
 *    client built for someone else. Member keys stay off the wire until ruling A1 lifts (served/auth.ts).
 *  - For the owner's floor the caller's grant the client sends (`auth`) is a narrowing claim, as the access record is
 *    (B3): it can only take scopes away, and the server checks the operation's scope against it again (run_doctor
 *    needs admin).
 *  - A grant that names a member credential's principal (the owner's floor serving a member, an HTTP MCP server say)
 *    runs only as the store has that credential: served/remote-claim.ts checks it before anything runs.
 *  - The client strips the bearer token from the grant it sends.
 *  - An operation may cross in one parameter form only (REMOTE_WHOLE_PARAM_FORMS): request_tools, as a surface persist; list_skills
 *    and get_skill, with schema_version 2.
 *  - A guest note's attribution crosses as the X-Gbrain-Guest header and _meta.guest only (claimedGuestChannels); the
 *    server runs the same guest admission on it (listed writer, label syntax, frontmatter, readers), from its own store.
 * Fencing and replay: the owner's persistence journal and claim fences, unchanged; a journaled operation reuses the wire
 * request id (served/session.ts), so a retry after a restart is answered by the journal's own receipt, never a second
 * write. Reads cross whole too: run_doctor, the admin-scope job reads (get_job, get_job_progress, list_jobs and
 * get_job_stats), the shared-skill catalog reads, get_skill_policy, and the write-receipt reads get_write_request and
 * list_write_requests (their member lookups never reach a client). A retry of one with no request record runs it again
 * (replayableWholeRead), and only while its definition still says it writes nothing. A whole read is never answered from a
 * finished request record, and never from a running one: a resend of a finished one runs it again under the caller's
 * current authorization, and a resend of a running one is refused busy (`owner_busy`) so its retry does (served/requests.ts `begin`).
 * A write or journaled operation still attaches to its running original.
 */
import { opError, type AuthInfo, type Operation, type OperationContext } from '../../ops/contract.ts';
import type { McpSurface } from '../../../mcp/surface.ts';
import type { GuestChannels } from '../../guests/admission.ts';
import { operationScopesAllowed } from '../../scope.ts';
import { enforceBoundClientOpAllowList } from '../../ops/context.ts';
import { ownerIpcRefusal } from '../owner-ipc/routes.ts';
import { OWNER_RUN_OPERATION } from '../owner-ipc/forwarded-names.ts';
import { servedConnectionOf } from './store-returning.ts';

/**
 * The closed list: each remote whole operation and the served parity file that proves it on both multi-user routes
 * (test/rust-served-remote-whole-ops.test.ts checks every file is a `served` row of test/engine-parity/rust-served-set.tsv).
 */
export const REMOTE_WHOLE_OPERATIONS: Readonly<Record<string, string>> = {
  put_page: 'test/engine-parity/credential-grant-writes.test.ts',
  // A soft delete only: purge-params.ts refuses a remote purge or retention before the delete runs.
  delete_page: 'test/engine-parity/served-remote-writes.test.ts',
  add_tag: 'test/engine-parity/served-remote-writes.test.ts',
  remove_tag: 'test/engine-parity/served-remote-writes.test.ts',
  add_timeline_entry: 'test/engine-parity/timeline-add.test.ts',
  add_link: 'test/engine-parity/served-remote-writes.test.ts',
  remove_link: 'test/engine-parity/served-remote-writes.test.ts',
  remember: 'test/engine-parity/served-remote-writes.test.ts',
  forget: 'test/engine-parity/served-remote-writes.test.ts',
  restore_page: 'test/engine-parity/served-remote-writes.test.ts',
  revert_version: 'test/engine-parity/page-mutation-reads.test.ts',
  edit_page: 'test/engine-parity/served-remote-writes.test.ts',
  takes_add: 'test/engine-parity/takes-prepare.test.ts',
  takes_update: 'test/engine-parity/takes-prepare.test.ts',
  takes_supersede: 'test/engine-parity/takes-prepare.test.ts',
  takes_resolve: 'test/engine-parity/takes-prepare.test.ts',
  // Local-only: the MCP dispatch refuses it for every remote caller before it reaches a client; listed so an in-process
  // caller that runs the handler with a remote context (the takes fence path) answers as on the other engines.
  takes_remove: 'test/engine-parity/takes-prepare.test.ts',
  // Ruled 2026-11-26 (option A): a caller's own queued write, and the other remote page writes.
  cancel_write_request: 'test/engine-parity/write-request-cancel.test.ts',
  capture: 'test/engine-parity/plain-member-writes.test.ts',
  // Extraction rechecks the bound writer inside its write transaction, on the owner as put_page does.
  extract_entities: 'test/engine-parity/plain-member-writes.test.ts',
  put_pages: 'test/engine-parity/remote-links.test.ts',
  // Ruled 2026-11-27: a read-scope operation marked `mutating` (test/rust-served-remote-whole-ops.test.ts names it), and
  // only in its persist form (REMOTE_WHOLE_PARAM_FORMS): it writes the caller's own OAuth client row and its audit row.
  request_tools: 'test/engine-parity/request-tools-persist.test.ts',
  // Ruled 2026-11-28 (lane L3 S1): an admin-scope read (test/rust-served-remote-whole-ops.test.ts names it). Its checks
  // read the brain server's store and host, so it crosses whole instead of as hundreds of single member reads.
  run_doctor: 'test/engine-parity/served-remote-doctor.test.ts',
  // Ruled 2026-11-28 (lane L3 S5): admin-scope job reads (test/rust-served-remote-whole-ops.test.ts names them). Their rows
  // hold the job queue token and the submission authority, which publicJob removes on the server, before the wire. An
  // agent-scope caller (assertJobOwned reads raw SQL), wait_job, get_agent_job and a list_jobs `finished_since` stay refused.
  // get_status_snapshot is not listed: its sync report reads raw SQL (sync-status-report.ts), which the Rust engine refuses.
  get_job: 'test/engine-parity/served-remote-jobs.test.ts',
  get_job_progress: 'test/engine-parity/served-remote-jobs.test.ts',
  list_jobs: 'test/engine-parity/served-remote-jobs.test.ts',
  get_job_stats: 'test/engine-parity/served-remote-jobs.test.ts',
  // Ruled 2026-11-28 (lane L3 S5): the shared-skill catalog reads, read-scope and writing nothing. They read the catalog's cursor
  // key (the brain's token secret), which never crosses to a remote caller, so the brain server runs them whole. list_skills and
  // get_skill cross only with schema_version 2 (REMOTE_WHOLE_PARAM_FORMS); get_skill_asset in every form.
  list_skills: 'test/engine-parity/served-remote-skills-catalog.test.ts',
  get_skill: 'test/engine-parity/served-remote-skills-catalog.test.ts',
  get_skill_asset: 'test/engine-parity/served-remote-skills-catalog.test.ts',
  // Ruled 2026-12-03 (lane L3 S5 merge): reads that write nothing and now resolve the caller's member on the way (trunk's
  // owner-only skill sources, per-member receipt visibility). Those lookups (readCredentialMemberId, readLiveMember,
  // listSourceRoutingRows) are never sent to a client, so the brain server runs the whole operation instead. get_skill_policy
  // is the publisher's stored-policy read (admin scope with skill_publisher); the two receipt reads are write-scope.
  get_skill_policy: 'test/engine-parity/served-remote-oauth-principal.test.ts',
  get_write_request: 'test/engine-parity/served-remote-write-requests.test.ts',
  list_write_requests: 'test/engine-parity/served-remote-write-requests.test.ts',
};

/**
 * The whole operations a retry may run again when the server has no record of its request id (a restart or an eviction
 * lost the answer), each with the only parameters it may carry. A whole write never does: it ends `outcome_unknown`
 * unless the journal holds its receipt. run_doctor has no write of its own; like every doctor run it refreshes the fence
 * census cache (fence_integrity's scan record), and a replay refreshes it as a second call does.
 */
const REPLAYABLE_WHOLE_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  run_doctor: new Set(['tier', 'only']),
  get_job: new Set(['id']),
  get_job_progress: new Set(['id']),
  // `finished_since` is on the list because the definition carries it (every definition parameter must be listed); the
  // server still refuses that form (its terminal-event read is raw SQL), so a replay of it is a refusal too.
  list_jobs: new Set(['status', 'queue', 'name', 'limit', 'cursor', 'fields', 'finished_since']),
  get_job_stats: new Set(['queue', 'since_hours']),
  // Every parameter of each definition, not only the ones a caller sends: a new parameter fails the replay closed until it is named here.
  list_skills: new Set(['schema_version', 'limit', 'cursor', 'source_id', 'section', 'query']),
  get_skill: new Set(['schema_version', 'qualified_id', 'expected_brain_id', 'source_incarnation', 'pack_id', 'revision', 'name', 'source_id']),
  get_skill_asset: new Set(['source_id', 'source_incarnation', 'name', 'pack_id', 'qualified_id', 'expected_brain_id', 'revision', 'path']),
  get_skill_policy: new Set(['source_id']),
  get_write_request: new Set(['request_id', 'applied']),
  list_write_requests: new Set(['source_id', 'limit', 'before']),
};

/**
 * True when whole operation `name` with `params` may run again on a retry with no request record: it is on
 * REPLAYABLE_WHOLE_READS, its definition `op` (read when the retry arrives) still says it writes nothing and gives the
 * same answer twice (`mutating: false`, `idempotent: true`), and neither the definition nor the call has a parameter
 * off its list. Anything else fails closed (false).
 */
export function replayableWholeRead(name: unknown, params: unknown,
  op: Pick<Operation, 'mutating' | 'idempotent' | 'params'> | undefined): boolean {
  if (typeof name !== 'string' || !Object.hasOwn(REPLAYABLE_WHOLE_READS, name) || !op) return false;
  if (op.mutating !== false || op.idempotent !== true) return false;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const allowed = REPLAYABLE_WHOLE_READS[name]!;
  return Object.keys(op.params ?? {}).every(k => allowed.has(k)) && Object.keys(params).every(k => allowed.has(k));
}

/** replayableWholeRead for a frame (`runOperation` args `[name, params, ...]`), against the operation registry. */
export async function replayableWholeCall(kind: unknown, member: unknown, args: unknown): Promise<boolean> {
  if (kind !== 'fn' || member !== OWNER_RUN_OPERATION || !Array.isArray(args) || typeof args[0] !== 'string') return false;
  if (!Object.hasOwn(REPLAYABLE_WHOLE_READS, args[0])) return false;
  const { operationsByName } = await import('../../operations.ts');
  return replayableWholeRead(args[0], args[1], operationsByName[args[0]]);
}

/**
 * True when a frame is a whole read of REPLAYABLE_WHOLE_READS whose definition still writes nothing: a resend of it is
 * re-authorized, never answered from a stored or a running result. Unlike replayableWholeCall this does not look at the
 * parameter keys: the handler ignores a key it does not know, so a call with one is still the same read and must be
 * authorized again (review G7). The key check stays with replay when the server has no record.
 */
export async function rerunWholeRead(kind: unknown, member: unknown, args: unknown): Promise<boolean> {
  if (kind !== 'fn' || member !== OWNER_RUN_OPERATION || !Array.isArray(args) || typeof args[0] !== 'string') return false;
  if (!Object.hasOwn(REPLAYABLE_WHOLE_READS, args[0])) return false;
  const { operationsByName } = await import('../../operations.ts');
  return operationsByName[args[0]]?.mutating === false;
}

/**
 * The whole operations that answer only a caller with a credential, as the brain server sees it: the receipt reads resolve the
 * caller's principal (its stdio writer, or its member) from the claim, and a frame with no claim would be resolved from the SERVER's
 * own stdio registration and configured stdio member, another installation's identity. So the client refuses them for a caller with no
 * grant (credentialRefusal), and the server refuses a frame with none (remoteOperationContext). "None" includes a grant whose principal is
 * not a well-formed legacy_token or oauth_client (credentialPrincipal). A member key's connection has a claim at the server (the stored
 * grant, with its principal, replaces the frame's), so it is not refused.
 */
export const REMOTE_WHOLE_CLAIM_REQUIRED: ReadonlySet<string> = new Set(['get_write_request', 'list_write_requests']);

/** The refusal of a receipt read that has no credential to be answered for: nothing ran and nothing was sent. */
function credentialRequired(name: string): Error {
  return opError('permission_denied', `${name} on a served client needs a credential: a caller with no credential is not answered as the brain server's own stdio writer, so nothing ran.`,
    'Call it with a credential (an access token or OAuth client) the brain server knows, or read the receipt on the machine that holds the brain.',
    { reason: 'credential_required', retryable: false, detail: `member=${name} via=served ran=false written=nothing` });
}

/**
 * The client's check, before it sends a whole operation of REMOTE_WHOLE_CLAIM_REQUIRED: a refusal when the caller has no grant to
 * claim (and its connection is not a member key's, which the server answers under the stored grant) or names a stdio member (a
 * member the server could not check), else null.
 */
export function credentialRefusal(name: string, ctx: OperationContext, memberKey: boolean): Error | null {
  if (!REMOTE_WHOLE_CLAIM_REQUIRED.has(name)) return null;
  return ctx.stdioMember !== undefined || (!memberKey && !credentialPrincipal(claimedAuth(ctx))) ? credentialRequired(name) : null;
}

/**
 * True when `auth` names a credential principal the store can check: a legacy token or an OAuth client with an id. A grant with scopes
 * and no such principal (omitted, null or malformed) names no credential, so the receipt lookup would fall back to the brain's own stdio
 * writer (persistence/page-mutations.ts requestPrincipalForContext) and verifyRemoteClaim returns early for it (remote-claim.ts).
 */
function credentialPrincipal(auth: unknown): boolean {
  const principal = auth && typeof auth === 'object' ? (auth as { principal?: unknown }).principal : undefined;
  if (!principal || typeof principal !== 'object') return false;
  const { kind, id } = principal as { kind?: unknown; id?: unknown };
  return (kind === 'legacy_token' || kind === 'oauth_client') && typeof id === 'string' && id !== '';
}

/**
 * Operations that cross whole only in one form of their parameters (for the caller's claimed grant); any other form runs
 * on the client, as before. request_tools crosses only as the persist `{surface}` without `tools`, for a grant with an
 * OAuth client id: the listing and descriptor forms read the operation registry in the client process, and the stdio
 * session widen (no client id) changes the client's own session. A `{surface, tools}` call runs on the client and sends
 * its inner persist whole (the handler calls the registered, wrapped handler).
 */
export const REMOTE_WHOLE_PARAM_FORMS: Readonly<Record<string, (params: Record<string, unknown>, auth: Record<string, unknown> | null) => boolean>> = {
  request_tools: (params, auth) => params.surface !== undefined && params.tools === undefined
    && typeof auth?.clientId === 'string' && auth.clientId !== '',
  // Only the schema 2 catalog: the other forms (schema 1 and the unversioned call) run on the client.
  list_skills: params => params.schema_version === 2,
  get_skill: params => params.schema_version === 2,
};

/** True when `name` is a whole operation a remote caller may send over the served wire. */
export function remoteWholeOperation(name: unknown): name is string {
  return typeof name === 'string' && Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name);
}

/** True when operation `name` with `params`, for the caller's claimed grant `auth`, crosses whole over the served wire. */
export function remoteWholeOperationForm(name: unknown, params: unknown, auth: unknown): boolean {
  if (!remoteWholeOperation(name)) return false;
  const form = REMOTE_WHOLE_PARAM_FORMS[name];
  if (!form) return true;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const grant = auth && typeof auth === 'object' && !Array.isArray(auth) ? auth as Record<string, unknown> : null;
  return form(params as Record<string, unknown>, grant);
}

/** True for a served client (no store of its own) whose brain server runs multi-user (its hello lists `multi_writer`). */
export function servedMultiuserClient(engine: unknown): boolean {
  const caps = (engine as { capabilities?: ReadonlySet<string> } | null)?.capabilities;
  return !!caps && caps.has('served') && caps.has('multi_writer');
}

/**
 * True for a served client whose brain server said, in its hello, that the connection's credential allows only remote
 * callers (a member key, served/auth.ts): every operation it runs is a remote caller's, so its writes cross whole too.
 */
export function servedRemoteFloor(engine: unknown): boolean {
  if (!engine || typeof engine !== 'object') return false;
  return (servedConnectionOf(engine) as { hello?: { floor?: unknown } } | undefined)?.hello?.floor === 'remote';
}

/** The remote caller's grant a client sends as its narrowing claim: the AuthInfo without its bearer token. */
export function claimedAuth(ctx: OperationContext): Record<string, unknown> | null {
  const auth = (ctx as { auth?: Record<string, unknown> }).auth;
  if (!auth || typeof auth !== 'object') return null;
  const { token: _token, ...rest } = auth;
  return rest;
}

/**
 * The context fields a remote whole operation carries besides the claim (plain data only). `surfaceCeiling` (the MCP
 * server's surface ceiling, read by request_tools) is a narrowing claim: the brain server has no ceiling of its own
 * ('full'), so the claim can only lower it, and a value that is not a surface name is refused.
 */
export const REMOTE_CONTEXT_KEYS = ['sourceId', 'admissionOrigin', 'localFederatedSourceIds', 'agentLabel', 'transport', 'takesHoldersAllowList', 'surfaceCeiling'] as const;

/**
 * A guest note's attribution channels (guests/admission.ts GuestChannels), reduced to what guest admission reads: the
 * X-Gbrain-Guest header and the `guest` key of request-level _meta. No other _meta key crosses. Undefined when the call
 * carries neither. The brain server runs the same parseGuestAttribution on it, so a malformed label refuses there as
 * it does in process.
 */
export function claimedGuestChannels(ctx: OperationContext): GuestChannels | undefined {
  const channels = ctx.guestChannels;
  const out: GuestChannels = {};
  if (typeof channels?.header === 'string') out.header = channels.header;
  const meta = channels?.requestMeta;
  if (meta && typeof meta === 'object' && !Array.isArray(meta) && Object.hasOwn(meta, 'guest')) {
    // An own `guest` key that holds undefined does not survive the wire; null refuses the same way (not an object).
    const guest = (meta as { guest?: unknown }).guest;
    out.requestMeta = { guest: guest === undefined ? null : guest };
  }
  return out.header === undefined && out.requestMeta === undefined ? undefined : out;
}

/** The attribution a remote whole operation carries: only the reduced shape claimedGuestChannels sends, or nothing. */
function guestChannelsOf(name: string, context: unknown): { guestChannels?: GuestChannels } {
  const channels = (context as Record<string, unknown> | null)?.guestChannels;
  if (channels === undefined) return {};
  const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const meta = plain(channels) ? channels.requestMeta : undefined;
  if (!plain(channels) || Object.keys(channels).some(key => key !== 'header' && key !== 'requestMeta')
    || (channels.header !== undefined && typeof channels.header !== 'string')
    || (meta !== undefined && !(plain(meta) && Object.keys(meta).length === 1 && Object.hasOwn(meta, 'guest')))) {
    throw ownerIpcRefusal(name, 'its guest attribution is not the X-Gbrain-Guest header and _meta.guest alone');
  }
  return { guestChannels: channels as GuestChannels };
}

/** The surface names a claimed `surfaceCeiling` may hold (mcp/surface.ts McpSurface). */
const SURFACE_CEILINGS: ReadonlySet<string> = new Set(['verbs', 'starter', 'full'] satisfies McpSurface[]);

/** True for a call of `runOperation` (args `[name, params, context, { auth }]`) whose operation and form are on the closed list. */
export function remoteWholeOperationCall(kind: unknown, member: unknown, args: unknown): boolean {
  return kind === 'fn' && member === OWNER_RUN_OPERATION && Array.isArray(args)
    && remoteWholeOperationForm(args[0], args[1], (args[3] as { auth?: unknown } | null | undefined)?.auth);
}

/**
 * The client's last step for a remote whole operation whose answer needs state in the caller's process: request_tools
 * runs the caller's tools/list_changed hook after a persist the brain server ran, as the in-process persist does.
 */
export async function finishRemoteWholeOperation(name: string, ctx: OperationContext, result: unknown): Promise<unknown> {
  const answer = result as { persisted?: unknown; surface?: unknown } | null;
  if (name !== 'request_tools' || answer?.persisted !== true || typeof answer.surface !== 'string') return result;
  const { persistedSurfaceAnswer } = await import('../../ops/request-tools.ts');
  return persistedSurfaceAnswer(ctx, answer.surface);
}

/**
 * The context a remote whole operation runs with on the brain server: `auth` from the caller's grant (a narrowing claim
 * of the owner's floor, or a member key's stored grant, which served/session.ts puts in place of the claimed one), the plain context keys, a guest note's attribution
 * channels, and nothing else. Refuses an operation off the closed list, a claim that is not a grant, a grant whose scopes
 * do not allow the operation, a grant whose operation list or slug-prefix binding does not allow it, and guest attribution in any shape but the header and _meta.guest.
 */
export function remoteOperationContext(name: string, op: Operation, context: unknown, claim: unknown): Record<string, unknown> {
  if (!remoteWholeOperation(name)) throw ownerIpcRefusal(name, 'a remote caller\'s whole operation is not run by the brain owner');
  const ceiling = (context as Record<string, unknown> | null)?.surfaceCeiling;
  if (ceiling !== undefined && !(typeof ceiling === 'string' && SURFACE_CEILINGS.has(ceiling))) {
    throw ownerIpcRefusal(name, 'its claimed surface ceiling is not a surface name');
  }
  const auth = (claim as { auth?: unknown } | null)?.auth;
  // A remote caller with no grant (an MCP stdio client of the owner's own process) runs with none, as in process.
  const guest = guestChannelsOf(name, context);
  if (auth === null || auth === undefined) {
    if (REMOTE_WHOLE_CLAIM_REQUIRED.has(name)) throw credentialRequired(name);
    return { ...contextKeys(context), ...guest };
  }
  if (typeof auth !== 'object' || Array.isArray(auth) || !Array.isArray((auth as { scopes?: unknown }).scopes)
    || !(auth as { scopes: unknown[] }).scopes.every(s => typeof s === 'string')) {
    throw ownerIpcRefusal(name, 'its caller grant is not an object with a scope list');
  }
  // A receipt read answers a credential's own receipts: a grant that names none is refused like no grant (credentialRequired).
  if (REMOTE_WHOLE_CLAIM_REQUIRED.has(name) && !credentialPrincipal(auth)) throw credentialRequired(name);
  const scopes = (auth as { scopes: string[] }).scopes;
  if (!operationScopesAllowed(scopes, op)) {
    throw opError('permission_denied', `${name} needs the ${op.scope ?? 'read'} scope, which the caller's grant does not hold, so nothing ran.`,
      'Use a credential whose grant holds the scope the operation needs.', { reason: 'scope_missing', detail: `member=${name} via=served ran=false written=nothing` });
  }
  // The grant's operation list and slug-prefix binding, as the HTTP server's dispatch applies them before a handler runs.
  enforceBoundClientOpAllowList(auth as AuthInfo, op);
  return { ...contextKeys(context), ...guest, auth };
}

/** The plain context keys of a remote whole operation (REMOTE_CONTEXT_KEYS), nothing else. */
function contextKeys(context: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of REMOTE_CONTEXT_KEYS) {
    const value = (context as Record<string, unknown> | null)?.[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}
