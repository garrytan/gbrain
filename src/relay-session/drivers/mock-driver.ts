/**
 * Deterministic in-process MockDriver implementing SessionDriverAdapter plus a
 * thin RelayV2LocalDriverBridge for PR 2's end-to-end start -> steer -> approve
 * -> tail -> stop slice.
 *
 * Zero external npm runtime dependencies; every SQLite interaction goes through
 * RelayV2Store / store-ops so prepared statements finalize on store.close().
 */
import { randomUUID } from 'node:crypto';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { mintRelayV2BearerToken } from '../grants.ts';
import { RelayV2StreamSanitizer } from '../sanitize.ts';
import type { RelayV2Store } from '../store.ts';
import {
  ackStartCommandAndScrubToken,
  confirmSessionCancelled,
  createSessionApproval,
  getPendingApprovalRecords,
  markApprovalDelivered,
  storeVerifiedArtifactInStore,
} from '../store-ops.ts';
import type {
  RelayV2IsolationLevel,
  RelayV2SessionRecord,
  RelayV2WorkerTrustTier,
} from '../types.ts';
import type {
  DriverApprovalRequest,
  DriverApprovalResolution,
  DriverCapabilities,
  DriverCheckpointExport,
  DriverResumeRequest,
  DriverSessionHandle,
  DriverStartRequest,
  DriverSteerRequest,
  DriverSteerResult,
  NormalizedEventSink,
  ReconcileResult,
  SessionDriverAdapter,
} from './types.ts';

export interface MockDriverScenario {
  /** Delta chunks emitted for each turn before message.complete. */
  deltaChunks?: (prompt: string, turnIndex: number) => string[];
  /** Leave the turn open (running without message.complete) to test message.in_progress / steer_now. */
  leaveTurnOpen?: boolean;
  /** Optional approval request triggered on start (before completing the turn). */
  approvalOnStart?: (req: DriverStartRequest) => DriverApprovalRequest | null;
  /** Optional plan steps emitted as plan.update on start. */
  planOnStart?: (req: DriverStartRequest) => Record<string, unknown> | null;
  /** Optional artifact content recorded on start. */
  artifactOnStart?: (req: DriverStartRequest) => { artifact_ref: string; kind: 'tool_output' | 'diff'; content: string } | null;
  /** Optional per-chunk delay in ms (default 0 for deterministic instant runs). */
  chunkDelayMs?: number;
}

export interface MockDriverOptions {
  driver_id?: string;
  harness_id?: string;
  harness_version?: string;
  protocol_version?: string;
  capabilities?: Partial<DriverCapabilities>;
  scenario?: MockDriverScenario;
}

interface ActiveMockSession {
  handle: DriverSessionHandle;
  sink: NormalizedEventSink;
  turnCount: number;
  turnGeneration: number;
  activeTurnCancel: (() => void) | null;
  activeTurnPromise: Promise<void> | null;
  activeTurnId: string | null;
  activeItemId: string | null;
  status: 'running' | 'idle' | 'stopped';
  pendingApprovals: Map<string, { approvalId: string; nativeRequestId: string; canonicalSha256?: string }>;
  queuedSteers: DriverSteerRequest[];
  stopped: boolean;
}

export class MockDriver implements SessionDriverAdapter {
  readonly driver_id: string;
  readonly harness_id: string;
  private readonly caps: DriverCapabilities;
  private readonly scenario: MockDriverScenario;
  private readonly sessions = new Map<string, ActiveMockSession>();
  private readonly nativeToSession = new Map<string, string>();
  private readonly appliedCommandKeys = new Set<string>();
  private readonly recordedCanonicalHashes = new Map<string, string>();

  constructor(opts: MockDriverOptions = {}) {
    this.driver_id = opts.driver_id ?? 'mock';
    this.harness_id = opts.harness_id ?? 'mock';
    this.scenario = opts.scenario ?? {};
    this.caps = {
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      harness_version: opts.harness_version ?? '1.0.0-mock',
      protocol_version: opts.protocol_version ?? 'mock-v1',
      supports_proven_mid_turn_steer: true,
      supports_queued_prompt: true,
      supports_interrupt_turn: true,
      supports_approvals: true,
      can_enforce_approvals: false,
      supports_elicitation_form: true,
      supports_elicitation_url: true,
      supports_native_resume: true,
      supports_native_reconcile: true,
      supports_diff_snapshot: true,
      ...(opts.capabilities ?? {}),
    };
  }

  /** Record the authoritative canonical_action_sha256 for a pending approval so resolveApproval can re-verify it. */
  registerPendingApprovalHash(nativeRequestId: string, canonicalSha256: string): void {
    this.recordedCanonicalHashes.set(nativeRequestId, canonicalSha256);
  }

  async probe(): Promise<DriverCapabilities> {
    return { ...this.caps };
  }

  private async runTurn(state: ActiveMockSession, initialPrompt: string): Promise<void> {
    const myGen = ++state.turnGeneration;
    const isCanceled = (): boolean => state.stopped || state.turnGeneration !== myGen;
    const task = (async () => {
      let nextPrompt: string | undefined = initialPrompt;
      while (nextPrompt !== undefined && !isCanceled()) {
        const promptText = nextPrompt;
        nextPrompt = undefined;
        state.turnCount += 1;
        const turnId = 'turn_' + state.turnCount;
        const itemId = 'item_' + state.turnCount;
        state.activeTurnId = turnId;
        state.activeItemId = itemId;
        state.status = 'running';

        await state.sink.emit({
          event_id: 'ev_state_run_' + state.handle.session_id + '_' + state.turnCount,
          kind: 'session.state',
          turn_id: turnId,
          payload: { status: 'running', turn_id: turnId },
        });
        if (isCanceled()) return;

        const chunks = this.scenario.deltaChunks
          ? this.scenario.deltaChunks(promptText, state.turnCount)
          : ['Mock response to: ', promptText];

        let offset = 0;
        let accumulated = '';
        for (let i = 0; i < chunks.length; i++) {
          if (isCanceled()) return;
          const chunk = chunks[i]!;
          if (this.scenario.chunkDelayMs && this.scenario.chunkDelayMs > 0) {
            await new Promise<void>((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (state.activeTurnCancel === done) state.activeTurnCancel = null;
                resolve();
              };
              state.activeTurnCancel = done;
              const timer = setTimeout(done, this.scenario.chunkDelayMs);
            });
          }
          if (isCanceled()) return;
          await state.sink.emit({
            event_id: 'ev_delta_' + state.handle.session_id + '_' + state.turnCount + '_' + i,
            kind: 'message.delta',
            turn_id: turnId,
            item_id: itemId,
            payload: { delta: chunk, delta_offset: offset, turn_id: turnId, item_id: itemId },
          });
          if (isCanceled()) return;
          offset += Buffer.byteLength(chunk, 'utf8');
          accumulated += chunk;
        }

        if (this.scenario.leaveTurnOpen) {
          return;
        }

        if (isCanceled()) return;
        await state.sink.emit({
          event_id: 'ev_complete_' + state.handle.session_id + '_' + state.turnCount,
          kind: 'message.complete',
          turn_id: turnId,
          item_id: itemId,
          payload: { text: accumulated, turn_id: turnId, item_id: itemId },
        });
        if (isCanceled()) return;
        state.status = 'idle';
        state.activeTurnId = null;
        state.activeItemId = null;
        await state.sink.emit({
          event_id: 'ev_state_idle_' + state.handle.session_id + '_' + state.turnCount,
          kind: 'session.state',
          turn_id: turnId,
          payload: { status: 'idle', turn_id: turnId },
        });
        if (isCanceled()) return;

        // Drain accepted queued steers in FIFO order once the active turn completes.
        if (!isCanceled() && state.queuedSteers.length > 0) {
          const queued = state.queuedSteers.shift()!;
          nextPrompt = queued.text;
        }
      }
    })();
    state.activeTurnPromise = task;
    try {
      await task;
    } finally {
      if (state.activeTurnPromise === task) state.activeTurnPromise = null;
    }
  }

  async startSession(req: DriverStartRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    const nativeSessionId = 'mock_native_' + randomUUID().replace(/-/g, '').slice(0, 12);
    const handle: DriverSessionHandle = {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: req.harness_id,
      native_session_id: nativeSessionId,
      lease_epoch: req.lease_epoch,
      worker_incarnation_id: req.worker_incarnation_id,
      workspace_root: req.workspace_root,
    };
    const state: ActiveMockSession = {
      handle,
      sink,
      turnCount: 0,
      turnGeneration: 0,
      activeTurnCancel: null,
      activeTurnPromise: null,
      activeTurnId: null,
      activeItemId: null,
      status: 'running',
      pendingApprovals: new Map(),
      queuedSteers: [],
      stopped: false,
    };
    this.sessions.set(req.session_id, state);
    this.nativeToSession.set(nativeSessionId, req.session_id);
    this.appliedCommandKeys.add(req.idempotency_key);

    if (this.scenario.planOnStart) {
      const plan = this.scenario.planOnStart(req);
      if (plan) {
        await sink.emit({
          event_id: 'ev_plan_' + req.session_id,
          kind: 'plan.update',
          payload: plan,
        });
      }
    }

    if (this.scenario.artifactOnStart && sink.recordArtifact) {
      const art = this.scenario.artifactOnStart(req);
      if (art) await sink.recordArtifact(art);
    }

    const approvalReq = this.scenario.approvalOnStart ? this.scenario.approvalOnStart(req) : null;
    if (approvalReq) {
      state.turnCount = 1;
      state.activeTurnId = 'turn_1';
      state.activeItemId = 'item_1';
      state.status = 'running';
      await sink.emit({
        event_id: 'ev_state_run_' + req.session_id + '_1',
        kind: 'session.state',
        turn_id: 'turn_1',
        payload: { status: 'running', turn_id: 'turn_1' },
      });
      const approvalId = await sink.requestApproval({
        ...approvalReq,
        turn_id: approvalReq.turn_id ?? 'turn_1',
        item_id: approvalReq.item_id ?? 'item_1',
      });
      state.pendingApprovals.set(approvalReq.native_request_id, {
        approvalId,
        nativeRequestId: approvalReq.native_request_id,
        canonicalSha256: this.recordedCanonicalHashes.get(approvalReq.native_request_id),
      });
      return handle;
    }

    await this.runTurn(state, req.prompt);
    return handle;
  }

  async resumeSession(req: DriverResumeRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    const handle: DriverSessionHandle = {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: req.harness_id,
      native_session_id: req.native_session_id,
      lease_epoch: req.lease_epoch,
      worker_incarnation_id: req.worker_incarnation_id,
      workspace_root: req.workspace_root,
    };
    const existing = this.sessions.get(req.session_id);
    const state: ActiveMockSession = existing ?? {
      handle,
      sink,
      turnCount: 0,
      turnGeneration: 0,
      activeTurnCancel: null,
      activeTurnPromise: null,
      activeTurnId: null,
      activeItemId: null,
      status: 'idle',
      pendingApprovals: new Map(),
      queuedSteers: [],
      stopped: false,
    };
    state.handle = handle;
    state.sink = sink;
    state.stopped = false;
    this.sessions.set(req.session_id, state);
    this.nativeToSession.set(req.native_session_id, req.session_id);
    if (req.prompt) await this.runTurn(state, req.prompt);
    return handle;
  }

  async reconcileSession(
    nativeSessionId: string | null,
    commandIdempotencyKey: string | null,
  ): Promise<ReconcileResult> {
    if (!nativeSessionId) return { outcome: 'native_not_found', native_session_id: null };
    const sid = this.nativeToSession.get(nativeSessionId);
    const state = sid ? this.sessions.get(sid) : undefined;
    if (!state || state.stopped) return { outcome: 'native_not_found', native_session_id: nativeSessionId };
    if (state.status === 'running') return { outcome: 'native_running', native_session_id: nativeSessionId };
    if (commandIdempotencyKey && this.appliedCommandKeys.has(commandIdempotencyKey)) {
      return { outcome: 'native_idle_applied', native_session_id: nativeSessionId };
    }
    return { outcome: 'native_idle_not_applied', native_session_id: nativeSessionId };
  }

  async steer(handle: DriverSessionHandle, req: DriverSteerRequest): Promise<DriverSteerResult> {
    const state = this.sessions.get(handle.session_id);
    if (!state || state.stopped) throw new Error('Mock session is not active: ' + handle.session_id);
    this.appliedCommandKeys.add(req.idempotency_key);

    if (state.status === 'running') {
      if (req.mode === 'steer_now' || (req.mode === 'auto' && this.caps.supports_proven_mid_turn_steer)) {
        if (!this.caps.supports_proven_mid_turn_steer) {
          throw new Error('steer_now_unsupported');
        }
        const turnId = state.activeTurnId ?? 'turn_' + state.turnCount;
        const itemId = state.activeItemId ?? 'item_' + state.turnCount;
        await state.sink.emit({
          event_id: 'ev_steer_' + handle.session_id + '_' + req.idempotency_key,
          kind: 'message.delta',
          turn_id: turnId,
          item_id: itemId,
          payload: { delta: ' [steered: ' + req.text + ']', turn_id: turnId, item_id: itemId },
        });
        return { ack_state: 'accepted_proven', outcome: 'steered_mid_turn', native_turn_id: turnId };
      }
      if (req.mode === 'interrupt_and_steer') {
        await this.interruptTurn(handle);
        await this.runTurn(state, req.text);
        return { ack_state: 'completed', outcome: 'started_new_turn', native_turn_id: 'turn_' + state.turnCount };
      }
      state.queuedSteers.push(req);
      return { ack_state: 'accepted_proven', outcome: 'accepted_queued' };
    }

    await this.runTurn(state, req.text);
    return { ack_state: 'completed', outcome: 'started_new_turn', native_turn_id: 'turn_' + state.turnCount };
  }

  async resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void> {
    const state = this.sessions.get(handle.session_id);
    if (!state || state.stopped) throw new Error('Mock session is not active: ' + handle.session_id);
    const pending = state.pendingApprovals.get(req.native_request_id);
    if (!pending) throw new Error('No live pending approval for native_request_id: ' + req.native_request_id);
    const expectedHash = pending.canonicalSha256 ?? this.recordedCanonicalHashes.get(req.native_request_id);
    if (expectedHash && !safeHexEqual(expectedHash, req.canonical_action_sha256)) {
      throw new Error('canonical_action_sha256 mismatch at driver delivery');
    }
    state.pendingApprovals.delete(req.native_request_id);
    await state.sink.emit({
      event_id: 'ev_apr_res_' + req.approval_id,
      kind: 'approval.resolved',
      turn_id: state.activeTurnId,
      item_id: state.activeItemId,
      payload: {
        approval_id: req.approval_id,
        native_request_id: req.native_request_id,
        decision: req.decision,
        canonical_action_sha256: req.canonical_action_sha256,
      },
    });
    const finalText = req.decision === 'approve' ? 'Approved action executed.' : 'Action denied by approver.';
    await state.sink.emit({
      event_id: 'ev_complete_apr_' + req.approval_id,
      kind: 'message.complete',
      turn_id: state.activeTurnId,
      item_id: state.activeItemId,
      payload: { text: finalText, turn_id: state.activeTurnId, item_id: state.activeItemId },
    });
    state.status = 'idle';
    state.activeTurnId = null;
    state.activeItemId = null;
    await state.sink.emit({
      event_id: 'ev_state_idle_apr_' + req.approval_id,
      kind: 'session.state',
      payload: { status: 'idle' },
    });
  }

  async interruptTurn(handle: DriverSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.session_id);
    if (!state || state.stopped) return;
    state.turnGeneration += 1;
    state.activeTurnCancel?.();
    const pendingTurn = state.activeTurnPromise;
    if (pendingTurn) {
      await pendingTurn.catch(() => undefined);
    }
    state.pendingApprovals.clear();
    state.status = 'idle';
    state.activeTurnId = null;
    state.activeItemId = null;
    await state.sink.emit({
      event_id: 'ev_interrupt_' + handle.session_id + '_' + Date.now(),
      kind: 'session.state',
      payload: { status: 'idle', interrupted: true },
    });
  }

  async quiesceAndStop(
    handle: DriverSessionHandle,
    opts: { tree: boolean; reason?: string },
  ): Promise<{ quiesced: boolean; exited_pids?: number[]; native_receipt?: string }> {
    const state = this.sessions.get(handle.session_id);
    if (state) {
      state.stopped = true;
      state.turnGeneration += 1;
      state.activeTurnCancel?.();
      const pendingTurn = state.activeTurnPromise;
      if (pendingTurn) {
        await pendingTurn.catch(() => undefined);
      }
      state.status = 'stopped';
      state.pendingApprovals.clear();
      state.queuedSteers = [];
    }
    return {
      quiesced: true,
      exited_pids: [],
      native_receipt: 'mock_quiesced:' + handle.native_session_id + ':' + (opts.reason ?? 'stop'),
    };
  }

  async exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport> {
    return {
      native_session_id: handle.native_session_id,
      exported_at: new Date().toISOString(),
      transcript_summary: 'mock checkpoint for ' + handle.session_id,
    };
  }

  async close(): Promise<void> {
    for (const state of this.sessions.values()) {
      state.stopped = true;
      state.status = 'stopped';
      state.pendingApprovals.clear();
    }
    this.sessions.clear();
  }
}

export interface RelayV2DriverStartExecutionOpts {
  mcp_passthrough_profile?: string;
  injected_relay_grant_token?: string;
}

export interface RelayV2DriverExecutionBridge {
  target_id: string;
  driver: SessionDriverAdapter;
  onSessionStarted(
    session: RelayV2SessionRecord,
    commandId: string,
    prompt: string,
    idempotencyKey: string,
    execOpts?: RelayV2DriverStartExecutionOpts,
  ): Promise<void>;
  onSessionSteered(session: RelayV2SessionRecord, commandId: string, req: DriverSteerRequest): Promise<DriverSteerResult | null>;
  onApprovalResolved(session: RelayV2SessionRecord, commandId: string, res: DriverApprovalResolution): Promise<void>;
  onSessionStopped(session: RelayV2SessionRecord, commandId: string, mode: 'interrupt_turn' | 'stop_session', reason?: string): Promise<void>;
  close(): Promise<void>;
}

export interface CreateLocalMockBridgeOpts {
  store: RelayV2Store;
  driver: SessionDriverAdapter;
  target_id?: string;
  label?: string;
  isolation_level?: RelayV2IsolationLevel;
  trust_tier?: RelayV2WorkerTrustTier;
  harnesses?: string[];
  notifySession?: (sessionId: string) => void;
}

interface PendingDeltaStream {
  sanitizer: RelayV2StreamSanitizer;
  turnId: string | null;
  itemId: string | null;
  textKey: 'delta' | 'text';
  emittedBytes: number;
  lastEventId: string;
  emittedAny: boolean;
  emittedRedacted: boolean;
}

interface LocalBridgeRuntime {
  opts: CreateLocalMockBridgeOpts;
  targetId: string;
  workerIncarnationId: string;
  handles: Map<string, DriverSessionHandle>;
  inFlightStarts: Map<string, Promise<void>>;
  stopRequested: Set<string>;
  deltaStreams: Map<string, PendingDeltaStream>;
  drainingSessions: Set<string>;
  bridgeClosed: boolean;
}

function bridgeStreamKey(sessionId: string, itemId: string | null): string {
  return sessionId + '::' + (itemId ?? '__default__');
}

function isBridgeSessionStoppedOrCancelled(rt: LocalBridgeRuntime, sessionId: string): boolean {
  if (rt.stopRequested.has(sessionId)) return true;
  const row = rt.opts.store.getSession(sessionId);
  return !row || row.status === 'stopping' || row.status === 'cancelled';
}

function renewBridgeLeaseIfOwned(rt: LocalBridgeRuntime, sessionId: string, leaseEpoch: number): void {
  if (rt.bridgeClosed) return;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const newLeaseExpiresAt = new Date(now + 30_000).toISOString();
  try {
    rt.opts.store
      .prepareStatement(
        "UPDATE relay_v2_sessions SET lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND lease_owner_target_id = ? AND lease_epoch = ? AND status NOT IN ('completed', 'failed', 'cancelled')",
      )
      .run(newLeaseExpiresAt, nowIso, sessionId, rt.targetId, leaseEpoch);
  } catch { // silent-read-ok: store may already be closed during teardown
  }
}

function flushBridgeDeltaStreams(
  rt: LocalBridgeRuntime,
  session: RelayV2SessionRecord,
  onlyItemId?: string | null,
): void {
  const prefix = session.session_id + '::';
  for (const [key, entry] of Array.from(rt.deltaStreams.entries())) {
    if (!key.startsWith(prefix)) continue;
    if (onlyItemId !== undefined && entry.itemId !== onlyItemId) continue;
    rt.deltaStreams.delete(key);
    const fin = entry.sanitizer.finish();
    if (fin.redacted) {
      if (!entry.emittedRedacted) {
        rt.opts.store.appendEvents(session.session_id, session.lease_epoch, [
          {
            event_id: entry.lastEventId + ':redacted',
            ts: new Date().toISOString(),
            kind: 'message.delta',
            turn_id: entry.turnId,
            item_id: entry.itemId,
            payload_json: null,
            redacted: true,
          },
        ]);
      }
    } else if (fin.emit.length > 0) {
      const outPayload =
        entry.textKey === 'delta'
          ? { delta: fin.emit, delta_offset: entry.emittedBytes, turn_id: entry.turnId, item_id: entry.itemId }
          : { text: fin.emit };
      entry.emittedBytes += Buffer.byteLength(fin.emit, 'utf8');
      rt.opts.store.appendEvents(session.session_id, session.lease_epoch, [
        {
          event_id: entry.emittedAny ? entry.lastEventId + ':tail' : entry.lastEventId,
          ts: new Date().toISOString(),
          kind: 'message.delta',
          turn_id: entry.turnId,
          item_id: entry.itemId,
          payload_json: JSON.stringify(outPayload),
        },
      ]);
    }
  }
}

function scheduleBridgeHeldSteerDrain(rt: LocalBridgeRuntime, sessionId: string): void {
  if (rt.bridgeClosed || rt.drainingSessions.has(sessionId)) return;
  rt.drainingSessions.add(sessionId);
  queueMicrotask(() => {
    void (async () => {
      try {
        while (!rt.bridgeClosed && !isBridgeSessionStoppedOrCancelled(rt, sessionId)) {
          const handle = rt.handles.get(sessionId);
          if (!handle) break;
          const live = rt.opts.store.getSession(sessionId);
          if (!live || live.status !== 'idle' || live.lease_owner_target_id !== rt.targetId) break;
          const nowIso = new Date().toISOString();
          if (getPendingApprovalRecords(rt.opts.store, sessionId, nowIso).length > 0) break;

          const nextCmd = rt.opts.store.runInImmediateTx(() => {
            rt.opts.store
              .prepareStatement(
                "UPDATE relay_v2_commands SET status = 'expired', updated_at = ? WHERE session_id = ? AND kind = 'steer' AND status = 'queued' AND expires_at <= ?",
              )
              .run(nowIso, sessionId, nowIso);
            const row = rt.opts.store
              .prepareStatement(
                "SELECT command_id, idempotency_key, payload_json, expected_epoch FROM relay_v2_commands WHERE session_id = ? AND target_id = ? AND kind = 'steer' AND status = 'queued' AND expires_at > ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
              )
              .get(sessionId, rt.targetId, nowIso) as {
              command_id: string;
              idempotency_key: string;
              payload_json: string;
              expected_epoch: number | null;
            } | null;
            if (!row) return null;
            if (row.expected_epoch !== null && row.expected_epoch !== live.lease_epoch) {
              rt.opts.store
                .prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'epoch_mismatch', updated_at = ? WHERE command_id = ? AND status = 'queued'")
                .run(nowIso, row.command_id);
              return { skipped: true as const };
            }
            const claimed = rt.opts.store
              .prepareStatement("UPDATE relay_v2_commands SET status = 'leased', updated_at = ? WHERE command_id = ? AND status = 'queued' AND expires_at > ?")
              .run(nowIso, row.command_id, nowIso);
            if (claimed.changes !== 1) return null;
            return { skipped: false as const, row };
          });

          if (!nextCmd) break;
          if (nextCmd.skipped) continue;
          let parsedPayload: { text?: unknown; mode?: unknown } = {};
          try {
            parsedPayload = JSON.parse(nextCmd.row.payload_json) as { text?: unknown; mode?: unknown };
          } catch { // silent-read-ok: malformed command payload
          }
          const steerText = typeof parsedPayload.text === 'string' ? parsedPayload.text : '';
          const steerMode =
            parsedPayload.mode === 'steer_now' ||
            parsedPayload.mode === 'queue' ||
            parsedPayload.mode === 'interrupt_and_steer'
              ? parsedPayload.mode
              : 'auto';
          try {
            renewBridgeLeaseIfOwned(rt, live.session_id, live.lease_epoch);
            const res = await rt.opts.driver.steer(handle, {
              text: steerText,
              mode: steerMode,
              idempotency_key: nextCmd.row.idempotency_key,
            });
            rt.opts.store
              .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', result_json = ?, updated_at = ? WHERE command_id = ?")
              .run(JSON.stringify(res), new Date().toISOString(), nextCmd.row.command_id);
            rt.opts.notifySession?.(live.session_id);
          } catch {
            rt.opts.store
              .prepareStatement("UPDATE relay_v2_commands SET status = 'queued', updated_at = ? WHERE command_id = ? AND status = 'leased'")
              .run(new Date().toISOString(), nextCmd.row.command_id);
            break;
          }
        }
      } catch { // silent-read-ok: store may have closed during teardown
      } finally {
        rt.drainingSessions.delete(sessionId);
      }
    })();
  });
}

function buildBridgeEventSink(rt: LocalBridgeRuntime, session: RelayV2SessionRecord): NormalizedEventSink {
  const { opts } = rt;
  return {
    emit: async (ev) => {
      if (isBridgeSessionStoppedOrCancelled(rt, session.session_id)) {
        return;
      }
      if (rt.handles.has(session.session_id)) {
        renewBridgeLeaseIfOwned(rt, session.session_id, session.lease_epoch);
      }
      const deltaTextKey =
        ev.kind === 'message.delta' && !ev.redacted && ev.payload
          ? typeof ev.payload.delta === 'string'
            ? 'delta'
            : typeof ev.payload.text === 'string'
              ? 'text'
              : null
          : null;
      if (deltaTextKey && ev.payload) {
        const chunkText = String(ev.payload[deltaTextKey]);
        const key = bridgeStreamKey(session.session_id, ev.item_id ?? null);
        let entry = rt.deltaStreams.get(key);
        if (!entry) {
          const sanOpts = opts.store.getSanitizeOptsForSession(session.session_id);
          entry = {
            sanitizer: new RelayV2StreamSanitizer({
              env: sanOpts.env,
              extraNeedles: sanOpts.extraNeedles,
              gbrainHome: sanOpts.gbrainHome,
              homeDir: sanOpts.homeDir,
              allowedWorkspaceRoots: sanOpts.allowedWorkspaceRoots,
            }),
            turnId: ev.turn_id ?? null,
            itemId: ev.item_id ?? null,
            textKey: deltaTextKey,
            emittedBytes: 0,
            lastEventId: ev.event_id,
            emittedAny: false,
            emittedRedacted: false,
          };
          rt.deltaStreams.set(key, entry);
        }
        entry.lastEventId = ev.event_id;
        entry.turnId = ev.turn_id ?? entry.turnId;
        const pushed = entry.sanitizer.push(chunkText);
        if (pushed.redacted) {
          if (!entry.emittedRedacted) {
            entry.emittedRedacted = true;
            opts.store.appendEvents(session.session_id, session.lease_epoch, [
              {
                event_id: ev.event_id,
                ts: ev.ts ?? new Date().toISOString(),
                kind: 'message.delta',
                turn_id: ev.turn_id ?? null,
                item_id: ev.item_id ?? null,
                payload_json: null,
                redacted: true,
              },
            ]);
            opts.notifySession?.(session.session_id);
          }
          return;
        }
        if (pushed.emit.length > 0) {
          entry.emittedAny = true;
          const outPayload =
            deltaTextKey === 'delta'
              ? { ...ev.payload, delta: pushed.emit, delta_offset: entry.emittedBytes }
              : { ...ev.payload, text: pushed.emit };
          entry.emittedBytes += Buffer.byteLength(pushed.emit, 'utf8');
          opts.store.appendEvents(session.session_id, session.lease_epoch, [
            {
              event_id: ev.event_id,
              ts: ev.ts ?? new Date().toISOString(),
              kind: 'message.delta',
              turn_id: ev.turn_id ?? null,
              item_id: ev.item_id ?? null,
              payload_json: JSON.stringify(outPayload),
            },
          ]);
          opts.notifySession?.(session.session_id);
        }
        return;
      }

      if (ev.kind === 'message.complete') {
        flushBridgeDeltaStreams(rt, session, ev.item_id ?? null);
      } else if (ev.kind === 'session.state' && ev.payload && typeof ev.payload.status === 'string') {
        const st = ev.payload.status;
        if (st === 'idle' || st === 'completed' || st === 'failed' || st === 'cancelled') {
          flushBridgeDeltaStreams(rt, session);
        }
      }

      const payloadJson = ev.payload === null ? null : JSON.stringify(ev.payload);
      opts.store.appendEvents(session.session_id, session.lease_epoch, [
        {
          event_id: ev.event_id,
          ts: ev.ts ?? new Date().toISOString(),
          kind: ev.kind,
          turn_id: ev.turn_id ?? null,
          item_id: ev.item_id ?? null,
          payload_json: payloadJson,
          redacted: ev.redacted,
        },
      ]);
      if (ev.kind === 'session.state' && ev.payload && typeof ev.payload.status === 'string') {
        const nextStatus = ev.payload.status;
        const current = opts.store.getSession(session.session_id);
        if (current && (current.status === 'starting' || current.status === 'running' || current.status === 'idle')) {
          if (nextStatus === 'running' || nextStatus === 'idle' || nextStatus === 'completed' || nextStatus === 'failed') {
            opts.store.updateSessionStatus(session.session_id, nextStatus);
            if (nextStatus === 'completed' || nextStatus === 'failed') {
              rt.handles.delete(session.session_id);
            } else if (nextStatus === 'idle') {
              scheduleBridgeHeldSteerDrain(rt, session.session_id);
            }
          }
        }
      }
      opts.notifySession?.(session.session_id);
    },
    requestApproval: async (req) => {
      const created = createSessionApproval(opts.store, {
        session_id: session.session_id,
        lease_epoch: session.lease_epoch,
        worker_incarnation_id: rt.workerIncarnationId,
        native_request_id: req.native_request_id,
        action_kind: req.action_kind,
        action: req.action,
        display_title: req.display_title,
        display_summary: req.display_summary,
        form_schema: req.form_schema ?? null,
        expires_at: req.expires_at,
        turn_id: req.turn_id ?? null,
        item_id: req.item_id ?? null,
      });
      if (opts.driver instanceof MockDriver) {
        opts.driver.registerPendingApprovalHash(req.native_request_id, created.approval.canonical_action_sha256);
      }
      opts.notifySession?.(session.session_id);
      return created.approval.approval_id;
    },
    recordArtifact: async (artifact) => {
      storeVerifiedArtifactInStore(opts.store, {
        session_id: session.session_id,
        artifact_ref: artifact.artifact_ref,
        kind: artifact.kind,
        parts: [artifact.content],
      });
      opts.notifySession?.(session.session_id);
    },
  };
}

/** Register a local in-process SessionDriverAdapter as an online target and bridge Core commands to it. */
export async function createLocalDriverBridge(opts: CreateLocalMockBridgeOpts): Promise<RelayV2DriverExecutionBridge> {
  const targetId = opts.target_id ?? 'local-mock';
  const caps = await opts.driver.probe();
  const isolationLevel: RelayV2IsolationLevel = opts.isolation_level ?? (caps.can_enforce_approvals ? 'os_isolated' : 'same_uid_advisory');
  const trustTier: RelayV2WorkerTrustTier = opts.trust_tier ?? (isolationLevel === 'os_isolated' ? 'sandboxed' : 'owner_only');
  const workerIncarnationId = 'inc_' + randomUUID().replace(/-/g, '').slice(0, 12);

  const existingTarget = opts.store.getTarget(targetId);
  let workerGrantId = existingTarget?.grant_id;
  const existingGrant = workerGrantId ? opts.store.getGrantById(workerGrantId) : null;
  const grantUsable =
    existingGrant !== null &&
    existingGrant.revoked_at === null &&
    Date.parse(existingGrant.expires_at) > Date.now() + 60_000;
  if (!grantUsable) {
    const minted = mintRelayV2BearerToken();
    const now = new Date();
    const workerGrant = opts.store.createGrant({
      principal_id: 'system:local-bridge',
      label: 'local-bridge:' + targetId,
      role: 'worker',
      token_sha256: minted.token_sha256,
      require_route: 'loopback',
      bound_target_id: targetId,
      max_isolation_level: isolationLevel,
      worker_trust_tier: trustTier,
      scopes: ['worker:execute'],
      allowed_targets: [targetId],
      allowed_harnesses: opts.harnesses ?? [caps.harness_id],
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    });
    workerGrantId = workerGrant.grant_id;
  }

  opts.store.upsertTarget({
    target_id: targetId,
    grant_id: workerGrantId!,
    label: opts.label ?? 'Local Mock Driver (' + caps.driver_id + ')',
    kind: 'local_host',
    isolation_level: isolationLevel,
    trust_tier: trustTier,
    can_enforce_approvals: caps.can_enforce_approvals,
    allowed_workspace_roots: [],
    worker_incarnation_id: workerIncarnationId,
    drivers: [caps],
    harnesses: opts.harnesses ?? [caps.harness_id],
    transport: 'uds',
    status: 'online',
  });

  const rt: LocalBridgeRuntime = {
    opts,
    targetId,
    workerIncarnationId,
    handles: new Map<string, DriverSessionHandle>(),
    inFlightStarts: new Map<string, Promise<void>>(),
    stopRequested: new Set<string>(),
    deltaStreams: new Map<string, PendingDeltaStream>(),
    drainingSessions: new Set<string>(),
    bridgeClosed: false,
  };

  const leaseTimer = setInterval(() => {
    if (rt.bridgeClosed) return;
    for (const handle of rt.handles.values()) {
      renewBridgeLeaseIfOwned(rt, handle.session_id, handle.lease_epoch);
    }
    try {
      opts.store
        .prepareStatement("UPDATE relay_v2_targets SET last_seen_at = ? WHERE target_id = ? AND worker_incarnation_id = ? AND status = 'online'")
        .run(new Date().toISOString(), targetId, workerIncarnationId);
    } catch { // silent-read-ok: store may already be closed during teardown
    }
  }, 10_000);
  if (typeof leaseTimer.unref === 'function') leaseTimer.unref();

  const { handles, inFlightStarts, stopRequested, deltaStreams } = rt;
  const isSessionStoppedOrCancelled = (sessionId: string): boolean => isBridgeSessionStoppedOrCancelled(rt, sessionId);
  const flushDeltaStreamsForSession = (session: RelayV2SessionRecord, onlyItemId?: string | null): void =>
    flushBridgeDeltaStreams(rt, session, onlyItemId);
  const renewLeaseIfOwned = (sessionId: string, leaseEpoch: number): void =>
    renewBridgeLeaseIfOwned(rt, sessionId, leaseEpoch);
  const buildSink = (session: RelayV2SessionRecord): NormalizedEventSink => buildBridgeEventSink(rt, session);
  const scheduleHeldSteerDrain = (sessionId: string): void => scheduleBridgeHeldSteerDrain(rt, sessionId);

  return {
    target_id: targetId,
    driver: opts.driver,
    async onSessionStarted(session, commandId, prompt, idempotencyKey, execOpts) {
      if (isSessionStoppedOrCancelled(session.session_id)) {
        return;
      }
      const wsMeta = session.workspace_meta ?? {};
      const branch = typeof wsMeta.branch === 'string' && wsMeta.branch.trim() ? wsMeta.branch.trim() : undefined;
      const relSubdirRaw = wsMeta.rel_subdir ?? wsMeta.relative_subdir;
      const relSubdir = typeof relSubdirRaw === 'string' && relSubdirRaw.trim() ? relSubdirRaw.trim() : undefined;
      let startDoneResolve!: () => void;
      const startDonePromise = new Promise<void>((resolve) => {
        startDoneResolve = resolve;
      });
      inFlightStarts.set(session.session_id, startDonePromise);
      try {
        const handle = await opts.driver.startSession(
          {
            session_id: session.session_id,
            lease_epoch: session.lease_epoch,
            worker_incarnation_id: workerIncarnationId,
            harness_id: session.harness_id,
            prompt,
            title: session.title,
            workspace_handle: session.workspace_handle,
            branch,
            rel_subdir: relSubdir,
            approval_policy: session.approval_policy,
            require_enforced_approvals: session.require_enforced_approvals,
            mcp_passthrough_profile: execOpts?.mcp_passthrough_profile,
            injected_relay_grant_token: execOpts?.injected_relay_grant_token,
            idempotency_key: idempotencyKey,
          },
          buildSink(session),
        );
        if (isSessionStoppedOrCancelled(session.session_id)) {
          await opts.driver.quiesceAndStop(handle, { tree: false, reason: 'stopped_during_start' }).catch(() => undefined);
          handles.delete(session.session_id);
          deltaStreams.forEach((_, k) => {
            if (k.startsWith(session.session_id + '::')) deltaStreams.delete(k);
          });
          return;
        }
        handles.set(session.session_id, handle);
        ackStartCommandAndScrubToken(opts.store, commandId, handle.native_session_id);
        opts.notifySession?.(session.session_id);
        // Drain any steer commands held while the initial turn was running before startSession returned its handle.
        scheduleHeldSteerDrain(session.session_id);
      } finally {
        inFlightStarts.delete(session.session_id);
        startDoneResolve();
      }
    },
    async onSessionSteered(session, commandId, req) {
      const handle = handles.get(session.session_id);
      if (!handle) {
        throw new Error('driver_session_handle_unavailable');
      }
      renewLeaseIfOwned(session.session_id, session.lease_epoch);
      const res = await opts.driver.steer(handle, req);
      opts.store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', result_json = ?, updated_at = ? WHERE command_id = ?")
        .run(JSON.stringify(res), new Date().toISOString(), commandId);
      opts.notifySession?.(session.session_id);
      return res;
    },
    async onApprovalResolved(session, commandId, res) {
      const handle = handles.get(session.session_id);
      if (!handle) {
        throw new Error('driver_session_handle_unavailable');
      }
      renewLeaseIfOwned(session.session_id, session.lease_epoch);
      await opts.driver.resolveApproval(handle, res);
      markApprovalDelivered(opts.store, res.approval_id, commandId);
      opts.notifySession?.(session.session_id);
    },
    async onSessionStopped(session, commandId, mode, reason) {
      if (mode === 'interrupt_turn') {
        const handle = handles.get(session.session_id);
        if (!handle) return;
        renewLeaseIfOwned(session.session_id, session.lease_epoch);
        await opts.driver.interruptTurn(handle);
        flushDeltaStreamsForSession(session);
        opts.store
          .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', updated_at = ? WHERE command_id = ?")
          .run(new Date().toISOString(), commandId);
      } else {
        stopRequested.add(session.session_id);
        const pendingStart = inFlightStarts.get(session.session_id);
        if (pendingStart) {
          await pendingStart;
        }
        deltaStreams.forEach((_, k) => {
          if (k.startsWith(session.session_id + '::')) deltaStreams.delete(k);
        });
        const handle = handles.get(session.session_id);
        let confirmedQuiesced = false;
        if (handle) {
          const stopRes = await opts.driver.quiesceAndStop(handle, { tree: false, reason });
          if (stopRes.quiesced) {
            handles.delete(session.session_id);
            confirmedQuiesced = true;
          }
        } else {
          const freshSess = opts.store.getSession(session.session_id) ?? session;
          const rec = await opts.driver.reconcileSession(freshSess.native_session_id, null);
          if (rec.outcome === 'native_not_found') {
            confirmedQuiesced = true;
          }
        }
        if (confirmedQuiesced) {
          renewLeaseIfOwned(session.session_id, session.lease_epoch);
          confirmSessionCancelled(opts.store, session.session_id, { reason, commandId });
          opts.store.appendEvents(session.session_id, session.lease_epoch, [
            {
              event_id: 'ev_stopped_' + commandId,
              ts: new Date().toISOString(),
              kind: 'session.state',
              payload_json: JSON.stringify({ status: 'cancelled', reason: reason ?? 'stopped' }),
            },
          ]);
        }
      }
      opts.notifySession?.(session.session_id);
    },
    async close() {
      rt.bridgeClosed = true;
      clearInterval(leaseTimer);
      handles.clear();
      deltaStreams.clear();
      try {
        opts.store
          .prepareStatement("UPDATE relay_v2_targets SET status = 'offline', last_seen_at = ? WHERE target_id = ? AND worker_incarnation_id = ?")
          .run(new Date().toISOString(), targetId, workerIncarnationId);
      } catch { // silent-read-ok: store may already be closed
      }
      await opts.driver.close();
    },
  };
}
