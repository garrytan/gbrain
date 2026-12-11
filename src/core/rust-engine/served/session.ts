import { refuseSessionConnection } from './session-refusal.ts';
/**
 * One protocol v3 connection on the owner (docs/designs/rust-engine/multi-user-server.md, "M1 as built"; interface
 * I-7). The owner's dispatcher (owner-ipc/server.ts) is shared by every transport; this module is the v3 layer in
 * front of it: the hello and its credential, request ids, positions, the remote mark, file locality, returning
 * callbacks and transactions over the wire.
 *
 * A session exists only when the owner was started with `served` options, which the owner gets only with multi-user
 * Rust on. Its transports: a network connection (served/listener.ts: TLS, or plain TCP on a loopback address), whose
 * frames are length-prefixed and whose hello must carry an owner server token or, once ruling A1 lifts, a member key
 * (served/auth.ts); or the Unix owner socket, whose peer
 * the kernel already proved is this OS user (JSON lines; a token is not needed).
 *
 * Rules, each tested in test/rust-served-*.test.ts:
 * - Before its hello is authenticated a network connection may send one frame of at most SERVED_PREAUTH_FRAME_BYTES
 *   within helloTimeoutMs, and at most preauthMaxConnections connections wait for a hello at once; parser-held bytes
 *   of every connection come from one budget (framing.ts). Past any bound the connection is closed; nothing ran.
 * - The credential is checked again every RECHECK_MS while the connection lives, and its expiry at every admission;
 *   once it fails, new calls and queued calls that have not started refuse. Work already started is not undone.
 * - A frame's `access` record is a narrowing claim the owner floor allows, as on v2; a frame's `remote: true` runs
 *   the call as a remote caller (the remote read allow-list, no whole operations); `remote: false` refuses for a
 *   principal whose floor is remote. A member key's floor is remote and the hello answer says so (`floor: 'remote'`);
 *   its calls run under the access record, member claim and whole-operation grant the store holds for it, never the
 *   frame's (a different record refuses `access_mismatch`).
 * - Errors cross without stacks or causes on a network connection; an error frame carries a correlation id the
 *   server logs for an unexpected failure.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { BrainEngine } from '../../engine.ts';
import { withRemoteCaller } from '../../remote-caller.ts';
import type { MemberClaim } from '../../member-claim.ts';
import { withEngineScope } from '../../engine-scope.ts';
import { ENGINE_ROOT } from '../../engine-root.ts';
import { noteSchemaVersion } from '../../migrate-pending.ts';
import { decodeValue, encodeError, encodeValue, type Wire } from '../owner-ipc/codec.ts';
import {
  OWNER_IPC_VERSION_V3, SERVED_SERVER_CAPS, parsePositionToken, positionToken, type OwnerHello,
} from '../owner-ipc/protocol.ts';
import { OWNER_IPC_REMOTE_READS, OWNER_IPC_REMOTE_SIDE_WRITES, OWNER_IPC_REMOTE_TXN_SETTINGS, frameMemberClaim, ownerIpcRefusal, ownerMemberOnlyReads } from '../owner-ipc/routes.ts';
import { OWNER_RUN_OPERATION } from '../owner-ipc/whole-op.ts';
import { frameAccessWire } from '../owner-ipc/frame-access.ts';
import { remoteWholeOperationCall, replayableWholeCall, rerunWholeRead } from './remote-whole-ops.ts';
import { LOCAL_OWNER, RECHECK_MS, authenticateToken, probeCallRefusal, effectiveRemote, recheckToken, type AuthenticatedPrincipal, type VerifyDeps } from './auth.ts';
import {
  servedAdminPath, servedAuthRefused, servedPositionNotReached, servedPositionRefused, servedProtocol, servedReqConflict,
  servedOutcomeUnknown,
} from './errors.ts';
import { ReplicaGate, type ReplicaGateStore } from './replica-gate.ts';
import { sessionReplica } from './session-replica.ts';
import {
  SERVED_MAX_FRAME_BYTES, SERVED_PREAUTH_FRAME_BYTES, byteBudget, encodeLengthFrame, extractTail, readLengthFrames, restoreTail,
  type ByteBudget,
} from './framing.ts';
import { storePositionReader, waitForPosition, type PositionReader } from './positions.ts';
import { sessionCalls, wireId, wireTxnRef } from './session-calls.ts';
import { primaryFollowerSession, type FollowerServeOptions, type PrimaryFollowerSession } from './follower-serve.ts';
import { FOLLOWER_CAP } from './follower-frames.ts';
import { MAX_REQUEST_WAITERS, REQUEST_ID, RequestTable, type StoredOutcome } from './requests.ts';
import { ownerBusy, ownerResponseTooLarge } from '../owner-ipc/routes.ts';
import { sameGrantFence } from '../../grants/token-revision.ts';

/** Whole operations a network client may not send: they name paths on the server host (decision 9). */
/** How long a token recheck may run before the connection stops taking new work. */
const RECHECK_HUNG_MS = 30_000;

const SERVER_PATH_OPERATIONS: ReadonlySet<string> = new Set(['importFromFile', 'importImageFile', 'importManagedFiles', 'snapshotStore']);
/** Registry operations the write journal admits with a request id, so a retry after a restart runs them again safely. */
const JOURNALED_OPERATIONS: ReadonlySet<string> = new Set(['put_page']);

export interface ServedServerOptions {
  /** The bearer check (tests inject one). */
  verify?: VerifyDeps;
  /** The published commit position (default: the Rust store's). */
  positions?: PositionReader;
  /** Whether interactive transactions over the wire are answered (the server engine reports `multi_writer`). */
  transactions?: () => boolean;
  helloTimeoutMs?: number;
  preauthMaxConnections?: number;
  /** Parser-held bytes across every network connection. */
  parserBudgetBytes?: number;
  callbackTimeoutMs?: number;
  /** The longest a transaction over the wire may stay open. */
  transactionMaxMs?: number;
  /** How long a token recheck may run before the connection stops taking new work (default 30 s). */
  recheckHungMs?: number;
  /** Following (follower-serve.ts): present only with multi-user Rust on; offered only to an owner server token. */
  follower?: FollowerServeOptions;
  /** How long a `min_position` read waits when the caller gave no deadline. */
  positionWaitMs?: number;
  /** Server log line (an unexpected error with its correlation id). */
  log?: (line: string) => void;
}

/** What a session needs of the owner it runs in (owner-ipc/server.ts). */
export interface ServedServerSide {
  engine: BrainEngine;
  admit(frame: Record<string, unknown>, bytes: number, calls: Map<number, ServedCall>, send: (frame: object, member?: string) => void, hooks: ServedHooks): void;
  cancel(calls: Map<number, ServedCall>, id: number): void;
}

/** The fields of an owner call a session reads; owner-ipc/server.ts PendingCall has them. */
export interface ServedCall {
  id: number;
  member: string;
  write: boolean;
  done: boolean;
  /**
   * Aborted when the caller cancels, its connection ends or the owner closes. `done` is also set once the engine call
   * has settled, so a reply sent after the replica's ack checks this instead.
   */
  controller?: { readonly signal: AbortSignal };
  reply(frame: object): void;
}

/** The v3 hooks of one call, read by the dispatcher. */
export interface ServedHooks {
  encodeError(error: unknown): Wire;
  /** The call never ran (refused, cancelled or expired while queued): forget its request id. */
  neverRan?(call: ServedCall | null): void;
  /** The engine call settled: keep the outcome, add the position, answer when the caller still waits. */
  settle(call: ServedCall, ok: boolean, value: unknown): Promise<void>;
  wrapRun<T>(fn: () => T): T;
  /** Only an uncredentialed Unix local-owner session takes the owner-socket route. */
  trustedRoute(): 'served' | 'socket';
  /** True on a network connection (served/listener.ts); false on the owner's local socket. */
  network?: boolean;
  /** True when a member key sent the call (served/remote-registry-guard.ts cuts its source and config reads). */
  memberKey?: boolean;
  /** The refusal for a call whose connection's credential stopped working, or null. */
  staleCredential?(): Error | null;
  rebuildFunction?(wire: { [key: string]: Wire }, call: ServedCall): unknown;
}

export interface ServedSession {
  onFrame(frame: Record<string, unknown>, tail: Buffer | null, bytes: number): void;
  close(): void;
}

export interface SessionContext {
  transport: 'unix' | 'tcp';
  socket: Socket;
  calls: Map<number, ServedCall>;
  /** The Unix socket's JSON-line writer; a network session writes length-prefixed frames itself. */
  send?: (frame: object, member?: string) => void;
  hello: OwnerHello;
}

interface ServerState {
  requests: RequestTable;
  budget: ByteBudget;
  preauth: number;
  serverId: string;
  positions: PositionReader | null;
  /** Replica acks (replica-gate.ts): one per server, shared by its sessions and its follower sessions. */
  gate: ReplicaGate;
}

const states = new WeakMap<ServedServerOptions, ServerState>();

function stateOf(opts: ServedServerOptions, engine: BrainEngine): ServerState {
  let state = states.get(opts);
  if (!state) {
    state = {
      requests: new RequestTable(), budget: byteBudget(opts.parserBudgetBytes ?? 512 * 1024 * 1024), preauth: 0,
      serverId: randomUUID(), positions: opts.positions ?? storePositionReader(engine),
      gate: new ReplicaGate(() =>
        (engine as { openStoreIfOpen?: (member: string) => ReplicaGateStore | null }).openStoreIfOpen?.('replicaAck') ?? null),
    };
    states.set(opts, state);
  }
  return state;
}

/**
 * The owner is closing: every answer waiting for a replica's ack ends `replication_timeout`, and later ones refuse at
 * once (owner-ipc/server.ts close). When answers were waiting, resolves after their replies had a turn to go out.
 */
export async function endServedReplicaWaits(opts: ServedServerOptions): Promise<void> {
  const gate = states.get(opts)?.gate;
  const waiting = (gate?.pending ?? 0) > 0;
  gate?.close();
  if (waiting) await new Promise<void>(resolve => setImmediate(resolve));
}

/** Scope objects for one session, one per schema version, each keyed to itself (ENGINE_ROOT). */
function scopeCache(): (sv: unknown) => object {
  const scopes = new Map<number | null, object>();
  return (sv: unknown): object => {
    const version = typeof sv === 'number' && Number.isInteger(sv) ? sv : null;
    let scope = scopes.get(version);
    if (!scope) {
      scope = {};
      Object.defineProperty(scope, ENGINE_ROOT, { value: scope });
      if (version !== null) noteSchemaVersion(scope, version);
      scopes.set(version, scope);
    }
    return scope;
  };
}

/** Capabilities common to the peer offer and this transport's enabled features. */
function offeredCapabilities(frame: Record<string, unknown>, network: boolean, opts: ServedServerOptions): { offered: Set<string>; caps: Set<string> } {
  const offered = Array.isArray(frame.caps) ? new Set(frame.caps.filter((c): c is string => typeof c === 'string')) : new Set<string>();
  const caps = new Set(SERVED_SERVER_CAPS.filter(c => offered.has(c) && (c !== 'binary_tail' || network) && (c !== 'txn' || opts.transactions?.() === true)));
  return { offered, caps };
}

/** A non-owner cannot observe the global commit clock. */
function principalCapabilities(who: AuthenticatedPrincipal, caps: Set<string>): void {
  if (who.kind !== 'local_owner' && who.kind !== 'owner_token') caps.delete('positions');
}

/** Strip process-local diagnostics from a network error, preserving the wire codec for local peers. */
function encodeSessionError(error: unknown, network: boolean): Wire {
  const wire = encodeError(error);
  if (!network || !wire || typeof wire !== 'object' || Array.isArray(wire) || !Array.isArray(wire.props)) return wire;
  return { ...wire, props: (wire.props as Wire[]).filter(p => !(Array.isArray(p) && (p[0] === 'stack' || p[0] === 'cause'))) };
}

/** Write one frame to a network socket, its binary tail split off when the peer offered it; a result too large to send is answered with the refusal instead. */
function writeLengthFrame(socket: Socket, frame: object, member: string | undefined, binaryTail: boolean, encodeErr: (error: unknown) => Wire): void {
  let wire: Wire = frame as unknown as Wire;
  let tail: Buffer | null = null;
  if (binaryTail) ({ value: wire, tail } = extractTail(wire));
  const buf = encodeLengthFrame(wire as object, tail);
  if (buf) { socket.write(buf); return; }
  const id = (frame as { id?: number }).id;
  if ((frame as { t?: string }).t === 'result' && member !== undefined) {
    socket.write(encodeLengthFrame({ t: 'result', id, ok: false, error: encodeErr(ownerResponseTooLarge(member, SERVED_MAX_FRAME_BYTES)) })!);
  }
}

export function servedSession(side: ServedServerSide, opts: ServedServerOptions, ctx: SessionContext): ServedSession {
  const state = stateOf(opts, side.engine);
  const { socket, calls, transport } = ctx;
  const network = transport === 'tcp';
  let caps = new Set<string>();
  let principal: AuthenticatedPrincipal | null = null;
  let token: string | null = null;
  let invalid: Error | null = null;
  let authenticating = false;
  let preauthCounted = false;
  let closed = false;
  // Call frames prepare in arrival order (a position wait holds back later calls, as one FIFO lane on the owner).
  let chain: Promise<void> = Promise.resolve();
  // Calls whose preparation has not reached the dispatcher yet, so a cancel can still stop them.
  const preparing = new Map<number, AbortController>();
  const queued = new Map<number, AbortController>(); // call frames in the chain by id, from arrival: a transaction frame checks them, a cancel or a close aborts them (review G12, G13)
  let follower: PrimaryFollowerSession | null = null;
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseReader: (() => void) | null = null;

  // ---- writing frames ----
  const writeFrame = (frame: object, member?: string) => {
    if (socket.destroyed) return;
    if (!network) { ctx.send!(frame, member); return; }
    writeLengthFrame(socket, frame, member, caps.has('binary_tail'), encodeErr);
  };

  /** An error in v3 form: on a network connection, without stack or cause. */
  const encodeErr = (error: unknown): Wire => encodeSessionError(error, network);

  const refuseConnection = (error: unknown) => refuseSessionConnection(socket, network, ctx.send, encodeErr, error);

  const leavePreauth = () => { if (preauthCounted) { preauthCounted = false; state.preauth--; } };

  // ---- the network transport reads its own frames ----
  if (network) {
    if (state.preauth >= (opts.preauthMaxConnections ?? 32)) {
      refuseConnection(servedProtocol('budget_exhausted', 'reason=preauth_connections'));
    } else {
      state.preauth++;
      preauthCounted = true;
      helloTimer = setTimeout(() => {
        if (principal || closed) return;
        refuseConnection(servedProtocol('hello_timeout', `timeout_ms=${opts.helloTimeoutMs ?? 5000}`));
      }, opts.helloTimeoutMs ?? 5000);
      helloTimer.unref?.();
      releaseReader = readLengthFrames(socket, {
        maxFrameBytes: () => principal ? SERVED_MAX_FRAME_BYTES : SERVED_PREAUTH_FRAME_BYTES,
        budget: state.budget,
        onFrame: (frame, tail, bytes) => onFrame(frame, tail, bytes),
        onBad: why => {
          // The reader destroys the socket; a refusal frame is best effort.
          const reason = why === 'frame_too_large' ? (principal ? 'frame_malformed' : 'hello_too_large') : why === 'budget_exhausted' ? 'budget_exhausted' : 'frame_malformed';
          try { socket.write(encodeLengthFrame({ t: 'refused', error: encodeErr(servedProtocol(reason, `why=${why}`)) })!); } catch { /* closing */ }
        },
      });
    }
  }

  // ---- hello ----
  const onHello = (frame: Record<string, unknown>) => {
    if (principal || authenticating) { refuseConnection(servedProtocol('frame_malformed', 'reason=second_hello')); return; }
    const negotiated = offeredCapabilities(frame, network, opts);
    const { offered } = negotiated;
    caps = negotiated.caps;
    const auth = frame.auth as { scheme?: unknown; token?: unknown } | undefined;
    const presented = auth && typeof auth === 'object' && auth.scheme === 'bearer' ? auth.token : undefined;
    const done = (who: AuthenticatedPrincipal) => {
      principal = who;
      principalCapabilities(who, caps);
      leavePreauth();
      if (helloTimer) clearTimeout(helloTimer);
      follower = primaryFollowerSession({ engine: side.engine, principal: who, network, offered: offered.has(FOLLOWER_CAP), opts: opts.follower, socket, refuse: refuseConnection, log: opts.log, gate: state.gate });
      if (follower) caps.add(FOLLOWER_CAP);
      const answer = { ...ctx.hello, t: 'hello', v: OWNER_IPC_VERSION_V3, version: OWNER_IPC_VERSION_V3, caps: [...caps], server_id: state.serverId, ...(who.floorRemote ? { floor: 'remote' } : {}) };
      writeFrame(answer);
      if (who.kind !== 'local_owner' && token !== null) {
        recheckTimer = setInterval(() => {
          if (closed || invalid || checkingSince !== null) return;
          checkingSince = Date.now();
          void recheckToken(side.engine, token!, principal!, opts.verify)
            .then(p => { principal = p; }, (error: unknown) => { invalid = error as Error; })
            .finally(() => { checkingSince = null; });
        }, RECHECK_MS);
        recheckTimer.unref?.();
      }
    };
    if (!network && presented === undefined) { done(LOCAL_OWNER); return; }
    authenticating = true;
    token = typeof presented === 'string' ? presented : null;
    void authenticateToken(side.engine, presented, opts.verify).then(
      who => { authenticating = false; if (!closed) done(who); },
      (error: unknown) => { authenticating = false; refuseConnection(error); });
  };

  // When the running recheck started: one that has not answered within RECHECK_HUNG_MS stops new work too (review G2).
  // A recheck that is merely late (a busy event loop) does not: it is the verifier that must answer, not the timer.
  let checkingSince: number | null = null;
  const staleCredential = (): Error | null => {
    if (invalid) return invalid;
    if (checkingSince !== null && Date.now() - checkingSince > (opts.recheckHungMs ?? RECHECK_HUNG_MS)) return servedAuthRefused('token_expired', null);
    if (principal?.expiresAt !== undefined && principal.expiresAt <= Date.now()) return (invalid = servedAuthRefused('token_expired', null));
    return null;
  };

  // ---- the caller's engine scope ----
  // A call made in its engine's scope on the client runs in a scope here that answers what that one did: the schema
  // version the client's engine recorded. One scope object per version and session, keyed to itself (ENGINE_ROOT), so
  // what a client recorded never changes the owner engine's own record.
  const scopeFor = scopeCache();

  // ---- one call ----
  const replyDirect = (id: number, member: string, error: unknown) => writeFrame({ t: 'result', id, ok: false, error: encodeErr(error) }, member);

  const replica = sessionReplica({ gate: state.gate, positions: state.positions, writeFrame, encodeErr }); // replica acks

  const prepareCall = async (sent: Record<string, unknown>, tail: Buffer | null, bytes: number, abort: AbortController): Promise<void> => {
    const prepared = principal!, frame = prepared.claim ? { ...sent, claim: prepared.claim } : sent; // `prepared`: what the frame is baked under; a member key: the stored claim (B3)
    const id = Number(frame.id);
    const kind = frame.t === 'fn' ? 'fn' : 'call';
    const member = String(kind === 'fn' ? frame.name : frame.member);
    if (abort.signal.aborted || closed || refusedReusedId(id, member)) return; // cancelled or closed in the chain: never runs, never replies (review G13)
    const stale = staleCredential() ?? probeCallRefusal(principal!, kind, member, frame);
    if (stale) { replyDirect(id, member, stale); return; }
    if (frame.min_position !== undefined && !caps.has('positions')) { replyDirect(id, member, servedPositionRefused(member, 'unsupported')); return; }
    let remote: boolean;
    try { remote = effectiveRemote(principal!, frame.remote, member); } catch (error) { replyDirect(id, member, error); return; }
    const remoteRefused = remote ? remoteCallRefusal(kind, member, frame.args, principal!, frame.txn !== undefined) : null;
    if (remoteRefused) { replyDirect(id, member, remoteRefused); return; }
    if (kind === 'fn' && network && SERVER_PATH_OPERATIONS.has(member)) { replyDirect(id, member, servedAdminPath(member)); return; }
    let args = frame.args as Wire, access = frame.access as Wire | undefined;
    try {
      if (tail) { args = restoreTail(args, tail); if (access !== undefined) access = restoreTail(access, tail); }
    } catch { replyDirect(id, member, servedProtocol('frame_malformed', 'reason=tail_reference')); return; }
    // B3: the principal decides the record (the owner's narrowing claim passes); a probe token's one call needs none.
    if (principal!.kind !== 'probe_token') try { access = frameAccessWire(principal!, access, member); } catch (error) { replyDirect(id, member, error); return; }
    if (kind === 'fn' && principal!.grant) args = memberWholeOperation(args, principal!.grant as unknown as Record<string, unknown>); // the stored grant
    // A call inside a transaction the client holds runs on that transaction at once, outside the permit queue: the
    // call that holds the transaction already holds a permit (a borrowed handle) or the writer (a client's own).
    // Not awaited: such a call may call back into the client, whose own calls on the transaction arrive behind it.
    if (frame.txn !== undefined) {
      let claim: MemberClaim | null;
      try { claim = frameMemberClaim(member, frame.claim); } catch (error) { replyDirect(id, member, error); return; }
      const scoped = frame.scope && typeof frame.scope === 'object' ? (frame.scope as { sv?: unknown }).sv : undefined;
      // T-C1: a member key's call inside an open transaction revalidates its grant at arrival too, not only the
      // ordinary route's grant-held run (the transaction outlives the frame that opened it).
      if (principal!.kind === 'member_token' && await grantMoved(side.engine, token!, prepared, opts.verify, member)) {
        replyDirect(id, member, servedAuthRefused('grant_moved', member)); return;
      }
      void runInTransaction(id, member, String(frame.txn), args, remote, scoped === undefined ? undefined : <T>(fn: () => T) => withEngineScope(scopeFor(scoped), fn),
        { access, deadlineAt: typeof frame.deadline_at === 'number' ? frame.deadline_at : undefined, claim, memberKey: principal!.kind === 'member_token',
          ...(typeof frame.stored_slug === 'string' ? { storedSlug: frame.stored_slug } : {}) });
      return;
    }
    // A stored-slug scope is checked as a claim only on a transaction the client holds (session-calls.ts runInTransaction);
    // outside one it is refused rather than dropped, so a write never lands on another spelling (EMBER-mu-1c N7).
    if (frame.stored_slug !== undefined) { replyDirect(id, member, ownerIpcRefusal(member, 'a write under a stored-slug scope runs only inside a transaction the client holds')); return; }
    // Request ids (decision 6).
    let entry: ReturnType<RequestTable['begin']> | null = null;
    const req = frame.req;
    if (req !== undefined && caps.has('request_ids') && (typeof req !== 'string' || !REQUEST_ID.test(req))) {
      replyDirect(id, member, servedProtocol('frame_malformed', 'reason=req')); return;
    }
    // A member read is authorized again by the trunk's grant-held path when it is resent, rather than by a stored
    // RequestTable outcome. A page that became private therefore cannot replay its earlier body.
    const memberRead = prepared.kind === 'member_token' && ownerMemberOnlyReads(member);
    if (!memberRead && typeof req === 'string' && caps.has('request_ids')) {
      const journaled = kind === 'fn' && member === OWNER_RUN_OPERATION && Array.isArray(args) && typeof args[0] === 'string' && JOURNALED_OPERATIONS.has(args[0]);
      if (journaled) args = withJournalRequestId(args, req);
      const ph = replayHash(kind, member, args, access, remote, frame);
      // A retry with no record runs again only when that cannot write twice: a member-only read, a journaled operation
      // (its receipt answers), or a whole read with no write of its own (remote-whole-ops.ts replayableWholeRead).
      const rerunnable = ownerMemberOnlyReads(member) || journaled || (frame.retry === true && await replayableWholeCall(kind, member, args));
      // Every whole read is re-authorized on every resend, whatever parameters it carries, never answered from its record (review G7).
      const rerun = await rerunWholeRead(kind, member, args); if (abort.signal.aborted || closed) return; // cancelled during the awaits: before it takes or drops a record
      entry = state.requests.begin(principal!.key, req, ph, member, frame.retry === true, rerunnable, rerun);
      if (entry.kind === 'conflict') { replyDirect(id, member, servedReqConflict(member, req)); return; }
      if (entry.kind === 'busy') { replyDirect(id, member, ownerBusy('queue_full', member, MAX_REQUEST_WAITERS)); return; }
      if (entry.kind === 'unknown') { replyDirect(id, member, servedOutcomeUnknown(member, req)); return; }
      if (entry.kind === 'stored') { void replica.answerStored(id, member, req, entry.outcome, principal!.kind === 'member_token'); return; }
      if (entry.kind === 'attach') {
        // Answered when the running call ends; later frames of this connection do not wait for it.
        void entry.outcome.then(outcome => outcome ? replica.answerStored(id, member, req, outcome, principal!.kind === 'member_token')
          : writeFrame({ t: 'result', id, ok: false, error: encodeErr(servedOutcomeUnknown(member, req)) }, member));
        return;
      }
    }
    const tracked = entry && (entry.kind === 'fresh' || entry.kind === 'replay') ? entry.entry : null;
    // Until the call reaches the dispatcher this preparation owns its request record: every way out forgets it (review G5).
    let handed = false;
    preparing.set(id, abort); // the controller the frame was queued with, so one cancel reaches it wherever it is
    try {
      // Read-your-writes (I-2): wait for the published position before the call is queued.
      if (frame.min_position !== undefined && caps.has('positions')) {
        const wanted = parsePositionToken(frame.min_position);
        if (!wanted) { replyDirect(id, member, servedPositionRefused(member, 'malformed')); return; }
        const reader = state.positions;
        const now = reader ? await reader() : null;
        if (!now || !now.exact) { replyDirect(id, member, servedPositionRefused(member, 'unsupported')); return; }
        const deadlineAt = typeof frame.deadline_at === 'number' ? frame.deadline_at : Date.now() + (opts.positionWaitMs ?? 30_000);
        const waited = await waitForPosition(reader!, wanted, deadlineAt, abort.signal);
        if (abort.signal.aborted) return;
        if (!waited.reached) {
          replyDirect(id, member, servedPositionNotReached(member, positionToken(wanted), waited.published ? positionToken(waited.published) : null, Math.max(0, deadlineAt - Date.now())));
          return;
        }
      }
      const hooks: ServedHooks = {
        encodeError: encodeErr, network,
        neverRan: () => { if (tracked) state.requests.abandon(tracked); },
        settle: async (call, ok, value) => {
          let outcome: StoredOutcome;
          if (ok) {
            try { outcome = { ok: true, value: encodeValue(value) }; } catch (error) { outcome = { ok: false, error: encodeErr(error) }; }
          } else outcome = { ok: false, error: encodeErr(value) };
          const position = outcome.ok && call.write ? await replica.notePosition(outcome, caps.has('positions')) : null;
          if (!outcome.ok && !(value instanceof Error && 'code' in value)) {
            const cid = randomUUID();
            (opts.log ?? ((line: string) => console.error(line)))(`[gbrain serve] served call failed cid=${cid} member=${call.member}: ${value instanceof Error ? value.stack ?? value.message : String(value)}`);
            (outcome as StoredOutcome & { cid?: string }).cid = cid;
          }
          if (tracked) state.requests.finish(tracked, outcome);
          if (outcome.ok && call.write) replica.answerCommitted(call, req, outcome, position, principal!.kind === 'member_token');
          else if (!call.done) call.reply({ t: 'result', id: call.id, ...outcome });
        },
        wrapRun: fn => {
          const inScope = frame.scope && typeof frame.scope === 'object' ? () => withEngineScope(scopeFor((frame.scope as { sv?: unknown }).sv), fn) : fn;
          return runUnlessGrantMoved(side.engine, token!, prepared, opts.verify, member, () => tracked && state.requests.abandon(tracked), () => (remote ? withRemoteCaller(true, inScope) : inScope())) as ReturnType<typeof fn>;
        },
        trustedRoute: () => transport === 'unix' && principal?.kind === 'local_owner' ? 'socket' : 'served',
        staleCredential, rebuildFunction: (wire, call) => rebuildFunction(wire, call), memberKey: principal!.kind === 'member_token',
      };
      // A write that would wait for a replica past the budget is refused before it runs.
      const busy = await replica.busy(member, req, !ownerMemberOnlyReads(member) || kind === 'fn'); if (busy) { replyDirect(id, member, busy); return; }
      if (closed || abort.signal.aborted) return;
      handed = true;
      side.admit({ ...frame, args, access }, bytes, calls, writeFrame, hooks); // resolved record, even undefined: never the frame's own
    } finally {
      preparing.delete(id);
      if (!handed && tracked) state.requests.abandon(tracked);
    }
  };

  // Returning callbacks and transactions over the wire (session-calls.ts).
  const { rebuildFunction, onCallbackResult, runInTransaction, cancelInTransaction, refusedReusedId, refuseMalformed, onTxnFrame, closeCalls } = sessionCalls({
    side, opts, caps: () => caps, closed: () => closed, writeFrame, encodeErr, replyDirect, staleCredential, callOpen: id => calls.has(id) || preparing.has(id), callQueued: id => queued.has(id),
    afterCommit: (position, redactPositions) => replica.afterCommit(position, redactPositions), redactReplicationPositions: () => principal?.kind === 'member_token',
    trustedRoute: () => transport === 'unix' && principal?.kind === 'local_owner' ? 'socket' : 'served',
  });

  // ---- frames ----
  function onFrame(frame: Record<string, unknown>, tail: Buffer | null, bytes: number): void {
    if (closed) return;
    if (!principal) {
      if (frame.t === 'hello' && !authenticating) { onHello(frame); return; }
      // Nothing but the hello runs before the hello is answered: the client waits for it, and the server holds no
      // frame of a connection it has not authenticated (review G1).
      if (authenticating) { refuseConnection(servedProtocol('frame_malformed', 'reason=frame_before_hello_answer')); return; }
      refuseConnection(servedProtocol('frame_malformed', 'reason=hello_missing'));
      return;
    }
    switch (frame.t) {
      case 'call': case 'fn': {
        const { id, member } = callFields(frame);
        if (member === null || !Number.isInteger(id)) { refuseMalformed(id, 'frame', 'call_fields'); return; }
        if (refusedReusedId(id, member, true)) return; // at arrival too: the owner may reply and free the id while the chain is held (review G12)
        const abort = new AbortController(); queued.set(id, abort);
        chain = chain.then(() => prepareCall(frame, tail, bytes, abort)).catch(error => replyDirect(id, member, error)).finally(() => { if (queued.get(id) === abort) queued.delete(id); });
        return;
      }
      case 'cancel': {
        const id = wireId(frame.id); if (!Number.isInteger(id)) { refuseMalformed(id, 'frame', 'cancel_id'); return; }
        queued.get(id)?.abort(); preparing.get(id)?.abort(); side.cancel(calls, id); cancelInTransaction(id); // waiting, preparing, running, in a transaction
        return;
      }
      case 'cbresult': onCallbackResult(frame, tail); return;
      case 'txn': { const held = principal; void onTxnFrame(frame, probeCallRefusal(principal, 'txn', 'transaction', frame), held?.kind === 'member_token' ? () => txnGrantRefusal(side.engine, token!, held, opts.verify) : undefined).catch(refuseConnection); return; } // at once: a call frame sent before it holds its id from arrival (queued); a member key's begin and commit take the ordinary grant check (MUST-1)
      case 'repl_follow': case 'repl_ack': case 'repl_snap_window': case 'repl_detach': follower?.onFrame(frame, tail); return;
      case 'hello': refuseConnection(servedProtocol('frame_malformed', 'reason=second_hello')); return;
      default: return; // unknown frame types are ignored (I-7)
    }
  }

  return {
    onFrame,
    close: () => {
      if (closed) return;
      closed = true;
      leavePreauth();
      if (helloTimer) clearTimeout(helloTimer);
      if (recheckTimer) clearInterval(recheckTimer);
      releaseReader?.();
      for (const abort of queued.values()) abort.abort();
      for (const abort of preparing.values()) abort.abort();
      closeCalls();
      follower?.close();
    },
  };
}

/** Run `run`; for a member key's call unless its key was revoked, unbound or rescoped (its grant revision moved) since `prepared` was built; then `abandon` the call and refuse, so a retry runs fresh. */
function runUnlessGrantMoved<T>(engine: BrainEngine, token: string, prepared: AuthenticatedPrincipal, verify: VerifyDeps | undefined, member: string, abandon: () => void, run: () => T): T | Promise<Awaited<T>> {
  if (prepared.kind !== 'member_token') return run(); // a member key's frame was baked at prepare and may have waited since
  return grantHeld(engine, token, prepared, verify, member, abandon, run);
}
async function grantHeld<T>(engine: BrainEngine, token: string, prepared: AuthenticatedPrincipal, verify: VerifyDeps | undefined, member: string, abandon: () => void, run: () => T): Promise<Awaited<T>> {
  if (await grantMoved(engine, token, prepared, verify, member)) { abandon(); throw servedAuthRefused('grant_moved', member); }
  return run() as Awaited<T>;
}

/** A member key's begin or commit: `grant_moved` when its grant moved since `held`, by the ordinary call's rule (MUST-1), else null. */
async function txnGrantRefusal(engine: BrainEngine, token: string, held: AuthenticatedPrincipal, verify: VerifyDeps | undefined): Promise<Error | null> {
  return (await grantMoved(engine, token, held, verify, 'transaction')) ? servedAuthRefused('grant_moved', 'transaction') : null;
}

/**
 * T-C1 (Scope::revalidate, rust scope.rs:208-219): a member key's grant held only its revision before, so a rebind,
 * group or label change, folder-rule narrowing or an owner change kept serving the stale record. The rechecked
 * principal is rebuilt from the store, so comparing its record, claim, grant and owner member against the prepared
 * one catches every move at once; a failed recheck is a moved grant.
 */
async function grantMoved(engine: BrainEngine, token: string, prepared: AuthenticatedPrincipal, verify: VerifyDeps | undefined, member: string): Promise<boolean> {
  // Not the expiry stamp: a legacy key's is now plus a year at each verify, and a real expiry refuses on its own (the recheck).
  const shape = (p: AuthenticatedPrincipal) => JSON.stringify([p.record ?? null, p.claim ?? null, p.grant ? { ...p.grant, expiresAt: undefined } : null, p.ownerMember ?? null]);
  try {
    const now = await recheckToken(engine, token, prepared, verify);
    return !sameGrantFence(prepared.grant, now.grant) || shape(now) !== shape(prepared); // a skipped conversion is no move
  } catch { /* a failed recheck is a moved grant */ return true; }
}

/**
 * The id and the member (or function name) of a call or fn frame: a NaN id when it is not a number or numeric string, and a null
 * member when the name is not a string or the transaction reference is neither a string nor a number. Nothing is converted
 * before its type is known (review G14).
 */
function callFields(frame: Record<string, unknown>): { id: number; member: string | null } {
  const named = frame.t === 'fn' ? frame.name : frame.member;
  return { id: wireId(frame.id), member: typeof named === 'string' && wireTxnRef(frame.txn) !== null ? named : null };
}

/**
 * A member key's whole operation (args `[name, params, context, { auth }]`) with the stored `grant` as its claim and
 * the context keys a grant decides (its source, its takes-holder list) taken from the grant; a client's federated
 * source list never applies. The other plain context keys pass, and remoteOperationContext and verifyRemoteClaim check
 * the result as for any claim.
 */
function memberWholeOperation(args: Wire, grant: Record<string, unknown>): Wire {
  const plain = decodeValue(args);
  if (!Array.isArray(plain)) return args;
  const sent = plain[2] && typeof plain[2] === 'object' && !Array.isArray(plain[2]) ? plain[2] as Record<string, unknown> : {};
  // The client's federated source list and take-holder list are dropped unread; the grant's list, if any, replaces them.
  const { localFederatedSourceIds: _federated, takesHoldersAllowList: _holders, ...rest } = sent;
  const context = { ...rest, sourceId: typeof grant.sourceId === 'string' ? grant.sourceId : 'default',
    ...(Array.isArray(grant.takesHoldersAllowList) ? { takesHoldersAllowList: grant.takesHoldersAllowList } : {}) };
  return encodeValue([plain[0], plain[1], context, { auth: grant }, ...plain.slice(4)]);
}

/** The brain owner's floor: the local owner or an owner server token, with no store-built record (B3) and not remote. */
function ownerFloor(principal: AuthenticatedPrincipal): boolean {
  return (principal.kind === 'local_owner' || principal.kind === 'owner_token') && !principal.floorRemote
    && (principal as { record?: unknown }).record === undefined;
}

/** The journal's request id is the wire's: a retry after a restart is answered by the journal's own receipt. */
function withJournalRequestId(args: Wire, req: string): Wire {
  if (!Array.isArray(args) || !args[1] || typeof args[1] !== 'object' || Array.isArray(args[1])
    || (args[1] as Record<string, Wire>).request_id !== undefined) return args;
  return [args[0]!, { ...(args[1] as Record<string, Wire>), request_id: req }, ...(args as Wire[]).slice(2)];
}

/**
 * Replay is bound to everything that shapes the answer: the call, its arguments, the caller access record, the remote
 * mark, the engine scope (review G4) and the member claim.
 */
function replayHash(kind: string, member: string, args: Wire, access: Wire | undefined, remote: boolean, frame: Record<string, unknown>): string {
  return createHash('sha256').update(`${kind}\u0000${member}\u0000`).update(JSON.stringify(args))
    .update(`\u0000${JSON.stringify(access ?? null)}\u0000${remote}\u0000${JSON.stringify(frame.scope ?? null)}\u0000${JSON.stringify(frame.claim ?? null)}`).digest('hex');
}

/**
 * The refusal for a remote caller's frame, or null when it may cross: a typed read of the remote list, a side write of
 * OWNER_IPC_REMOTE_SIDE_WRITES, or a whole operation of the closed list (served/remote-whole-ops.ts) from the owner's
 * floor or a member key (any other principal's remote whole operation is refused before anything runs). A setting of
 * the caller's own transaction (OWNER_IPC_REMOTE_TXN_SETTINGS) crosses only inside a transaction the caller holds
 * (`inTxn`).
 */
function remoteCallRefusal(kind: 'call' | 'fn', member: string, args: unknown, principal: AuthenticatedPrincipal, inTxn: boolean): Error | null {
  if (remoteWholeOperationCall(kind, member, args)) {
    // A member key's runs under its stored grant (memberWholeOperation), checked again by verifyRemoteClaim.
    return ownerFloor(principal) || principal.kind === 'member_token' ? null
      : ownerIpcRefusal(member, 'a remote whole operation of a principal other than the brain owner or a member key is refused');
  }
  if (kind === 'call' && (OWNER_IPC_REMOTE_SIDE_WRITES.has(member) || OWNER_IPC_REMOTE_READS.has(member))) return null;
  if (kind === 'call' && inTxn && OWNER_IPC_REMOTE_TXN_SETTINGS.has(member)) return null;
  return ownerIpcRefusal(member, kind === 'fn' ? 'a remote caller\'s whole operation is not sent to the brain owner' : 'a remote caller\'s write is not sent to the brain owner');
}
