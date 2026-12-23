/**
 * Transactional Session Control store operations for GBrain Agent Relay v2:
 *   - Cursor-paginated session listing and derived effective_status
 *   - RFC 8785 JCS canonical approval schema, deterministic risk_tier, and once-only CAS resolution
 *   - Authoritative Status x Command transitions (steer, approve, stop, handoff, artifact)
 *   - Ephemeral bound_session_id observer grant minting for injected harness profiles
 *
 * Every SQLite query uses RelayV2Store.prepareStatement() (or finalized one-off statements)
 * so every prepared statement is finalized synchronously before db.close().
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  relayEpochMismatchError,
  relayIdempotencyConflictError,
  relayQuotaExceededError,
  relaySecretBlockedError,
  relaySessionAwaitingApprovalError,
  relaySessionReconcilingError,
  relaySteerModeError,
  relayTargetCannotEnforceApprovalsError,
} from './errors.ts';
import { authorizeRelayV2Grant, mintRelayV2BearerToken } from './grants.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import {
  emptyRollingSnapshot,
  extractAdvertisedCapabilityId,
  mapSessionRow,
  sha256Hex,
} from './store-rows.ts';
import {
  RELAY_V2_TERMINAL_SESSION_STATUSES,
  type RelayV2ApprovalPolicy,
  type RelayV2ArtifactKind,
  type RelayV2CommandKind,
  type RelayV2CommandStatus,
  type RelayV2GrantRecord,
  type RelayV2HandoffPhase,
  type RelayV2HandoffStrategy,
  type RelayV2SessionRecord,
  type RelayV2SessionStatus,
  type RelayV2TargetRecord,
} from './types.ts';

export type RelayV2EffectiveStatus = RelayV2SessionStatus | 'awaiting_approval';

import {
  canonicalizeJcs,
  createSessionApproval,
  getApprovalById,
  getPendingApprovalRecords,
  mapApprovalRow,
  mapCommandRow,
  markApprovalDelivered,
  type RelayV2CommandRecord,
  resolveSessionApprovalInStore,
  validateAndClassifyApprovalAction,
  type CreateApprovalInput,
  type RelayV2ApprovalRecord,
  type ResolveApprovalInput,
} from './approvals.ts';
export {
  canonicalizeJcs,
  createSessionApproval,
  getApprovalById,
  getPendingApprovalRecords,
  mapApprovalRow,
  mapCommandRow,
  markApprovalDelivered,
  type RelayV2CommandRecord,
  resolveSessionApprovalInStore,
  validateAndClassifyApprovalAction,
  type CreateApprovalInput,
  type RelayV2ApprovalRecord,
  type ResolveApprovalInput,
};

export interface RelayV2HandoffRecord {
  handoff_id: string;
  session_id: string;
  idempotency_key: string;
  request_hash: string;
  from_target_id: string;
  to_target_id: string;
  from_epoch: number;
  to_epoch: number;
  to_harness_id: string;
  to_driver_id: string;
  strategy: RelayV2HandoffStrategy;
  resolved_transport: 'git_ref' | 'patch_bundle' | 'transcript_only' | null;
  phase: RelayV2HandoffPhase;
  source_quiesced_at: string | null;
  bundle_artifact_ref: string | null;
  transcript_artifact_ref: string | null;
  manifest_sha256: string | null;
  remote_ref_name: string | null;
  export_deadline_at: string;
  stage_deadline_at: string | null;
  activate_deadline_at: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface RelayV2ArtifactPartRecord {
  session_id: string;
  artifact_ref: string;
  kind: RelayV2ArtifactKind;
  part: number;
  total_parts: number;
  whole_sha256: string;
  part_sha256: string;
  total_bytes: number;
  verified_at: string;
  content: string;
}


function parseJsonOrNull<T = Record<string, unknown>>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch { // silent-read-ok: malformed JSON column degrades to null on row mapping
    return null;
  }
}


export function mapHandoffRow(row: Record<string, unknown>): RelayV2HandoffRecord {
  return {
    handoff_id: String(row.handoff_id),
    session_id: String(row.session_id),
    idempotency_key: String(row.idempotency_key),
    request_hash: String(row.request_hash),
    from_target_id: String(row.from_target_id),
    to_target_id: String(row.to_target_id),
    from_epoch: Number(row.from_epoch),
    to_epoch: Number(row.to_epoch),
    to_harness_id: String(row.to_harness_id),
    to_driver_id: String(row.to_driver_id),
    strategy: String(row.strategy) as RelayV2HandoffStrategy,
    resolved_transport:
      row.resolved_transport == null
        ? null
        : (String(row.resolved_transport) as RelayV2HandoffRecord['resolved_transport']),
    phase: String(row.phase) as RelayV2HandoffPhase,
    source_quiesced_at: row.source_quiesced_at == null ? null : String(row.source_quiesced_at),
    bundle_artifact_ref: row.bundle_artifact_ref == null ? null : String(row.bundle_artifact_ref),
    transcript_artifact_ref: row.transcript_artifact_ref == null ? null : String(row.transcript_artifact_ref),
    manifest_sha256: row.manifest_sha256 == null ? null : String(row.manifest_sha256),
    remote_ref_name: row.remote_ref_name == null ? null : String(row.remote_ref_name),
    export_deadline_at: String(row.export_deadline_at),
    stage_deadline_at: row.stage_deadline_at == null ? null : String(row.stage_deadline_at),
    activate_deadline_at: row.activate_deadline_at == null ? null : String(row.activate_deadline_at),
    error_code: row.error_code == null ? null : String(row.error_code),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}


export function getActiveHandoffForSession(store: RelayV2Store, sessionId: string): RelayV2HandoffRecord | null {
  const row = store
    .prepareStatement(
      "SELECT * FROM relay_v2_handoffs WHERE session_id = ? AND phase IN ('exporting', 'staging', 'activating') LIMIT 1",
    )
    .get(sessionId) as Record<string, unknown> | null;
  return row ? mapHandoffRow(row) : null;
}

export function getSessionEffectiveStatus(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  nowIso: string = new Date().toISOString(),
): RelayV2EffectiveStatus {
  const pending = store
    .prepareStatement(
      "SELECT COUNT(*) AS cnt FROM relay_v2_approvals WHERE session_id = ? AND ((status = 'pending' AND expires_at > ?) OR delivery_status = 'queued')",
    )
    .get(session.session_id, nowIso) as { cnt: number };
  if (
    pending.cnt > 0 &&
    !RELAY_V2_TERMINAL_SESSION_STATUSES.includes(session.status) &&
    session.status !== 'stopping'
  ) {
    return 'awaiting_approval';
  }
  return session.status;
}

export interface ListSessionsOpts {
  grant?: RelayV2GrantRecord;
  owner_principal_id?: string;
  bound_session_id?: string | null;
  status?: RelayV2EffectiveStatus;
  target_id?: string;
  harness?: string;
  lane?: string;
  cursor?: string;
  limit?: number;
  now?: Date;
}

export interface ListSessionsResult {
  sessions: Array<{
    session: RelayV2SessionRecord;
    effective_status: RelayV2EffectiveStatus;
    pending_approval_count: number;
  }>;
  next_cursor: string | null;
}

function decodeSessionCursor(cursor: string): { created_at: string; session_id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      created_at?: unknown;
      session_id?: unknown;
    };
    if (typeof parsed.created_at === 'string' && typeof parsed.session_id === 'string') {
      return { created_at: parsed.created_at, session_id: parsed.session_id };
    }
    return null;
  } catch { // silent-read-ok: invalid opaque cursor returns null and is rejected by caller
    return null;
  }
}

export function listSessionsFromStore(store: RelayV2Store, opts: ListSessionsOpts = {}): ListSessionsResult {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
  const nowDate = opts.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const isAllowedForGrant = (session: RelayV2SessionRecord): boolean => {
    if (!opts.grant) return true;
    return authorizeRelayV2Grant(
      opts.grant,
      {
        surface: 'read',
        session_id: session.session_id,
        owner_principal_id: session.owner_principal_id,
        target_id: session.lease_owner_target_id,
        harness_id: session.harness_id,
      },
      nowMs,
    ).allowed;
  };
  return store.runInReadTx(() => {
    if (opts.bound_session_id) {
      const bound = store.getSession(opts.bound_session_id);
      if (!bound || !isAllowedForGrant(bound)) return { sessions: [], next_cursor: null };
      const pendingCount = getPendingApprovalRecords(store, bound.session_id, nowIso).length;
      const effectiveStatus = getSessionEffectiveStatus(store, bound, nowIso);
      if (opts.status && effectiveStatus !== opts.status && bound.status !== opts.status) {
        return { sessions: [], next_cursor: null };
      }
      if (opts.target_id && bound.lease_owner_target_id !== opts.target_id) {
        return { sessions: [], next_cursor: null };
      }
      if (opts.harness && bound.harness_id !== opts.harness) {
        return { sessions: [], next_cursor: null };
      }
      if (opts.lane && bound.lane !== opts.lane) {
        return { sessions: [], next_cursor: null };
      }
      return {
        sessions: [{ session: bound, effective_status: effectiveStatus, pending_approval_count: pendingCount }],
        next_cursor: null,
      };
    }

    const baseClauses: string[] = [];
    const baseParams: unknown[] = [];
    if (opts.owner_principal_id) {
      baseClauses.push('owner_principal_id = ?');
      baseParams.push(opts.owner_principal_id);
    }
    if (opts.target_id) {
      baseClauses.push('lease_owner_target_id = ?');
      baseParams.push(opts.target_id);
    }
    if (opts.harness) {
      baseClauses.push('harness_id = ?');
      baseParams.push(opts.harness);
    }
    if (opts.lane) {
      baseClauses.push('lane = ?');
      baseParams.push(opts.lane);
    }
    if (opts.status === 'awaiting_approval') {
      const excluded = [...RELAY_V2_TERMINAL_SESSION_STATUSES, 'stopping'];
      baseClauses.push('status NOT IN (' + excluded.map(() => '?').join(', ') + ')');
      baseParams.push(...excluded);
      baseClauses.push(
        "EXISTS (SELECT 1 FROM relay_v2_approvals a WHERE a.session_id = relay_v2_sessions.session_id AND ((a.status = 'pending' AND a.expires_at > ?) OR a.delivery_status = 'queued'))",
      );
      baseParams.push(nowIso);
    } else if (opts.status) {
      baseClauses.push('status = ?');
      baseParams.push(opts.status);
    }

    let scanCursor: { created_at: string; session_id: string } | null = null;
    if (opts.cursor) {
      const decoded = decodeSessionCursor(opts.cursor);
      if (!decoded) throw new Error('Invalid pagination cursor');
      scanCursor = decoded;
    }

    const mapped: ListSessionsResult['sessions'] = [];
    const chunkSize = Math.max(limit + 1, 64);
    while (mapped.length <= limit) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (scanCursor) {
        clauses.push('(created_at < ? OR (created_at = ? AND session_id < ?))');
        params.push(scanCursor.created_at, scanCursor.created_at, scanCursor.session_id);
      }
      const whereSql = clauses.length > 0 ? 'WHERE ' + clauses.join(' AND ') : '';
      const stmt = store.db.prepare(
        'SELECT * FROM relay_v2_sessions ' + whereSql + ' ORDER BY created_at DESC, session_id DESC LIMIT ?',
      );
      let rows: Record<string, unknown>[];
      try {
        rows = stmt.all(...(params as never[]), chunkSize) as Record<string, unknown>[];
      } finally {
        stmt.finalize();
      }
      if (rows.length === 0) break;
      for (const row of rows) {
        const session = mapSessionRow(row);
        scanCursor = { created_at: session.created_at, session_id: session.session_id };
        if (!isAllowedForGrant(session)) continue;
        const pendingCount = getPendingApprovalRecords(store, session.session_id, nowIso).length;
        const effectiveStatus = getSessionEffectiveStatus(store, session, nowIso);
        if (opts.status === 'awaiting_approval' && effectiveStatus !== 'awaiting_approval') continue;
        mapped.push({ session, effective_status: effectiveStatus, pending_approval_count: pendingCount });
        if (mapped.length > limit) break;
      }
      if (rows.length < chunkSize) break;
    }

    const hasMore = mapped.length > limit;
    const page = hasMore ? mapped.slice(0, limit) : mapped;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ created_at: last.session.created_at, session_id: last.session.session_id }),
            'utf8',
          ).toString('base64url')
        : null;
    return { sessions: page, next_cursor: nextCursor };
  });
}


function meetsTaintFloor(session: RelayV2SessionRecord, target: RelayV2TargetRecord | null): boolean {
  const policyOk =
    session.approval_policy === 'ask_high_risk' ||
    session.approval_policy === 'ask_all' ||
    session.approval_policy === 'read_only';
  return (
    policyOk &&
    session.require_enforced_approvals &&
    target !== null &&
    target.isolation_level === 'os_isolated' &&
    target.can_enforce_approvals &&
    target.trust_tier !== 'owner_only'
  );
}

function getDriverCapability(target: RelayV2TargetRecord | null, driverId: string): Record<string, unknown> | null {
  if (!target) return null;
  for (const entry of target.drivers) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const id = extractAdvertisedCapabilityId(entry, ['driver_id', 'id']);
      if (id === driverId) return entry as Record<string, unknown>;
    }
  }
  return null;
}

export interface SteerSessionInput {
  session_id: string;
  grant: RelayV2GrantRecord;
  text: string;
  mode?: 'auto' | 'steer_now' | 'queue' | 'interrupt_and_steer';
  expected_epoch?: number;
  force_resume_from_reconcile?: boolean;
  ttl_seconds?: number;
  idempotency_key: string;
  now?: Date;
}

export function steerSessionInStore(
  store: RelayV2Store,
  input: SteerSessionInput,
): {
  command: RelayV2CommandRecord;
  session: RelayV2SessionRecord;
  idempotent_replay: boolean;
  held_until_idle: boolean;
} {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const mode = input.mode ?? 'auto';
  const ttlSec = Math.max(10, Math.min(input.ttl_seconds ?? 3600, 86_400));
  const sanitizeOpts = store.getSanitizeOptsForSession(input.session_id);
  const textSan = relayV2Sanitize(input.text, sanitizeOpts);
  if (!textSan.ok) throw relaySecretBlockedError('steer text blocked: ' + textSan.reason);
  const cleanText = String(textSan.value);

  const requestHash = sha256Hex(
    canonicalizeJcs({
      kind: 'steer',
      session_id: input.session_id,
      text: cleanText,
      mode,
      expected_epoch: input.expected_epoch ?? null,
      force_resume_from_reconcile: input.force_resume_from_reconcile === true,
    }),
  );

  return store.runInImmediateTx(() => {
    const sess = store.getSession(input.session_id);
    if (!sess) throw new Error('session_not_found');

    const existingCmdRow = store
      .prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
      .get(input.session_id, input.idempotency_key) as Record<string, unknown> | null;
    if (existingCmdRow) {
      let existingCmd = mapCommandRow(existingCmdRow);
      if (existingCmd.request_hash !== requestHash) throw relayIdempotencyConflictError(input.idempotency_key);
      if ((existingCmd.status === 'queued' || existingCmd.status === 'leased') && Date.parse(existingCmd.expires_at) <= now.getTime()) {
        store
          .prepareStatement("UPDATE relay_v2_commands SET status = 'expired', updated_at = ? WHERE command_id = ? AND status IN ('queued', 'leased')")
          .run(nowIso, existingCmd.command_id);
        const refreshed = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get(existingCmd.command_id) as Record<string, unknown> | null;
        if (refreshed) existingCmd = mapCommandRow(refreshed);
      }
      return {
        command: existingCmd,
        session: sess,
        idempotent_replay: true,
        held_until_idle: Boolean(existingCmd.payload.held_until_idle) && sess.status !== 'idle',
      };
    }

    if (input.expected_epoch !== undefined && sess.lease_epoch !== input.expected_epoch) {
      throw relayEpochMismatchError(sess.session_id, input.expected_epoch, sess.lease_epoch);
    }

    const effectiveTaint = Array.from(new Set([...sess.taint_flags, ...input.grant.taint_flags]));
    const target = store.getTarget(sess.lease_owner_target_id);
    if (effectiveTaint.length > 0 && !meetsTaintFloor(sess, target)) {
      throw new Error('taint_policy_violation');
    }

    if (sess.status === 'handing_off') {
      reconcileExpiredHandoffInTx(store, sess, nowIso);
    }
    if (RELAY_V2_TERMINAL_SESSION_STATUSES.includes(sess.status)) throw new Error('session_terminal');
    if (sess.status === 'stopping') throw new Error('session_stopping');
    if (sess.status === 'handing_off') throw new Error('handoff_in_progress');
    if (sess.status === 'reconciling') {
      if (!input.force_resume_from_reconcile) throw relaySessionReconcilingError(sess.session_id);
      const openUncertain = store
        .prepareStatement("SELECT handoff_id FROM relay_v2_handoffs WHERE session_id = ? AND phase = 'failed_uncertain' LIMIT 1")
        .get(sess.session_id) as { handoff_id: string } | null;
      if (openUncertain) throw relaySessionReconcilingError(sess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'resolved_by_force_resume', updated_at = ? WHERE session_id = ? AND status = 'outcome_unknown'")
        .run(nowIso, sess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'resolved_by_force_resume', updated_at = ? WHERE session_id = ? AND kind = 'reconcile' AND status IN ('queued', 'leased')")
        .run(nowIso, sess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'idle', updated_at = ? WHERE session_id = ?")
        .run(nowIso, sess.session_id);
      sess.status = 'idle';
    }

    const pendingApprovals = getPendingApprovalRecords(store, sess.session_id, nowIso);
    if (pendingApprovals.length > 0) {
      const first = pendingApprovals[0]!;
      throw relaySessionAwaitingApprovalError(sess.session_id, first.approval_id, first.display_title);
    }

    const driverCaps = getDriverCapability(target, sess.driver_id);
    const supportsMidTurn = Boolean(driverCaps?.supports_proven_mid_turn_steer);
    const supportsQueued = Boolean(driverCaps?.supports_queued_prompt);

    if (sess.status === 'starting' && (mode === 'steer_now' || mode === 'interrupt_and_steer')) {
      throw relaySteerModeError('relay_steer_now_unsupported', sess.session_id);
    }
    if (sess.status === 'idle' && mode === 'steer_now') {
      throw relaySteerModeError('relay_turn_already_ended', sess.session_id);
    }
    if (sess.status === 'running' && mode === 'steer_now' && !supportsMidTurn) {
      throw relaySteerModeError('relay_steer_now_unsupported', sess.session_id);
    }

    const needsResume = sess.status === 'idle' && sess.workspace_meta.quiesced_after_rollback === true;
    const cmdKind: RelayV2CommandKind = needsResume ? 'resume' : 'steer';
    const heldUntilIdle =
      (sess.status === 'running' || sess.status === 'starting') &&
      ((mode === 'queue' && !supportsQueued) || (mode === 'auto' && !supportsMidTurn && !supportsQueued));
    const latestTurnRow =
      mode === 'steer_now'
        ? (store
            .prepareStatement(
              "SELECT turn_id FROM relay_v2_session_events WHERE session_id = ? AND kind = 'session.state' AND turn_id IS NOT NULL ORDER BY seq DESC LIMIT 1",
            )
            .get(sess.session_id) as { turn_id?: string | null } | null)
        : null;
    const expectedTurnId =
      typeof latestTurnRow?.turn_id === 'string' && latestTurnRow.turn_id.trim().length > 0
        ? latestTurnRow.turn_id.trim()
        : undefined;

    if (effectiveTaint.length !== sess.taint_flags.length) {
      store
        .prepareStatement('UPDATE relay_v2_sessions SET taint_flags_json = ?, updated_at = ? WHERE session_id = ?')
        .run(JSON.stringify(effectiveTaint), nowIso, sess.session_id);
    }

    const commandId = 'cmd_' + randomUUID().replace(/-/g, '');
    const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
    store
      .prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(
        commandId, sess.session_id, input.grant.principal_id, input.grant.grant_id,
        sess.lease_owner_target_id, cmdKind, input.idempotency_key, requestHash,
        input.expected_epoch ?? sess.lease_epoch,
        JSON.stringify({ text: cleanText, mode, held_until_idle: heldUntilIdle, ...(expectedTurnId ? { expected_turn_id: expectedTurnId } : {}) }),
        nowIso, nowIso, expiresAt,
      );
    const cmdRow = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get(commandId) as Record<string, unknown>;
    return {
      command: mapCommandRow(cmdRow),
      session: store.getSession(sess.session_id)!,
      idempotent_replay: false,
      held_until_idle: heldUntilIdle,
    };
  });
}

export interface StopSessionInput {
  session_id: string;
  grant: RelayV2GrantRecord;
  mode?: 'interrupt_turn' | 'stop_session';
  tree?: boolean;
  reason?: string;
  expected_epoch?: number;
  idempotency_key: string;
  now?: Date;
}

export function stopSessionInStore(
  store: RelayV2Store,
  input: StopSessionInput,
): {
  session: RelayV2SessionRecord;
  command: RelayV2CommandRecord | null;
  stopped_session_ids: string[];
  stopped_commands: Array<{ session_id: string; command_id: string }>;
  revoked_grant_ids: string[];
  no_op_reason?: string;
  idempotent_replay: boolean;
} {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const mode = input.mode ?? 'stop_session';
  const cascadeTree = input.tree === true;
  const sanitizeOpts = store.getSanitizeOptsForSession(input.session_id);
  let cleanReason: string | null = null;
  if (input.reason !== undefined) {
    const san = relayV2Sanitize(input.reason, sanitizeOpts);
    if (!san.ok) throw relaySecretBlockedError('stop reason blocked: ' + san.reason);
    cleanReason = String(san.value);
  }

  const requestHash = sha256Hex(
    canonicalizeJcs({
      kind: 'stop',
      session_id: input.session_id,
      mode,
      tree: cascadeTree,
      reason: cleanReason,
      expected_epoch: input.expected_epoch ?? null,
    }),
  );

  return store.runInImmediateTx(() => {
    const root = store.getSession(input.session_id);
    if (!root) throw new Error('session_not_found');

    const existingCmdRow = store
      .prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
      .get(input.session_id, input.idempotency_key) as Record<string, unknown> | null;
    if (existingCmdRow) {
      const existingCmd = mapCommandRow(existingCmdRow);
      if (existingCmd.request_hash !== requestHash) throw relayIdempotencyConflictError(input.idempotency_key);
      const replayNoOp = typeof existingCmd.payload.no_op_reason === 'string' ? existingCmd.payload.no_op_reason : undefined;
      if (replayNoOp) {
        return {
          session: root,
          command: existingCmd,
          stopped_session_ids: [],
          stopped_commands: [],
          revoked_grant_ids: [],
          no_op_reason: replayNoOp,
          idempotent_replay: true,
        };
      }
      return {
        session: root,
        command: existingCmd,
        stopped_session_ids: [root.session_id],
        stopped_commands: [{ session_id: root.session_id, command_id: existingCmd.command_id }],
        revoked_grant_ids: [],
        idempotent_replay: true,
      };
    }

    if (input.expected_epoch !== undefined && root.lease_epoch !== input.expected_epoch) {
      throw relayEpochMismatchError(root.session_id, input.expected_epoch, root.lease_epoch);
    }

    if (mode === 'interrupt_turn') {
      if (root.status === 'starting') throw new Error('no_active_turn');
      if (root.status === 'idle') {
        // Persist the no-op idempotency key so retrying the same interrupt after a later turn starts cannot interrupt the new turn.
        const noOpCmdId = 'cmd_' + randomUUID().replace(/-/g, '');
        store
          .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'applied', ?, ?, ?)")
          .run(noOpCmdId, root.session_id, input.grant.principal_id, input.grant.grant_id, root.lease_owner_target_id, input.idempotency_key, requestHash, root.lease_epoch, JSON.stringify({ mode: 'interrupt_turn', reason: cleanReason, no_op_reason: 'already_idle' }), nowIso, nowIso, new Date(now.getTime() + 60_000).toISOString());
        return { session: root, command: null, stopped_session_ids: [], stopped_commands: [], revoked_grant_ids: [], no_op_reason: 'already_idle', idempotent_replay: false };
      }
      if (root.status !== 'running') throw new Error('cannot_interrupt_in_status:' + root.status);
      store
        .prepareStatement("UPDATE relay_v2_approvals SET status = 'cancelled', delivery_status = 'invalidated', resolved_at = ? WHERE session_id = ? AND (status = 'pending' OR delivery_status = 'queued')")
        .run(nowIso, root.session_id);
      const commandId = 'cmd_' + randomUUID().replace(/-/g, '');
      store
        .prepareStatement("INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)")
        .run(commandId, root.session_id, input.grant.principal_id, input.grant.grant_id, root.lease_owner_target_id, input.idempotency_key, requestHash, root.lease_epoch, JSON.stringify({ mode: 'interrupt_turn', reason: cleanReason }), nowIso, nowIso, new Date(now.getTime() + 60_000).toISOString());
      const cmdRow = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get(commandId) as Record<string, unknown>;
      return {
        session: store.getSession(root.session_id)!,
        command: mapCommandRow(cmdRow),
        stopped_session_ids: [root.session_id],
        stopped_commands: [{ session_id: root.session_id, command_id: commandId }],
        revoked_grant_ids: [],
        idempotent_replay: false,
      };
    }

    // Include sessions in 'stopping' as well so an admin/caller can dispatch a durable stop for sessions marked stopping by grant revocation.
    const targetsToStop: RelayV2SessionRecord[] = [];
    if (!RELAY_V2_TERMINAL_SESSION_STATUSES.includes(root.status)) {
      targetsToStop.push(root);
    }
    if (cascadeTree) {
      const seen = new Set<string>([root.session_id]);
      const queue = [root.session_id];
      while (queue.length > 0) {
        const parentId = queue.shift()!;
        const childRows = store.prepareStatement('SELECT * FROM relay_v2_sessions WHERE parent_session_id = ?').all(parentId) as Record<string, unknown>[];
        for (const r of childRows) {
          const child = mapSessionRow(r);
          if (seen.has(child.session_id)) continue;
          seen.add(child.session_id);
          // Traverse grandchildren before filtering on intermediate child ownership/authz.
          queue.push(child.session_id);
          if (input.grant.role !== 'admin' && child.owner_principal_id !== input.grant.principal_id) continue;
          const childAuth = authorizeRelayV2Grant(
            input.grant,
            {
              surface: 'control',
              owner_principal_id: child.owner_principal_id,
              target_id: child.lease_owner_target_id,
              harness_id: child.harness_id,
            },
            nowMs,
          );
          if (!childAuth.allowed) continue;
          if (!RELAY_V2_TERMINAL_SESSION_STATUSES.includes(child.status)) {
            targetsToStop.push(child);
          }
        }
      }
    }

    if (targetsToStop.length === 0) {
      return { session: root, command: null, stopped_session_ids: [], stopped_commands: [], revoked_grant_ids: [], no_op_reason: 'already_terminal', idempotent_replay: false };
    }

    const deadlineIso = new Date(now.getTime() + 30_000).toISOString();
    const expiresAt = new Date(now.getTime() + 300_000).toISOString();
    const stoppedIds: string[] = [];
    const stoppedCommands: Array<{ session_id: string; command_id: string }> = [];
    const revokedGrantIds: string[] = [];
    let rootCommand: RelayV2CommandRecord | null = null;

    for (const targetSess of targetsToStop) {
      if (targetSess.status === 'handing_off') {
        const activeHandoff = getActiveHandoffForSession(store, targetSess.session_id);
        if (activeHandoff) {
          store
            .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = 'stopped_by_caller', updated_at = ? WHERE handoff_id = ?")
            .run(nowIso, activeHandoff.handoff_id);
          const abortIdem = 'handoff_abort:' + activeHandoff.handoff_id + ':' + input.idempotency_key;
          store
            .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)")
            .run('cmd_' + randomUUID().replace(/-/g, ''), targetSess.session_id, input.grant.principal_id, input.grant.grant_id, activeHandoff.to_target_id, abortIdem, sha256Hex(abortIdem), activeHandoff.to_epoch, JSON.stringify({ handoff_id: activeHandoff.handoff_id, remote_ref_name: activeHandoff.remote_ref_name, to_epoch: activeHandoff.to_epoch, reason: cleanReason ?? 'session_stopped' }), nowIso, nowIso, expiresAt);
        }
      } else if (targetSess.status === 'reconciling') {
        const uncRow = store
          .prepareStatement("SELECT * FROM relay_v2_handoffs WHERE session_id = ? AND phase = 'failed_uncertain' ORDER BY created_at DESC LIMIT 1")
          .get(targetSess.session_id) as Record<string, unknown> | null;
        if (uncRow) {
          const uncHo = mapHandoffRow(uncRow);
          const abortIdem = 'handoff_abort:stop_unc:' + uncHo.handoff_id + ':' + input.idempotency_key;
          store
            .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)")
            .run('cmd_' + randomUUID().replace(/-/g, ''), targetSess.session_id, input.grant.principal_id, input.grant.grant_id, uncHo.to_target_id, abortIdem, sha256Hex(abortIdem), uncHo.to_epoch, JSON.stringify({ handoff_id: uncHo.handoff_id, remote_ref_name: uncHo.remote_ref_name, to_epoch: uncHo.to_epoch, reason: cleanReason ?? 'session_stopped' }), nowIso, nowIso, expiresAt);
        }
      }
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'stopping', stop_requested_at = COALESCE(stop_requested_at, ?), stop_deadline_at = COALESCE(stop_deadline_at, ?), stop_reason = COALESCE(?, stop_reason), updated_at = ? WHERE session_id = ?")
        .run(nowIso, deadlineIso, cleanReason, nowIso, targetSess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_approvals SET status = 'cancelled', delivery_status = 'invalidated', resolved_at = ? WHERE session_id = ? AND (status = 'pending' OR delivery_status = 'queued')")
        .run(nowIso, targetSess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status = 'queued' AND kind NOT IN ('stop', 'handoff_abort')")
        .run(nowIso, targetSess.session_id);
      for (const bg of store.listGrantsByBoundSession(targetSess.session_id)) {
        if (bg.revoked_at === null) {
          store.prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').run(nowIso, bg.grant_id);
          revokedGrantIds.push(bg.grant_id);
        }
      }
      const cmdId = 'cmd_' + randomUUID().replace(/-/g, '');
      const cmdIdem = targetSess.session_id === root.session_id ? input.idempotency_key : 'tree:' + input.idempotency_key + ':' + targetSess.session_id;
      const cmdHash = targetSess.session_id === root.session_id ? requestHash : sha256Hex(cmdIdem);
      store
        .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)")
        .run(cmdId, targetSess.session_id, input.grant.principal_id, input.grant.grant_id, targetSess.lease_owner_target_id, cmdIdem, cmdHash, targetSess.lease_epoch, JSON.stringify({ mode: 'stop_session', tree: cascadeTree, reason: cleanReason }), nowIso, nowIso, expiresAt);
      const insertedRow = store
        .prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
        .get(targetSess.session_id, cmdIdem) as Record<string, unknown>;
      const actualCmd = mapCommandRow(insertedRow);
      if (targetSess.session_id === root.session_id || rootCommand === null) {
        rootCommand = actualCmd;
      }
      stoppedIds.push(targetSess.session_id);
      stoppedCommands.push({ session_id: targetSess.session_id, command_id: actualCmd.command_id });
    }
    return {
      session: store.getSession(root.session_id)!,
      command: rootCommand,
      stopped_session_ids: stoppedIds,
      stopped_commands: stoppedCommands,
      revoked_grant_ids: revokedGrantIds,
      idempotent_replay: false,
    };
  });
}

export function confirmSessionCancelled(
  store: RelayV2Store,
  sessionId: string,
  opts: { reason?: string; commandId?: string; now?: Date } = {},
): RelayV2SessionRecord | null {
  const nowIso = (opts.now ?? new Date()).toISOString();
  return store.runInImmediateTx(() => {
    const sess = store.getSession(sessionId);
    if (!sess) return null;
    if (sess.status === 'stopping' || (sess.status === 'reconciling' && sess.stop_requested_at !== null)) {
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'cancelled', stop_reason = COALESCE(?, stop_reason), updated_at = ? WHERE session_id = ?")
        .run(opts.reason ?? null, nowIso, sessionId);
      store
        .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
        .run(nowIso, sessionId);
    }
    if (opts.commandId) {
      store.prepareStatement("UPDATE relay_v2_commands SET status = 'applied', updated_at = ? WHERE command_id = ?").run(nowIso, opts.commandId);
    }
    return store.getSession(sessionId);
  });
}

export interface StartHandoffInput {
  session_id: string;
  grant: RelayV2GrantRecord;
  destination_target_id: string;
  destination_harness?: string;
  destination_driver?: string;
  strategy?: RelayV2HandoffStrategy;
  include_uncommitted?: boolean;
  force_interrupt?: boolean;
  allow_unverified_fork?: boolean;
  allow_sensitive_config_files?: boolean;
  expected_epoch: number;
  idempotency_key: string;
  fork_prompt?: string;
  transcript_summary?: string;
  now?: Date;
}

export function startSessionHandoffInStore(
  store: RelayV2Store,
  input: StartHandoffInput,
): {
  kind: 'planned' | 'unverified_fork';
  handoff?: RelayV2HandoffRecord;
  forked_session?: RelayV2SessionRecord;
  fork_start_command?: RelayV2CommandRecord;
  session: RelayV2SessionRecord;
  idempotent_replay: boolean;
} {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const strategy: RelayV2HandoffStrategy = input.strategy ?? 'auto';
  const requestHash = sha256Hex(
    canonicalizeJcs({
      kind: 'handoff',
      session_id: input.session_id,
      destination_target_id: input.destination_target_id,
      destination_harness: input.destination_harness ?? null,
      destination_driver: input.destination_driver ?? null,
      strategy,
      include_uncommitted: input.include_uncommitted !== false,
      force_interrupt: input.force_interrupt === true,
      allow_unverified_fork: input.allow_unverified_fork === true,
      ...(input.allow_sensitive_config_files === true ? { allow_sensitive_config_files: true } : {}),
      expected_epoch: input.expected_epoch,
    }),
  );

  return store.runInImmediateTx(() => {
    const sess = store.getSession(input.session_id);
    if (!sess) throw new Error('session_not_found');

    const existingHoRow = store
      .prepareStatement('SELECT * FROM relay_v2_handoffs WHERE session_id = ? AND idempotency_key = ?')
      .get(input.session_id, input.idempotency_key) as Record<string, unknown> | null;
    if (existingHoRow) {
      const ho = mapHandoffRow(existingHoRow);
      if (input.grant.role !== 'admin') {
        const targetOk = input.grant.allowed_targets.includes('*') || input.grant.allowed_targets.includes(ho.to_target_id);
        if (!targetOk) throw new Error('destination_target_forbidden');
        const harnessOk = input.grant.allowed_harnesses.includes('*') || input.grant.allowed_harnesses.includes(ho.to_harness_id);
        if (!harnessOk) throw new Error('destination_harness_forbidden');
      }
      if (ho.request_hash !== requestHash) throw relayIdempotencyConflictError(input.idempotency_key);
      return { kind: 'planned', handoff: ho, session: sess, idempotent_replay: true };
    }
    const forkIdemKey = 'fork:' + sess.session_id + ':' + input.idempotency_key;
    const existingForkRow = store
      .prepareStatement('SELECT * FROM relay_v2_sessions WHERE owner_principal_id = ? AND idempotency_key = ?')
      .get(sess.owner_principal_id, forkIdemKey) as Record<string, unknown> | null;
    if (existingForkRow) {
      const forked = mapSessionRow(existingForkRow);
      if (input.grant.role !== 'admin') {
        const targetOk = input.grant.allowed_targets.includes('*') || input.grant.allowed_targets.includes(forked.lease_owner_target_id);
        if (!targetOk) throw new Error('destination_target_forbidden');
        const harnessOk = input.grant.allowed_harnesses.includes('*') || input.grant.allowed_harnesses.includes(forked.harness_id);
        if (!harnessOk) throw new Error('destination_harness_forbidden');
      }
      if (forked.request_hash !== requestHash) throw relayIdempotencyConflictError(input.idempotency_key);
      const forkCmdRow = store
        .prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
        .get(forked.session_id, 'start:' + forkIdemKey) as Record<string, unknown> | null;
      return {
        kind: 'unverified_fork',
        forked_session: forked,
        fork_start_command: forkCmdRow ? mapCommandRow(forkCmdRow) : undefined,
        session: sess,
        idempotent_replay: true,
      };
    }

    if (sess.lease_epoch !== input.expected_epoch) {
      throw relayEpochMismatchError(sess.session_id, input.expected_epoch, sess.lease_epoch);
    }

    const dstHarness = input.destination_harness ?? sess.harness_id;
    const dstDriver = input.destination_driver ?? sess.driver_id;
    if (input.grant.role !== 'admin') {
      const targetOk = input.grant.allowed_targets.includes('*') || input.grant.allowed_targets.includes(input.destination_target_id);
      if (!targetOk) throw new Error('destination_target_forbidden');
      const harnessOk = input.grant.allowed_harnesses.includes('*') || input.grant.allowed_harnesses.includes(dstHarness);
      if (!harnessOk) throw new Error('destination_harness_forbidden');
    }

    const dst = store.getTarget(input.destination_target_id);
    if (!dst || dst.status !== 'online') throw new Error('destination_target_offline:' + input.destination_target_id);
    const dstWorkerGrant = store.getGrantById(dst.grant_id);
    if (!dstWorkerGrant || dstWorkerGrant.revoked_at !== null || !(Date.parse(dstWorkerGrant.expires_at) > nowMs)) {
      throw new Error('destination_worker_grant_invalid');
    }
    if (dstWorkerGrant.worker_allowed_drivers !== null && !dstWorkerGrant.worker_allowed_drivers.includes(dstDriver)) {
      throw new Error('destination_driver_forbidden');
    }

    const advertisedDrivers = new Set(
      dst.drivers.map((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id'])).filter((x): x is string => x !== null),
    );
    const advertisedHarnesses = new Set(
      dst.harnesses.map((h) => extractAdvertisedCapabilityId(h, ['harness_id', 'id', 'name'])).filter((x): x is string => x !== null),
    );
    if (!advertisedDrivers.has(dstDriver) || !advertisedHarnesses.has(dstHarness)) {
      throw new Error('destination_driver_or_harness_unsupported');
    }

    const effectiveTaint = Array.from(new Set([...sess.taint_flags, ...input.grant.taint_flags]));
    if (input.allow_sensitive_config_files === true && effectiveTaint.length > 0) {
      throw new Error('taint_policy_violation');
    }
    if ((sess.require_enforced_approvals || effectiveTaint.length > 0) && (!dst.can_enforce_approvals || dst.isolation_level !== 'os_isolated' || dst.trust_tier === 'owner_only')) {
      const osTargets = store
        .listTargets({ status: 'online' })
        .filter((t) => {
          const tOk = input.grant.role === 'admin' || input.grant.allowed_targets.includes('*') || input.grant.allowed_targets.includes(t.target_id);
          return tOk && t.can_enforce_approvals && t.isolation_level === 'os_isolated' && t.trust_tier !== 'owner_only';
        })
        .map((t) => t.target_id);
      throw relayTargetCannotEnforceApprovalsError(osTargets);
    }

    if (sess.status === 'reconciling') {
      if (strategy !== 'transcript_only' || !input.allow_unverified_fork) {
        throw new Error('reconciling_requires_unverified_fork_transcript_only');
      }
      if (nowMs <= Date.parse(sess.lease_expires_at)) throw relaySessionReconcilingError(sess.session_id);

      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'cancelled', stop_reason = 'forked_while_source_unverified', updated_at = ? WHERE session_id = ?")
        .run(nowIso, sess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_approvals SET status = 'cancelled', delivery_status = 'invalidated', resolved_at = ? WHERE session_id = ? AND (status = 'pending' OR delivery_status = 'queued')")
        .run(nowIso, sess.session_id);
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status = 'queued' AND kind NOT IN ('stop', 'handoff_abort')")
        .run(nowIso, sess.session_id);
      store
        .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
        .run(nowIso, sess.session_id);
      const terminalList = RELAY_V2_TERMINAL_SESSION_STATUSES.map(() => '?').join(', ');
      const activeCountRow = store
        .prepareStatement('SELECT COUNT(*) AS cnt FROM relay_v2_sessions WHERE grant_id = ? AND status NOT IN (' + terminalList + ')')
        .get(input.grant.grant_id, ...RELAY_V2_TERMINAL_SESSION_STATUSES) as { cnt: number };
      if (activeCountRow.cnt >= input.grant.max_concurrent_sessions) {
        throw relayQuotaExceededError('max_concurrent_sessions', input.grant.max_concurrent_sessions);
      }
      const distinctLanesRow = store
        .prepareStatement('SELECT COUNT(DISTINCT lane) AS cnt FROM relay_v2_sessions WHERE grant_id = ? AND status NOT IN (' + terminalList + ') AND lane != ?')
        .get(input.grant.grant_id, ...RELAY_V2_TERMINAL_SESSION_STATUSES, sess.lane) as { cnt: number };
      if (distinctLanesRow.cnt + 1 > input.grant.max_lanes) {
        throw relayQuotaExceededError('max_lanes', input.grant.max_lanes);
      }

      const fenceIdem = 'fence_stop:' + sess.session_id + ':' + input.idempotency_key;
      store
        .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)")
        .run('cmd_' + randomUUID().replace(/-/g, ''), sess.session_id, input.grant.principal_id, input.grant.grant_id, sess.lease_owner_target_id, fenceIdem, sha256Hex(fenceIdem), sess.lease_epoch, JSON.stringify({ mode: 'stop_session', reason: 'forked_while_source_unverified' }), nowIso, nowIso, new Date(nowMs + 86_400_000).toISOString());
      const forkApprovalPolicy: RelayV2ApprovalPolicy =
        effectiveTaint.length > 0 && sess.approval_policy === 'harness_default' ? 'ask_high_risk' : sess.approval_policy;
      const uncRow = store
        .prepareStatement("SELECT * FROM relay_v2_handoffs WHERE session_id = ? AND phase = 'failed_uncertain' ORDER BY created_at DESC LIMIT 1")
        .get(sess.session_id) as Record<string, unknown> | null;
      if (uncRow) {
        const uncHo = mapHandoffRow(uncRow);
        const abortIdem = 'handoff_abort:fork_unc:' + uncHo.handoff_id + ':' + input.idempotency_key;
        store
          .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)")
          .run('cmd_' + randomUUID().replace(/-/g, ''), sess.session_id, input.grant.principal_id, input.grant.grant_id, uncHo.to_target_id, abortIdem, sha256Hex(abortIdem), uncHo.to_epoch, JSON.stringify({ handoff_id: uncHo.handoff_id, remote_ref_name: uncHo.remote_ref_name, to_epoch: uncHo.to_epoch, reason: 'forked_while_source_unverified' }), nowIso, nowIso, new Date(nowMs + 86_400_000).toISOString());
      }
      const forkMeta = { ...sess.workspace_meta };
      delete forkMeta.quiesced_after_rollback;
      const forkRequireEnforced = sess.require_enforced_approvals || effectiveTaint.length > 0;
      const newSessionId = 'sess_' + randomUUID().replace(/-/g, '');
      store
        .prepareStatement("INSERT INTO relay_v2_sessions (session_id, owner_principal_id, grant_id, parent_session_id, forked_from_session_id, source_quiescence, title, harness_id, driver_id, lease_owner_target_id, lease_epoch, lease_expires_at, lane, status, approval_policy, require_enforced_approvals, auto_deny_tainted_high_risk, workspace_handle, workspace_meta_json, latest_plan_json, rolling_snapshot_json, last_seq, min_retained_seq, taint_flags_json, idempotency_key, request_hash, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'unverified_timeout', ?, ?, ?, ?, 1, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?)")
        .run(newSessionId, sess.owner_principal_id, input.grant.grant_id, sess.parent_session_id, sess.session_id, sess.title, dstHarness, dstDriver, dst.target_id, new Date(nowMs + 30_000).toISOString(), sess.lane, forkApprovalPolicy, forkRequireEnforced ? 1 : 0, sess.auto_deny_tainted_high_risk ? 1 : 0, sess.workspace_handle, JSON.stringify(forkMeta), sess.latest_plan !== null ? JSON.stringify(sess.latest_plan) : null, JSON.stringify(emptyRollingSnapshot()), JSON.stringify(effectiveTaint), forkIdemKey, requestHash, nowIso, nowIso, new Date(nowMs + 7 * 86_400_000).toISOString());
      const forkedSession = store.getSession(newSessionId)!;
      const forkPrompt =
        typeof input.fork_prompt === 'string' && input.fork_prompt.trim().length > 0
          ? input.fork_prompt
          : 'Continue forked session from ' + sess.session_id;
      const forkStartCmd = enqueueStartCommandInStore(store, {
        session: forkedSession,
        grant: input.grant,
        prompt: forkPrompt,
        idempotency_key: forkIdemKey,
        now,
      });
      return {
        kind: 'unverified_fork',
        forked_session: forkedSession,
        fork_start_command: forkStartCmd,
        session: store.getSession(sess.session_id)!,
        idempotent_replay: false,
      };
    }

    if (sess.status === 'handing_off') {
      reconcileExpiredHandoffInTx(store, sess, nowIso);
    }
    if (sess.status === 'starting') throw new Error('session_starting');
    if (sess.status === 'stopping') throw new Error('session_stopping');
    if (sess.status === 'handing_off') throw new Error('handoff_in_progress');
    if (RELAY_V2_TERMINAL_SESSION_STATUSES.includes(sess.status)) throw new Error('session_terminal');
    if (sess.status === 'running' && !input.force_interrupt) throw new Error('session_running_requires_force_interrupt');
    if (sess.status === 'running' && input.force_interrupt) {
      store
        .prepareStatement("UPDATE relay_v2_approvals SET status = 'cancelled', delivery_status = 'invalidated', resolved_at = ? WHERE session_id = ? AND (status = 'pending' OR delivery_status = 'queued')")
        .run(nowIso, sess.session_id);
    }

    const handoffId = 'ho_' + randomUUID().replace(/-/g, '');
    const exportDeadline = new Date(now.getTime() + 30_000).toISOString();
    const extendedLeaseIso = Date.parse(sess.lease_expires_at) > Date.parse(exportDeadline) ? sess.lease_expires_at : exportDeadline;
    const priorStatus = sess.status;
    store
      .prepareStatement("INSERT INTO relay_v2_handoffs (handoff_id, session_id, idempotency_key, request_hash, from_target_id, to_target_id, from_epoch, to_epoch, to_harness_id, to_driver_id, strategy, phase, export_deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'exporting', ?, ?, ?)")
      .run(handoffId, sess.session_id, input.idempotency_key, requestHash, sess.lease_owner_target_id, dst.target_id, sess.lease_epoch, sess.lease_epoch + 1, dstHarness, dstDriver, strategy, exportDeadline, nowIso, nowIso);
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'handing_off', lease_expires_at = ?, updated_at = ? WHERE session_id = ?")
      .run(extendedLeaseIso, nowIso, sess.session_id);
    const exportIdem = 'handoff_export:' + handoffId;
    store
      .prepareStatement("INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_export', ?, ?, ?, ?, 'queued', ?, ?, ?)")
      .run('cmd_' + randomUUID().replace(/-/g, ''), sess.session_id, input.grant.principal_id, input.grant.grant_id, sess.lease_owner_target_id, exportIdem, sha256Hex(exportIdem), sess.lease_epoch, JSON.stringify({ handoff_id: handoffId, strategy, include_uncommitted: input.include_uncommitted !== false, force_interrupt: input.force_interrupt === true, allow_sensitive_config_files: input.allow_sensitive_config_files === true, handoff_prior_status: priorStatus, ...(input.transcript_summary ? { transcript_summary: input.transcript_summary } : {}) }), nowIso, nowIso, exportDeadline);
    const hoRow = store.prepareStatement('SELECT * FROM relay_v2_handoffs WHERE handoff_id = ?').get(handoffId) as Record<string, unknown>;
    return { kind: 'planned', handoff: mapHandoffRow(hoRow), session: store.getSession(sess.session_id)!, idempotent_replay: false };
  });
}

export function storeVerifiedArtifactInStore(
  store: RelayV2Store,
  input: { session_id: string; artifact_ref: string; kind: RelayV2ArtifactKind; parts: readonly string[]; now?: Date },
): { artifact_ref: string; total_parts: number; whole_sha256: string; total_bytes: number } {
  if (input.parts.length === 0) throw new Error('Artifact must contain at least one part');
  const baseSanitizeOpts = store.getSanitizeOptsForSession(input.session_id);
  const sanitizeOpts = input.kind === 'handoff_manifest' ? { ...baseSanitizeOpts, detectOnly: true, blockLikelyKeys: true } : baseSanitizeOpts;
  const fullContent = input.parts.join('');
  const san = relayV2Sanitize(fullContent, sanitizeOpts);
  if (!san.ok) throw relaySecretBlockedError('artifact blocked before persistence: ' + san.reason);
  const cleanParts = input.parts.length === 1
    ? [String(san.value)]
    : input.parts.map((p) => {
        const pSan = relayV2Sanitize(p, sanitizeOpts);
        if (!pSan.ok) throw relaySecretBlockedError('artifact part blocked: ' + pSan.reason);
        return String(pSan.value);
      });
  const rejoined = cleanParts.join('');
  const wholeSha = sha256Hex(rejoined);
  const totalBytes = Buffer.byteLength(rejoined, 'utf8');
  const nowIso = (input.now ?? new Date()).toISOString();
  store.runInImmediateTx(() => {
    store
      .prepareStatement('INSERT INTO relay_v2_artifacts (session_id, artifact_ref, kind, total_parts, whole_sha256, total_bytes, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.session_id, input.artifact_ref, input.kind, cleanParts.length, wholeSha, totalBytes, nowIso);
    for (let i = 0; i < cleanParts.length; i++) {
      const content = cleanParts[i]!;
      store
        .prepareStatement('INSERT INTO relay_v2_artifact_parts (session_id, artifact_ref, part, part_sha256, content) VALUES (?, ?, ?, ?, ?)')
        .run(input.session_id, input.artifact_ref, i + 1, sha256Hex(content), content);
    }
  });
  return { artifact_ref: input.artifact_ref, total_parts: cleanParts.length, whole_sha256: wholeSha, total_bytes: totalBytes };
}

export function readVerifiedArtifactPartFromStore(
  store: RelayV2Store,
  sessionId: string,
  artifactRef: string,
  part = 1,
): RelayV2ArtifactPartRecord | null {
  return store.runInReadTx(() => {
    const meta = store
      .prepareStatement('SELECT * FROM relay_v2_artifacts WHERE session_id = ? AND artifact_ref = ?')
      .get(sessionId, artifactRef) as Record<string, unknown> | null;
    if (!meta) return null;
    const partRow = store
      .prepareStatement('SELECT * FROM relay_v2_artifact_parts WHERE session_id = ? AND artifact_ref = ? AND part = ?')
      .get(sessionId, artifactRef, part) as Record<string, unknown> | null;
    if (!partRow) return null;
    const rawContent = String(partRow.content);
    const baseSanOpts = store.getSanitizeOptsForSession(sessionId);
    const sanOpts = String(meta.kind) === 'handoff_manifest' ? { ...baseSanOpts, detectOnly: true, blockLikelyKeys: true } : baseSanOpts;
    const san = relayV2Sanitize(rawContent, sanOpts);
    if (!san.ok) throw relaySecretBlockedError('artifact outbound rescan blocked: ' + san.reason);
    return {
      session_id: sessionId,
      artifact_ref: artifactRef,
      kind: String(meta.kind) as RelayV2ArtifactKind,
      part: Number(partRow.part),
      total_parts: Number(meta.total_parts),
      whole_sha256: String(meta.whole_sha256),
      part_sha256: String(partRow.part_sha256),
      total_bytes: Number(meta.total_bytes),
      verified_at: String(meta.verified_at),
      content: String(san.value),
    };
  });
}

export function mintBoundSessionObserverGrant(
  store: RelayV2Store,
  opts: {
    session_id: string;
    owner_principal_id: string;
    target_id: string;
    harness_id: string;
    ttl_seconds?: number;
    now?: Date;
  },
): { grant: RelayV2GrantRecord; token: string } {
  const minted = mintRelayV2BearerToken();
  const now = opts.now ?? new Date();
  const ttlMs = (opts.ttl_seconds ?? 86_400) * 1000;
  const grant = store.createGrant({
    principal_id: opts.owner_principal_id,
    label: 'injected:' + opts.session_id,
    role: 'observer',
    token_sha256: minted.token_sha256,
    require_route: 'any',
    bound_session_id: opts.session_id,
    scopes: ['session:read'],
    allowed_targets: [opts.target_id],
    allowed_harnesses: [opts.harness_id],
    max_concurrent_sessions: 1,
    max_lanes: 1,
    taint_flags: ['agent_in_session'],
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlMs).toISOString(),
  });
  return { grant, token: minted.token };
}

export function reconcileExpiredHandoffInTx(
  store: RelayV2Store,
  sess: RelayV2SessionRecord,
  nowIso: string = new Date().toISOString(),
): boolean {
  if (sess.status !== 'handing_off') return false;
  const active = getActiveHandoffForSession(store, sess.session_id);
  if (!active || active.phase !== 'exporting' || Date.parse(active.export_deadline_at) > Date.parse(nowIso)) return false;
  store
    .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = 'export_deadline_exceeded', updated_at = ? WHERE handoff_id = ?")
    .run(nowIso, active.handoff_id);
  store
    .prepareStatement("UPDATE relay_v2_commands SET status = 'expired', error_code = 'export_deadline_exceeded', updated_at = ? WHERE session_id = ? AND kind = 'handoff_export' AND status IN ('queued', 'leased')")
    .run(nowIso, sess.session_id);
  store
    .prepareStatement("UPDATE relay_v2_sessions SET status = 'idle', updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
    .run(nowIso, sess.session_id);
  sess.status = 'idle';
  return true;
}

export function reconcileExpiredHandoff(
  store: RelayV2Store,
  sessionId: string,
  nowIso: string = new Date().toISOString(),
): boolean {
  return store.runInImmediateTx(() => {
    const sess = store.getSession(sessionId);
    if (!sess) return false;
    return reconcileExpiredHandoffInTx(store, sess, nowIso);
  });
}

export function enqueueStartCommandInStore(
  store: RelayV2Store,
  input: {
    session: RelayV2SessionRecord;
    grant: RelayV2GrantRecord;
    prompt: string;
    idempotency_key: string;
    injected_relay_grant_token?: string;
    injected_grant_id?: string;
    mcp_passthrough_profile?: string;
    now?: Date;
  },
): RelayV2CommandRecord {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const commandId = 'cmd_' + randomUUID().replace(/-/g, '');
  const cmdIdem = 'start:' + input.idempotency_key;
  // Never persist raw bearer tokens in SQLite payload_json; store only the non-secret grant_id for targeted retry revocation.
  const payload: Record<string, unknown> = {
    prompt: input.prompt,
    ...(input.mcp_passthrough_profile ? { mcp_passthrough_profile: input.mcp_passthrough_profile } : {}),
    ...(input.injected_relay_grant_token ? { has_injected_observer_grant: true } : {}),
    ...(input.injected_grant_id ? { injected_grant_id: input.injected_grant_id } : {}),
  };
  const reqHash = sha256Hex(canonicalizeJcs({ kind: 'start', session_id: input.session.session_id, prompt: input.prompt }));
  store
    .prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'start', ?, ?, ?, ?, 'queued', ?, ?, ?)")
    .run(commandId, input.session.session_id, input.grant.principal_id, input.grant.grant_id, input.session.lease_owner_target_id, cmdIdem, reqHash, input.session.lease_epoch, JSON.stringify(payload), nowIso, nowIso, new Date(now.getTime() + 900_000).toISOString());
  const row = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?').get(input.session.session_id, cmdIdem) as Record<string, unknown>;
  return mapCommandRow(row);
}

export function ackStartCommandAndScrubToken(
  store: RelayV2Store,
  commandId: string,
  nativeSessionId: string,
  nowIso: string = new Date().toISOString(),
): void {
  store.runInImmediateTx(() => {
    const row = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get(commandId) as Record<string, unknown> | null;
    if (!row) return;
    const payload = parseJsonOrNull(row.payload_json) ?? {};
    if ('injected_relay_grant_token' in payload) payload.injected_relay_grant_token = null;
    store
      .prepareStatement("UPDATE relay_v2_commands SET payload_json = ?, status = 'applied', native_receipt_json = ?, updated_at = ? WHERE command_id = ?")
      .run(JSON.stringify(payload), JSON.stringify({ native_session_id: nativeSessionId }), nowIso, commandId);
    store
      .prepareStatement('UPDATE relay_v2_sessions SET native_session_id = ?, updated_at = ? WHERE session_id = ?')
      .run(nativeSessionId, nowIso, String(row.session_id));
  });
}

export function computeSessionStartRequestHash(input: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalizeJcs(input), 'utf8').digest('hex');
}

export function mintRandomIdempotencyKey(): string {
  return 'idem_' + randomBytes(16).toString('hex');
}

export type { RelayV2ApprovalPolicy };
