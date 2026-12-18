/**
 * Thread state CAS (Probe #7b), admin handoff FSM, and Level 1 participation verifier
 * (MR-279104 M1B / GST-6802).
 */
import type { Database } from 'bun:sqlite';
import {
  computeExcerptSha256,
  verifyAuditReceiptChain,
  type RelayAuditSink,
} from './audit-receipts.ts';
import {
  assertDistinctPeers,
  clampListLimit,
  computeCanonicalHash,
  decodeRelayCursor,
  encodeRelayCursor,
  normalizePeerAgentId,
  RELAY_L1_DEFAULT_TTL_MS,
  RELAY_L1_MAX_ASK_TTL_MS,
  RELAY_L1_MAX_HANDOFF_TTL_MS,
  RELAY_L1_MAX_REASON_BYTES,
  RELAY_L1_MIN_TTL_MS,
  RelayStoreError,
  validateOptionalSafeIdentifier,
  validateSafeIdentifier,
  validateUrlSegmentIdentifier,
} from './relay-store-schema.ts';
import {
  generateOpaqueId128,
  SCOPED_ALLOWED_READ_OPS,
  type ScopedCapabilityGrant,
} from './scope-middleware.ts';
import {
  isPlainRecord,
  rowToHandoffRecord,
  rowToThreadRecord,
  validatePositiveIntInRange,
  type CreateRelayHandoffInput,
  type CreateRelayHandoffResult,
  type Level1ParticipationVerdict,
  type ListRelayHandoffsFilter,
  type ListRelayHandoffsPage,
  type PutRelayThreadStateInput,
  type RelayHandoffRecord,
  type RelayRejectionCounters,
  type RelayThreadRecord,
  type RevokeRelayHandoffResult,
  type VerifyLevel1ParticipationInput,
  type WorkerParticipationEvidence,
} from './relay-store-types.ts';

export interface RelayStoreHandoffHost {
  nowFn(): number;
  maxPayloadBytes: number;
  defaultAskDedupTtlMs: number;
  rejections: RelayRejectionCounters;
  prepare(sql: string): ReturnType<Database['prepare']>;
  runInImmediateTx<T>(fn: () => T): T;
  assertCleanPayload(value: unknown, context: {
    namespace_id: string;
    agent_id: string;
    worker_id?: string;
    grant_id?: string;
    run_id?: string;
    assignment_id?: string;
    tool: string;
  }): void;
  recordDistinctPeerViolation(details: {
    namespace_id: string;
    sender_agent_id: string;
    recipient_agent_id: string;
    grant_id?: string;
    run_id?: string;
    assignment_id?: string;
    worker_id?: string;
    thread_id?: string;
    ask_id?: string;
    tool: string;
  }): void;
  verifyActiveGrantForPeerInTx(
    grantId: string,
    namespaceId: string,
    peerCanonical: string,
    nowMs: number,
  ): ScopedCapabilityGrant;
  revokeGrantInTx(grantIdOrTokenSha: string, nowMs: number, requestedRevokedAtMs?: number): {
    found: boolean;
    grant_id: string;
    token_sha256: string;
    revoked_at_ms: number;
    already_revoked: boolean;
  };
  notifyRevoked(grantId: string, tokenSha256: string): void;
  emitAudit(entry: Parameters<RelayAuditSink['record']>[0]): void;
}

  // ── Thread State CAS (Probe #7b) ──────────────────────────────────────────

export function getThreadStateOp(host: RelayStoreHandoffHost, namespaceId: string, threadId: string): RelayThreadRecord | null {
    const nowMs = host.nowFn();
    const cleanNs = validateSafeIdentifier(namespaceId, 'namespace_id');
    const cleanTh = validateSafeIdentifier(threadId, 'thread_id');
    const row = host.prepare('SELECT * FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ? LIMIT 1')
      .get(cleanNs, cleanTh) as Record<string, unknown> | null;
    if (!row || Number(row.expires_at_ms) <= nowMs) return null;
    return rowToThreadRecord(row);
  }

export function putThreadStateOp(host: RelayStoreHandoffHost, input: PutRelayThreadStateInput): RelayThreadRecord {
    const nowMs = host.nowFn();
    const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
    const threadId = validateSafeIdentifier(input.thread_id, 'thread_id');
    const logicalTaskId = validateSafeIdentifier(input.logical_task_id, 'logical_task_id');
    if (typeof input.expected_epoch !== 'number' || !Number.isSafeInteger(input.expected_epoch) || input.expected_epoch < 0) {
      throw new RelayStoreError('INVALID_INPUT', 'expected_epoch must be a non-negative integer.');
    }
    if (!isPlainRecord(input.state)) {
      throw new RelayStoreError('INVALID_INPUT', 'state must be a plain JSON object.');
    }
    const serialized = JSON.stringify(input.state);
    if (Buffer.byteLength(serialized, 'utf8') > host.maxPayloadBytes) {
      throw new RelayStoreError('PAYLOAD_TOO_LARGE', `thread state exceeds ${host.maxPayloadBytes} UTF-8 bytes.`);
    }
    host.assertCleanPayload(
      { namespaceId, threadId, logicalTaskId, state: input.state },
      { namespace_id: namespaceId, agent_id: 'thread-state', tool: 'relay/thread_state_put' },
    );
    const ttlMs = validatePositiveIntInRange(input.ttl_ms, 'ttl_ms', RELAY_L1_MIN_TTL_MS, RELAY_L1_MAX_ASK_TTL_MS, host.defaultAskDedupTtlMs);
    const stateSha = computeExcerptSha256(serialized);

    return host.runInImmediateTx(() => {
      let existing = host.prepare('SELECT * FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ? LIMIT 1')
        .get(namespaceId, threadId) as Record<string, unknown> | null;
      if (existing && Number(existing.expires_at_ms) <= nowMs) {
        host.prepare('DELETE FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ?').run(namespaceId, threadId);
        existing = null;
      }
      if (!existing) {
        if (input.expected_epoch !== 0) {
          host.rejections.total_rejected++;
          host.rejections.stale_epoch_rejected++;
          throw new RelayStoreError('STALE_EPOCH', 'Thread does not exist at expected_epoch.');
        }
        const dupTask = host.prepare(
          'SELECT thread_id, expires_at_ms FROM relay_l1_threads WHERE namespace_id = ? AND logical_task_id = ? LIMIT 1',
        ).get(namespaceId, logicalTaskId) as { thread_id?: string; expires_at_ms?: number } | null;
        if (dupTask) {
          if (Number(dupTask.expires_at_ms) <= nowMs) {
            host.prepare('DELETE FROM relay_l1_threads WHERE namespace_id = ? AND logical_task_id = ?').run(namespaceId, logicalTaskId);
          } else if (dupTask.thread_id !== threadId) {
            host.rejections.total_rejected++;
            host.rejections.idempotency_conflict++;
            throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'logical_task_id is already bound to a different thread_id.');
          }
        }
        host.prepare(`
          INSERT INTO relay_l1_threads (namespace_id, thread_id, logical_task_id, policy_epoch, state_json, state_sha256, created_at_ms, updated_at_ms, expires_at_ms)
          VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
        `).run(namespaceId, threadId, logicalTaskId, serialized, stateSha, nowMs, nowMs, nowMs + ttlMs);
      } else {
        if (String(existing.logical_task_id) !== logicalTaskId) {
          host.rejections.total_rejected++;
          host.rejections.idempotency_conflict++;
          throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'thread_id is already bound to a different logical_task_id.');
        }
        const curEpoch = Number(existing.policy_epoch);
        if (curEpoch !== input.expected_epoch) {
          host.rejections.total_rejected++;
          host.rejections.stale_epoch_rejected++;
          throw new RelayStoreError('STALE_EPOCH', 'Thread policy_epoch has advanced.');
        }
        const upd = host.prepare(`
          UPDATE relay_l1_threads
          SET policy_epoch = policy_epoch + 1, state_json = ?, state_sha256 = ?, updated_at_ms = ?, expires_at_ms = MAX(expires_at_ms, ?)
          WHERE namespace_id = ? AND thread_id = ? AND policy_epoch = ?
        `).run(serialized, stateSha, nowMs, nowMs + ttlMs, namespaceId, threadId, input.expected_epoch);
        if (Number(upd.changes ?? 0) !== 1) {
          host.rejections.total_rejected++;
          host.rejections.stale_epoch_rejected++;
          throw new RelayStoreError('STALE_EPOCH', 'Concurrent thread update detected.');
        }
      }
      const row = host.prepare('SELECT * FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ?').get(namespaceId, threadId) as Record<string, unknown>;
      return rowToThreadRecord(row);
    });
  }

  // ── Admin Handoffs ────────────────────────────────────────────────────────

function upsertHandoffThreadEpochInTx(
  host: RelayStoreHandoffHost,
  params: {
    namespaceId: string;
    threadId: string;
    logicalTaskId: string;
    expectedEpoch: number | undefined;
    checkpointJson: string | null;
    checkpointSha: string | null;
    nowMs: number;
    ttlMs: number;
  },
): number {
  const { namespaceId, threadId, logicalTaskId, expectedEpoch, checkpointJson, checkpointSha, nowMs, ttlMs } = params;
  let threadRow = host.prepare('SELECT * FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ? LIMIT 1')
    .get(namespaceId, threadId) as Record<string, unknown> | null;
  if (threadRow && Number(threadRow.expires_at_ms) <= nowMs) {
    host.prepare('DELETE FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ?').run(namespaceId, threadId);
    threadRow = null;
  }
  if (!threadRow) {
    if (expectedEpoch !== undefined && expectedEpoch !== 0) {
      host.rejections.total_rejected++;
      host.rejections.stale_epoch_rejected++;
      throw new RelayStoreError('STALE_EPOCH', 'Thread does not exist at expected_epoch.');
    }
    const dupTask = host.prepare(
      'SELECT thread_id, expires_at_ms FROM relay_l1_threads WHERE namespace_id = ? AND logical_task_id = ? LIMIT 1',
    ).get(namespaceId, logicalTaskId) as { thread_id?: string; expires_at_ms?: number } | null;
    if (dupTask) {
      if (Number(dupTask.expires_at_ms) <= nowMs) {
        host.prepare('DELETE FROM relay_l1_threads WHERE namespace_id = ? AND logical_task_id = ?').run(namespaceId, logicalTaskId);
      } else if (dupTask.thread_id !== threadId) {
        host.rejections.total_rejected++;
        host.rejections.idempotency_conflict++;
        throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'logical_task_id is already bound to a different thread_id.');
      }
    }
    host.prepare(`
      INSERT INTO relay_l1_threads (namespace_id, thread_id, logical_task_id, policy_epoch, state_json, state_sha256, created_at_ms, updated_at_ms, expires_at_ms)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
    `).run(namespaceId, threadId, logicalTaskId, checkpointJson, checkpointSha, nowMs, nowMs, nowMs + ttlMs);
    return 1;
  }
  if (String(threadRow.logical_task_id) !== logicalTaskId) {
    host.rejections.total_rejected++;
    host.rejections.idempotency_conflict++;
    throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'thread_id is already bound to a different logical_task_id.');
  }
  const curEpoch = Number(threadRow.policy_epoch);
  if (expectedEpoch !== undefined && curEpoch !== expectedEpoch) {
    host.rejections.total_rejected++;
    host.rejections.stale_epoch_rejected++;
    throw new RelayStoreError('STALE_EPOCH', 'Thread policy_epoch does not match expected_epoch.');
  }
  const nextEpoch = curEpoch + 1;
  host.prepare(`
    UPDATE relay_l1_threads
    SET policy_epoch = ?, state_json = COALESCE(?, state_json), state_sha256 = COALESCE(?, state_sha256), updated_at_ms = ?, expires_at_ms = MAX(expires_at_ms, ?)
    WHERE namespace_id = ? AND thread_id = ? AND policy_epoch = ?
  `).run(nextEpoch, checkpointJson, checkpointSha, nowMs, nowMs + ttlMs, namespaceId, threadId, curEpoch);
  return nextEpoch;
}

function emitHandoffExpiredAudit(host: RelayStoreHandoffHost, exp: RelayHandoffRecord): void {
  host.emitAudit({
    namespace_id: exp.namespace_id,
    agent_id: exp.sender_agent_id,
    worker_id: exp.worker_id ?? exp.recipient_agent_id,
    sender_agent_id: exp.sender_agent_id,
    recipient_agent_id: exp.recipient_agent_id,
    grant_id: exp.to_grant_id ?? exp.from_grant_id ?? 'admin',
    token_sha256: '0'.repeat(64),
    tool: 'admin/handoff/expire',
    outcome: 'allow',
    status: 200,
    code: 'EXPIRED',
    latency_ms: 0,
    peer_exchange_id: exp.handoff_id,
    thread_id: exp.thread_id,
    policy_epoch: exp.policy_epoch,
    ...(exp.run_id ? { run_id: exp.run_id } : {}),
    ...(exp.assignment_id ? { assignment_id: exp.assignment_id } : {}),
  });
}

function reclaimHandoffAsksInTx(
  host: RelayStoreHandoffHost,
  params: {
    namespaceId: string;
    threadId: string;
    senderCanonical: string;
    recipientDisplay: string;
    recipientCanonical: string;
    effectiveRunId?: string;
    nowMs: number;
    cancelSelfLoops?: boolean;
  },
): number {
  const { namespaceId, threadId, senderCanonical, recipientDisplay, recipientCanonical, effectiveRunId, nowMs, cancelSelfLoops = true } = params;
  const runClause = effectiveRunId !== undefined ? 'run_id = ?' : 'run_id IS NULL';
  const runParams = effectiveRunId !== undefined ? [effectiveRunId] : [];

  // 1. Expire deadlined asks first
  host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'expired', epoch = epoch + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE namespace_id = ? AND thread_id = ? AND ${runClause} AND status IN ('queued', 'leased') AND deadline_ms <= ?
  `).run(nowMs, namespaceId, threadId, ...runParams, nowMs);

  // 2. Poison-pill expiry BEFORE transfer so timed-out exhausted asks are never resurrected
  host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'expired', epoch = epoch + 1, fail_count = fail_count + 1,
        lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE namespace_id = ? AND thread_id = ? AND ${runClause}
      AND status = 'leased' AND lease_expires_at_ms <= ? AND (fail_count + 1) >= max_fail_count
  `).run(nowMs, namespaceId, threadId, ...runParams, nowMs);

  // 3. Transfer unexpired leased asks held by sender to handoff recipient (incrementing fail_count if lease already timed out)
  const reclaimLeased = host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'queued', epoch = epoch + 1,
        fail_count = CASE WHEN lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ? THEN fail_count + 1 ELSE fail_count END,
        recipient_agent_id = ?, recipient_canonical = ?,
        lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE namespace_id = ? AND thread_id = ? AND ${runClause}
      AND status = 'leased' AND lease_holder = ? AND deadline_ms > ? AND sender_canonical <> ?
  `).run(nowMs, recipientDisplay, recipientCanonical, nowMs, namespaceId, threadId, ...runParams, senderCanonical, nowMs, recipientCanonical);

  // 4. Transfer unexpired queued asks addressed to sender (non-self-loop) to handoff recipient
  const reclaimQueued = host.prepare(`
    UPDATE relay_l1_asks
    SET epoch = epoch + 1,
        recipient_agent_id = ?, recipient_canonical = ?,
        updated_at_ms = ?
    WHERE namespace_id = ? AND thread_id = ? AND ${runClause}
      AND status = 'queued' AND recipient_canonical = ? AND deadline_ms > ? AND sender_canonical <> ?
  `).run(recipientDisplay, recipientCanonical, nowMs, namespaceId, threadId, ...runParams, senderCanonical, nowMs, recipientCanonical);

  // 5. Cancel both leased and queued self-loops where sender_canonical = recipientCanonical
  if (cancelSelfLoops) {
    host.prepare(`
      UPDATE relay_l1_asks
      SET status = 'cancelled', epoch = epoch + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
      WHERE namespace_id = ? AND thread_id = ? AND ${runClause}
        AND deadline_ms > ? AND sender_canonical = ?
        AND ((status = 'leased' AND lease_holder = ?) OR (status = 'queued' AND recipient_canonical = ?))
    `).run(nowMs, namespaceId, threadId, ...runParams, nowMs, recipientCanonical, senderCanonical, senderCanonical);
  }

  return Number(reclaimLeased.changes ?? 0) + Number(reclaimQueued.changes ?? 0);
}

function resolveHandoffEffectiveRunIdInTx(
  host: RelayStoreHandoffHost,
  params: {
    namespaceId: string;
    senderCanonical: string;
    recipientCanonical: string;
    fromGrantId?: string;
    toGrantId?: string;
    runId?: string;
    assignmentId?: string;
    nowMs: number;
  },
): string | undefined {
  const { namespaceId, senderCanonical, recipientCanonical, fromGrantId, toGrantId, runId, assignmentId, nowMs } = params;
  let fromRunId: string | undefined;
  if (fromGrantId) {
    const gRow = host.prepare('SELECT namespace_id, agent_canonical, run_id, assignment_id FROM relay_l1_grants WHERE grant_id = ? LIMIT 1')
      .get(fromGrantId) as { namespace_id?: string; agent_canonical?: string; run_id?: string | null; assignment_id?: string | null } | null;
    if (!gRow || gRow.namespace_id !== namespaceId || gRow.agent_canonical !== senderCanonical) {
      throw new RelayStoreError('DENIED', 'from_grant_id does not match namespace or sender_agent_id.');
    }
    fromRunId = gRow.run_id == null ? undefined : String(gRow.run_id);
  }

  let toGrant: ScopedCapabilityGrant | null = null;
  if (toGrantId) {
    toGrant = host.verifyActiveGrantForPeerInTx(toGrantId, namespaceId, recipientCanonical, nowMs);
  }
  const toRunId = toGrant?.run_id;

  const runCandidates = new Set<string>();
  if (runId !== undefined) runCandidates.add(runId);
  if (fromRunId !== undefined) runCandidates.add(fromRunId);
  if (toRunId !== undefined) runCandidates.add(toRunId);
  if (runCandidates.size > 1) {
    throw new RelayStoreError('DENIED', 'Cross-run handoff rejected: run_id mismatch across handoff and grants.');
  }
  const effectiveRunId = runCandidates.size === 1 ? [...runCandidates][0] : undefined;
  if (effectiveRunId !== undefined) {
    if (toGrantId && toRunId !== effectiveRunId) {
      throw new RelayStoreError('DENIED', 'to_grant_id must be bound to the handoff run_id.');
    }
    if (fromGrantId && fromRunId !== effectiveRunId) {
      throw new RelayStoreError('DENIED', 'from_grant_id must be bound to the handoff run_id.');
    }
  }
  if (assignmentId !== undefined && toGrant?.assignment_id !== undefined && assignmentId !== toGrant.assignment_id) {
    throw new RelayStoreError('DENIED', 'assignment_id contradicts to_grant_id.');
  }
  return effectiveRunId;
}

export function createHandoffOp(host: RelayStoreHandoffHost, input: CreateRelayHandoffInput): CreateRelayHandoffResult {
    const startedMs = Date.now();
    const nowMs = host.nowFn();
    const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
    const threadId = validateSafeIdentifier(input.thread_id, 'thread_id');
    const logicalTaskId = validateSafeIdentifier(input.logical_task_id, 'logical_task_id');
    const fromGrantId = validateOptionalSafeIdentifier(input.from_grant_id, 'from_grant_id');
    const toGrantId = validateOptionalSafeIdentifier(input.to_grant_id, 'to_grant_id');
    const runId = validateOptionalSafeIdentifier(input.run_id, 'run_id');
    const assignmentId = validateOptionalSafeIdentifier(input.assignment_id, 'assignment_id');
    const workerId = input.worker_id !== undefined ? normalizePeerAgentId(input.worker_id, 'worker_id').display : undefined;
    const idempotencyKey = validateOptionalSafeIdentifier(input.idempotency_key, 'idempotency_key');

    let peers: { sender: { display: string; canonical: string }; recipient: { display: string; canonical: string } };
    try {
      peers = assertDistinctPeers(input.sender_agent_id, input.recipient_agent_id);
    } catch (err) {
      if (err instanceof RelayStoreError && err.code === 'SELF_PEER_FORBIDDEN') {
        host.recordDistinctPeerViolation({
          namespace_id: namespaceId,
          sender_agent_id: String(input.sender_agent_id ?? ''),
          recipient_agent_id: String(input.recipient_agent_id ?? ''),
          grant_id: fromGrantId ?? toGrantId,
          run_id: runId,
          assignment_id: assignmentId,
          worker_id: workerId,
          thread_id: threadId,
          tool: 'admin/handoff/create',
        });
      }
      throw err;
    }

    if (fromGrantId && toGrantId && fromGrantId === toGrantId) {
      host.recordDistinctPeerViolation({
        namespace_id: namespaceId,
        sender_agent_id: peers.sender.display,
        recipient_agent_id: peers.recipient.display,
        grant_id: fromGrantId,
        run_id: runId,
        assignment_id: assignmentId,
        worker_id: workerId,
        thread_id: threadId,
        tool: 'admin/handoff/create',
      });
      throw new RelayStoreError('SELF_PEER_FORBIDDEN', 'from_grant_id and to_grant_id must be distinct.');
    }

    if (input.expected_epoch !== undefined && (!Number.isSafeInteger(input.expected_epoch) || input.expected_epoch < 0)) {
      throw new RelayStoreError('INVALID_INPUT', 'expected_epoch must be a non-negative integer.');
    }
    if (input.revoke_from_grant !== undefined && typeof input.revoke_from_grant !== 'boolean') {
      throw new RelayStoreError('INVALID_INPUT', 'revoke_from_grant must be a boolean.');
    }
    const ttlMs = validatePositiveIntInRange(input.ttl_ms, 'ttl_ms', RELAY_L1_MIN_TTL_MS, RELAY_L1_MAX_HANDOFF_TTL_MS, RELAY_L1_DEFAULT_TTL_MS);

    let checkpointJson: string | null = null;
    let checkpointSha: string | null = null;
    if (input.checkpoint !== undefined) {
      if (!isPlainRecord(input.checkpoint)) {
        throw new RelayStoreError('INVALID_INPUT', 'checkpoint must be a plain JSON object.');
      }
      checkpointJson = JSON.stringify(input.checkpoint);
      if (Buffer.byteLength(checkpointJson, 'utf8') > host.maxPayloadBytes) {
        throw new RelayStoreError('PAYLOAD_TOO_LARGE', `checkpoint exceeds ${host.maxPayloadBytes} UTF-8 bytes.`);
      }
      checkpointSha = computeExcerptSha256(checkpointJson);
    }

    let reason: string | null = null;
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== 'string') {
        throw new RelayStoreError('INVALID_INPUT', 'reason must be a string.');
      }
      const trimmed = input.reason.trim();
      if (Buffer.byteLength(trimmed, 'utf8') > RELAY_L1_MAX_REASON_BYTES) {
        throw new RelayStoreError('PAYLOAD_TOO_LARGE', `reason exceeds ${RELAY_L1_MAX_REASON_BYTES} UTF-8 bytes.`);
      }
      if (trimmed.length > 0) reason = trimmed;
    }

    host.assertCleanPayload(
      {
        namespaceId,
        threadId,
        logicalTaskId,
        idempotencyKey,
        sender_agent_id: peers.sender.display,
        recipient_agent_id: peers.recipient.display,
        fromGrantId,
        toGrantId,
        runId,
        assignmentId,
        workerId,
        checkpoint: input.checkpoint ?? null,
        reason,
      },
      {
        namespace_id: namespaceId,
        agent_id: peers.sender.display,
        worker_id: workerId ?? peers.recipient.display,
        grant_id: fromGrantId ?? toGrantId ?? 'admin',
        run_id: runId,
        assignment_id: assignmentId,
        tool: 'admin/handoff/create',
      },
    );

    let notifyRevokeInfo: { grantId: string; tokenSha: string } | null = null;
    const expiredHandoffs: RelayHandoffRecord[] = [];

    const outcome = host.runInImmediateTx(() => {
      const effectiveRunId = resolveHandoffEffectiveRunIdInTx(host, {
        namespaceId,
        senderCanonical: peers.sender.canonical,
        recipientCanonical: peers.recipient.canonical,
        fromGrantId,
        toGrantId,
        runId,
        assignmentId,
        nowMs,
      });

      const requestHash = computeCanonicalHash({
        namespace_id: namespaceId,
        thread_id: threadId,
        logical_task_id: logicalTaskId,
        sender_canonical: peers.sender.canonical,
        recipient_canonical: peers.recipient.canonical,
        from_grant_id: fromGrantId ?? null,
        to_grant_id: toGrantId ?? null,
        revoke_from_grant: input.revoke_from_grant !== false,
        run_id: effectiveRunId ?? null,
        assignment_id: assignmentId ?? null,
        worker_id: workerId ?? null,
        checkpoint_sha256: checkpointSha,
        reason,
      });

      if (idempotencyKey) {
        const existing = host.prepare(
          'SELECT * FROM relay_l1_handoffs WHERE namespace_id = ? AND idempotency_key = ? LIMIT 1',
        ).get(namespaceId, idempotencyKey) as Record<string, unknown> | null;
        if (existing) {
          if (String(existing.request_hash) !== requestHash) {
            host.rejections.total_rejected++;
            host.rejections.idempotency_conflict++;
            throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'idempotency_key already used with different handoff parameters.');
          }
          return {
            handoff: rowToHandoffRecord(existing, nowMs),
            revoked_from_grant: false,
            reclaimed_asks: 0,
            idempotent_replay: true,
          };
        }
      }

      // Capture & expire past-TTL active handoffs first, then fail closed if another run holds an active handoff on this thread
      const expiringRows = host.prepare(`
        SELECT * FROM relay_l1_handoffs
        WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND expires_at_ms <= ?
      `).all(namespaceId, threadId, nowMs) as Array<Record<string, unknown>>;
      if (expiringRows.length > 0) {
        host.prepare(`
          UPDATE relay_l1_handoffs
          SET status = 'expired', updated_at_ms = ?
          WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND expires_at_ms <= ?
        `).run(nowMs, namespaceId, threadId, nowMs);
        expiredHandoffs.push(...expiringRows.map(r => rowToHandoffRecord(r, nowMs)));
      }

      const foreignActive = effectiveRunId !== undefined
        ? host.prepare(
            "SELECT handoff_id FROM relay_l1_handoffs WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND (run_id IS NULL OR run_id <> ?) LIMIT 1",
          ).get(namespaceId, threadId, effectiveRunId)
        : host.prepare(
            "SELECT handoff_id FROM relay_l1_handoffs WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND run_id IS NOT NULL LIMIT 1",
          ).get(namespaceId, threadId);
      if (foreignActive) {
        throw new RelayStoreError('DENIED', 'Active handoff on this thread belongs to another run.');
      }

      const runClause = effectiveRunId !== undefined ? 'run_id = ?' : 'run_id IS NULL';
      const runParams = effectiveRunId !== undefined ? [effectiveRunId] : [];
      const supersededRows = host.prepare(
        `SELECT DISTINCT recipient_canonical FROM relay_l1_handoffs WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND ${runClause}`,
      ).all(namespaceId, threadId, ...runParams) as Array<{ recipient_canonical: string }>;

      // Bump thread policy_epoch atomically (Probe #7b)
      const nextEpoch = upsertHandoffThreadEpochInTx(host, {
        namespaceId, threadId, logicalTaskId, expectedEpoch: input.expected_epoch,
        checkpointJson, checkpointSha, nowMs, ttlMs,
      });

      // Supersede same-run prior active handoffs on this thread so at most one active handoff exists per thread
      host.prepare(`
        UPDATE relay_l1_handoffs
        SET status = 'revoked', revoked_at_ms = ?, updated_at_ms = ?, reason = COALESCE(reason, 'superseded')
        WHERE namespace_id = ? AND thread_id = ? AND status = 'active' AND ${runClause}
      `).run(nowMs, nowMs, namespaceId, threadId, ...runParams);

      // Atomically revoke from_grant_id (Probe #7a)
      let revokedFrom = false;
      if (fromGrantId && input.revoke_from_grant !== false) {
        const rev = host.revokeGrantInTx(fromGrantId, nowMs);
        if (rev.found) {
          revokedFrom = true;
          notifyRevokeInfo = { grantId: rev.grant_id, tokenSha: rev.token_sha256 };
        }
      }

      // Expire deadlined & poison-pill asks, transfer unexpired leased & queued asks from sender and superseded recipients
      const reclaimFromPeers = new Set<string>([peers.sender.canonical]);
      for (const sr of supersededRows) {
        if (sr.recipient_canonical && sr.recipient_canonical !== peers.recipient.canonical) {
          reclaimFromPeers.add(sr.recipient_canonical);
        }
      }
      let reclaimedAsks = 0;
      for (const fromPeer of reclaimFromPeers) {
        reclaimedAsks += reclaimHandoffAsksInTx(host, {
          namespaceId, threadId,
          senderCanonical: fromPeer,
          recipientDisplay: peers.recipient.display,
          recipientCanonical: peers.recipient.canonical,
          effectiveRunId,
          nowMs,
        });
      }

      const handoffId = generateOpaqueId128();
      const effectiveWorker = workerId ?? peers.recipient.display;
      host.prepare(`
        INSERT INTO relay_l1_handoffs (
          handoff_id, namespace_id, thread_id, logical_task_id, idempotency_key, request_hash,
          sender_agent_id, sender_canonical, recipient_agent_id, recipient_canonical,
          from_grant_id, to_grant_id, run_id, assignment_id, worker_id,
          status, policy_epoch, checkpoint_json, checkpoint_sha256, reason,
          created_at_ms, updated_at_ms, expires_at_ms, revoked_at_ms, completed_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
      `).run(
        handoffId, namespaceId, threadId, logicalTaskId, idempotencyKey ?? null, requestHash,
        peers.sender.display, peers.sender.canonical, peers.recipient.display, peers.recipient.canonical,
        fromGrantId ?? null, toGrantId ?? null, effectiveRunId ?? null, assignmentId ?? null, effectiveWorker,
        nextEpoch, checkpointJson, checkpointSha, reason, nowMs, nowMs, nowMs + ttlMs,
      );

      const row = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ?').get(handoffId) as Record<string, unknown>;
      return {
        handoff: rowToHandoffRecord(row, nowMs),
        revoked_from_grant: revokedFrom,
        reclaimed_asks: reclaimedAsks,
        idempotent_replay: false,
      };
    });

    if (notifyRevokeInfo) {
      const info = notifyRevokeInfo as { grantId: string; tokenSha: string };
      host.notifyRevoked(info.grantId, info.tokenSha);
    }

    for (const exp of expiredHandoffs) {
      emitHandoffExpiredAudit(host, exp);
    }

    host.emitAudit({
      namespace_id: namespaceId,
      agent_id: outcome.handoff.sender_agent_id,
      worker_id: outcome.handoff.worker_id ?? outcome.handoff.recipient_agent_id,
      sender_agent_id: outcome.handoff.sender_agent_id,
      recipient_agent_id: outcome.handoff.recipient_agent_id,
      grant_id: outcome.handoff.to_grant_id ?? outcome.handoff.from_grant_id ?? 'admin',
      token_sha256: '0'.repeat(64),
      tool: 'admin/handoff/create',
      outcome: 'allow',
      status: outcome.idempotent_replay ? 200 : 201,
      code: outcome.idempotent_replay ? 'IDEMPOTENT_REPLAY' : 'OK',
      latency_ms: Math.max(0, Date.now() - startedMs),
      peer_exchange_id: outcome.handoff.handoff_id,
      thread_id: outcome.handoff.thread_id,
      policy_epoch: outcome.handoff.policy_epoch,
      ...(outcome.handoff.run_id ? { run_id: outcome.handoff.run_id } : {}),
      ...(outcome.handoff.assignment_id ? { assignment_id: outcome.handoff.assignment_id } : {}),
    });

    return outcome;
  }

export function getHandoffOp(host: RelayStoreHandoffHost, handoffId: string): RelayHandoffRecord | null {
    const cleanId = validateUrlSegmentIdentifier(handoffId, 'handoff_id');
    const nowMs = host.nowFn();
    const row = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ? LIMIT 1')
      .get(cleanId) as Record<string, unknown> | null;
    return row ? rowToHandoffRecord(row, nowMs) : null;
  }

export function listHandoffsPageOp(host: RelayStoreHandoffHost, filter: ListRelayHandoffsFilter = {}): ListRelayHandoffsPage {
    const nowMs = host.nowFn();
    const limit = clampListLimit(filter.limit);
    const cursor = decodeRelayCursor(filter.cursor);
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const namespaceId = validateOptionalSafeIdentifier(filter.namespace_id, 'namespace_id');
    const threadId = validateOptionalSafeIdentifier(filter.thread_id, 'thread_id');
    const runId = validateOptionalSafeIdentifier(filter.run_id, 'run_id');
    if (namespaceId) { clauses.push('namespace_id = ?'); params.push(namespaceId); }
    if (threadId) { clauses.push('thread_id = ?'); params.push(threadId); }
    if (runId) { clauses.push('run_id = ?'); params.push(runId); }
    if (filter.status) {
      if (filter.status === 'active') {
        clauses.push("status = 'active' AND expires_at_ms > ?");
        params.push(nowMs);
      } else if (filter.status === 'expired') {
        clauses.push("(status = 'expired' OR (status = 'active' AND expires_at_ms <= ?))");
        params.push(nowMs);
      } else {
        clauses.push('status = ?');
        params.push(filter.status);
      }
    }
    if (cursor) {
      clauses.push('(created_at_ms < ? OR (created_at_ms = ? AND handoff_id > ?))');
      params.push(cursor.created_at_ms, cursor.created_at_ms, cursor.id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = host.prepare(
      `SELECT * FROM relay_l1_handoffs ${where} ORDER BY created_at_ms DESC, handoff_id ASC LIMIT ?`,
    ).all(...params, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const handoffs = sliced.map(r => rowToHandoffRecord(r, nowMs));
    const last = handoffs.length > 0 ? handoffs[handoffs.length - 1]! : null;
    return {
      handoffs,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeRelayCursor(last.created_at_ms, last.handoff_id) : null,
    };
  }

export function listHandoffsOp(host: RelayStoreHandoffHost, filter: ListRelayHandoffsFilter = {}): RelayHandoffRecord[] {
    return listHandoffsPageOp(host, filter).handoffs;
  }

export function revokeHandoffOp(host: RelayStoreHandoffHost, handoffId: string, opts?: { revokeToGrant?: boolean; reason?: string }): RevokeRelayHandoffResult {
    const startedMs = Date.now();
    const nowMs = host.nowFn();
    const cleanId = validateUrlSegmentIdentifier(handoffId, 'handoff_id');
    let cleanReason: string | null = null;
    if (opts?.reason !== undefined) {
      if (typeof opts.reason !== 'string') {
        throw new RelayStoreError('INVALID_INPUT', 'reason must be a string.');
      }
      const trimmed = opts.reason.trim();
      if (Buffer.byteLength(trimmed, 'utf8') > RELAY_L1_MAX_REASON_BYTES) {
        throw new RelayStoreError('PAYLOAD_TOO_LARGE', `reason exceeds ${RELAY_L1_MAX_REASON_BYTES} UTF-8 bytes.`);
      }
      if (trimmed.length > 0) {
        host.assertCleanPayload(
          { reason: trimmed },
          { namespace_id: 'admin', agent_id: 'admin', grant_id: 'admin', tool: 'admin/handoff/revoke' },
        );
        cleanReason = trimmed;
      }
    }
    let notifyRevokeInfo: { grantId: string; tokenSha: string } | null = null;

    const txOutcome = host.runInImmediateTx((): { kind: 'expired'; handoff?: RelayHandoffRecord } | { kind: 'revoked'; result: RevokeRelayHandoffResult } => {
      const row = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ? LIMIT 1')
        .get(cleanId) as Record<string, unknown> | null;
      if (!row) throw new RelayStoreError('NOT_FOUND', 'Handoff not found.');

      const current = rowToHandoffRecord(row, nowMs);
      if (current.status === 'revoked') {
        return { kind: 'revoked', result: { handoff: current, already_revoked: true, revoked_to_grant: false } };
      }
      if (current.status === 'expired') {
        let transitioned = false;
        if (String(row.status) === 'active') {
          host.prepare("UPDATE relay_l1_handoffs SET status = 'expired', updated_at_ms = ? WHERE handoff_id = ?").run(nowMs, cleanId);
          transitioned = true;
        }
        return { kind: 'expired', ...(transitioned ? { handoff: current } : {}) };
      }
      if (current.status === 'completed') {
        throw new RelayStoreError('INVALID_TRANSITION', "Cannot revoke handoff in terminal state 'completed'.");
      }

      host.prepare(`
        UPDATE relay_l1_threads
        SET policy_epoch = policy_epoch + 1, updated_at_ms = ?
        WHERE namespace_id = ? AND thread_id = ?
      `).run(nowMs, current.namespace_id, current.thread_id);

      let revokedTo = false;
      if (opts?.revokeToGrant && current.to_grant_id) {
        const rev = host.revokeGrantInTx(current.to_grant_id, nowMs);
        if (rev.found) {
          revokedTo = true;
          notifyRevokeInfo = { grantId: rev.grant_id, tokenSha: rev.token_sha256 };
        }
      }

      host.prepare(`
        UPDATE relay_l1_handoffs
        SET status = 'revoked', revoked_at_ms = ?, updated_at_ms = ?, reason = COALESCE(?, reason)
        WHERE handoff_id = ? AND status = 'active'
      `).run(nowMs, nowMs, cleanReason, cleanId);

      // Return queued/leased asks held by the revoked recipient back to the original sender (without cancelling asks the sender sent to the recipient)
      reclaimHandoffAsksInTx(host, {
        namespaceId: current.namespace_id,
        threadId: current.thread_id,
        senderCanonical: String(row.recipient_canonical),
        recipientDisplay: current.sender_agent_id,
        recipientCanonical: String(row.sender_canonical),
        effectiveRunId: current.run_id,
        nowMs,
        cancelSelfLoops: false,
      });

      const updated = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ?').get(cleanId) as Record<string, unknown>;
      return { kind: 'revoked', result: { handoff: rowToHandoffRecord(updated, nowMs), already_revoked: false, revoked_to_grant: revokedTo } };
    });

    if (txOutcome.kind === 'expired') {
      if (txOutcome.handoff) emitHandoffExpiredAudit(host, txOutcome.handoff);
      throw new RelayStoreError('INVALID_TRANSITION', "Cannot revoke handoff in terminal state 'expired'.");
    }
    const outcome = txOutcome.result;

    if (notifyRevokeInfo) {
      const info = notifyRevokeInfo as { grantId: string; tokenSha: string };
      host.notifyRevoked(info.grantId, info.tokenSha);
    }

    host.emitAudit({
      namespace_id: outcome.handoff.namespace_id,
      agent_id: outcome.handoff.sender_agent_id,
      worker_id: outcome.handoff.worker_id ?? outcome.handoff.recipient_agent_id,
      sender_agent_id: outcome.handoff.sender_agent_id,
      recipient_agent_id: outcome.handoff.recipient_agent_id,
      grant_id: outcome.handoff.to_grant_id ?? outcome.handoff.from_grant_id ?? 'admin',
      token_sha256: '0'.repeat(64),
      tool: 'admin/handoff/revoke',
      outcome: 'allow',
      status: 200,
      code: outcome.already_revoked ? 'ALREADY_REVOKED' : 'REVOKED',
      latency_ms: Math.max(0, Date.now() - startedMs),
      peer_exchange_id: outcome.handoff.handoff_id,
      thread_id: outcome.handoff.thread_id,
      policy_epoch: outcome.handoff.policy_epoch,
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(outcome.handoff.run_id ? { run_id: outcome.handoff.run_id } : {}),
      ...(outcome.handoff.assignment_id ? { assignment_id: outcome.handoff.assignment_id } : {}),
    });

    return outcome;
  }

export function completeHandoffOp(host: RelayStoreHandoffHost, handoffId: string, opts?: { expectedEpoch?: number }): RelayHandoffRecord {
    const startedMs = Date.now();
    const nowMs = host.nowFn();
    const cleanId = validateUrlSegmentIdentifier(handoffId, 'handoff_id');

    const txOutcome = host.runInImmediateTx((): { kind: 'expired'; handoff?: RelayHandoffRecord } | { kind: 'completed'; handoff: RelayHandoffRecord } => {
      const row = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ? LIMIT 1')
        .get(cleanId) as Record<string, unknown> | null;
      if (!row) throw new RelayStoreError('NOT_FOUND', 'Handoff not found.');
      const current = rowToHandoffRecord(row, nowMs);
      if (current.status === 'expired') {
        let transitioned = false;
        if (String(row.status) === 'active') {
          host.prepare("UPDATE relay_l1_handoffs SET status = 'expired', updated_at_ms = ? WHERE handoff_id = ?").run(nowMs, cleanId);
          transitioned = true;
        }
        return { kind: 'expired', ...(transitioned ? { handoff: current } : {}) };
      }
      if (current.status !== 'active') {
        throw new RelayStoreError('INVALID_TRANSITION', `Cannot complete handoff in state '${current.status}'.`);
      }
      if (opts?.expectedEpoch !== undefined && current.policy_epoch !== opts.expectedEpoch) {
        host.rejections.total_rejected++;
        host.rejections.stale_epoch_rejected++;
        throw new RelayStoreError('STALE_EPOCH', 'Handoff policy_epoch does not match expectedEpoch.');
      }
      const threadRow = host.prepare('SELECT policy_epoch, expires_at_ms FROM relay_l1_threads WHERE namespace_id = ? AND thread_id = ? LIMIT 1')
        .get(current.namespace_id, current.thread_id) as { policy_epoch?: number; expires_at_ms?: number } | null;
      if (!threadRow || Number(threadRow.expires_at_ms) <= nowMs || Number(threadRow.policy_epoch) !== current.policy_epoch) {
        host.rejections.total_rejected++;
        host.rejections.stale_epoch_rejected++;
        throw new RelayStoreError('STALE_EPOCH', 'Thread policy_epoch has advanced past handoff epoch.');
      }
      if (current.to_grant_id) {
        const recipientCanonical = normalizePeerAgentId(current.recipient_agent_id, 'recipient_agent_id').canonical;
        const toGrant = host.verifyActiveGrantForPeerInTx(current.to_grant_id, current.namespace_id, recipientCanonical, nowMs);
        if (toGrant.run_id !== current.run_id) {
          throw new RelayStoreError('DENIED', 'Handoff to_grant_id run_id no longer matches handoff.');
        }
      }
      host.prepare(`
        UPDATE relay_l1_handoffs
        SET status = 'completed', completed_at_ms = ?, updated_at_ms = ?
        WHERE handoff_id = ? AND status = 'active'
      `).run(nowMs, nowMs, cleanId);
      const updated = host.prepare('SELECT * FROM relay_l1_handoffs WHERE handoff_id = ?').get(cleanId) as Record<string, unknown>;
      return { kind: 'completed', handoff: rowToHandoffRecord(updated, nowMs) };
    });

    if (txOutcome.kind === 'expired') {
      if (txOutcome.handoff) emitHandoffExpiredAudit(host, txOutcome.handoff);
      throw new RelayStoreError('INVALID_TRANSITION', "Cannot complete handoff in state 'expired'.");
    }
    const completed = txOutcome.handoff;

    host.emitAudit({
      namespace_id: completed.namespace_id,
      agent_id: completed.recipient_agent_id,
      worker_id: completed.worker_id ?? completed.recipient_agent_id,
      sender_agent_id: completed.sender_agent_id,
      recipient_agent_id: completed.recipient_agent_id,
      grant_id: completed.to_grant_id ?? completed.from_grant_id ?? 'admin',
      token_sha256: '0'.repeat(64),
      tool: 'admin/handoff/complete',
      outcome: 'allow',
      status: 200,
      code: 'OK',
      latency_ms: Math.max(0, Date.now() - startedMs),
      peer_exchange_id: completed.handoff_id,
      thread_id: completed.thread_id,
      policy_epoch: completed.policy_epoch,
      ...(completed.run_id ? { run_id: completed.run_id } : {}),
      ...(completed.assignment_id ? { assignment_id: completed.assignment_id } : {}),
    });

    return completed;
  }


export function verifyLevel1Participation(input: VerifyLevel1ParticipationInput): Level1ParticipationVerdict {
  const reasons: string[] = [];
  const runRecords = input.audit_records.filter(r => r.run_id === input.run_id);
  const chain = verifyAuditReceiptChain(runRecords, {
    ...(input.hmac_secret !== undefined ? { hmacSecret: input.hmac_secret } : {}),
  });

  if (input.expected_workers.length === 0) reasons.push('no_expected_workers');
  const distinctExpected = new Set(input.expected_workers.map(w => w.worker_id.trim().toLowerCase()));
  if (distinctExpected.size < input.expected_workers.length) reasons.push('duplicate_expected_worker_id');
  if (runRecords.length === 0) reasons.push('no_audit_records_for_run');
  if (!chain.ok) reasons.push('audit_chain_invalid');
  if (!Number.isSafeInteger(input.dropped_for_run) || input.dropped_for_run !== 0) reasons.push('audit_drops_detected');

  const distinctSources = new Set<string>();
  const peerPairs = new Set<string>();
  let rejectedSelfPeerCount = 0;
  const validAsks = new Map<string, {
    namespaceId: string;
    sender: string;
    currentOwner: string | null;
    grantId: string;
    threadId?: string;
  }>();
  type ActiveHandoff = { namespaceId: string; threadId: string; from: string; to: string; active: boolean };
  const activeHandoffByThread = new Map<string, ActiveHandoff>();
  const seenHandoffIds = new Set<string>();
  const handoffById = new Map<string, ActiveHandoff>();
  const completedReplies = new Map<string, { sender: string; recipient: string; grantId: string; threadId?: string }>();

  const hasValidGrantId = (grantId: string | undefined): boolean =>
    typeof grantId === 'string' &&
    grantId.length > 0 &&
    grantId !== 'unknown' &&
    grantId !== 'unbound' &&
    grantId !== 'admin';

  // Single causal pass: track each open ask's authoritative currentOwner across handoff create, supersession, and revoke
  for (let idx = 0; idx < runRecords.length; idx++) {
    const r = runRecords[idx]!;
    if (r.code === 'SELF_PEER_FORBIDDEN') rejectedSelfPeerCount++;
    if (r.ok && r.outcome === 'allow' && hasValidGrantId(r.grant_id) && SCOPED_ALLOWED_READ_OPS.has(r.tool) && r.gbrain_source_id) {
      distinctSources.add(r.gbrain_source_id);
    }
    if (
      r.ok &&
      r.outcome === 'allow' &&
      r.tool === 'relay/ask' &&
      r.sender_agent_id &&
      r.recipient_agent_id &&
      r.peer_exchange_id &&
      hasValidGrantId(r.grant_id)
    ) {
      const s = r.sender_agent_id.trim().toLowerCase();
      const d = r.recipient_agent_id.trim().toLowerCase();
      const actor = r.agent_id.trim().toLowerCase();
      if (s.length > 0 && d.length > 0 && s !== d && actor === s && !validAsks.has(r.peer_exchange_id)) {
        validAsks.set(r.peer_exchange_id, {
          namespaceId: r.namespace_id,
          sender: s,
          currentOwner: d,
          grantId: r.grant_id,
          ...(r.thread_id ? { threadId: r.thread_id } : {}),
        });
      }
    } else if (
      r.ok &&
      r.outcome === 'allow' &&
      r.tool === 'admin/handoff/create' &&
      r.code !== 'IDEMPOTENT_REPLAY' &&
      r.thread_id &&
      r.sender_agent_id &&
      r.recipient_agent_id &&
      (!r.peer_exchange_id || !seenHandoffIds.has(r.peer_exchange_id))
    ) {
      const fromPeer = r.sender_agent_id.trim().toLowerCase();
      const toPeer = r.recipient_agent_id.trim().toLowerCase();
      if (fromPeer.length > 0 && toPeer.length > 0 && fromPeer !== toPeer) {
        const key = `${r.namespace_id}\0${r.thread_id}`;
        const reclaimPeers = new Set<string>([fromPeer]);
        const prevActive = activeHandoffByThread.get(key);
        if (prevActive && prevActive.active) {
          prevActive.active = false;
          if (prevActive.to !== toPeer) reclaimPeers.add(prevActive.to);
        }
        const nextHandoff: ActiveHandoff = {
          namespaceId: r.namespace_id,
          threadId: r.thread_id,
          from: fromPeer,
          to: toPeer,
          active: true,
        };
        activeHandoffByThread.set(key, nextHandoff);
        if (r.peer_exchange_id) {
          seenHandoffIds.add(r.peer_exchange_id);
          handoffById.set(r.peer_exchange_id, nextHandoff);
        }
        for (const [askId, ask] of validAsks) {
          if (completedReplies.has(askId)) continue;
          if (ask.namespaceId !== r.namespace_id || ask.threadId !== r.thread_id) continue;
          if (ask.currentOwner !== null && reclaimPeers.has(ask.currentOwner)) {
            ask.currentOwner = ask.sender === toPeer ? null : toPeer;
          }
        }
      }
    } else if (
      r.ok &&
      r.outcome === 'allow' &&
      (r.tool === 'admin/handoff/complete' || r.tool === 'admin/handoff/expire') &&
      r.peer_exchange_id
    ) {
      const handoff = handoffById.get(r.peer_exchange_id);
      if (handoff && handoff.active && handoff.namespaceId === r.namespace_id) {
        handoff.active = false;
        const key = `${handoff.namespaceId}\0${handoff.threadId}`;
        if (activeHandoffByThread.get(key) === handoff) {
          activeHandoffByThread.delete(key);
        }
      }
    } else if (
      r.ok &&
      r.outcome === 'allow' &&
      r.tool === 'admin/handoff/revoke' &&
      r.code !== 'ALREADY_REVOKED' &&
      r.peer_exchange_id
    ) {
      const handoff = handoffById.get(r.peer_exchange_id);
      if (handoff && handoff.active && handoff.namespaceId === r.namespace_id) {
        handoff.active = false;
        const key = `${handoff.namespaceId}\0${handoff.threadId}`;
        if (activeHandoffByThread.get(key) === handoff) {
          activeHandoffByThread.delete(key);
        }
        for (const [askId, ask] of validAsks) {
          if (completedReplies.has(askId)) continue;
          if (ask.namespaceId !== handoff.namespaceId || ask.threadId !== handoff.threadId) continue;
          if (ask.currentOwner === handoff.to && ask.sender !== handoff.from) {
            ask.currentOwner = handoff.from;
          }
        }
      }
    } else if (
      r.ok &&
      r.outcome === 'allow' &&
      r.tool === 'relay/reply' &&
      r.sender_agent_id &&
      r.recipient_agent_id &&
      r.peer_exchange_id &&
      hasValidGrantId(r.grant_id)
    ) {
      const s = r.sender_agent_id.trim().toLowerCase();
      const d = r.recipient_agent_id.trim().toLowerCase();
      const actor = r.agent_id.trim().toLowerCase();
      if (s.length === 0 || d.length === 0 || s === d || actor !== d) continue;
      if (completedReplies.has(r.peer_exchange_id)) continue;
      const pairedAsk = validAsks.get(r.peer_exchange_id);
      if (!pairedAsk) continue;
      if (pairedAsk.namespaceId !== r.namespace_id) continue;
      if (pairedAsk.sender !== s || pairedAsk.grantId === r.grant_id) continue;
      if (pairedAsk.threadId && r.thread_id && pairedAsk.threadId !== r.thread_id) continue;
      if (pairedAsk.currentOwner !== d) continue;
      const effectiveThreadId = pairedAsk.threadId ?? r.thread_id;
      const pair = s < d ? `${s}<->${d}` : `${d}<->${s}`;
      peerPairs.add(pair);
      completedReplies.set(r.peer_exchange_id, {
        sender: s,
        recipient: d,
        grantId: r.grant_id,
        ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      });
    }
  }

  const workers: WorkerParticipationEvidence[] = [];
  let verifiedWorkers = 0;

  for (const expected of input.expected_workers) {
    const wNorm = expected.worker_id.trim().toLowerCase();
    const expectedAgentNorm = expected.agent_id ? expected.agent_id.trim().toLowerCase() : null;
    const wRecords = runRecords.filter(r => {
      if (r.worker_id.trim().toLowerCase() !== wNorm) return false;
      if (r.assignment_id !== expected.assignment_id) return false;
      if (!hasValidGrantId(r.grant_id)) return false;
      if (expectedAgentNorm && r.agent_id.trim().toLowerCase() !== expectedAgentNorm) return false;
      return true;
    });
    const brainLookups = wRecords.filter(r => r.ok && r.outcome === 'allow' && SCOPED_ALLOWED_READ_OPS.has(r.tool));
    const verifiedExchangeIds = new Set<string>();
    for (const r of wRecords) {
      if (!r.ok || r.outcome !== 'allow' || !r.peer_exchange_id || !r.sender_agent_id || !r.recipient_agent_id) continue;
      const s = r.sender_agent_id.trim().toLowerCase();
      const d = r.recipient_agent_id.trim().toLowerCase();
      const actor = r.agent_id.trim().toLowerCase();
      if (s.length === 0 || d.length === 0 || s === d) continue;
      const pairedReply = completedReplies.get(r.peer_exchange_id);
      if (!pairedReply) continue;
      if (r.tool === 'relay/reply' && actor === d && pairedReply.sender === s && pairedReply.recipient === d && pairedReply.grantId === r.grant_id) {
        verifiedExchangeIds.add(r.peer_exchange_id);
      } else if (r.tool === 'relay/ask' && actor === s && pairedReply.sender === s && pairedReply.recipient !== s) {
        verifiedExchangeIds.add(r.peer_exchange_id);
      }
    }
    const wSources = new Set<string>();
    for (const r of brainLookups) {
      if (r.gbrain_source_id) wSources.add(r.gbrain_source_id);
    }

    const missing: string[] = [];
    if (brainLookups.length === 0) missing.push('permitted_brain_lookup');
    if (verifiedExchangeIds.size === 0) missing.push('distinct_peer_exchange');
    if (expected.expected_source_ids) {
      for (const reqSrc of expected.expected_source_ids) {
        if (!wSources.has(reqSrc)) missing.push(`source:${reqSrc}`);
      }
    }

    const ok = missing.length === 0;
    if (ok) verifiedWorkers++;
    workers.push({
      worker_id: expected.worker_id,
      assignment_id: expected.assignment_id,
      brain_lookup_count: brainLookups.length,
      distinct_peer_exchange_count: verifiedExchangeIds.size,
      sources_read: [...wSources].sort(),
      ok,
      missing,
    });
  }

  if (verifiedWorkers < input.expected_workers.length) {
    reasons.push('incomplete_worker_participation');
  }
  const minSources = input.required_distinct_sources ?? 2;
  if (!Number.isSafeInteger(minSources) || minSources < 0 || distinctSources.size < minSources) {
    reasons.push('insufficient_distinct_sources');
  }

  return {
    ok: reasons.length === 0,
    run_id: input.run_id,
    chain,
    dropped_for_run: input.dropped_for_run,
    distinct_workers_verified: verifiedWorkers,
    distinct_sources_read: [...distinctSources].sort(),
    unique_peer_relationships: peerPairs.size,
    rejected_self_peer_count: rejectedSelfPeerCount,
    workers,
    reasons,
  };
}
