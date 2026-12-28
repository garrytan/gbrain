/**
 * Ask / Exchange FSM operations for Level 1 RelayStore (MR-279104 M1B / GST-6802).
 * Enforces distinct peers, run_id & lease_grant_id isolation, commit-before-throw
 * deadline expiry, responder-attributed audit receipts, and bounded quotas.
 */
import { randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { computeExcerptSha256, type RelayAuditSink } from './audit-receipts.ts';
import {
  assertDistinctPeers,
  clampListLimit,
  computeCanonicalHash,
  computeServerIdempotencyKey,
  normalizePeerAgentId,
  RELAY_L1_MAX_ASK_TTL_MS,
  RELAY_L1_MAX_LEASE_MS,
  RELAY_L1_MAX_SOURCES_PER_GRANT,
  RELAY_L1_MIN_LEASE_MS,
  RELAY_L1_MIN_TTL_MS,
  RelayStoreError,
  validateOptionalSafeIdentifier,
  validateSafeIdentifier,
} from './relay-store-schema.ts';
import {
  generateOpaqueId128,
  grantAllowedSources,
  type ScopedCapabilityGrant,
} from './scope-middleware.ts';
import {
  rowToAskRecord,
  validatePositiveIntInRange,
  type CreateRelayAskInput,
  type CreateRelayAskResult,
  type LeaseRelayAskInput,
  type ListRelayAsksFilter,
  type RelayA2aEnvelope,
  type RelayAskRecord,
  type RelayAskStatus,
  type RelayRejectionCounters,
  type ReplyRelayAskInput,
  type ReplyRelayAskResult,
} from './relay-store-types.ts';

const TERMINAL_ASK_STATUSES = new Set<RelayAskStatus>(['answered', 'withheld', 'denied', 'expired', 'cancelled']);

export interface RelayStoreAsksHost {
  nowFn(): number;
  maxPayloadBytes: number;
  defaultMaxFailCount: number;
  defaultLeaseMs: number;
  defaultAskDedupTtlMs: number;
  maxPerNamespace: number;
  maxPerPrincipal: number;
  maxGlobal: number;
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
    question_id?: string;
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
  emitAudit(entry: Parameters<RelayAuditSink['record']>[0]): void;
}

export function reclaimExpiredInTxOp(
  host: RelayStoreAsksHost,
  nowMs: number,
): { expired: number; reclaimed: number; pruned: number } {
  const expRes = host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'expired', epoch = epoch + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE status IN ('queued', 'leased') AND deadline_ms <= ?
  `).run(nowMs, nowMs);

  const poisonRes = host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'expired', epoch = epoch + 1, fail_count = fail_count + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE status = 'leased' AND lease_expires_at_ms <= ? AND (fail_count + 1) >= max_fail_count
  `).run(nowMs, nowMs);

  const reclaimRes = host.prepare(`
    UPDATE relay_l1_asks
    SET status = 'queued', epoch = epoch + 1, fail_count = fail_count + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
    WHERE status = 'leased' AND lease_expires_at_ms <= ? AND (fail_count + 1) < max_fail_count
  `).run(nowMs, nowMs);

  // P10 #5: NEVER evict unexpired records; prune ONLY expires_at_ms <= nowMs
  const pruneAsks = host.prepare('DELETE FROM relay_l1_asks WHERE expires_at_ms <= ?').run(nowMs);
  host.prepare('DELETE FROM relay_l1_threads WHERE expires_at_ms <= ?').run(nowMs);

  return {
    expired: Number(expRes.changes ?? 0) + Number(poisonRes.changes ?? 0),
    reclaimed: Number(reclaimRes.changes ?? 0),
    pruned: Number(pruneAsks.changes ?? 0),
  };
}

function resolveTrustedGrantAuditContext(
  host: RelayStoreAsksHost,
  namespaceId: string,
  agentCanonical: string | null,
  grantId: string | undefined,
): { grant_id?: string; run_id?: string; assignment_id?: string; question_id?: string; worker_id?: string } {
  if (!grantId || !agentCanonical) return {};
  const row = host.prepare(
    'SELECT namespace_id, agent_canonical, run_id, assignment_id, question_id, worker_id FROM relay_l1_grants WHERE grant_id = ? LIMIT 1',
  ).get(grantId) as Record<string, unknown> | null;
  if (!row || String(row.namespace_id) !== namespaceId || String(row.agent_canonical) !== agentCanonical) {
    return {};
  }
  return {
    grant_id: grantId,
    ...(row.run_id != null ? { run_id: String(row.run_id) } : {}),
    ...(row.assignment_id != null ? { assignment_id: String(row.assignment_id) } : {}),
    ...(row.question_id != null ? { question_id: String(row.question_id) } : {}),
    ...(row.worker_id != null ? { worker_id: String(row.worker_id) } : {}),
  };
}

export function createAskOp(host: RelayStoreAsksHost, input: CreateRelayAskInput): CreateRelayAskResult {
  const startedMs = Date.now();
  const nowMs = host.nowFn();
  const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
  const threadId = validateSafeIdentifier(input.thread_id, 'thread_id');
  const logicalTaskId = validateSafeIdentifier(input.logical_task_id, 'logical_task_id');
  const stepId = validateSafeIdentifier(input.step_id, 'step_id');
  const senderGrantId = validateOptionalSafeIdentifier(input.sender_grant_id, 'sender_grant_id');
  const declaredRunId = validateOptionalSafeIdentifier(input.run_id, 'run_id');
  const declaredAssignmentId = validateOptionalSafeIdentifier(input.assignment_id, 'assignment_id');
  const declaredQuestionId = validateOptionalSafeIdentifier(input.question_id, 'question_id');
  const declaredWorkerId = input.worker_id !== undefined ? normalizePeerAgentId(input.worker_id, 'worker_id').display : undefined;

  let peers: { sender: { display: string; canonical: string }; recipient: { display: string; canonical: string } };
  try {
    peers = assertDistinctPeers(input.sender_agent_id, input.recipient_agent_id);
  } catch (err) {
    if (err instanceof RelayStoreError && err.code === 'SELF_PEER_FORBIDDEN') {
      let senderCanonical: string | null = null;
      try {
        senderCanonical = normalizePeerAgentId(input.sender_agent_id, 'sender_agent_id').canonical;
      } catch {
        senderCanonical = null;
      }
      const trustedAudit = resolveTrustedGrantAuditContext(host, namespaceId, senderCanonical, senderGrantId);
      host.recordDistinctPeerViolation({
        namespace_id: namespaceId,
        sender_agent_id: String(input.sender_agent_id ?? ''),
        recipient_agent_id: String(input.recipient_agent_id ?? ''),
        grant_id: trustedAudit.grant_id,
        run_id: trustedAudit.run_id,
        assignment_id: trustedAudit.assignment_id,
        question_id: trustedAudit.question_id,
        worker_id: trustedAudit.worker_id,
        thread_id: threadId,
        tool: 'relay/ask',
      });
    }
    throw err;
  }

  if (typeof input.question !== 'string' || input.question.trim().length === 0) {
    throw new RelayStoreError('INVALID_INPUT', 'question must be a non-empty string.');
  }
  const qBytes = Buffer.byteLength(input.question, 'utf8');
  if (qBytes > host.maxPayloadBytes) {
    throw new RelayStoreError('PAYLOAD_TOO_LARGE', `question exceeds ${host.maxPayloadBytes} UTF-8 bytes.`);
  }

  let sourceIds: string[] | null = null;
  if (input.source_ids !== undefined) {
    if (!Array.isArray(input.source_ids)) {
      throw new RelayStoreError('INVALID_INPUT', 'source_ids must be an array.');
    }
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const s of input.source_ids) {
      const clean = validateSafeIdentifier(s, 'source_ids');
      if (clean === '__all__') throw new RelayStoreError('DENIED', '__all__ is forbidden in Level 1.');
      if (!seen.has(clean)) {
        seen.add(clean);
        if (deduped.length >= RELAY_L1_MAX_SOURCES_PER_GRANT) {
          throw new RelayStoreError('INVALID_INPUT', `source_ids exceeds maximum of ${RELAY_L1_MAX_SOURCES_PER_GRANT}.`);
        }
        deduped.push(clean);
      }
    }
    sourceIds = deduped;
  }

  const trustedAudit = resolveTrustedGrantAuditContext(host, namespaceId, peers.sender.canonical, senderGrantId);
  host.assertCleanPayload(
    {
      namespaceId,
      threadId,
      logicalTaskId,
      stepId,
      sender_agent_id: peers.sender.display,
      recipient_agent_id: peers.recipient.display,
      senderGrantId,
      declaredRunId,
      declaredAssignmentId,
      declaredQuestionId,
      declaredWorkerId,
      question: input.question,
      sourceIds,
    },
    {
      namespace_id: namespaceId,
      agent_id: peers.sender.display,
      worker_id: trustedAudit.worker_id ?? peers.sender.display,
      grant_id: trustedAudit.grant_id,
      run_id: trustedAudit.run_id,
      assignment_id: trustedAudit.assignment_id,
      tool: 'relay/ask',
    },
  );

  const ttlMs = validatePositiveIntInRange(input.ttl_ms, 'ttl_ms', RELAY_L1_MIN_TTL_MS, RELAY_L1_MAX_ASK_TTL_MS, host.defaultAskDedupTtlMs);
  if (input.deadline_ms !== undefined) {
    if (
      typeof input.deadline_ms !== 'number' ||
      !Number.isFinite(input.deadline_ms) ||
      !Number.isInteger(input.deadline_ms) ||
      input.deadline_ms <= 0 ||
      input.deadline_ms > nowMs + RELAY_L1_MAX_ASK_TTL_MS
    ) {
      throw new RelayStoreError(
        'INVALID_INPUT',
        `deadline_ms must be an integer between 1 and ${nowMs + RELAY_L1_MAX_ASK_TTL_MS}.`,
      );
    }
  }
  const deadlineMs = input.deadline_ms !== undefined ? input.deadline_ms : nowMs + Math.min(ttlMs, 60_000);
  const expiresAtMs = Math.max(deadlineMs, nowMs + ttlMs);
  const maxFailCount = validatePositiveIntInRange(input.max_fail_count, 'max_fail_count', 1, 10, host.defaultMaxFailCount);

  const outcome = host.runInImmediateTx(() => {
    reclaimExpiredInTxOp(host, nowMs);

    let boundGrant: ScopedCapabilityGrant | null = null;
    if (senderGrantId) {
      boundGrant = host.verifyActiveGrantForPeerInTx(senderGrantId, namespaceId, peers.sender.canonical, nowMs);
      if (declaredRunId !== undefined && boundGrant.run_id !== declaredRunId) {
        throw new RelayStoreError('DENIED', 'Declared run_id does not match server-bound grant.');
      }
      if (declaredAssignmentId !== undefined && boundGrant.assignment_id !== declaredAssignmentId) {
        throw new RelayStoreError('DENIED', 'Declared assignment_id does not match server-bound grant.');
      }
      if (declaredQuestionId !== undefined && boundGrant.question_id !== undefined && declaredQuestionId !== boundGrant.question_id) {
        throw new RelayStoreError('DENIED', 'Declared question_id does not match server-bound grant.');
      }
      if (sourceIds) {
        const allowed = grantAllowedSources(boundGrant);
        for (const s of sourceIds) {
          if (!allowed.has(s)) throw new RelayStoreError('DENIED', 'Declared source_id is outside grant scope.');
        }
      }
    } else if (declaredRunId !== undefined || declaredAssignmentId !== undefined) {
      throw new RelayStoreError('DENIED', 'run_id and assignment_id require a bound sender_grant_id.');
    }

    const effectiveRunId = boundGrant?.run_id;
    const effectiveAssignmentId = boundGrant?.assignment_id;
    const idempotencyKey = computeServerIdempotencyKey(namespaceId, logicalTaskId, stepId, effectiveRunId);
    const requestHash = computeCanonicalHash({
      thread_id: threadId,
      sender_canonical: peers.sender.canonical,
      recipient_canonical: peers.recipient.canonical,
      run_id: effectiveRunId ?? null,
      sender_grant_id: senderGrantId ?? null,
      question: input.question,
      source_ids: sourceIds ? [...sourceIds].sort() : null,
    });

    const existing = host.prepare(
      'SELECT * FROM relay_l1_asks WHERE namespace_id = ? AND logical_task_id = ? AND idempotency_key = ? LIMIT 1',
    ).get(namespaceId, logicalTaskId, idempotencyKey) as Record<string, unknown> | null;
    if (existing) {
      const existingRunId = existing.run_id == null ? undefined : String(existing.run_id);
      if (String(existing.request_hash) !== requestHash || existingRunId !== effectiveRunId) {
        host.rejections.total_rejected++;
        host.rejections.idempotency_conflict++;
        throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'step_id already used with different request payload.');
      }
      return { ask: rowToAskRecord(existing, nowMs), tokenSha: boundGrant?.token_sha256 ?? '0'.repeat(64), idempotent_replay: true };
    }

    if (input.deadline_ms !== undefined && input.deadline_ms <= nowMs) {
      throw new RelayStoreError(
        'INVALID_INPUT',
        `deadline_ms must be an integer between ${nowMs + 1} and ${nowMs + RELAY_L1_MAX_ASK_TTL_MS}.`,
      );
    }

    // Check quotas (per-principal, per-namespace, global) — zero unexpired eviction
    const principalRow = host.prepare(
      'SELECT COUNT(*) AS c FROM relay_l1_asks WHERE namespace_id = ? AND sender_canonical = ? AND expires_at_ms > ?',
    ).get(namespaceId, peers.sender.canonical, nowMs) as { c: number };
    const nsRow = host.prepare(
      'SELECT COUNT(*) AS c FROM relay_l1_asks WHERE namespace_id = ? AND expires_at_ms > ?',
    ).get(namespaceId, nowMs) as { c: number };
    const globalRow = host.prepare(
      'SELECT COUNT(*) AS c FROM relay_l1_asks WHERE expires_at_ms > ?',
    ).get(nowMs) as { c: number };

    if (
      Number(principalRow.c) >= host.maxPerPrincipal ||
      Number(nsRow.c) >= host.maxPerNamespace ||
      Number(globalRow.c) >= host.maxGlobal
    ) {
      host.rejections.total_rejected++;
      host.rejections.capacity_rejected++;
      const retryAfterMs = 1_000 + Math.floor(randomBytes(2).readUInt16BE(0) % 4_000);
      throw new RelayStoreError('CAPACITY_FULL', 'Relay ask capacity quota reached.', { retry_after_ms: retryAfterMs });
    }

    const askId = generateOpaqueId128();
    const effectiveQuestionId = boundGrant?.question_id ?? declaredQuestionId;
    const effectiveWorkerId = boundGrant?.worker_id ?? declaredWorkerId ?? peers.sender.display;
    const questionSha = computeExcerptSha256(input.question);

    host.prepare(`
      INSERT INTO relay_l1_asks (
        ask_id, namespace_id, thread_id, logical_task_id, step_id, idempotency_key, request_hash,
        sender_agent_id, sender_canonical, recipient_agent_id, recipient_canonical,
        sender_grant_id, recipient_grant_id, run_id, assignment_id, question_id, worker_id,
        status, epoch, fail_count, max_fail_count, lease_holder, lease_grant_id, lease_expires_at_ms,
        deadline_ms, expires_at_ms, question_text, question_sha256, reply_text, reply_sha256,
        reply_envelope_json, source_ids_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'queued', 1, 0, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    `).run(
      askId, namespaceId, threadId, logicalTaskId, stepId, idempotencyKey, requestHash,
      peers.sender.display, peers.sender.canonical, peers.recipient.display, peers.recipient.canonical,
      senderGrantId ?? null, effectiveRunId ?? null, effectiveAssignmentId ?? null, effectiveQuestionId ?? null, effectiveWorkerId,
      maxFailCount, deadlineMs, expiresAtMs, input.question, questionSha,
      sourceIds ? JSON.stringify(sourceIds) : null, nowMs, nowMs,
    );

    const inserted = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ?').get(askId) as Record<string, unknown>;
    return { ask: rowToAskRecord(inserted, nowMs), tokenSha: boundGrant?.token_sha256 ?? '0'.repeat(64), idempotent_replay: false };
  });

  host.emitAudit({
    namespace_id: namespaceId,
    agent_id: outcome.ask.sender_agent_id,
    worker_id: outcome.ask.worker_id ?? outcome.ask.sender_agent_id,
    sender_agent_id: outcome.ask.sender_agent_id,
    recipient_agent_id: outcome.ask.recipient_agent_id,
    grant_id: outcome.ask.sender_grant_id ?? 'unbound',
    token_sha256: outcome.tokenSha,
    tool: 'relay/ask',
    outcome: 'allow',
    status: outcome.idempotent_replay ? 200 : 201,
    code: outcome.idempotent_replay ? 'IDEMPOTENT_REPLAY' : 'OK',
    latency_ms: Math.max(0, Date.now() - startedMs),
    result_bytes: qBytes,
    peer_exchange_id: outcome.ask.ask_id,
    thread_id: outcome.ask.thread_id,
    ...(outcome.ask.run_id ? { run_id: outcome.ask.run_id } : {}),
    ...(outcome.ask.assignment_id ? { assignment_id: outcome.ask.assignment_id } : {}),
    ...(outcome.ask.question_id ? { question_id: outcome.ask.question_id } : {}),
  });

  return { ask: outcome.ask, idempotent_replay: outcome.idempotent_replay };
}

export function leaseAskOp(host: RelayStoreAsksHost, input: LeaseRelayAskInput): RelayAskRecord | null {
  const startedMs = Date.now();
  const nowMs = host.nowFn();
  const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
  const recipient = normalizePeerAgentId(input.recipient_agent_id, 'recipient_agent_id');
  const recipientGrantId = validateOptionalSafeIdentifier(input.recipient_grant_id, 'recipient_grant_id');
  const threadId = validateOptionalSafeIdentifier(input.thread_id, 'thread_id');
  const leaseMs = validatePositiveIntInRange(input.lease_ms, 'lease_ms', RELAY_L1_MIN_LEASE_MS, RELAY_L1_MAX_LEASE_MS, host.defaultLeaseMs);

  const res = host.runInImmediateTx(() => {
    reclaimExpiredInTxOp(host, nowMs);
    let grant: ScopedCapabilityGrant | null = null;
    if (recipientGrantId) {
      grant = host.verifyActiveGrantForPeerInTx(recipientGrantId, namespaceId, recipient.canonical, nowMs);
    }

    const clauses = [
      'namespace_id = ?',
      'recipient_canonical = ?',
      'sender_canonical <> ?',
      "status = 'queued'",
      'deadline_ms > ?',
    ];
    const params: Array<string | number> = [namespaceId, recipient.canonical, recipient.canonical, nowMs];
    if (recipientGrantId) {
      clauses.push('(sender_grant_id IS NULL OR sender_grant_id <> ?)');
      params.push(recipientGrantId);
      if (grant?.run_id) {
        clauses.push('run_id = ?');
        params.push(grant.run_id);
      } else {
        clauses.push('run_id IS NULL');
      }
    } else {
      clauses.push('run_id IS NULL');
      clauses.push('sender_grant_id IS NULL');
    }
    if (threadId) {
      clauses.push('thread_id = ?');
      params.push(threadId);
    }

    // P10 #2: equal-deadline fairness index (deadline_ms ASC, fail_count ASC, enqueue_seq ASC)
    const candidate = host.prepare(`
      SELECT * FROM relay_l1_asks
      WHERE ${clauses.join(' AND ')}
      ORDER BY deadline_ms ASC, fail_count ASC, enqueue_seq ASC
      LIMIT 1
    `).get(...params) as Record<string, unknown> | null;
    if (!candidate) return null;

    const askId = String(candidate.ask_id);
    const curEpoch = Number(candidate.epoch);
    const leaseUntil = Math.min(Number(candidate.deadline_ms), nowMs + leaseMs);
    const upd = host.prepare(`
      UPDATE relay_l1_asks
      SET status = 'leased', epoch = epoch + 1, lease_holder = ?, lease_grant_id = ?, lease_expires_at_ms = ?, updated_at_ms = ?
      WHERE ask_id = ? AND status = 'queued' AND epoch = ?
    `).run(recipient.canonical, recipientGrantId ?? null, leaseUntil, nowMs, askId, curEpoch);
    if (Number(upd.changes ?? 0) !== 1) return null;

    const leased = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ?').get(askId) as Record<string, unknown>;
    return {
      ask: rowToAskRecord(leased, nowMs),
      tokenSha: grant?.token_sha256 ?? '0'.repeat(64),
      responderWorkerId: grant?.worker_id ?? recipient.display,
      responderRunId: grant?.run_id,
      responderAssignmentId: grant?.assignment_id,
      responderQuestionId: grant?.question_id,
    };
  });

  if (!res) return null;
  host.emitAudit({
    namespace_id: namespaceId,
    agent_id: recipient.display,
    worker_id: res.responderWorkerId,
    sender_agent_id: res.ask.sender_agent_id,
    recipient_agent_id: res.ask.recipient_agent_id,
    grant_id: recipientGrantId ?? 'unbound',
    token_sha256: res.tokenSha,
    tool: 'relay/lease',
    outcome: 'allow',
    status: 200,
    code: 'OK',
    latency_ms: Math.max(0, Date.now() - startedMs),
    peer_exchange_id: res.ask.ask_id,
    thread_id: res.ask.thread_id,
    ...(res.responderRunId ?? res.ask.run_id ? { run_id: res.responderRunId ?? res.ask.run_id } : {}),
    ...(res.responderAssignmentId ? { assignment_id: res.responderAssignmentId } : {}),
    ...(res.responderQuestionId ?? res.ask.question_id ? { question_id: res.responderQuestionId ?? res.ask.question_id } : {}),
  });
  return res.ask;
}

export function replyAskOp(host: RelayStoreAsksHost, input: ReplyRelayAskInput): ReplyRelayAskResult {
  const startedMs = Date.now();
  const nowMs = host.nowFn();
  const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
  const askId = validateSafeIdentifier(input.ask_id, 'ask_id');
  const responder = normalizePeerAgentId(input.responder_agent_id, 'responder_agent_id');
  const responderGrantId = validateOptionalSafeIdentifier(input.responder_grant_id, 'responder_grant_id');

  if (input.status !== 'answered' && input.status !== 'withheld' && input.status !== 'denied') {
    throw new RelayStoreError('INVALID_INPUT', 'Reply status must be answered, withheld, or denied.');
  }
  if (typeof input.expected_epoch !== 'number' || !Number.isSafeInteger(input.expected_epoch) || input.expected_epoch < 1) {
    throw new RelayStoreError('INVALID_INPUT', 'expected_epoch must be a positive integer.');
  }
  if (typeof input.text !== 'string') {
    throw new RelayStoreError('INVALID_INPUT', 'text must be a string.');
  }
  const textBytes = Buffer.byteLength(input.text, 'utf8');
  if (textBytes > host.maxPayloadBytes) {
    throw new RelayStoreError('PAYLOAD_TOO_LARGE', `reply text exceeds ${host.maxPayloadBytes} UTF-8 bytes.`);
  }

  host.assertCleanPayload(
    { namespaceId, askId, responder_agent_id: responder.display, responderGrantId, text: input.text },
    { namespace_id: namespaceId, agent_id: responder.display, grant_id: responderGrantId, tool: 'relay/reply' },
  );

  const txResult = host.runInImmediateTx(():
    | { kind: 'expired' }
    | {
        kind: 'replied';
        ask: RelayAskRecord;
        tokenSha: string;
        responderWorkerId: string;
        responderRunId?: string;
        responderAssignmentId?: string;
        responderQuestionId?: string;
      } => {
    let grant: ScopedCapabilityGrant | null = null;
    if (responderGrantId) {
      grant = host.verifyActiveGrantForPeerInTx(responderGrantId, namespaceId, responder.canonical, nowMs);
    }

    const row = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ? AND namespace_id = ? LIMIT 1')
      .get(askId, namespaceId) as Record<string, unknown> | null;
    if (!row) throw new RelayStoreError('DENIED', 'Access denied.');

    const ask = rowToAskRecord(row);
    // Cross-run & grant-binding isolation (checked before distinct-peer/state/lease oracles and audit writes)
    const responderRunId = grant?.run_id ?? undefined;
    if (ask.run_id !== responderRunId) {
      throw new RelayStoreError('DENIED', 'Responder grant run_id does not match ask run_id.');
    }
    if (!responderGrantId && ask.sender_grant_id !== null) {
      throw new RelayStoreError('DENIED', 'Responder grant is required for grant-bound asks.');
    }

    // Enforce distinct peer at reply time too
    try {
      assertDistinctPeers(ask.sender_agent_id, responder.display, 'sender_agent_id', 'responder_agent_id');
    } catch (err) {
      if (err instanceof RelayStoreError && err.code === 'SELF_PEER_FORBIDDEN') {
        host.recordDistinctPeerViolation({
          namespace_id: namespaceId,
          sender_agent_id: ask.sender_agent_id,
          recipient_agent_id: responder.display,
          grant_id: responderGrantId ?? undefined,
          run_id: responderRunId,
          assignment_id: grant?.assignment_id,
          question_id: grant?.question_id ?? ask.question_id,
          worker_id: grant?.worker_id ?? responder.display,
          thread_id: ask.thread_id,
          ask_id: ask.ask_id,
          tool: 'relay/reply',
        });
      }
      throw err;
    }

    if (responderGrantId && ask.sender_grant_id && responderGrantId === ask.sender_grant_id) {
      host.recordDistinctPeerViolation({
        namespace_id: namespaceId,
        sender_agent_id: ask.sender_agent_id,
        recipient_agent_id: responder.display,
        grant_id: responderGrantId,
        run_id: responderRunId,
        assignment_id: grant?.assignment_id,
        question_id: grant?.question_id ?? ask.question_id,
        worker_id: grant?.worker_id ?? responder.display,
        thread_id: ask.thread_id,
        ask_id: ask.ask_id,
        tool: 'relay/reply',
      });
      throw new RelayStoreError('SELF_PEER_FORBIDDEN', 'Sender grant cannot reply to its own ask.');
    }
    const recipientCanonical = String(row.recipient_canonical);
    if (recipientCanonical !== responder.canonical && ask.lease_holder !== responder.canonical) {
      throw new RelayStoreError('DENIED', 'Responder is not authorized for this ask.');
    }

    // P10 #4: Irreversible terminal lattice (only reachable by authorized responder)
    if (TERMINAL_ASK_STATUSES.has(ask.status)) {
      throw new RelayStoreError('TERMINAL_STATE', `Ask is already in terminal state '${ask.status}'.`);
    }

    // Persist expiry BEFORE throwing so SQLite transaction commits status='expired'
    if (ask.deadline_ms <= nowMs) {
      host.prepare(`
        UPDATE relay_l1_asks
        SET status = 'expired', epoch = epoch + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE ask_id = ? AND status IN ('queued', 'leased')
      `).run(nowMs, askId);
      return { kind: 'expired' };
    }

    // Check STALE_EPOCH before active lease_grant_id oracle
    if (
      ask.status !== 'leased' ||
      ask.lease_holder !== responder.canonical ||
      ask.epoch !== input.expected_epoch ||
      (ask.lease_expires_at_ms !== null && ask.lease_expires_at_ms <= nowMs)
    ) {
      host.rejections.total_rejected++;
      host.rejections.stale_epoch_rejected++;
      throw new RelayStoreError('STALE_EPOCH', 'Ask lease or epoch is stale.');
    }

    // Bind reply to the active leasing grant so revoked lease grants cannot be bypassed by omitting responder_grant_id
    if (ask.lease_grant_id !== null && responderGrantId !== ask.lease_grant_id) {
      throw new RelayStoreError('DENIED', 'Reply grant must match the active lease grant.');
    }

    const envelope: RelayA2aEnvelope = {
      untrusted: true,
      envelope_version: 'a2a-v1',
      sender_agent_id: responder.display,
      recipient_agent_id: ask.sender_agent_id,
      thread_id: ask.thread_id,
      epoch: ask.epoch,
      text: input.text,
    };
    const replySha = computeExcerptSha256(input.text);

    // P10 #1: Atomic CAS WHERE ask_id = ? AND status = 'leased' AND epoch = ?
    const upd = host.prepare(`
      UPDATE relay_l1_asks
      SET status = ?, epoch = epoch + 1, recipient_grant_id = ?, reply_text = ?, reply_sha256 = ?,
          reply_envelope_json = ?, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
      WHERE ask_id = ? AND status = 'leased' AND epoch = ?
    `).run(
      input.status, responderGrantId ?? null, input.text, replySha, JSON.stringify(envelope), nowMs,
      askId, input.expected_epoch,
    );
    if (Number(upd.changes ?? 0) !== 1) {
      host.rejections.total_rejected++;
      host.rejections.stale_epoch_rejected++;
      throw new RelayStoreError('STALE_EPOCH', 'Concurrent ask modification detected.');
    }

    const updated = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ?').get(askId) as Record<string, unknown>;
    return {
      kind: 'replied',
      ask: rowToAskRecord(updated, nowMs),
      tokenSha: grant?.token_sha256 ?? '0'.repeat(64),
      responderWorkerId: grant?.worker_id ?? responder.display,
      responderRunId: grant?.run_id,
      responderAssignmentId: grant?.assignment_id,
      responderQuestionId: grant?.question_id,
    };
  });

  if (txResult.kind === 'expired') {
    throw new RelayStoreError('EXPIRED', 'Ask deadline has expired.');
  }

  host.emitAudit({
    namespace_id: namespaceId,
    agent_id: responder.display,
    worker_id: txResult.responderWorkerId,
    sender_agent_id: txResult.ask.sender_agent_id,
    recipient_agent_id: responder.display,
    grant_id: responderGrantId ?? 'unbound',
    token_sha256: txResult.tokenSha,
    tool: 'relay/reply',
    outcome: 'allow',
    status: 200,
    code: 'OK',
    latency_ms: Math.max(0, Date.now() - startedMs),
    result_bytes: textBytes,
    peer_exchange_id: txResult.ask.ask_id,
    thread_id: txResult.ask.thread_id,
    ...(txResult.responderRunId ?? txResult.ask.run_id ? { run_id: txResult.responderRunId ?? txResult.ask.run_id } : {}),
    ...(txResult.responderAssignmentId ? { assignment_id: txResult.responderAssignmentId } : {}),
    ...(txResult.responderQuestionId ?? txResult.ask.question_id ? { question_id: txResult.responderQuestionId ?? txResult.ask.question_id } : {}),
  });

  return { ask: txResult.ask };
}

export function cancelAskOp(host: RelayStoreAsksHost, askId: string, namespaceId: string): RelayAskRecord {
  const nowMs = host.nowFn();
  const cleanAskId = validateSafeIdentifier(askId, 'ask_id');
  const cleanNs = validateSafeIdentifier(namespaceId, 'namespace_id');
  const txResult = host.runInImmediateTx((): { kind: 'expired' } | { kind: 'cancelled'; ask: RelayAskRecord } => {
    const row = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ? AND namespace_id = ? LIMIT 1')
      .get(cleanAskId, cleanNs) as Record<string, unknown> | null;
    if (!row) throw new RelayStoreError('DENIED', 'Access denied.');
    const ask = rowToAskRecord(row);
    if (ask.status === 'cancelled') return { kind: 'cancelled', ask };
    if (TERMINAL_ASK_STATUSES.has(ask.status)) {
      throw new RelayStoreError('TERMINAL_STATE', `Ask is already in terminal state '${ask.status}'.`);
    }
    const isPoisonPillExpired =
      ask.status === 'leased' &&
      ask.lease_expires_at_ms !== null &&
      ask.lease_expires_at_ms <= nowMs &&
      ask.fail_count + 1 >= ask.max_fail_count;
    if (ask.deadline_ms <= nowMs || isPoisonPillExpired) {
      host.prepare(`
        UPDATE relay_l1_asks
        SET status = 'expired', epoch = epoch + 1,
            fail_count = CASE WHEN ? = 1 THEN fail_count + 1 ELSE fail_count END,
            lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE ask_id = ? AND status IN ('queued', 'leased')
      `).run(isPoisonPillExpired ? 1 : 0, nowMs, cleanAskId);
      return { kind: 'expired' };
    }
    host.prepare(`
      UPDATE relay_l1_asks
      SET status = 'cancelled', epoch = epoch + 1, lease_holder = NULL, lease_grant_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
      WHERE ask_id = ? AND status IN ('queued', 'leased')
    `).run(nowMs, cleanAskId);
    const updated = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ?').get(cleanAskId) as Record<string, unknown>;
    return { kind: 'cancelled', ask: rowToAskRecord(updated, nowMs) };
  });
  if (txResult.kind === 'expired') {
    throw new RelayStoreError('EXPIRED', 'Ask deadline has expired.');
  }
  return txResult.ask;
}

export function getAskOp(host: RelayStoreAsksHost, askId: string, namespaceId: string): RelayAskRecord | null {
  const nowMs = host.nowFn();
  const cleanAskId = validateSafeIdentifier(askId, 'ask_id');
  const cleanNs = validateSafeIdentifier(namespaceId, 'namespace_id');
  const row = host.prepare('SELECT * FROM relay_l1_asks WHERE ask_id = ? AND namespace_id = ? LIMIT 1')
    .get(cleanAskId, cleanNs) as Record<string, unknown> | null;
  if (!row) return null;
  return rowToAskRecord(row, nowMs);
}

export function listAsksOp(host: RelayStoreAsksHost, filter: ListRelayAsksFilter): RelayAskRecord[] {
  const nowMs = host.nowFn();
  const cleanNs = validateSafeIdentifier(filter.namespace_id, 'namespace_id');
  const limit = clampListLimit(filter.limit);
  const clauses = ['namespace_id = ?'];
  const params: Array<string | number> = [cleanNs];
  const threadId = validateOptionalSafeIdentifier(filter.thread_id, 'thread_id');
  const runId = validateOptionalSafeIdentifier(filter.run_id, 'run_id');
  if (threadId) { clauses.push('thread_id = ?'); params.push(threadId); }
  if (filter.status) {
    if (filter.status === 'queued') {
      clauses.push("status = 'queued' AND deadline_ms > ?");
      params.push(nowMs);
    } else if (filter.status === 'leased') {
      clauses.push("status = 'leased' AND deadline_ms > ? AND NOT (lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ? AND (fail_count + 1) >= max_fail_count)");
      params.push(nowMs, nowMs);
    } else if (filter.status === 'expired') {
      clauses.push("(status = 'expired' OR (status IN ('queued', 'leased') AND deadline_ms <= ?) OR (status = 'leased' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ? AND (fail_count + 1) >= max_fail_count))");
      params.push(nowMs, nowMs);
    } else {
      clauses.push('status = ?');
      params.push(filter.status);
    }
  }
  if (runId) { clauses.push('run_id = ?'); params.push(runId); }
  const rows = host.prepare(
    `SELECT * FROM relay_l1_asks WHERE ${clauses.join(' AND ')} ORDER BY enqueue_seq ASC LIMIT ?`,
  ).all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(r => rowToAskRecord(r, nowMs));
}
