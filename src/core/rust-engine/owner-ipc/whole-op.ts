/**
 * Whole operations a client of a Rust brain's owner sends as one request. A write path that opens its own
 * transaction (the file and content imports) cannot run in a client, because transactions do not cross the owner
 * socket (routes.ts). Its entry point calls `forwardWholeOperation` before it touches the engine; on a client engine
 * the whole operation runs inside the owner, transaction included, and its result or error comes back as the
 * in-process call would give it.
 * `snapshotStore` and `snapshotStatus` are the whole operations that are not imports: one copy of the whole brain at one
 * committed generation, and what became of it (store-snapshot.ts). Their caller is the shadow drill and `gbrain backup`.
 * `engineSwapFence` is the engine swap's store fence (swap-fence-op.ts) and `engineSwapProbeToken` its run's brain
 * server probe token (swap-probe-token-op.ts); their caller is `gbrain engine swap`.
 *
 * Only data crosses: an option that is a function (a coordinator `prepare` seam) refuses with
 * `engine_capability_missing`, and so does a caller that is not the trusted local CLI (a remote MCP caller of a second
 * `gbrain serve`), whose authority the owner would not see. File paths are sent absolute, because the owner has its own
 * working directory.
 *
 * Whole operations write through the brain's persistence journal, so they are sent only to an owner whose hello
 * reports `persistence_journal` (except the two engine swap operations, which write no journal entry). A client of an owner without it refuses at once with `engine_capability_missing`
 * (reason `persistence_journal`) and sends nothing.
 *
 * Three journaled writes of the operation registry (OWNER_FORWARDED_OPERATIONS: put_page, add_tag and remove_tag) go
 * the same way through `forwardOwnerOperation`: the owner runs the operation's own handler on its engine,
 * so the caller gets the receipt (or the error) the same handler gives in the owner's process, and through the
 * persistence socket of a `gbrain serve`. operation-load.ts sends each of them from the trusted local CLI before its
 * handler runs (`forwardLocalOwnerWrite`), whichever process owns the brain; a dry run stays in process.
 * - The caller's own CLI writer registration goes with it. The owner checks that writer's grant (source, operation,
 *   scope, slug prefix) before the handler runs, then runs the handler as that writer, so the journal names the
 *   caller as author. A caller narrower than the owner is refused `permission_denied` and nothing runs.
 * - Every forwarded write carries a request id (the caller's, else a new one). Every failure of a call that was sent
 *   (cancel, deadline, owner gone, an answer too large for the socket or one this process cannot read) keeps its own
 *   code, names that id and the read that answers for it, and is not retryable: a retry with that id replays the
 *   stored receipt. The owner holds a later runOperation, and the reads that confirm one, until a started one has
 *   ended.
 * - The owner's hello lists the operations its runOperation runs; any other is refused at the client
 *   (`engine_capability_missing`, reason `owner_operations`) and nothing is sent. An owner from a build before the list
 *   lists none, so a newer client sends it nothing: restarting the owner on the new build lifts it.
 * - The owner runs the handler with its own settings, so a write is run only when the caller's settings that write
 *   reads are the owner's (forward-settings.ts: the target source's schema pack, the content checks, the effective
 *   chunk and fence caps and the content classifier). The caller sends a hash of each, never a value or a key; any
 *   difference refuses the write in the owner before its handler runs (`engine_capability_missing`, reason
 *   `owner_settings`, naming each setting), and nothing is written.
 * - Every other journaled write (put_pages, capture, delete_page and its purge, restore_page, revert_version,
 *   edit_page, append_page, remember, forget, extract_facts, the skill writes, add_timeline_entry and the takes
 *   writes) is not forwarded: it runs in process, where a client's transaction gives the base refusal
 *   (`engine_capability_missing`, reason `transactions`). It runs in the owner, or through a `gbrain serve`'s
 *   persistence socket. In multi-user mode the writes of MULTIUSER_FORWARDED_OPERATIONS are sent whole too
 *   (operation-load.ts `forwardedToOwner`); a multi-user owner's hello lists them (forwarded-names.ts ownerRunOperations).
 * - add_link and remove_link are refused at the client, named (`engine_capability_missing`, reason
 *   `owner_link_writes`), and nothing is sent: on a brain without managed persistence they keep no receipt, so a lost
 *   answer could not be read back or replayed. After the owner went away they are refused the same way unless this
 *   process became the owner.
 *
 * When the owner has gone and the engine registered an election rerun (client.ts `rejoin`), the operation waits for
 * it and goes to the new owner; when this process became the owner it ends `owner_unavailable` (`not_sent`) and the
 * caller's retry runs it in process. An election that fails ends it with the election's own error (`rust_store_unreadable`
 * stays permanent), and a cancel or deadline during the election ends it at once. A registry operation sent through
 * `forwardOwnerOperation` waits the same way, and when this process became the owner its caller runs the handler in
 * process, since nothing of it was sent.
 * An owner that goes away after the operation checked its connection but before the request was sent (the registration
 * and settings reads in between yield) is the same case: nothing was sent, so the operation goes back to the election
 * under the same request id, at most HANDOFF_RESENDS times.
 *
 * The owner side table is owner-ops.ts; it is kept apart so the import modules can call this one without a cycle.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Action, Notice } from '../../agent-output.ts';
import { OperationError, opError, type OperationContext } from '../../ops/contract.ts';
import type { RegistryCode } from '../../error-registry.ts';
import { readFix } from '../../ops/op-fix.ts';
import { currentVerifiedLocalWriter, registerLocalWriter, type LocalRegistration } from '../../persistence/identity.ts';
import { capabilityMissing } from '../errors.ts';
import {
  callEndCheck, callerIsRemote, ownerConnectionFor, ownerRejoinFor, rustOwnerServesPersistence, untilCallEnds, untilOwnerClosed, type OwnerConnection,
} from './client.ts';
import { isOwnerHandoff, ownerGone, ownerIpcRefusal } from './routes.ts';
import { forwardedSettings, type ForwardedSettings } from './forward-settings.ts';
import { rustMultiuserOfOwner } from '../multiuser-switch.ts';
import { IMPORT_CLIENT_FILE, readClientFile, type ClientFilePayload } from '../served/client-files.ts';

export type WholeOperationName =
  | 'importFromContent' | 'importFromFile' | 'importImageFile' | 'importManagedFiles' | 'snapshotStore' | 'snapshotStatus'
  | 'engineSwapFence' | 'engineSwapProbeToken';

/** The owner's entry for a registry operation sent whole (owner-ops.ts runs it). */
export { OWNER_RUN_OPERATION } from './forwarded-names.ts';
import { OWNER_RUN_OPERATION } from './forwarded-names.ts';

import { OWNER_FORWARDED_OPERATIONS, forwardsWhole } from './forwarded-names.ts';
/**
 * Registry operations a client sends whole to an owner that reports persistence_journal, in any mode:
 * forwarded-names.ts's OWNER_FORWARDED_OPERATIONS (put_page, add_tag, remove_tag). Any other journaled write runs in
 * process and gets the client's base refusal (see the header), except the multi-user list
 * (MULTIUSER_FORWARDED_OPERATIONS), which is sent whole only to an owner whose brain is in multi-user mode
 * (`forwardsWhole`). The owner runs one only when the caller's grant allows it and the settings it reads are the
 * caller's own (owner-ops.ts, forward-settings.ts).
 */
export { MULTIUSER_FORWARDED_OPERATIONS, OWNER_FORWARDED_OPERATIONS, forwardsWhole } from './forwarded-names.ts';

/** Link writes keep no receipt on a brain without managed persistence, so a client of an owner refuses them (see the header). */
export const OWNER_REFUSED_LINK_WRITES: ReadonlySet<string> = new Set(['add_link', 'remove_link']);


/**
 * The context fields a forwarded operation carries to the owner: plain data of a trusted local caller. Engine, config,
 * logger and notice sinks are the owner's own; notices and log lines come back with the result.
 */
export interface ForwardedOperationContext {
  sourceId?: string;
  admissionOrigin?: OperationContext['admissionOrigin'];
  writeWaitMs?: number;
  localSourceImplicit?: boolean;
  localSourceFromCheckout?: boolean;
  localFederatedSourceIds?: string[];
  agentLabel?: string;
  deferEmbeds?: boolean;
  sessionId?: string;
  /** A hash of each of the caller's settings (forward-settings.ts); the owner refuses the write unless all are its own. */
  settings?: ForwardedSettings;
}

/** What the owner sends back for a forwarded operation. */
export interface ForwardedOperationResult {
  result: unknown;
  notices: Notice[];
  logs: Array<['info' | 'warn' | 'error', string]>;
}

const FORWARDED_CONTEXT_KEYS = ['sourceId', 'admissionOrigin', 'writeWaitMs', 'localSourceImplicit', 'localSourceFromCheckout',
  'localFederatedSourceIds', 'agentLabel', 'deferEmbeds', 'sessionId'] as const satisfies ReadonlyArray<keyof ForwardedOperationContext>;

/** Context fields that carry an authority or a scope the owner would not see; a context with any of them is refused. */
const UNFORWARDED_AUTHORITY_KEYS = ['auth', 'replayAuthority', 'viaSubagent', 'subagentId', 'jobId', 'allowedSlugPrefixes',
  'attestedOp', 'attestedSource', 'accessIdentity', 'stdioMember', 'thinClient'] as const;

/** True when `ctx` carries an authority or scope the owner would not see, or is not the trusted local CLI. */
function carriesUnforwardedAuthority(ctx: OperationContext): boolean {
  const record = ctx as unknown as Record<string, unknown>;
  return ctx.remote !== false || UNFORWARDED_AUTHORITY_KEYS.some(key => record[key] !== undefined);
}

/** Refuses a caller other than the trusted local CLI; its authority would not reach the owner. */
function refuseUntrustedCaller(name: string): void {
  if (callerIsRemote()) throw ownerIpcRefusal(name, 'a remote caller\'s whole operation is not sent to the brain owner');
}

/** The owner writes through its persistence journal; without it, a whole operation is refused before it is sent. */
function requireOwnerJournal(connection: OwnerConnection, name: string): void {
  if (NO_JOURNAL.has(name as WholeOperationName)) return;
  if (!rustOwnerServesPersistence(connection.hello.capabilities)) throw capabilityMissing('persistence_journal', name);
}

/** An owner whose hello does not list `name` among the operations it runs (an older build, or an operation it lacks). */
function requireOwnerOperation(connection: OwnerConnection, name: string): void {
  if (connection.hello.operations?.includes(name)) return;
  throw opError('engine_capability_missing',
    `${name} cannot be sent to the process that owns this brain (pid ${connection.hello.pid}): its build does not list ${name} among the saves it runs for another process, so nothing ran.`,
    'Restart the process that owns this brain (gbrain jobs work, gbrain serve or autopilot) on this gbrain build, then run the command again; or stop it and run the command again here.',
    { reason: 'owner_operations', detail: `member=${name} via=owner_ipc owner_pid=${connection.hello.pid} outcome=none written=nothing`,
      why: 'A save sent to the owner runs there under this caller\'s writer grant. An owner that does not list the save may not check that grant or may not know the save, so it is not sent.' });
}

/**
 * The trusted local CLI's writer registration, read (or minted, as an in-process write would) here and sent with the
 * operation, so the owner runs it as this writer. A writer already verified in this process must be that registration.
 */
async function callerRegistration(ctx: OperationContext, name: string): Promise<LocalRegistration> {
  const registration = await registerLocalWriter(ctx.engine, 'cli');
  const verified = currentVerifiedLocalWriter();
  if (verified && verified.principal.id !== registration.id) {
    throw ownerIpcRefusal(name, 'it runs as a writer other than this installation\'s CLI writer, whose credential this process does not hold');
  }
  return registration;
}

/** The named refusal of a link write from a client of an owner (OWNER_REFUSED_LINK_WRITES); nothing is sent. */
function refuseLinkWrite(connection: OwnerConnection, name: string): never {
  throw opError('engine_capability_missing',
    `${name} cannot run from a second process while another process (pid ${connection.hello.pid}) owns this Rust brain, so nothing ran.`,
    'Run it in the process that owns the brain, or start gbrain serve and run it again; or stop the owner process and run the command again here.',
    { reason: 'owner_link_writes', detail: `member=${name} via=owner_ipc owner_pid=${connection.hello.pid} outcome=none written=nothing`,
      why: 'A link write keeps no receipt on a brain without managed persistence, so a forwarded one whose answer was lost could not be read back or replayed.' });
}

/**
 * What a caller whose forwarded write lost its answer should do, true for that operation: read the outcome with the
 * command in `fix`, or replay the call with the same request id.
 */
export function recoveryAdvice(name: string, params: Record<string, unknown>, requestId: string): { suggestion: string; fix?: Action } {
  const never = 'Do not retry under a new request id.';
  return { suggestion: `Read request ${requestId} (the command in fix) to see whether it committed. To retry, send ${name} again with request_id ${requestId}: `
    + `the owner then returns the stored receipt, or waits for the earlier call, and never writes it twice. ${never}`,
    fix: readFix(`Reads request ${requestId}'s durable row, read-only: its state says whether the ${name} call committed.`,
      { argv: ['gbrain', 'write-request', '--', requestId], mcp: { tool: 'get_write_request', arguments: { request_id: requestId } } }) };
}

/**
 * The error of a forwarded write that was sent and whose answer did not come back usable: lost (`owner_unavailable`,
 * `outcome_unknown`), too large for the socket (`response_too_large`) or unreadable here (`owner_ipc_protocol`,
 * `result_undecodable`). The owner may have run it, so the error keeps its code, names the request id and the
 * operation's recovery advice (recoveryAdvice) instead of "run it again", and is not retryable. A refusal the owner
 * gave (nothing ran) is returned as is, unless the caller gave the request id: an earlier call under that id may have
 * committed, so the refusal names the outcome as unknown with the same advice. Every named error carries `requestId`.
 */
function namingRequestId(error: unknown, name: string, params: Record<string, unknown>, requestId: string, callerGaveId: boolean): unknown {
  if (!(error instanceof OperationError)) return error;
  const sentAndUnanswered = (error.code === 'owner_unavailable' && error.reason === 'outcome_unknown')
    || error.code === 'response_too_large'
    || (error.code === 'owner_ipc_protocol' && error.reason === 'result_undecodable');
  const earlierMayHaveRun = callerGaveId && error.message.endsWith(', so nothing ran.');
  if (!sentAndUnanswered && !earlierMayHaveRun) return error;
  const advice = recoveryAdvice(name, params, requestId);
  const message = earlierMayHaveRun
    ? `${error.message.slice(0, -', so nothing ran.'.length)}. An earlier call with request id ${requestId} may have committed, so its outcome is unknown.`
    : `${error.message} Its request id is ${requestId}.`;
  const named = opError(error.code as RegistryCode, message, earlierMayHaveRun ? `${error.suggestion ?? ""} ${advice.suggestion}`.trim() : advice.suggestion,
    { ...(error.reason ? { reason: error.reason } : {}), retryable: false,
      detail: `${(error.detail ?? `member=${name} via=owner_ipc`).replace(' outcome=none written=nothing', ' outcome=unknown')} request_id=${requestId}`,
      ...(error.why ? { why: error.why } : {}), ...(advice.fix ? { fix: advice.fix } : {}) });
  named.requestId = requestId;
  return named;
}

/** True when `engine` reaches its brain through another process (a client of the Rust brain's owner). */
export function isOwnerClient(engine: object): boolean {
  const connection = ownerConnectionFor(engine);
  return connection !== undefined && !connection.closed;
}

/** The argument positions (after the engine) that are file paths, made absolute before they are sent. */
const PATH_ARGS: Readonly<Record<WholeOperationName, readonly number[]>> = {
  importFromContent: [],
  importFromFile: [0],
  importImageFile: [0],
  importManagedFiles: [],
  snapshotStore: [0],
  snapshotStatus: [],
  engineSwapFence: [],
  engineSwapProbeToken: [],
};

/** Whole operations that write nothing through the persistence journal (swap-fence-op.ts writes one meta record,
 * swap-probe-token-op.ts one token row and two config keys), so an owner without `persistence_journal` serves them too. */
const NO_JOURNAL: ReadonlySet<WholeOperationName> = new Set<WholeOperationName>(['engineSwapFence', 'engineSwapProbeToken']);

/**
 * Sends a whole operation to the owner, or returns undefined when `engine` is not an owner client (the caller then
 * runs it in process). The arguments are the operation's own, without the engine.
 */
export function forwardWholeOperation<T>(engine: object, name: WholeOperationName, args: unknown[]): Promise<T> | undefined {
  const connection = ownerConnectionFor(engine);
  if (!connection) return undefined;
  const rejoin = connection.closed ? ownerRejoinFor(connection) : undefined;
  // A connection that is still open is checked now; the one the election finds is checked when it is known.
  try { refuseUntrustedCaller(name); if (!rejoin) requireOwnerJournal(connection, name); }
  catch (error) { return Promise.reject(error); }
  // A network client of a brain server (rust-engine/served/): its paths are not the server's, so a file import sends
  // the file's bytes (served/client-files.ts) and an operation that names a server path refuses on the server.
  if ((connection as { network?: boolean }).network === true && (name === 'importFromFile' || name === 'importImageFile') && !rejoin) {
    let payload: ClientFilePayload;
    try { payload = readClientFile(String(args[0]), String(args[1]), name); } catch (error) { return Promise.reject(error); }
    return connection.request('fn', IMPORT_CLIENT_FILE, [name, String(args[0]), args[1], payload, args[2]]) as Promise<T>;
  }
  const sent = args.slice();
  for (const at of PATH_ARGS[name]) if (typeof sent[at] === 'string') sent[at] = resolve(sent[at] as string);
  if (name === 'importManagedFiles' && Array.isArray(sent[0])) {
    sent[0] = (sent[0] as Array<{ filePath: string }>).map(file => ({ ...file, filePath: resolve(file.filePath) }));
  }
  if (!rejoin) {
    // A whole operation the old owner handed over never ran: it goes to the next owner (multi-user mode only sends
    // `owner_handoff`). A whole operation whose outcome is unknown is not sent again here.
    const handedOver = ownerRejoinFor(connection);
    const send = (via: OwnerConnection, resends: number): Promise<T> => (via.request('fn', name, sent) as Promise<T>).catch(async (error: unknown) => {
      if (!handedOver || !isOwnerHandoff(error) || resends >= HANDOFF_RESENDS) throw error;
      await untilOwnerClosed(via);
      await untilCallEnds(name, args, (ownerRejoinFor(via) ?? handedOver)()).catch((e: unknown) => {
        if (!(e instanceof OperationError && e.code === 'owner_unavailable')) throw e;
      });
      const next = ownerConnectionFor(engine);
      // This process became the owner: nothing was sent, so the caller's retry runs it in process.
      if (!next || next.closed) throw ownerGone(name, via.hello.pid, false);
      requireOwnerJournal(next, name);
      return send(next, resends + 1);
    });
    return send(connection, 0);
  }
  // The owner has gone: run the election again. A new owner elsewhere takes the operation; when this process became
  // the owner it cannot run it from here, so it is not sent and the caller's retry runs it in process. An election
  // that fails for its own reason (a store that will not open, a disconnect that won) ends the operation with that
  // error, and a caller that cancels or passes its deadline during the election stops waiting at once.
  const elected = untilCallEnds(name, args, rejoin()).catch((error: unknown) => {
    if (!(error instanceof OperationError && error.code === 'owner_unavailable')) throw error;
  });
  return elected.then(() => {
    const next: OwnerConnection | undefined = ownerConnectionFor(engine);
    if (next && !next.closed) { requireOwnerJournal(next, name); return next.request('fn', name, sent) as Promise<T>; }
    throw ownerGone(name, connection.hello.pid, false);
  });
}

/** How many times a handed-over operation goes to a next owner before its refusal is the answer. */
const HANDOFF_RESENDS = 5;

/**
 * Sends a registry operation (OWNER_FORWARDED_OPERATIONS) to the owner and returns its result, or returns undefined
 * when `ctx.engine` is not an owner client, or this process became the owner after the old one went away (the caller
 * then runs the handler in process). Notices and log lines the handler gave in the owner are given to `ctx` here.
 * `resends` and `rerunId` are this function's own: the sends so far and the request id the first try made.
 */
export async function forwardOwnerOperation(ctx: OperationContext, name: string, params: Record<string, unknown>,
  resends = 0, rerunId?: string): Promise<{ result: unknown } | undefined> {
  const connection = ownerConnectionFor(ctx.engine);
  // The brain's mode is the owner's answer (its hello), so a brain on only through its config row forwards the same.
  if (!connection || !forwardsWhole(name, rustMultiuserOfOwner(connection.hello.capabilities))) return undefined;
  if (connection.closed) {
    const rejoin = ownerRejoinFor(connection);
    if (!rejoin) return undefined; // the engine's own members give the owner_unavailable refusal
    // The owner went away before this operation was sent: elect again. A new owner elsewhere takes it; when this process
    // won, the caller runs the handler in process. A cancel or deadline during the election ends the call at once, and an
    // election that fails for its own reason ends it with that error.
    const stillWanted = callEndCheck(name, []);
    await untilCallEnds(name, [], rejoin()).catch((error: unknown) => {
      if (!(error instanceof OperationError && error.code === 'owner_unavailable')) throw error;
    });
    stillWanted();
    if (ownerConnectionFor(ctx.engine) === connection) throw ownerGone(name, connection.hello.pid, false);
    return forwardOwnerOperation(ctx, name, params, resends, rerunId);
  }
  if (carriesUnforwardedAuthority(ctx)) throw ownerIpcRefusal(name, 'only the trusted local CLI\'s operations are sent to the brain owner');
  refuseUntrustedCaller(name);
  requireOwnerJournal(connection, name);
  requireOwnerOperation(connection, name);
  const registration = await callerRegistration(ctx, name);
  const context: ForwardedOperationContext = {};
  for (const key of FORWARDED_CONTEXT_KEYS) if (ctx[key] !== undefined) (context as Record<string, unknown>)[key] = ctx[key];
  context.settings = await forwardedSettings(ctx.engine, { name, params, sourceId: ctx.sourceId });
  // A retry of this call must reuse its request id, so the owner replays the receipt instead of writing again.
  // A request id the caller gave goes as given (the owner's handler checks it, as in process). A rerun keeps the id the
  // first try made, and `params` stays the caller's, so `params.request_id` still says whether the caller gave one.
  const sent: Record<string, unknown> = params.request_id === undefined ? { ...params, request_id: rerunId ?? randomUUID() } : { ...params };
  const requestId = String(sent.request_id);
  const answer = await (connection.request('fn', OWNER_RUN_OPERATION, [name, sent, context, registration]) as Promise<ForwardedOperationResult>)
    .catch(async (error: unknown): Promise<ForwardedOperationResult | { rerun: true }> => {
      // Multi-user mode: an operation the old owner handed over never ran; a journaled write that carries its request id
      // (every forwarded write does) is answered by the write journal when it is sent again with that id, so it never writes twice.
      const journaled = rustMultiuserOfOwner(connection.hello.capabilities)
        && connection.closed && error instanceof OperationError && error.code === 'owner_unavailable'
        && (error as { reason?: unknown }).reason === 'outcome_unknown';
      // The owner went away after the `connection.closed` check above but before the request left (the awaits for the
      // registration and the settings yield): nothing was sent, so the call goes back to that check, which runs the
      // election again; the new owner takes it, or this process runs it when it became the owner.
      const notSent = connection.closed && error instanceof OperationError && error.code === 'owner_unavailable'
        && (error as { reason?: unknown }).reason === 'not_sent';
      if ((!isOwnerHandoff(error) && !journaled && !notSent) || resends >= HANDOFF_RESENDS) throw namingRequestId(error, name, sent, requestId, params.request_id !== undefined);
      await untilOwnerClosed(connection);
      return { rerun: true };
    });
  // The next owner gets the same request id, so a write the old owner may have run is replayed, never repeated.
  if ('rerun' in answer) return forwardOwnerOperation(ctx, name, params, resends + 1, requestId);
  for (const notice of answer.notices) ctx.emitNotice?.(notice);
  for (const [level, message] of answer.logs) ctx.logger?.[level]?.(message);
  return { result: answer.result };
}

/**
 * A remote caller's whole operation from a served client of a multi-user brain server (served/remote-whole-ops.ts): sent
 * as `runOperation` with the remote mark, the plain context keys, a guest note's attribution and the caller's grant
 * without its token (a narrowing claim); the server runs the operation's own handler with ctx.remote true. A handoff is
 * sent again, as a local one is.
 */
export async function forwardRemoteWholeOperation(ctx: OperationContext, name: string, params: Record<string, unknown>, resends = 0): Promise<{ result: unknown }> {
  const { REMOTE_CONTEXT_KEYS, claimedAuth, claimedGuestChannels } = await import('../served/remote-whole-ops.ts');
  const { servedConnectionOf } = await import('../served/store-returning.ts');
  const connection = (ownerConnectionFor(ctx.engine) ?? servedConnectionOf(ctx.engine)) as OwnerConnection | undefined;
  if (!connection) throw ownerIpcRefusal(name, 'this process has no connection to the brain server');
  const context: Record<string, unknown> = {};
  const record = ctx as unknown as Record<string, unknown>;
  for (const key of REMOTE_CONTEXT_KEYS) if (record[key] !== undefined) context[key] = record[key];
  if (ctx.dryRun) context.dryRun = true;
  // A guest note's attribution, reduced to the header and _meta.guest (the server refuses any other shape).
  const guest = claimedGuestChannels(ctx);
  if (guest) context.guestChannels = guest;
  const { withRemoteCaller } = await import('../../remote-caller.ts');
  const answer = await withRemoteCaller(true, () => connection.request('fn', OWNER_RUN_OPERATION, [name, params, context, { auth: claimedAuth(ctx) }]) as Promise<ForwardedOperationResult>)
    .catch(async (error: unknown): Promise<ForwardedOperationResult | { rerun: true }> => {
      if (!isOwnerHandoff(error) || resends >= HANDOFF_RESENDS) throw error;
      await untilOwnerClosed(connection);
      return { rerun: true };
    });
  if ('rerun' in answer) return forwardRemoteWholeOperation(ctx, name, params, resends + 1);
  for (const notice of answer.notices) ctx.emitNotice?.(notice);
  for (const [level, message] of answer.logs) ctx.logger?.[level]?.(message);
  return { result: answer.result };
}

/**
 * The trusted local CLI's journaled write (OWNER_FORWARDED_OPERATIONS) on a client engine, sent whole to the owner
 * before its handler runs, so a write that opens a transaction runs inside the owner. Returns undefined, and sends
 * nothing, for a dry run, a caller other than the trusted local CLI, an operation outside the set, or an engine that
 * is not an owner client: the handler then runs in process as before (and a client's handler gives its own refusal).
 * A link write (OWNER_REFUSED_LINK_WRITES) is refused here, named, and nothing is sent: on an open owner connection,
 * and after the owner went away unless the election made this process the owner (the handler then runs in process).
 */
export function forwardLocalOwnerWrite(ctx: OperationContext, name: string, params: Record<string, unknown>): Promise<{ result: unknown } | undefined> | undefined {
  const refused = OWNER_REFUSED_LINK_WRITES.has(name);
  if ((!refused && !OWNER_FORWARDED_OPERATIONS.has(name)) || ctx.dryRun || params.dry_run === true) return undefined;
  const connection = ownerConnectionFor(ctx.engine);
  if (!connection || callerIsRemote() || carriesUnforwardedAuthority(ctx)) return undefined;
  if (refused) return refuseLinkWriteUnlessOwner(ctx, connection, name);
  return forwardOwnerOperation(ctx, name, params);
}

/**
 * A link write from a client: refused, named, while another process owns the brain. When the owner has gone, the
 * election runs first (as for any forwarded write); the write then runs in process only when this process became the
 * owner, and is refused, named, when another process did or the election placed it nowhere. An engine with no
 * election to run ends it `owner_unavailable` (`not_sent`).
 */
async function refuseLinkWriteUnlessOwner(ctx: OperationContext, connection: OwnerConnection, name: string): Promise<undefined> {
  if (!connection.closed) refuseLinkWrite(connection, name);
  const rejoin = ownerRejoinFor(connection);
  if (!rejoin) throw ownerGone(name, connection.hello.pid, false);
  const stillWanted = callEndCheck(name, []);
  await untilCallEnds(name, [], rejoin()).catch((error: unknown) => {
    if (!(error instanceof OperationError && error.code === 'owner_unavailable')) throw error;
  });
  stillWanted();
  const next = ownerConnectionFor(ctx.engine);
  if (next === undefined) return undefined; // this process is the owner now: the handler runs in process
  if (next === connection) throw ownerGone(name, connection.hello.pid, false);
  refuseLinkWrite(next, name);
}
