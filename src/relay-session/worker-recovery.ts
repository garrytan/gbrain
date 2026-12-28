/**
 * Transport-only gateway disconnect preservation, session reattachment, and
 * command-level reconciliation helpers for RelayV2WorkerDaemon and handoff activation.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import type { RelayV2DriverRegistry } from './drivers/registry.ts';
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverDescriptor,
  RelayV2DriverEmittedEvent,
  RelayV2ManagedSession,
  RelayV2SessionReconcileReport,
} from './drivers/stream-helpers.ts';
import type { ActivatedHandoffEntry, WorkerManagedSessionLike } from './handoff-worker.ts';
import type { PulledWorkerCommand, WorkerRpcCallResult } from './worker-client.ts';
import type { WorkerSelfFenceMonitor } from './worker-self-fence.ts';

export interface DetachedSessionMeta {
  sessionId: string;
  leaseEpoch: number;
  harnessId: string;
  driverId: string;
  cwd: string;
  workspaceHandle: string;
  nativeSessionId: string;
  approvalPolicy: string;
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: { sessionId: string; sessionToken: string; mcpUrl: string };
  pendingHandoffContext?: string | null;
}

export interface ManagedSessionExitContext {
  sessionId: string;
  leaseEpoch: number;
  harnessId: string;
  driverId: string;
  cwd: string;
  workspaceHandle: string;
  approvalPolicy: string;
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: { sessionId: string; sessionToken: string; mcpUrl: string };
  managedRef: { current: WorkerManagedSessionLike | null };
  fallbackNativeSessionId?: () => string | null;
  sessions: Map<string, WorkerManagedSessionLike>;
  detachedSessions: Map<string, DetachedSessionMeta>;
  selfFence: WorkerSelfFenceMonitor;
  recordLocallyTerminated: (sessionId: string, leaseEpoch: number) => void;
  flushSessionEvents: (managed: WorkerManagedSessionLike) => Promise<void>;
}

export function handleManagedSessionExit(
  ctx: ManagedSessionExitContext,
  info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean },
): void {
  const current = ctx.managedRef.current;
  const isCurrentActive = !current || ctx.sessions.get(ctx.sessionId) === current;
  if (info.fenced) {
    if (current) current.pendingEvents.length = 0;
    if (isCurrentActive) {
      ctx.sessions.delete(ctx.sessionId);
      ctx.detachedSessions.delete(ctx.sessionId);
    }
    return;
  }
  if (info.transportOnly) {
    const nativeSessionId = current?.session.nativeSessionId ?? ctx.fallbackNativeSessionId?.() ?? null;
    if (isCurrentActive && nativeSessionId) {
      ctx.detachedSessions.set(ctx.sessionId, {
        sessionId: ctx.sessionId,
        leaseEpoch: ctx.leaseEpoch,
        harnessId: ctx.harnessId,
        driverId: current?.driverId ?? ctx.driverId,
        cwd: ctx.cwd,
        workspaceHandle: ctx.workspaceHandle,
        nativeSessionId,
        approvalPolicy: ctx.approvalPolicy,
        extraAllowedEnvKeys: ctx.extraAllowedEnvKeys,
        mcpPassthrough: ctx.mcpPassthrough,
        pendingHandoffContext: current?.pendingHandoffContext ?? null,
      });
    }
  } else {
    ctx.recordLocallyTerminated(ctx.sessionId, ctx.leaseEpoch);
    if (isCurrentActive) ctx.detachedSessions.delete(ctx.sessionId);
  }
  if (isCurrentActive) ctx.selfFence.untrackSession(ctx.sessionId);
  if (current) void ctx.flushSessionEvents(current);
  if (isCurrentActive) ctx.sessions.delete(ctx.sessionId);
}

export function attachCommandConfirmationToReport(
  base: RelayV2SessionReconcileReport,
  serverResult: {
    outcome: RelayV2SessionReconcileReport['outcome'];
    native_session_id?: string | null;
    command_confirmed?: boolean;
  },
  fallbackNativeSessionId: string | null,
  targetCommandId: string | null,
  commandIdempotencyKey: string | null,
): RelayV2SessionReconcileReport {
  const conclusiveOutcome =
    serverResult.outcome === 'native_idle_applied' ||
    serverResult.outcome === 'native_idle_not_applied' ||
    serverResult.outcome === 'native_running';
  const confirmed = Boolean(targetCommandId && commandIdempotencyKey && serverResult.command_confirmed === true && conclusiveOutcome);
  return {
    ...base,
    outcome: serverResult.outcome,
    native_session_id: serverResult.native_session_id ?? fallbackNativeSessionId,
    ...(confirmed && targetCommandId ? { confirmed_command_id: targetCommandId } : {}),
  };
}

export interface ReattachDetachedSessionContext {
  targetId: string;
  workerIncarnationId: string;
  registry: RelayV2DriverRegistry;
  probedDrivers: readonly RelayV2DriverDescriptor[];
  selfFence: WorkerSelfFenceMonitor;
  stopping: AbortController;
  sessions: Map<string, WorkerManagedSessionLike>;
  detachedSessions: Map<string, DetachedSessionMeta>;
  activeHandoffExports: Map<string, { leaseEpoch: number; handoffId: string }>;
  recordLocallyTerminated: (sessionId: string, leaseEpoch: number) => void;
  enqueuePendingEvent: (managed: WorkerManagedSessionLike, ev: RelayV2DriverEmittedEvent) => void;
  flushSessionEvents: (managed: WorkerManagedSessionLike) => Promise<void>;
  forwardApprovalRequest: (sessionId: string, leaseEpoch: number, req: RelayV2DriverApprovalEvent) => Promise<void>;
}

export async function reattachDetachedGatewaySession(
  ctx: ReattachDetachedSessionContext,
  meta: DetachedSessionMeta,
): Promise<{ ok: true; managed: WorkerManagedSessionLike } | { ok: false; notFound: boolean }> {
  if (ctx.stopping.signal.aborted) return { ok: false, notFound: false };
  const managedRef: { current: WorkerManagedSessionLike | null } = { current: null };
  const earlyEvents: RelayV2DriverEmittedEvent[] = [];
  let startedSession: RelayV2ManagedSession | null = null;
  try {
    const session = await ctx.registry.startManagedSession(
      {
        sessionId: meta.sessionId,
        harnessId: meta.harnessId,
        driverId: meta.driverId,
        cwd: meta.cwd,
        targetId: ctx.targetId,
        workspaceHandle: meta.workspaceHandle,
        leaseEpoch: meta.leaseEpoch,
        workerIncarnationId: ctx.workerIncarnationId,
        nativeSessionIdToLoad: meta.nativeSessionId,
        approvalPolicy: meta.approvalPolicy,
        extraAllowedEnvKeys: meta.extraAllowedEnvKeys,
        mcpPassthrough: meta.mcpPassthrough,
        sanitizeOpts: { allowedWorkspaceRoots: [meta.cwd] },
        beforeEmitStdout: () => ctx.selfFence.checkSessionSync(meta.sessionId),
        onEvent: (ev) => {
          if (ctx.activeHandoffExports.has(meta.sessionId) && ev.kind === 'session.state' && (ev.payload?.status === 'failed' || ev.payload?.status === 'completed')) return;
          if (!managedRef.current) {
            if (earlyEvents.length < 512 || ev.kind === 'session.state' || ev.kind === 'message.complete') earlyEvents.push(ev);
            return;
          }
          ctx.enqueuePendingEvent(managedRef.current, ev);
          void ctx.flushSessionEvents(managedRef.current);
        },
        onApprovalRequest: (req) => { void ctx.forwardApprovalRequest(meta.sessionId, meta.leaseEpoch, req); },
        onExit: (info) => {
          handleManagedSessionExit(
            {
              sessionId: meta.sessionId,
              leaseEpoch: meta.leaseEpoch,
              harnessId: meta.harnessId,
              driverId: meta.driverId,
              cwd: meta.cwd,
              workspaceHandle: meta.workspaceHandle,
              approvalPolicy: meta.approvalPolicy,
              extraAllowedEnvKeys: meta.extraAllowedEnvKeys,
              mcpPassthrough: meta.mcpPassthrough,
              managedRef,
              fallbackNativeSessionId: () => startedSession?.nativeSessionId ?? meta.nativeSessionId,
              sessions: ctx.sessions,
              detachedSessions: ctx.detachedSessions,
              selfFence: ctx.selfFence,
              recordLocallyTerminated: ctx.recordLocallyTerminated,
              flushSessionEvents: ctx.flushSessionEvents,
            },
            info,
          );
        },
      },
      ctx.probedDrivers,
    );
    startedSession = session;
    if (ctx.stopping.signal.aborted || !session.isAlive) {
      if (typeof session.disposeLocalTransport === 'function') session.disposeLocalTransport();
      else session.killImmediateSync('reattach_aborted');
      return { ok: false, notFound: false };
    }
    const managed: WorkerManagedSessionLike = {
      sessionId: meta.sessionId,
      leaseEpoch: meta.leaseEpoch,
      harnessId: meta.harnessId,
      driverId: session.driverId,
      cwd: meta.cwd,
      session,
      pendingEvents: earlyEvents,
      flushPromise: null,
      ...(meta.pendingHandoffContext ? { pendingHandoffContext: meta.pendingHandoffContext } : {}),
    };
    managedRef.current = managed;
    ctx.detachedSessions.delete(meta.sessionId);
    ctx.sessions.set(meta.sessionId, managed);
    return { ok: true, managed };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'native_not_found') {
      ctx.detachedSessions.delete(meta.sessionId);
      ctx.recordLocallyTerminated(meta.sessionId, meta.leaseEpoch);
      return { ok: false, notFound: true };
    }
    return { ok: false, notFound: false };
  }
}

export interface WorkerReconcileContext extends ReattachDetachedSessionContext {
  now: () => number;
  liveProbe?: boolean;
  locallyTerminatedSessions: Map<string, number>;
  activatedHandoffs: Map<string, ActivatedHandoffEntry>;
  ackCmd: (cmd: PulledWorkerCommand, extra: Record<string, unknown>) => Promise<WorkerRpcCallResult>;
}

export async function execWorkerReconcile(ctx: WorkerReconcileContext, cmd: PulledWorkerCommand): Promise<void> {
  const rawManaged = ctx.sessions.get(cmd.session_id);
  const expectedEpoch = cmd.expected_epoch ?? cmd.session.lease_epoch;
  if (rawManaged && rawManaged.leaseEpoch !== expectedEpoch) {
    ctx.selfFence.markFenced(cmd.session_id, `reconcile_epoch_mismatch_${rawManaged.leaseEpoch}_vs_${expectedEpoch}`);
  }
  let managed = rawManaged && rawManaged.leaseEpoch === expectedEpoch ? rawManaged : undefined;
  let locallyGone = ctx.locallyTerminatedSessions.get(cmd.session_id) === expectedEpoch;
  if (!managed && !locallyGone) {
    const detached = ctx.detachedSessions.get(cmd.session_id);
    if (detached && detached.leaseEpoch !== expectedEpoch) {
      ctx.detachedSessions.delete(cmd.session_id);
    } else if (detached) {
      const r = await reattachDetachedGatewaySession(ctx, detached);
      if (r.ok) managed = r.managed;
      else if (r.notFound) locallyGone = true;
    }
  }
  const actRec = ctx.activatedHandoffs.get(cmd.session_id);
  const driverInfo =
    ctx.probedDrivers.find((d) => d.driver_id === cmd.session.driver_id) ??
    ctx.probedDrivers.find((d) => d.harness_id === cmd.session.harness_id);
  const targetCmdId = typeof cmd.payload.command_id === 'string' && cmd.payload.command_id.trim() ? cmd.payload.command_id.trim() : null;
  const cmdIdemKey = typeof cmd.payload.command_idempotency_key === 'string' && cmd.payload.command_idempotency_key.trim() ? cmd.payload.command_idempotency_key.trim() : null;
  let baseReport: RelayV2SessionReconcileReport;
  if (managed) {
    if (typeof managed.session.reconcileWithServer === 'function') {
      const sr = await managed.session.reconcileWithServer(cmdIdemKey);
      baseReport = attachCommandConfirmationToReport(managed.session.reconcile(), sr, managed.session.nativeSessionId, targetCmdId, cmdIdemKey);
      if (sr.outcome === 'native_not_found') {
        if (typeof managed.session.disposeLocalTransport === 'function') managed.session.disposeLocalTransport();
        if (ctx.sessions.get(cmd.session_id) === managed) ctx.sessions.delete(cmd.session_id);
        ctx.detachedSessions.delete(cmd.session_id);
        ctx.selfFence.untrackSession(cmd.session_id);
        ctx.recordLocallyTerminated(cmd.session_id, expectedEpoch);
        managed = undefined;
      }
    } else {
      baseReport = managed.session.reconcile();
    }
  } else {
    baseReport = {
      outcome: (!locallyGone && cmd.session.native_session_id && (!ctx.liveProbe || driverInfo?.supports_session_load)
        ? 'native_unconfirmable'
        : 'native_not_found') as 'native_unconfirmable' | 'native_not_found',
      native_session_id: cmd.session.native_session_id,
      pid: null,
      active_turn_id: null,
      last_stop_reason: null,
    };
  }
  const report =
    managed && actRec && actRec.leaseEpoch === expectedEpoch
      ? { ...baseReport, activation_confirmed: true, activation_receipt_id: actRec.activationReceiptId }
      : baseReport;
  const ackRes = await ctx.ackCmd(cmd, { outcome: 'applied', reconcile_result: report, native_receipt: report });
  const ackSessStatus = (ackRes.data as { session_status?: string } | null)?.session_status;
  if (!ackRes.ok && (ackRes.status === 401 || ackRes.status === 403 || ackRes.status === 409) && managed) {
    managed.session.killImmediateSync(`reconcile_ack_rejected_${ackRes.status}`);
    if (ctx.sessions.get(cmd.session_id) === managed) ctx.sessions.delete(cmd.session_id);
    ctx.detachedSessions.delete(cmd.session_id);
    ctx.selfFence.untrackSession(cmd.session_id);
  } else if (
    ackRes.ok &&
    managed &&
    ackSessStatus !== 'reconciling' &&
    (report.outcome === 'native_running' || report.outcome === 'native_idle_applied' || report.outcome === 'native_idle_not_applied')
  ) {
    ctx.selfFence.trackSession(cmd.session_id, ctx.now());
    if (managed.pendingEvents.length > 0) void ctx.flushSessionEvents(managed);
  }
}
