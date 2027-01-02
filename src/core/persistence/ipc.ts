/** Dedicated, bounded local persistence transport. Hook IPC keeps its own small frame budget. */
import net, { type Server, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { OperationError, markNotAdmitted, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { brainMovedMessage, type Action } from '../agent-output.ts';
import { codeEntry } from '../error-catalogue.ts';
import type { ProjectionBacklog } from '../page-state/projections.ts';
import { resolveSocketPathForConfig, socketHasLiveListener } from '../context/resolve-ipc.ts';
import { ownerExceptionFailure, ownerExceptionLogText } from './publication-failure.ts';
import { isWriteErrorCode, isWriteReceipt, isWriteRequestId, publicWriteReceipt, type WriteReceipt } from './types.ts';
import { isWireWriteWaitMs, PAGE_BATCH_DEFAULT_WAIT_MS, PERSISTENCE_LISTENER_CAPACITY, refusedAttempt, WRITE_ADMISSION_HEADROOM_MS } from './write-wait.ts';
import { isPersistenceAdminExtension, isPersistenceAdminOperation, PERSISTENCE_ADMIN_EXTENSIONS, PERSISTENCE_ADMIN_OPERATIONS, type PersistenceAdminExtension, type PersistenceAdminOperation } from './admin-contract.ts';
import { claimLocalIpcBinding, isWindowsIpcPipe, prepareLocalIpcPath } from '../context/ipc-path.ts';
import type { BehaviorEnv } from '../cli-socket/identity.ts';

export { PERSISTENCE_LISTENER_CAPACITY };
export const PERSISTENCE_IPC_VERSION = 1;
// Five million content bytes can require six JSON bytes each (e.g. NUL).
// Leave bounded room for frontmatter, credentials, routing, and the envelope.
export const PERSISTENCE_IPC_MAX_BYTES = 32 * 1024 * 1024;
/** Requests running at once, and separately connections still sending their frame. */
export const PERSISTENCE_IPC_MAX_CONNECTIONS = 8;
/** Refused callers the listener still owes its answer; one past this is closed without it. */
const MAX_REFUSING = 64;
/** How long an answered caller may take to read its reply and close before its connection, and the slot it holds, is dropped. */
const REPLY_DRAIN_MS = 30_000;
const REFUSAL_LINGER_MS = 2_000;
export const PERSISTENCE_IPC_OPERATIONS = [
  'put_page', 'put_pages', 'capture', 'delete_page', 'restore_page', 'revert_version', 'edit_page', 'append_page',
  'remember', 'forget', 'extract_facts', 'get_write_request', 'list_write_requests', 'cancel_write_request',
  'get_page', 'fetch', 'get_recent_transcripts',
  'find_pages', 'list_pages', 'search', 'query', 'search_exact', 'get_tags', 'get_links', 'get_backlinks', 'get_timeline',
  'get_versions', 'traverse_graph', 'whois', 'entity', 'recall', 'open_loops', 'known_names', 'get_stats', 'find_conflicts', 'entity_timeline', 'episode_query',
  'list_skills', 'get_skill', 'get_skill_asset', 'list_brain_skillpack',
  'put_skill', 'delete_skill', 'join_brain', 'sync_brain_skills', 'leave_brain',
  'get_skill_policy', 'set_skill_policy', 'get_skill_retention', 'prune_skill_revisions',
  'retain_skill_revision', 'import_skill_proposal',
  'add_tag', 'remove_tag', 'add_timeline_entry', 'add_link', 'remove_link', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove', 'takes_rebuild',
  'purge_fact', 'list_page_purges', 'unpurge_page',
] as const;
/**
 * G8: the reads an owner answers for its trusted local CLI since G8. Capabilities list them in `read_extensions`, never in
 * `operations`, because an older CLI rejects a capability reply whose `operations` names one it does not know.
 */
export const PERSISTENCE_IPC_READ_EXTENSIONS: readonly PersistenceIpcOperation[] = [
  'find_pages', 'list_pages', 'search', 'query', 'search_exact', 'get_tags', 'get_links', 'get_backlinks', 'get_timeline',
  'get_versions', 'traverse_graph', 'whois', 'entity', 'recall', 'open_loops', 'known_names', 'get_stats', 'find_conflicts', 'entity_timeline', 'episode_query',
];
/**
 * #12508: of those reads, the ones that call no model or embedding provider, so a provider key or endpoint set in only one
 * of the two environments cannot change their answer. `search` joins them with `match: "keyword"` (readUsesProvider).
 */
const PROVIDER_FREE_READS: ReadonlySet<string> = new Set([
  'find_pages', 'list_pages', 'search_exact', 'get_tags', 'get_links', 'get_backlinks', 'get_timeline', 'get_versions', 'traverse_graph',
  'whois', 'entity', 'open_loops',
]);
export function readUsesProvider(operation: string, params: Record<string, unknown>): boolean {
  return !PROVIDER_FREE_READS.has(operation) && !(operation === 'search' && params.match === 'keyword');
}
/**
 * Owner-only operations the resident owner runs for its verified local CLI
 * registration alone (never for a stdio or HTTP MCP session it also hosts),
 * whatever the writer grant's scopes. The CLI asks for the user's typed
 * confirmation before it sends one; the handler re-checks that binding.
 */
export const LOCAL_CLI_OWNER_OPERATIONS: ReadonlySet<string> = new Set(['purge_fact', 'list_page_purges', 'unpurge_page']);
export type PersistenceIpcOperation = typeof PERSISTENCE_IPC_OPERATIONS[number];
const OPERATIONS = new Set<string>(PERSISTENCE_IPC_OPERATIONS);
const MUTATIONS = new Set<string>([
  'put_page', 'put_pages', 'capture', 'delete_page', 'restore_page', 'revert_version', 'edit_page', 'append_page', 'remember', 'forget', 'extract_facts',
  'put_skill', 'delete_skill', 'import_skill_proposal',
  'add_tag', 'remove_tag', 'add_timeline_entry', 'add_link', 'remove_link', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove', 'takes_rebuild',
]);

export interface PersistenceIpcRegistration {
  id: string;
  credential: string;
  lane: 'cli' | 'stdio';
}

export interface PersistenceIpcRequest {
  version: 1;
  kind: 'operation';
  brain_id: string;
  operation: PersistenceIpcOperation;
  params: Record<string, unknown>;
  registration: PersistenceIpcRegistration;
  /** Client resolves flag/env/dotfile tiers; owner resolves DB tiers using this cwd. */
  routing: { source: string | null; cwd: string };
  /** #5232: the caller's commit wait; sent only to owners advertising `write_wait`. */
  write_wait_ms?: number;
  /** GBRA-498: the room the CLI's `--room` named; sent only to owners advertising `room`, which answer `{ [PERSISTENCE_ROOM_MARKED_KEY]: … }`. */
  room?: string;
  /** G8, #12387: a read or write asks for its degraded stamp and notices; sent only to owners advertising `meta`, which answer `{ [PERSISTENCE_META_KEY]: … }`. */
  with_meta?: true;
  /** GST-4183: the calling CLI's agent marker (interaction.ts ownerWriteAgentMarker); sent only to owners advertising `agent_marker`. */
  agent_marker?: string;
}

export interface PersistenceIpcCapabilities {
  version: 1;
  brain_id: string;
  operations: readonly PersistenceIpcOperation[];
  max_frame_bytes: number;
  /** Optional for protocol compatibility with owners predating local administration. Frozen: new operations go in `administration_extensions`. */
  administration?: readonly PersistenceAdminOperation[];
  /** #6650: administration added after `administration` froze; older clients ignore the key, a client keeps only the entries it knows. */
  administration_extensions?: readonly PersistenceAdminExtension[];
  /** #5232: the owner honors `write_wait_ms` on operation requests. */
  write_wait?: true;
  /** GBRA-498: the owner marks its trusted local CLI's answer for a `room` on operation requests. */
  room?: true;
  /** G8: the owner returns its trusted local CLI's answer with the call's degraded stamp and rendered notices on `with_meta`. */
  meta?: true;
  /** GST-4183: the owner runs its trusted local CLI's call under the `agent_marker` it names. */
  agent_marker?: true;
  /** The owner purges no fact without the revision of its preview (facts/purge.ts). */
  purge_revision?: true;
  /** The owner asks for the brain owner's code before it withdraws or purges a saved rule while enforcement is on. */
  saved_rules?: true;
  /** G8: the reads beyond `operations` this owner answers (PERSISTENCE_IPC_READ_EXTENSIONS); an entry this build does not know is ignored. */
  read_extensions?: readonly PersistenceIpcOperation[];
  /** G8: the owner's read-behavior environment (cli-socket behaviorEnv: value hashes and credential names, never a value). */
  read_env?: BehaviorEnv;
}

/** GBRA-498: the one key of an owner's answer to a request that named a room: the marked result, its room meta and notices. */
export const PERSISTENCE_ROOM_MARKED_KEY = 'room_marked';
/** G8: the one key of an owner's answer to a `with_meta` request: the result and its `degraded`, `gbrain_notices` and `retrieval` meta. */
export const PERSISTENCE_META_KEY = 'with_meta';
/** The longest `--room` a request carries; a longer one stays with the CLI, which marks every item unknown. */
export const PERSISTENCE_ROOM_MAX_CHARS = 4_096;

export interface PersistenceIpcAdminRequest {
  version: 1;
  kind: 'administration';
  brain_id: string;
  operation: PersistenceAdminOperation;
  params: Record<string, unknown>;
  registration: PersistenceIpcRegistration;
}

/**
 * #5401: the resident's queued text-projection backlog. Counts only, never
 * identifiers. #6803: `pending` and `failed` keep their meaning (rows the
 * resident drains); the class counts are optional, so an older doctor reading
 * a new reply sees an unchanged `pending` and a new doctor reading an old one
 * knows the resident predates them.
 */
export type PersistenceProjectionStatus = ProjectionBacklog;
const PROJECTION_CLASS_KEYS = ['sealable', 'sealable_with_visual', 'reimport', 'ocr_required', 'protected', 'archived'] as const;

export interface PersistenceIpcProvider {
  brainId: string;
  /** Read-only and credential-free, like capabilities: serves doctor while this process holds the datastore. */
  projectionStatus?(): Promise<PersistenceProjectionStatus>;
  /** Authenticate registration against the DB, reconstruct context, then dispatch through the registry. */
  dispatch(request: PersistenceIpcRequest): Promise<unknown>;
  /** Verify the live CLI registration again; never accept stdio or a wire trust assertion. */
  administer?(request: PersistenceIpcAdminRequest): Promise<unknown>;
}

export interface PersistenceIpcBinding {
  server: Server;
  socketPath: string;
  /** Stops admission. In-flight durable work is drained by the owner's persistence lifecycle. */
  close(): void;
}

export function isPersistenceIpcOperation(value: unknown): value is PersistenceIpcOperation {
  return typeof value === 'string' && OPERATIONS.has(value);
}

export function isPersistenceIpcMutation(value: string): boolean {
  return MUTATIONS.has(value);
}

export function persistenceSocketPathForConfig(config: Parameters<typeof resolveSocketPathForConfig>[0]): string | null {
  return resolveSocketPathForConfig(config, 'persistence');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
}

export function isPersistenceIpcRegistration(value: unknown): value is PersistenceIpcRegistration {
  return record(value) && exactKeys(value, ['id', 'credential', 'lane'])
    && isWriteRequestId(value.id)
    && typeof value.credential === 'string' && /^[a-f0-9]{64}$/.test(value.credential)
    && (value.lane === 'cli' || value.lane === 'stdio');
}

const OPERATION_REQUEST_KEYS = ['version', 'kind', 'brain_id', 'operation', 'params', 'registration', 'routing'];
function operationRequest(value: unknown): value is PersistenceIpcRequest {
  if (!record(value) || !exactKeys(value, [...OPERATION_REQUEST_KEYS, ...['write_wait_ms', 'room', 'with_meta', 'agent_marker'].filter(k => Object.prototype.hasOwnProperty.call(value, k))])) return false;
  if (value.room !== undefined && !(typeof value.room === 'string' && value.room.length <= PERSISTENCE_ROOM_MAX_CHARS)) return false;
  if (value.with_meta !== undefined && value.with_meta !== true) return false;
  if (value.agent_marker !== undefined && !(typeof value.agent_marker === 'string' && /^[A-Za-z0-9_]{1,128}$/.test(value.agent_marker))) return false;
  if (value.write_wait_ms !== undefined && !(typeof value.write_wait_ms === 'number'
    && Number.isSafeInteger(value.write_wait_ms) && value.write_wait_ms >= 0)) return false;
  if (value.version !== 1 || value.kind !== 'operation' || !isWriteRequestId(value.brain_id)
    || !isPersistenceIpcOperation(value.operation) || !record(value.params)
    || !isPersistenceIpcRegistration(value.registration) || !record(value.routing)
    || !exactKeys(value.routing, ['source', 'cwd'])) return false;
  if (!(value.routing.source === null || typeof value.routing.source === 'string' && /^(?:[a-z0-9-]{1,32}|__all__)$/.test(value.routing.source))) return false;
  if (typeof value.routing.cwd !== 'string' || value.routing.cwd.length > 32_768 || !isAbsolute(value.routing.cwd)) return false;
  // Wire mutations always have an ID BEFORE bytes are sent. Never allocate
  // an ID on the listener: a lost acknowledgment must be replayable.
  return !isPersistenceIpcMutation(value.operation) || isWriteRequestId(value.params.request_id);
}

function administrationRequest(value: unknown): value is PersistenceIpcAdminRequest {
  return record(value) && exactKeys(value, ['version', 'kind', 'brain_id', 'operation', 'params', 'registration'])
    && value.version === 1 && value.kind === 'administration' && isWriteRequestId(value.brain_id)
    && isPersistenceAdminOperation(value.operation) && record(value.params)
    && isPersistenceIpcRegistration(value.registration) && value.registration.lane === 'cli';
}

const writerStatusFix = (why: string): Action => readFix(why, { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] });
const ownerVersionsFix = (): Action => writerStatusFix(
  'Shows the running owner, this host and the latest admitter and consumer versions per host, read-only, to spot a CLI and owner on different releases.');
const clientBug = (message: string): OperationError => opError('invalid_params', message,
  'This gbrain build produced a malformed local persistence request, so nothing was sent to the owner. It is a client fault, not a caller mistake: run gbrain doctor --json on this host and report it to the user with the command that failed.',
  { fix: readFix('Checks this installation and its persistence owner without changing anything.', { argv: ['gbrain', 'doctor', '--json'] }) });

/**
 * #9224: an owner fault that is not an OperationError crosses the socket as `internal_error` with an incident ID,
 * how to recover and a read-only fix naming the owner; the cause itself goes only to the owner's own stderr.
 */
function publicError(error: unknown, requestId?: string): Record<string, unknown> {
  if (error instanceof OperationError) return error.toJSON();
  const moved = brainMovedMessage(error);
  if (moved !== null) return opError('brain_moved', moved, codeEntry('brain_moved')!.suggestion).toJSON();
  const incident = randomUUID();
  // Never reflect driver errors, SQL, credentials, or private payloads: the cause stays on this host's owner log.
  try {
    process.stderr.write(`[gbrain persistence] request failed in this owner (incident ${incident}):${redactConnectionInfo(ownerExceptionLogText(ownerExceptionFailure(error).detail))}\n`);
  } catch { /* stderr gone */ }
  return opError('internal_error', `The persistence owner failed while running this request (incident ${incident}); the request itself was not at fault.`,
    `The process that holds this brain (the command in fix names it) hit an internal fault and wrote the cause to its own stderr under incident ${incident}; nothing about it crosses the local socket. ${requestId
      ? `The write may have partly run: inspect request ${requestId} with gbrain write-request ${requestId} before resubmitting it. `
      : ''}Restart that owner (for a gbrain serve an agent app launched, restart its MCP server or the agent session), then run the same command again; with no owner running, the CLI opens the brain itself. If it fails again after a restart, tell the user and give them the incident ID.`,
    { detail: 'owner_internal', fix: writerStatusFix('Names the process that owns this brain (its PID, lane and gbrain version), read-only, so it can be restarted.') }).toJSON();
}

function responseFrame(value: unknown): string {
  const frame = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(frame) > PERSISTENCE_IPC_MAX_BYTES) {
    throw opError('response_too_large', 'Persistence response exceeds the local transport limit.',
      `Nothing larger than ${PERSISTENCE_IPC_MAX_BYTES} bytes crosses the local persistence socket, so this frame was not delivered. A write may still have committed on the owner: inspect it by its request_id (get_write_request, or gbrain write-request on the CLI) before resubmitting; for a read, ask for less (a smaller page, limit or selection).`);
  }
  return frame;
}

/**
 * #12507: the listener is full, so this attempt ran nothing. A bare close would read as a lost acknowledgment. The listener
 * never looks a write up, so it cannot say that nothing was saved under `requestId`: an attempt before this one may have been.
 * Only `neverSent`, which the caller that made the ID knows, proves that (`not_admitted`).
 */
export function listenerCapacity(requestId?: string, neverSent = false): OperationError {
  const busy = `The process that holds this brain is already running ${PERSISTENCE_IPC_MAX_CONNECTIONS} local requests.`;
  const error = opError('queue_capacity', 'The persistence listener is at capacity, so this attempt was not taken.'
    + (requestId && !neverSent ? ` Whether an earlier attempt with request_id ${requestId} was saved is unknown.` : ''),
    !requestId ? `${busy} Run the same command again in a few seconds.`
      : neverSent ? `${busy} Nothing was written: run it again in a few seconds with the same arguments and the same request_id (${requestId}); never allocate a replacement ID.`
        : `${busy} Run it again in a few seconds with the same arguments and the same request_id (${requestId}): it returns the saved result, or saves the write once. Never allocate a replacement ID.`,
    { detail: PERSISTENCE_LISTENER_CAPACITY, retryable: true });
  if (requestId) error.requestId = requestId;
  return neverSent ? markNotAdmitted(error) : error;
}

/** Bind only when no live listener owns the discovery path. Never displace on timeout. */
export async function startPersistenceIpcServer(
  socketPath: string,
  provider: PersistenceIpcProvider,
): Promise<PersistenceIpcBinding | null> {
  if (!isWriteRequestId(provider.brainId)) throw new Error('Persistence IPC requires a durable brain UUID.');
  const binding = await claimLocalIpcBinding(socketPath);
  if (!binding) return null;
  const readEnv = (await import('../cli-socket/identity.ts')).behaviorEnv(process.env);
  socketPath = binding.socketPath;
  if (await socketHasLiveListener(socketPath)) { await binding.release(); return null; }
  try {
    // Refuse to remove ordinary files or symlinks from the discovery path.
    if (binding.removeStaleWindowsSocket) binding.removeStaleWindowsSocket();
    else if (!isWindowsIpcPipe(socketPath)) {
      if (!lstatSync(socketPath).isSocket()) throw new Error('Persistence IPC path is not a socket.');
      unlinkSync(socketPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { await binding.release(); throw error; }
  }

  const sockets = new Set<Socket>();
  // #12507: a slot is held by a connection still sending its frame (`reading`) or by a request the owner took (`active`),
  // so a write waiting for its commit never uses up the slots a new caller needs to be read and answered. Either slot is
  // held until the connection closes, so callers that stop reading their replies cannot pile up beyond the slots.
  let reading = 0;
  let refusing = 0;
  let active = 0;
  let closing = false;
  const server = net.createServer(socket => {
    socket.on('error', () => { /* transport loss never cancels durable work */ });
    const full = reading >= PERSISTENCE_IPC_MAX_CONNECTIONS;
    if (closing || full && refusing >= MAX_REFUSING) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (full) {
      refusing++;
      const linger = setTimeout(() => socket.destroy(), REFUSAL_LINGER_MS);
      linger.unref();
      socket.once('close', () => { refusing--; clearTimeout(linger); });
      socket.resume(); // discard what it sends: closing with unread bytes can reset the connection before the caller reads the refusal
      socket.end(responseFrame({ version: 1, ok: false, error: listenerCapacity().toJSON() }));
      return;
    }
    reading++;
    let slotHeld = true;
    const releaseSlot = () => { if (slotHeld) { slotHeld = false; reading--; } };
    socket.once('close', releaseSlot);
    let chunks: Buffer[] = [];
    let bytes = 0;
    let handled = false;
    const readTimeout = setTimeout(() => socket.destroy(), 15_000);
    readTimeout.unref();
    socket.once('close', () => clearTimeout(readTimeout));
    socket.on('data', data => {
      const chunk = typeof data === 'string' ? Buffer.from(data) : data;
      if (handled) return;
      bytes += chunk.length;
      if (bytes > PERSISTENCE_IPC_MAX_BYTES) { handled = true; socket.destroy(); return; }
      const newline = chunk.indexOf(10);
      chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
      if (newline === -1) return;
      handled = true; // latch before async dispatch, even if another frame arrives
      clearTimeout(readTimeout);
      const payload = Buffer.concat(chunks).toString('utf8');
      chunks = [];
      void (async () => {
        let admitted = false;
        let mutation: { requestId: string; receipt?: WriteReceipt } | undefined;
        try {
          const request: unknown = JSON.parse(payload);
          if (record(request) && exactKeys(request, ['version', 'kind']) && request.version === 1 && request.kind === 'capabilities') {
            socket.end(responseFrame({ version: 1, ok: true, result: {
              version: 1, brain_id: provider.brainId, operations: PERSISTENCE_IPC_OPERATIONS.filter(op => !PERSISTENCE_IPC_READ_EXTENSIONS.includes(op)),
              max_frame_bytes: PERSISTENCE_IPC_MAX_BYTES,
              ...(provider.administer ? { administration: PERSISTENCE_ADMIN_OPERATIONS, administration_extensions: PERSISTENCE_ADMIN_EXTENSIONS } : {}),
              write_wait: true,
              room: true,
              meta: true,
              agent_marker: true,
              purge_revision: true,
              saved_rules: true,
              read_extensions: PERSISTENCE_IPC_READ_EXTENSIONS,
              read_env: readEnv,
            } satisfies PersistenceIpcCapabilities }));
            return;
          }
          if (record(request) && exactKeys(request, ['version', 'kind']) && request.version === 1 && request.kind === 'projection_status') {
            if (!provider.projectionStatus) throw opError('unavailable', 'This owner does not report projection status.',
              'The running persistence owner predates projection status reporting, so the status could not be read; nothing changed. Restart the owner on this gbrain release, or read the owner state with the command in fix instead.',
              { fix: ownerVersionsFix() });
            if (active >= PERSISTENCE_IPC_MAX_CONNECTIONS) throw listenerCapacity();
            active++;
            admitted = true;
            releaseSlot();
            const status = await provider.projectionStatus();
            if (!socket.destroyed) socket.end(responseFrame({ version: 1, ok: true, result: status }));
            return;
          }
          if (!operationRequest(request) && !administrationRequest(request)) throw opError('invalid_params', 'Invalid persistence request envelope.',
            'The owner rejected the request frame as malformed, so nothing was admitted. This usually means the CLI and the running owner are different gbrain releases: compare them with the command in fix, restart the owner on the CLI\'s release, then submit the request again.',
            { fix: ownerVersionsFix() });
          if (request.brain_id !== provider.brainId) throw opError('source_changed', 'The persistence listener now serves a different brain.',
            `This socket's owner serves brain ${provider.brainId}, not the brain ${request.brain_id} the request was built for, so nothing was admitted. Check which brain the command targets (its brain selection) against the owner in fix, then submit the request again.`,
            { fix: writerStatusFix('Shows the brain this host\'s owner serves and its sources, read-only.') });
          if (active >= PERSISTENCE_IPC_MAX_CONNECTIONS) throw listenerCapacity();
          active++;
          admitted = true;
          releaseSlot();
          if (request.kind === 'administration' && !provider.administer) throw opError('unavailable', 'This owner does not support local administration.',
            'The running persistence owner was started without local administration (an older release or a non-CLI owner), so nothing ran. Restart the owner on this gbrain release, or stop it and run the administration command from the gbrain CLI on this host.',
            { fix: ownerVersionsFix() });
          if (request.kind === 'operation' && isPersistenceIpcMutation(request.operation)) mutation = { requestId: request.params.request_id as string };
          const result = request.kind === 'administration' ? await provider.administer!(request) : await provider.dispatch(request);
          const wrapped = record(result) ? result[PERSISTENCE_META_KEY] ?? result[PERSISTENCE_ROOM_MARKED_KEY] : undefined;
          const body = record(wrapped) ? wrapped.result : result;
          if (mutation && record(body) && isWriteReceipt(body.write_request)) mutation.receipt = body.write_request;
          if (!socket.destroyed) socket.end(responseFrame({ version: 1, ok: true, result }));
        } catch (error) {
          // #6989: a write whose reply is too large to frame may have committed; the error carries its request ID (and
          // receipt, when the result held one) so the advice to inspect it is actionable. A read gets none.
          if (mutation && error instanceof OperationError && error.code === 'response_too_large') {
            error.requestId = mutation.requestId;
            if (mutation.receipt) error.writeRequest = publicWriteReceipt(mutation.receipt);
          }
          if (!socket.destroyed) socket.end(responseFrame({ version: 1, ok: false, error: publicError(error, mutation?.requestId) }));
        } finally {
          const closed = () => { if (admitted) active--; };
          if (socket.destroyed) closed();
          else {
            const drain = setTimeout(() => socket.destroy(), REPLY_DRAIN_MS);
            drain.unref();
            socket.once('close', () => { clearTimeout(drain); closed(); });
          }
        }
      })();
    });
  });
  let listened = false;
  server.once('close', () => { void binding.release(); });
  const bound = await new Promise<boolean>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    };
    server.once('error', onError);
    server.listen(socketPath, () => {
      listened = true;
      try {
        if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
        server.off('error', onError);
        server.on('error', () => {});
        resolve(true);
      } catch (error) {
        closing = true;
        server.close();
        for (const socket of sockets) socket.destroy();
        reject(error);
      }
    });
  }).catch(async error => { if (!listened) await binding.release(); throw error; });
  if (!bound) { await binding.release(); return null; }
  return {
    server, socketPath,
    close() {
      if (closing) return;
      closing = true;
      server.close(); // own socket only; never blind-unlink a replacement owner
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** No receipt is fabricated when delivery is ambiguous: the durable state is unknown. */
export class PersistenceIpcTransportError extends Error {
  /** Set on a read that reached its own deadline (`--timeout`, else the read default): it timed out, whatever the owner was doing. */
  readDeadlineMs?: number;
  /** This side's own timer ended the exchange, whether or not the connection had opened by then. */
  deadlinePassed = false;
  /** `timedOut`: the owner still held the connection when this side stopped waiting, so it is busy rather than gone. */
  constructor(public sent: boolean, public requestId?: string, public timedOut = false) {
    super(sent && requestId
      ? `The persistence response was lost. Submission state is unknown for request ${requestId}.`
      : timedOut && !sent ? 'The gbrain serve that holds this brain is busy and did not answer in time. The command was not sent to it, so it changed nothing.'
        : 'The local persistence owner is unavailable.');
    this.name = 'PersistenceIpcTransportError';
  }
  toJSON() {
    return {
      error: 'owner_unavailable', message: this.message,
      ...(this.requestId ? { request_id: this.requestId } : {}),
      submission_status: this.sent ? 'unknown' : 'not_sent',
      suggestion: this.requestId
        ? `Retry the same operation and arguments with request_id ${this.requestId}; do not generate a replacement ID.`
        : this.sent ? 'Inspect writer status and local registrations before repeating administration; the acknowledgment was lost.'
          : this.timedOut ? 'Run the same command again once the call it is working on is done. If it never answers, restart the agent session or server that runs it.'
            : 'Restart the persistence owner, then retry.',
    };
  }
}

/**
 * GST-1387: a wire error body's recovery contract (canonical code, detail, retryable, fix) restored onto a rebuilt
 * OperationError, so a refresh fence stays worktree_refreshing with fix.next wait across the owner hop. Only the fence's
 * fix (read-only, no consent) is carried: a rendered fix drops `ask_user`, and a receipt's fix is rendered on this side.
 */
export function restoreRecoveryContract(error: OperationError, body: Record<string, unknown>): void {
  if (typeof body.code === 'string' && body.code !== error.code) error.canonical = body.code as OperationError['canonical'];
  if (typeof body.detail === 'string') error.detail = body.detail;
  if (typeof body.retryable === 'boolean') error.retryable = body.retryable;
  if (body.not_admitted === true) markNotAdmitted(error);
  const carryWaitFix = body.code === 'worktree_refreshing'
    || (body.code === 'source_changed' && body.reason === 'uncommitted_local_edit' && body.retryable === true);
  if (record(body.fix) && carryWaitFix) { const { next: _next, command: _command, ...fix } = body.fix; error.fix = fix as unknown as Action; }
}

function remoteOperationError(value: unknown): OperationError {
  if (!record(value) || typeof value.error !== 'string' || typeof value.message !== 'string') {
    throw new Error('Malformed persistence error response.');
  }
  const error = new OperationError(value.error, value.message, typeof value.suggestion === 'string' ? value.suggestion : undefined,
    typeof value.docs === 'string' ? value.docs : undefined);
  if (typeof value.protocol_version === 'number') error.protocolVersion = value.protocol_version;
  restoreRecoveryContract(error, value);
  if (isWriteReceipt(value.write_request)) error.writeRequest = publicWriteReceipt(value.write_request);
  if (isWriteRequestId(value.request_id)) error.requestId = value.request_id;
  if (isWriteErrorCode(value.write_error)) error.writeError = value.write_error;
  if (typeof value.why === 'string') error.why = value.why;
  if (typeof value.reason === 'string') error.reason = value.reason;
  if (value.contract_version === 1) error.contractVersion = 1;
  const fix = wireAction(value.fix);
  if (fix) error.fix = fix;
  return error;
}

/**
 * #7707, #8130: the owner sends a refusal's `fix` already rendered (`toJSON`), or as the stored Action when it never loaded the renderer.
 * Back to an Action, so a delegated refusal prints the same structured fix as the direct path; a value of any other shape is dropped.
 */
export function wireAction(value: unknown): Action | undefined {
  if (!record(value) || !Array.isArray(value.consent) || typeof value.actor !== 'string' || typeof value.why !== 'string'
    || typeof value.requires_exclusive !== 'boolean') return undefined;
  const argv = Array.isArray(value.argv) && value.argv.every(arg => typeof arg === 'string') ? value.argv as string[] : undefined;
  const mcp = record(value.mcp) && typeof value.mcp.tool === 'string' && record(value.mcp.arguments) ? value.mcp as unknown as Action['mcp'] : undefined;
  if (!argv && !mcp) return undefined;
  const then = value.then === undefined ? undefined : wireAction(value.then);
  return {
    ...(value.next === 'ask_user' || value.ask_user === true ? { ask_user: true as const } : {}),
    ...(argv ? { argv } : {}), ...(mcp ? { mcp } : {}),
    consent: value.consent as Action['consent'], actor: value.actor as Action['actor'], why: value.why, requires_exclusive: value.requires_exclusive,
    ...(typeof value.user_message === 'string' ? { user_message: value.user_message } : {}),
    ...(record(value.verify) ? { verify: value.verify as Action['verify'] } : {}),
    ...(typeof value.docs === 'string' ? { docs: value.docs } : {}),
    ...(Array.isArray(value.inputs) ? { inputs: value.inputs as Action['inputs'] } : {}),
    ...(typeof value.plan_hash === 'string' ? { plan_hash: value.plan_hash } : {}),
    ...(Array.isArray(value.preview_argv) && value.preview_argv.every(arg => typeof arg === 'string') ? { preview_argv: value.preview_argv as string[] } : {}),
    ...(then ? { then } : {}),
  };
}

/** One bounded exchange. No automatic reconnect or replay here; only exchangeWhenAdmitted repeats one, and only when it was refused unadmitted. */
async function exchange(socketPath: string, request: unknown, timeoutMs: number, requestId?: string): Promise<unknown> {
  const frame = responseFrame(request);
  try { socketPath = prepareLocalIpcPath(socketPath); }
  catch { throw new PersistenceIpcTransportError(false, requestId); }
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let sent = false;
    let done = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const settle = (error?: Error, result?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(result);
    };
    const lost = () => settle(new PersistenceIpcTransportError(sent, requestId));
    const timer = setTimeout(() => settle(Object.assign(new PersistenceIpcTransportError(sent, requestId, sent), { deadlinePassed: true })), timeoutMs);
    socket.once('error', lost);
    socket.once('close', () => { if (!done) lost(); });
    socket.once('connect', () => {
      sent = true; // partial writes are ambiguous too
      socket.write(frame);
    });
    socket.on('data', data => {
      const chunk = typeof data === 'string' ? Buffer.from(data) : data;
      if (done) return;
      bytes += chunk.length;
      if (bytes > PERSISTENCE_IPC_MAX_BYTES) { lost(); return; }
      const newline = chunk.indexOf(10);
      chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
      if (newline === -1) return;
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!record(value) || value.version !== 1 || typeof value.ok !== 'boolean') { lost(); return; }
        if (value.ok) settle(undefined, value.result);
        else {
          const error = remoteOperationError(value.error);
          // #6989: an owner that predates the server-side ID still answers a mutation's oversized reply without it.
          if (requestId && error.code === 'response_too_large' && !error.requestId) error.requestId = requestId;
          settle(error);
        }
      } catch { lost(); }
    });
  });
}

/** A write asked again later than it was built: every reply deadline it carries (`write_wait_ms`, its own `wait_ms`, put_pages' default) is cut to `leftMs`. `wait_ms` is never part of a write's identity (#6007); an invalid one is sent as given, for the owner to refuse. */
function waitingAtMost(request: object, waitMs: number, leftMs: number): object {
  const { operation, params } = request as { operation?: string; params?: Record<string, unknown> };
  const own = params?.wait_ms ?? (operation === 'put_pages' ? PAGE_BATCH_DEFAULT_WAIT_MS : undefined);
  return { ...request, write_wait_ms: Math.min(waitMs, leftMs), ...(isWireWriteWaitMs(own) ? { params: { ...params, wait_ms: Math.min(own, leftMs) } } : {}) };
}

/**
 * #12507: one exchange, sent again (same frame, same request_id) while the listener refuses it for its own capacity, which
 * proves that attempt ran nothing. Every other outcome, a lost acknowledgment above all, is returned as it came. Retries stop
 * while enough of the deadline is left for an admitted request to answer, so the caller ends with the typed refusal rather
 * than an unknown submission; a write's commit wait shrinks with what is left (writeExchangeBudget's rule).
 */
async function exchangeWhenAdmitted(socketPath: string, request: object, timeoutMs: number, requestId?: string): Promise<unknown> {
  const waitMs = (request as { write_wait_ms?: number }).write_wait_ms;
  const deadline = performance.now() + timeoutMs;
  const answerFloor = Math.min(5_000, timeoutMs / 3);
  for (let attempt = 0, remaining = timeoutMs; ; attempt++) {
    try {
      return await exchange(socketPath, attempt === 0 || waitMs === undefined ? request
        : waitingAtMost(request, waitMs, Math.floor(Math.max(0, remaining - WRITE_ADMISSION_HEADROOM_MS))), remaining, requestId);
    } catch (error) {
      if (!refusedAttempt(error)) throw error;
      const pause = Math.min(500, 25 * 2 ** attempt) * (0.5 + Math.random() / 2);
      remaining = deadline - performance.now() - pause;
      if (remaining < answerFloor) {
        if (requestId) error.requestId = requestId;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }
}

/** Asks what the owner can do. It carries no work, so a failure here never leaves a command's outcome open: `sent` is false. */
export async function requestPersistenceCapabilities(socketPath: string, timeoutMs = 2_000): Promise<PersistenceIpcCapabilities> {
  const value = await exchangeWhenAdmitted(socketPath, { version: 1, kind: 'capabilities' } as object, timeoutMs).catch((error: unknown) => {
    throw error instanceof PersistenceIpcTransportError ? Object.assign(new PersistenceIpcTransportError(false, undefined, error.timedOut), { deadlinePassed: error.deadlinePassed }) : error;
  });
  if (!record(value) || value.version !== 1 || !isWriteRequestId(value.brain_id)
    || !Array.isArray(value.operations) || !value.operations.every(isPersistenceIpcOperation)
    || value.administration !== undefined && (!Array.isArray(value.administration) || !value.administration.every(isPersistenceAdminOperation))
    || typeof value.max_frame_bytes !== 'number' || !Number.isSafeInteger(value.max_frame_bytes)
    || value.max_frame_bytes < 1 || value.max_frame_bytes > PERSISTENCE_IPC_MAX_BYTES) {
    throw new PersistenceIpcTransportError(false);
  }
  // #6650: an extension list is advisory: a malformed one is dropped, an entry this build does not know is ignored.
  const extensions = Array.isArray(value.administration_extensions) ? value.administration_extensions.filter(isPersistenceAdminExtension) : undefined;
  const reads = Array.isArray(value.read_extensions) ? value.read_extensions.filter(isPersistenceIpcOperation) : undefined;
  const env = record(value.read_env) && record(value.read_env.values) && Array.isArray(value.read_env.credentials) ? value.read_env : undefined;
  const { administration_extensions: _ignored, read_extensions: _reads, read_env: _env, ...rest } = value;
  return { ...rest, ...(extensions ? { administration_extensions: extensions } : {}), ...(reads ? { read_extensions: reads } : {}),
    ...(env ? { read_env: env } : {}) } as unknown as PersistenceIpcCapabilities;
}

/** Whether a resident owner's capabilities include an administration operation (a frozen one or an extension). */
export function ownerAdministers(capability: Pick<PersistenceIpcCapabilities, 'administration' | 'administration_extensions'>, operation: PersistenceAdminOperation): boolean {
  return isPersistenceAdminExtension(operation) ? capability.administration_extensions?.includes(operation) === true : capability.administration?.includes(operation) === true;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function requestPersistenceProjectionStatus(socketPath: string, timeoutMs = 2_000): Promise<PersistenceProjectionStatus> {
  const value = await exchangeWhenAdmitted(socketPath, { version: 1, kind: 'projection_status' } as object, timeoutMs);
  if (!record(value) || !count(value.pending) || !count(value.failed)
    || !(value.oldest_age_seconds === null || count(value.oldest_age_seconds))) throw new PersistenceIpcTransportError(false);
  const classes = Object.fromEntries(PROJECTION_CLASS_KEYS.flatMap(key => count(value[key]) ? [[key, value[key]]] : []));
  return { pending: value.pending, failed: value.failed, oldest_age_seconds: value.oldest_age_seconds, ...classes,
    ...(typeof value.as_of === 'string' ? { as_of: value.as_of } : {}) };
}

/** How long an operation or administration request waits for its answer unless the caller says otherwise. */
export const PERSISTENCE_IPC_TIMEOUT_MS = 30_000;

export async function requestPersistenceOperation(socketPath: string, request: PersistenceIpcRequest, timeoutMs = PERSISTENCE_IPC_TIMEOUT_MS): Promise<unknown> {
  if (!operationRequest(request)) throw clientBug('Invalid persistence request envelope.');
  return exchangeWhenAdmitted(socketPath, request, timeoutMs,
    typeof request.params.request_id === 'string' ? request.params.request_id : undefined);
}

export async function requestPersistenceAdministration(socketPath: string, request: PersistenceIpcAdminRequest, timeoutMs = PERSISTENCE_IPC_TIMEOUT_MS): Promise<unknown> {
  if (!administrationRequest(request)) throw clientBug('Invalid local administration envelope.');
  return exchangeWhenAdmitted(socketPath, request, timeoutMs,
    typeof request.params.request_id === 'string' ? request.params.request_id : undefined);
}
