/**
 * Background & deterministic lease-expiry, stale-command, handoff-deadline,
 * approval-expiry, and quarantine sweeper for GBrain Agent Relay v2
 * (Sections 4.4, 5.4, 6.1).
 *
 * Strictly engine-free; uses RelayV2Store.prepareStatement() so every prepared
 * statement finalizes synchronously before db.close().
 */
import { randomUUID } from 'node:crypto';
import type { RelayV2PubSub } from './operations.ts';
import type { RelayV2ArtifactQuarantine } from './quarantine.ts';
import type { RelayV2Store } from './store.ts';
import { sha256Hex } from './store-rows.ts';
import { sweepExpiredMailboxMessagesInTx } from './mailbox-store.ts';
import { enqueueWebhookDeliveriesForEventInTx } from './webhooks.ts';

export const RELAY_V2_SWEEPER_DEFAULT_INTERVAL_MS = 5_000;
export const RELAY_V2_TARGET_OFFLINE_AFTER_MS = 35_000;
export const RELAY_V2_LEASE_TTL_MS = 30_000;

export interface RelayV2SweepSummary {
  reconciled_lease_sessions: string[];
  outcome_unknown_commands: string[];
  requeued_stop_commands: string[];
  expired_commands: string[];
  expired_approvals: number;
  rolled_back_handoffs: string[];
  uncertain_handoffs: string[];
  offlined_targets: string[];
  reaped_quarantine_objects: number;
  swept_nonces: number;
  swept_event_dedupe: number;
  purged_mailbox_messages: number;
}

export interface SweepRelayV2OnceOpts {
  now?: Date;
  targetOfflineAfterMs?: number;
  quarantine?: RelayV2ArtifactQuarantine;
  ephemeralInjectedTokens?: Map<string, string>;
  pubsub?: RelayV2PubSub;
}

function enqueueReconcileIfMissingInTx(
  store: RelayV2Store,
  sess: {
    session_id: string;
    owner_principal_id: string;
    grant_id: string;
    lease_owner_target_id: string;
    lease_epoch: number;
  },
  reason: string,
  idemKey: string,
  nowMs: number,
  nowIso: string,
): void {
  const existing = store
    .prepareStatement(
      "SELECT command_id FROM relay_v2_commands WHERE session_id = ? AND target_id = ? AND kind = 'reconcile' AND status IN ('queued', 'leased') LIMIT 1",
    )
    .get(sess.session_id, sess.lease_owner_target_id) as { command_id: string } | null;
  if (existing) return;

  const expiresIso = new Date(nowMs + 300_000).toISOString();
  store
    .prepareStatement(
      `INSERT OR IGNORE INTO relay_v2_commands (
        command_id, session_id, principal_id, grant_id, target_id, kind,
        idempotency_key, request_hash, expected_epoch, payload_json,
        status, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, 'reconcile', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    )
    .run(
      'cmd_' + randomUUID().replace(/-/g, ''),
      sess.session_id,
      sess.owner_principal_id,
      sess.grant_id,
      sess.lease_owner_target_id,
      idemKey,
      sha256Hex(idemKey),
      sess.lease_epoch,
      JSON.stringify({ reason }),
      nowIso,
      nowIso,
      expiresIso,
    );
}

function appendSystemReconcilingEventInTx(
  store: RelayV2Store,
  sessionId: string,
  leaseEpoch: number,
  reason: string,
  nowMs: number,
  nowIso: string,
): void {
  const row = store
    .prepareStatement('SELECT last_seq FROM relay_v2_sessions WHERE session_id = ?')
    .get(sessionId) as { last_seq: number } | null;
  if (!row) return;
  const seq = row.last_seq + 1;
  const eventId = `sys_reconcile_${sessionId}_${leaseEpoch}_${seq}`;
  const payloadJson = JSON.stringify({ status: 'reconciling', reason });
  const payloadSha = sha256Hex(payloadJson);
  const bytes = Buffer.byteLength(payloadJson, 'utf8');
  const dedupeExp = new Date(nowMs + 86_400_000).toISOString();

  store
    .prepareStatement(
      `INSERT INTO relay_v2_session_events (
        session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind,
        turn_id, item_id, redacted, payload_json, bytes
      ) VALUES (?, ?, ?, ?, ?, ?, 'session.state', NULL, NULL, 0, ?, ?)`,
    )
    .run(sessionId, seq, eventId, payloadSha, leaseEpoch, nowIso, payloadJson, bytes);
  store
    .prepareStatement(
      'INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(sessionId, eventId, seq, payloadSha, dedupeExp);
  store
    .prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?')
    .run(seq, nowIso, sessionId);
  enqueueWebhookDeliveriesForEventInTx(store, {
    sessionId,
    eventSeq: seq,
    eventId,
    eventKind: 'session.state',
    eventTs: nowIso,
    leaseEpoch,
    redacted: false,
    payloadJson,
    nowMs,
  });
}

function sweepExpiredHandoffsInTx(
  store: RelayV2Store,
  nowMs: number,
  nowIso: string,
  affectedSessions: Set<string>,
  affectedTargets: Set<string>,
): { rolledBack: string[]; uncertain: string[] } {
  const rolledBack: string[] = [];
  const uncertain: string[] = [];
  const graceLeaseIso = new Date(nowMs + RELAY_V2_LEASE_TTL_MS).toISOString();
  const abortExpIso = new Date(nowMs + 300_000).toISOString();

  // 1. Exporting deadline exceeded -> rollback to idle on Src (with 30s grace if Src online)
  const expExporting = store
    .prepareStatement(
      "SELECT handoff_id, session_id, from_target_id, from_epoch FROM relay_v2_handoffs WHERE phase = 'exporting' AND export_deadline_at <= ?",
    )
    .all(nowIso) as Array<{ handoff_id: string; session_id: string; from_target_id: string; from_epoch: number }>;
  for (const h of expExporting) {
    const expCmdRow = store
      .prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND kind = 'handoff_export' AND status IN ('queued', 'leased') ORDER BY created_at DESC LIMIT 1")
      .get(h.session_id) as { status: string } | null;
    const wasLeased = expCmdRow?.status === 'leased';
    store
      .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = 'export_deadline_exceeded', updated_at = ? WHERE handoff_id = ?")
      .run(nowIso, h.handoff_id);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'expired', error_code = 'export_deadline_exceeded', updated_at = ? WHERE session_id = ? AND kind = 'handoff_export' AND status IN ('queued', 'leased')")
      .run(nowIso, h.session_id);
    const srcTarget = store.getTarget(h.from_target_id);
    const nextStatus = !wasLeased && srcTarget?.status === 'online' ? 'idle' : 'reconciling';
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = ?, lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
      .run(nextStatus, graceLeaseIso, nowIso, h.session_id);
    if (nextStatus === 'reconciling') {
      const sess = store.getSession(h.session_id);
      if (sess) {
        enqueueReconcileIfMissingInTx(store, sess, 'export_deadline_exceeded_leased', `reconcile:export_timeout:${h.handoff_id}`, nowMs, nowIso);
      }
    }
    rolledBack.push(h.handoff_id);
    affectedSessions.add(h.session_id);
    affectedTargets.add(h.from_target_id);
  }

  // 2. Staging deadline exceeded -> rollback to idle on Src with fresh 30s grace + quiesced_after_rollback + enqueue handoff_abort to Dst
  const expStaging = store
    .prepareStatement(
      "SELECT handoff_id, session_id, from_target_id, to_target_id, to_epoch, remote_ref_name FROM relay_v2_handoffs WHERE phase = 'staging' AND stage_deadline_at IS NOT NULL AND stage_deadline_at <= ?",
    )
    .all(nowIso) as Array<{
    handoff_id: string;
    session_id: string;
    from_target_id: string;
    to_target_id: string;
    to_epoch: number;
    remote_ref_name: string | null;
  }>;
  for (const h of expStaging) {
    store
      .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = 'stage_deadline_exceeded', updated_at = ? WHERE handoff_id = ?")
      .run(nowIso, h.handoff_id);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'expired', error_code = 'stage_deadline_exceeded', updated_at = ? WHERE session_id = ? AND kind = 'handoff_stage' AND status IN ('queued', 'leased')")
      .run(nowIso, h.session_id);
    const sess = store.getSession(h.session_id);
    if (sess) {
      const srcTarget = store.getTarget(h.from_target_id);
      const nextStatus = srcTarget?.status === 'online' ? 'idle' : 'reconciling';
      const nextMeta = { ...sess.workspace_meta, quiesced_after_rollback: true };
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = ?, lease_expires_at = ?, workspace_meta_json = ?, updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
        .run(nextStatus, graceLeaseIso, JSON.stringify(nextMeta), nowIso, h.session_id);
      const abortIdem = `handoff_abort:stage_timeout:${h.handoff_id}`;
      store
        .prepareStatement(
          "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)",
        )
        .run(
          'cmd_' + randomUUID().replace(/-/g, ''),
          h.session_id,
          sess.owner_principal_id,
          sess.grant_id,
          h.to_target_id,
          abortIdem,
          sha256Hex(abortIdem),
          h.to_epoch,
          JSON.stringify({ handoff_id: h.handoff_id, remote_ref_name: h.remote_ref_name, to_epoch: h.to_epoch, reason: 'stage_deadline_exceeded' }),
          nowIso,
          nowIso,
          abortExpIso,
        );
      affectedTargets.add(h.to_target_id);
    }
    rolledBack.push(h.handoff_id);
    affectedSessions.add(h.session_id);
    affectedTargets.add(h.from_target_id);
  }

  // 3. Activating deadline exceeded -> post-flip failure: failed_uncertain + reconciling owned by Dst!
  const expActivating = store
    .prepareStatement(
      "SELECT handoff_id, session_id, to_target_id, to_epoch FROM relay_v2_handoffs WHERE phase = 'activating' AND activate_deadline_at IS NOT NULL AND activate_deadline_at <= ?",
    )
    .all(nowIso) as Array<{ handoff_id: string; session_id: string; to_target_id: string; to_epoch: number }>;
  for (const h of expActivating) {
    store
      .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'failed_uncertain', error_code = 'activate_deadline_exceeded', updated_at = ? WHERE handoff_id = ?")
      .run(nowIso, h.handoff_id);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'outcome_unknown', error_code = 'activate_deadline_exceeded', updated_at = ? WHERE session_id = ? AND kind = 'handoff_activate' AND status IN ('queued', 'leased')")
      .run(nowIso, h.session_id);
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
      .run(nowIso, h.session_id);
    const sess = store.getSession(h.session_id);
    if (sess) {
      enqueueReconcileIfMissingInTx(
        store,
        sess,
        'handoff_activate_timeout',
        `reconcile:activate:${h.handoff_id}`,
        nowMs,
        nowIso,
      );
      appendSystemReconcilingEventInTx(store, h.session_id, h.to_epoch, 'activate_deadline_exceeded', nowMs, nowIso);
    }
    uncertain.push(h.handoff_id);
    affectedSessions.add(h.session_id);
    affectedTargets.add(h.to_target_id);
  }

  return { rolledBack, uncertain };
}

function sweepStoppingSessionsInTx(
  store: RelayV2Store,
  nowMs: number,
  nowIso: string,
  reconciledLeaseSessions: string[],
  affectedSessions: Set<string>,
  affectedTargets: Set<string>,
): void {
  const expiredStopping = store
    .prepareStatement(
      "SELECT session_id, owner_principal_id, grant_id, lease_owner_target_id, lease_epoch, stop_deadline_at FROM relay_v2_sessions WHERE status = 'stopping' AND stop_deadline_at IS NOT NULL AND stop_deadline_at <= ?",
    )
    .all(nowIso) as Array<{
    session_id: string;
    owner_principal_id: string;
    grant_id: string;
    lease_owner_target_id: string;
    lease_epoch: number;
    stop_deadline_at: string;
  }>;
  for (const sess of expiredStopping) {
    const upd = store
      .prepareStatement(
        "UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ? AND status = 'stopping' AND stop_deadline_at <= ?",
      )
      .run(nowIso, sess.session_id, nowIso);
    if (upd.changes !== 1) continue;
    store.prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL').run(nowIso, sess.session_id);
    reconciledLeaseSessions.push(sess.session_id);
    affectedSessions.add(sess.session_id);
    affectedTargets.add(sess.lease_owner_target_id);
    enqueueReconcileIfMissingInTx(store, sess, 'stop_deadline_exceeded', `reconcile:stop_deadline:${sess.session_id}:${sess.lease_epoch}:${sess.stop_deadline_at}`, nowMs, nowIso);
    appendSystemReconcilingEventInTx(store, sess.session_id, sess.lease_epoch, 'stop_deadline_exceeded', nowMs, nowIso);
  }
}

/**
 * Execute one complete atomic sweeper pass over Relay v2 sessions, leased
 * commands, handoffs, approvals, targets, nonces, dedupe, and quarantine.
 */
function rescueStrandedReconcilingSessionsInTx(
  store: RelayV2Store,
  nowMs: number,
  nowIso: string,
  affectedTargets: Set<string>,
): void {
  const strandedRec = store
    .prepareStatement(
      `SELECT s.session_id, s.owner_principal_id, s.grant_id, s.lease_owner_target_id, s.lease_epoch, t.worker_incarnation_id
       FROM relay_v2_sessions s
       JOIN relay_v2_targets t ON t.target_id = s.lease_owner_target_id AND t.status = 'online'
       WHERE s.status = 'reconciling'
         AND NOT EXISTS (
           SELECT 1 FROM relay_v2_commands c
           WHERE c.session_id = s.session_id AND c.kind = 'reconcile' AND c.status IN ('queued', 'leased')
         )`,
    )
    .all() as Array<{
    session_id: string;
    owner_principal_id: string;
    grant_id: string;
    lease_owner_target_id: string;
    lease_epoch: number;
    worker_incarnation_id: string;
  }>;
  for (const s of strandedRec) {
    const alreadyUnconfirmable = store
      .prepareStatement(
        `SELECT 1 FROM relay_v2_commands
         WHERE session_id = ? AND target_id = ? AND kind = 'reconcile' AND status = 'applied' AND expected_epoch = ?
           AND json_extract(result_json, '$.outcome') = 'native_unconfirmable'
           AND json_extract(result_json, '$.worker_incarnation_id') = ?
         LIMIT 1`,
      )
      .get(s.session_id, s.lease_owner_target_id, s.lease_epoch, s.worker_incarnation_id);
    if (alreadyUnconfirmable) continue;
    enqueueReconcileIfMissingInTx(
      store,
      s,
      'stranded_reconciling_retry',
      `reconcile:retry:${s.session_id}:${s.worker_incarnation_id}:${Math.floor(nowMs / 30_000)}`,
      nowMs,
      nowIso,
    );
    affectedTargets.add(s.lease_owner_target_id);
  }
}

export function sweepRelayV2Once(
  store: RelayV2Store,
  opts: SweepRelayV2OnceOpts = {},
): RelayV2SweepSummary {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const targetCutoffIso = new Date(nowMs - (opts.targetOfflineAfterMs ?? RELAY_V2_TARGET_OFFLINE_AFTER_MS)).toISOString();

  const affectedSessions = new Set<string>();
  const affectedTargets = new Set<string>();

  const txResult = store.runInImmediateTx(() => {
    const reconciledLeaseSessions: string[] = [];
    const outcomeUnknownCommands: string[] = [];
    const requeuedStopCommands: string[] = [];
    const expiredCommands: string[] = [];
    const offlinedTargets: string[] = [];

    // 0. Stale targets past offline threshold (run before handoff rollback so liveness is current).
    const staleTargets = store
      .prepareStatement("SELECT target_id FROM relay_v2_targets WHERE status = 'online' AND last_seen_at <= ?")
      .all(targetCutoffIso) as Array<{ target_id: string }>;
    for (const t of staleTargets) {
      store
        .prepareStatement("UPDATE relay_v2_targets SET status = 'offline' WHERE target_id = ? AND status = 'online' AND last_seen_at <= ?")
        .run(t.target_id, targetCutoffIso);
      offlinedTargets.push(t.target_id);
    }

    // 1. Handoff phase deadlines (run BEFORE lease sweep; handing_off is exempt from 30s lease TTL).
    const hoRes = sweepExpiredHandoffsInTx(store, nowMs, nowIso, affectedSessions, affectedTargets);

    // 2. Expired active session leases (starting | running | idle ONLY; handing_off and post-quiesce rolled-back idle sessions exempt!).
    const expiredSessions = store
      .prepareStatement(
        "SELECT session_id, owner_principal_id, grant_id, lease_owner_target_id, lease_epoch, lease_expires_at FROM relay_v2_sessions WHERE status IN ('starting', 'running', 'idle') AND NOT (status = 'idle' AND COALESCE(json_extract(workspace_meta_json, '$.quiesced_after_rollback'), 0) = 1) AND lease_expires_at <= ?",
      )
      .all(nowIso) as Array<{
      session_id: string;
      owner_principal_id: string;
      grant_id: string;
      lease_owner_target_id: string;
      lease_epoch: number;
      lease_expires_at: string;
    }>;

    for (const sess of expiredSessions) {
      const upd = store
        .prepareStatement(
          "UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ? AND status IN ('starting', 'running', 'idle') AND lease_expires_at <= ?",
        )
        .run(nowIso, sess.session_id, nowIso);
      if (upd.changes !== 1) continue;
      reconciledLeaseSessions.push(sess.session_id);
      affectedSessions.add(sess.session_id);
      affectedTargets.add(sess.lease_owner_target_id);
      enqueueReconcileIfMissingInTx(
        store,
        sess,
        'lease_expired',
        `reconcile:lease:${sess.session_id}:${sess.lease_epoch}:${sess.lease_expires_at}`,
        nowMs,
        nowIso,
      );
      appendSystemReconcilingEventInTx(store, sess.session_id, sess.lease_epoch, 'lease_expired', nowMs, nowIso);
    }

    // 2b. Timed-out stopping sessions (stop_deadline_at <= nowIso -> reconciling + revoke bound grants).
    sweepStoppingSessionsInTx(store, nowMs, nowIso, reconciledLeaseSessions, affectedSessions, affectedTargets);

    // 3. Expired leased commands (attempt_expires_at <= nowIso).
    const staleLeased = store
      .prepareStatement(
        "SELECT command_id, session_id, target_id, kind, idempotency_key, COALESCE(json_extract(payload_json, '$.mode'), '') AS mode, COALESCE(json_extract(payload_json, '$.reason'), '') AS reason FROM relay_v2_commands WHERE status = 'leased' AND attempt_expires_at IS NOT NULL AND attempt_expires_at <= ?",
      )
      .all(nowIso) as Array<{ command_id: string; session_id: string; target_id: string; kind: string; idempotency_key: string; mode: string; reason: string }>;

    for (const cmd of staleLeased) {
      const isDurableStop = cmd.kind === 'stop' && cmd.mode !== 'interrupt_turn';
      const isUnverifiedForkFenceStop =
        isDurableStop && (cmd.idempotency_key.startsWith('fence_stop:') || cmd.reason === 'forked_while_source_unverified');
      if (isDurableStop || cmd.kind === 'handoff_abort' || cmd.kind === 'reconcile') {
        const sess = store.getSession(cmd.session_id);
        const ineligible =
          !sess ||
          (cmd.kind === 'reconcile' && sess.status !== 'reconciling') ||
          (isDurableStop && (sess.status === 'completed' || sess.status === 'failed' || (sess.status === 'cancelled' && !isUnverifiedForkFenceStop)));
        if (ineligible) {
          store
            .prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'control_command_obsolete', updated_at = ? WHERE command_id = ? AND status = 'leased'")
            .run(nowIso, cmd.command_id);
          continue;
        }
        store
          .prepareStatement(
            "UPDATE relay_v2_commands SET status = 'queued', attempt_token = NULL, attempt_expires_at = NULL, updated_at = ? WHERE command_id = ? AND status = 'leased'",
          )
          .run(nowIso, cmd.command_id);
        if (cmd.kind !== 'reconcile') requeuedStopCommands.push(cmd.command_id);
        affectedTargets.add(cmd.target_id);
        continue;
      }

      if (cmd.kind === 'start' || cmd.kind === 'steer' || cmd.kind === 'resume') {
        if (cmd.kind === 'start') opts.ephemeralInjectedTokens?.delete(cmd.command_id);
        // NEVER blind retry start/steer/resume after an unacked leased attempt expires!
        store
          .prepareStatement(
            "UPDATE relay_v2_commands SET status = 'outcome_unknown', error_code = 'attempt_lease_expired', updated_at = ? WHERE command_id = ? AND status = 'leased'",
          )
          .run(nowIso, cmd.command_id);
        outcomeUnknownCommands.push(cmd.command_id);
        const sess = store.getSession(cmd.session_id);
        if (sess && (sess.status === 'starting' || sess.status === 'running' || sess.status === 'idle')) {
          store
            .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ?")
            .run(nowIso, sess.session_id);
          reconciledLeaseSessions.push(sess.session_id);
          enqueueReconcileIfMissingInTx(
            store,
            sess,
            `command_attempt_expired:${cmd.kind}`,
            `reconcile:cmd:${cmd.command_id}`,
            nowMs,
            nowIso,
          );
          appendSystemReconcilingEventInTx(
            store,
            sess.session_id,
            sess.lease_epoch,
            `command_attempt_expired:${cmd.kind}`,
            nowMs,
            nowIso,
          );
        }
        affectedSessions.add(cmd.session_id);
        affectedTargets.add(cmd.target_id);
        continue;
      }

      store
        .prepareStatement(
          "UPDATE relay_v2_commands SET status = 'expired', error_code = 'attempt_lease_expired', updated_at = ? WHERE command_id = ? AND status = 'leased'",
        )
        .run(nowIso, cmd.command_id);
      if (cmd.kind === 'approve') {
        store
          .prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'invalidated' WHERE delivery_command_id = ? AND delivery_status = 'queued'")
          .run(cmd.command_id);
      }
      expiredCommands.push(cmd.command_id);
      affectedSessions.add(cmd.session_id);
    }

    // 4. Expired queued TTL commands (start | steer | resume | approve | handoff_export).
    const expQueued = store
      .prepareStatement(
        "SELECT command_id, session_id, kind FROM relay_v2_commands WHERE status = 'queued' AND (kind IN ('start', 'steer', 'resume', 'approve', 'handoff_export') OR (kind = 'stop' AND json_extract(payload_json, '$.mode') = 'interrupt_turn')) AND expires_at <= ?",
      )
      .all(nowIso) as Array<{ command_id: string; session_id: string; kind: string }>;
    for (const cmd of expQueued) {
      if (cmd.kind === 'start') opts.ephemeralInjectedTokens?.delete(cmd.command_id);
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'expired', error_code = 'command_ttl_expired', updated_at = ? WHERE command_id = ? AND status = 'queued'")
        .run(nowIso, cmd.command_id);
      if (cmd.kind === 'approve') {
        store
          .prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'invalidated' WHERE delivery_command_id = ? AND delivery_status = 'queued'")
          .run(cmd.command_id);
      }
      expiredCommands.push(cmd.command_id);
      affectedSessions.add(cmd.session_id);
    }

    // 5. Expired pending approvals (emit approval.resolved WAL event & wake subscribers).
    const expApprovals = store
      .prepareStatement(
        "SELECT approval_id, session_id, lease_epoch FROM relay_v2_approvals WHERE status = 'pending' AND expires_at <= ?",
      )
      .all(nowIso) as Array<{ approval_id: string; session_id: string; lease_epoch: number }>;
    const aprRes = store
      .prepareStatement(
        "UPDATE relay_v2_approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?",
      )
      .run(nowIso, nowIso);
    for (const apr of expApprovals) {
      affectedSessions.add(apr.session_id);
      const seqRow = store.prepareStatement('SELECT last_seq FROM relay_v2_sessions WHERE session_id = ?').get(apr.session_id) as { last_seq: number } | null;
      if (!seqRow) continue;
      const nextSeq = seqRow.last_seq + 1;
      const evId = `apr_exp_${apr.approval_id}`;
      const payload = JSON.stringify({ approval_id: apr.approval_id, decision: 'expired', status: 'expired' });
      const payloadSha = sha256Hex(payload);
      store
        .prepareStatement(
          "INSERT OR IGNORE INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json, bytes) VALUES (?, ?, ?, ?, ?, ?, 'approval.resolved', NULL, NULL, 0, ?, ?)",
        )
        .run(apr.session_id, nextSeq, evId, payloadSha, apr.lease_epoch, nowIso, payload, Buffer.byteLength(payload, 'utf8'));
      store
        .prepareStatement('INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(apr.session_id, evId, nextSeq, payloadSha, new Date(nowMs + 86_400_000).toISOString());
      store
        .prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?')
        .run(nextSeq, nowIso, apr.session_id);
      enqueueWebhookDeliveriesForEventInTx(store, {
        sessionId: apr.session_id,
        eventSeq: nextSeq,
        eventId: evId,
        eventKind: 'approval.resolved',
        eventTs: nowIso,
        leaseEpoch: apr.lease_epoch,
        redacted: false,
        payloadJson: payload,
        nowMs,
      });
    }

    // 5b. Rescue stranded reconciling sessions (skip incarnations that already answered native_unconfirmable).
    rescueStrandedReconcilingSessionsInTx(store, nowMs, nowIso, affectedTargets);

    // 7. Nonce, event-dedupe, and ephemeral injected token housekeeping.
    if (opts.ephemeralInjectedTokens && opts.ephemeralInjectedTokens.size > 0) {
      for (const cmdId of Array.from(opts.ephemeralInjectedTokens.keys())) {
        const row = store
          .prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?')
          .get(cmdId) as { status: string } | null;
        if (!row || (row.status !== 'queued' && row.status !== 'leased')) {
          opts.ephemeralInjectedTokens.delete(cmdId);
        }
      }
    }
    const sweptNonces = store.sweepExpiredNonces(nowIso);
    const sweptEventDedupe = store.sweepExpiredEventDedupe(nowIso);
    const purgedMailboxMessages = sweepExpiredMailboxMessagesInTx(store, nowIso);

    return {
      reconciled_lease_sessions: [...new Set(reconciledLeaseSessions)],
      outcome_unknown_commands: outcomeUnknownCommands,
      requeued_stop_commands: requeuedStopCommands,
      expired_commands: expiredCommands,
      expired_approvals: aprRes.changes,
      rolled_back_handoffs: hoRes.rolledBack,
      uncertain_handoffs: hoRes.uncertain,
      offlined_targets: offlinedTargets,
      swept_nonces: sweptNonces,
      swept_event_dedupe: sweptEventDedupe,
      purged_mailbox_messages: purgedMailboxMessages,
    };
  });

  const reapedQuarantine = opts.quarantine ? opts.quarantine.reapExpired(nowMs) : 0;

  if (opts.pubsub) {
    for (const sid of affectedSessions) opts.pubsub.notifySession(sid);
    for (const tid of affectedTargets) opts.pubsub.notifyTarget(tid);
  }

  return {
    ...txResult,
    reaped_quarantine_objects: reapedQuarantine,
  };
}

export interface RelayV2SweeperOptions {
  store: RelayV2Store;
  intervalMs?: number;
  targetOfflineAfterMs?: number;
  quarantine?: RelayV2ArtifactQuarantine;
  ephemeralInjectedTokens?: Map<string, string>;
  pubsub?: RelayV2PubSub;
  now?: () => number;
}

export class RelayV2Sweeper {
  private readonly opts: RelayV2SweeperOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: RelayV2SweeperOptions) {
    this.opts = opts;
  }

  runOnce(nowOverride?: Date): RelayV2SweepSummary {
    const now = nowOverride ?? (this.opts.now ? new Date(this.opts.now()) : new Date());
    return sweepRelayV2Once(this.opts.store, {
      now,
      targetOfflineAfterMs: this.opts.targetOfflineAfterMs,
      quarantine: this.opts.quarantine,
      ephemeralInjectedTokens: this.opts.ephemeralInjectedTokens,
      pubsub: this.opts.pubsub,
    });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const interval = Math.max(50, this.opts.intervalMs ?? RELAY_V2_SWEEPER_DEFAULT_INTERVAL_MS);
    this.timer = setInterval(() => {
      if (this.stopped) return;
      try {
        this.runOnce();
      } catch { // silent-read-ok: store may have closed concurrently during shutdown
      }
    }, interval);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
