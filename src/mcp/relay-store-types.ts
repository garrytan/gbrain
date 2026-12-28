/**
 * Public contracts, row mappers, and shared validation helpers for Level 1 RelayStore
 * (MR-279104 M1B / GST-6802).
 */
import type { AuditChainVerificationResult, RelayAuditRecord, RelayAuditSink, RelayAuditSinkStats } from './audit-receipts.ts';
import { RelayStoreError } from './relay-store-schema.ts';
import type { ScopedAttemptBudget } from './scope-grant-store.ts';
import type { ScopedCapabilityGrant } from './scope-middleware.ts';

export type RelayAskStatus = 'queued' | 'leased' | 'answered' | 'withheld' | 'denied' | 'expired' | 'cancelled';
export type RelayReplyTerminalStatus = 'answered' | 'withheld' | 'denied';
export type RelayHandoffStatus = 'active' | 'completed' | 'revoked' | 'expired';

export interface RelayA2aEnvelope {
  untrusted: true;
  envelope_version: 'a2a-v1';
  sender_agent_id: string;
  recipient_agent_id: string;
  thread_id: string;
  epoch: number;
  text: string;
}

export interface RelayGrantView {
  grant_id: string;
  token_sha256_prefix: string;
  namespace_id: string;
  agent_id: string;
  worker_id: string;
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  allowed_tools: string[];
  allowed_source_ids: string[];
  read_only: true;
  allow_owner_only: false;
  max_reads: number;
  read_timeout_ms: number;
  max_result_bytes: number;
  max_body_bytes: number;
  created_at_ms: number;
  expires_at_ms: number;
  revoked_at_ms: number | null;
  status: 'active' | 'revoked' | 'expired';
  reads_used: number;
}

export interface IssueRelayGrantInput {
  grant_id?: string;
  namespace_id: string;
  agent_id: string;
  worker_id?: string;
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  allowed_tools?: readonly string[];
  source_id?: string;
  allowed_source_ids?: readonly string[];
  allowed_participants?: readonly string[];
  allowed_slug_prefixes?: readonly string[] | null;
  allow_owner_only?: boolean;
  read_only?: boolean;
  ttl_ms?: number;
  max_reads?: number;
  read_timeout_ms?: number;
  max_result_bytes?: number;
  max_body_bytes?: number;
  idempotency_key?: string;
}

export interface IssueRelayGrantResult {
  grant: RelayGrantView;
  token: string | null;
  idempotent_replay: boolean;
}

export interface ListRelayGrantsFilter {
  namespace_id?: string;
  run_id?: string;
  assignment_id?: string;
  worker_id?: string;
  agent_id?: string;
  include_revoked?: boolean;
  include_expired?: boolean;
  cursor?: string;
  limit?: number;
}

export interface ListRelayGrantsPage {
  grants: RelayGrantView[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface RevokeRelayGrantResult {
  grant_id: string;
  revoked: boolean;
  already_revoked: boolean;
  revoked_at_ms: number;
}

export interface RelayAskRecord {
  ask_id: string;
  enqueue_seq: number;
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  step_id: string;
  idempotency_key: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  sender_grant_id: string | null;
  recipient_grant_id: string | null;
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  worker_id?: string;
  status: RelayAskStatus;
  epoch: number;
  fail_count: number;
  max_fail_count: number;
  lease_holder: string | null;
  lease_grant_id: string | null;
  lease_expires_at_ms: number | null;
  deadline_ms: number;
  expires_at_ms: number;
  question_text: string;
  question_sha256: string;
  reply_text: string | null;
  reply_sha256: string | null;
  reply_envelope: RelayA2aEnvelope | null;
  source_ids: string[] | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface CreateRelayAskInput {
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  step_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  sender_grant_id?: string;
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  worker_id?: string;
  question: string;
  source_ids?: readonly string[];
  deadline_ms?: number;
  ttl_ms?: number;
  max_fail_count?: number;
}

export interface CreateRelayAskResult {
  ask: RelayAskRecord;
  idempotent_replay: boolean;
}

export interface LeaseRelayAskInput {
  namespace_id: string;
  recipient_agent_id: string;
  recipient_grant_id?: string;
  thread_id?: string;
  lease_ms?: number;
}

export interface ReplyRelayAskInput {
  namespace_id: string;
  ask_id: string;
  responder_agent_id: string;
  responder_grant_id?: string;
  expected_epoch: number;
  status: RelayReplyTerminalStatus;
  text: string;
}

export interface ReplyRelayAskResult {
  ask: RelayAskRecord;
}

export interface ListRelayAsksFilter {
  namespace_id: string;
  thread_id?: string;
  status?: RelayAskStatus;
  run_id?: string;
  limit?: number;
}

export interface RelayThreadRecord {
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  policy_epoch: number;
  state: Record<string, unknown> | null;
  state_sha256: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  expires_at_ms: number;
}

export interface PutRelayThreadStateInput {
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  expected_epoch: number;
  state: Record<string, unknown>;
  ttl_ms?: number;
}

export interface RelayHandoffRecord {
  handoff_id: string;
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  from_grant_id: string | null;
  to_grant_id: string | null;
  run_id?: string;
  assignment_id?: string;
  worker_id?: string;
  status: RelayHandoffStatus;
  policy_epoch: number;
  checkpoint: Record<string, unknown> | null;
  checkpoint_sha256: string | null;
  reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  expires_at_ms: number;
  revoked_at_ms: number | null;
  completed_at_ms: number | null;
}

export interface CreateRelayHandoffInput {
  namespace_id: string;
  thread_id: string;
  logical_task_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  from_grant_id?: string;
  to_grant_id?: string;
  revoke_from_grant?: boolean;
  run_id?: string;
  assignment_id?: string;
  worker_id?: string;
  expected_epoch?: number;
  ttl_ms?: number;
  idempotency_key?: string;
  checkpoint?: Record<string, unknown>;
  reason?: string;
}

export interface CreateRelayHandoffResult {
  handoff: RelayHandoffRecord;
  revoked_from_grant: boolean;
  reclaimed_asks: number;
  idempotent_replay: boolean;
}

export type RelayHandoffSummary = Omit<RelayHandoffRecord, 'checkpoint'> & {
  has_checkpoint: boolean;
};

export interface ListRelayHandoffsFilter {
  namespace_id?: string;
  thread_id?: string;
  run_id?: string;
  status?: RelayHandoffStatus;
  cursor?: string;
  limit?: number;
}

export interface ListRelayHandoffsPage {
  handoffs: RelayHandoffRecord[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface RevokeRelayHandoffResult {
  handoff: RelayHandoffRecord;
  already_revoked: boolean;
  revoked_to_grant: boolean;
}

export interface RelayRejectionCounters {
  total_rejected: number;
  self_peer_rejected: number;
  secret_blocked: number;
  stale_epoch_rejected: number;
  idempotency_conflict: number;
  capacity_rejected: number;
}

export interface RelayStoreStats {
  grants_total: number;
  grants_active: number;
  asks_total: number;
  handoffs_total: number;
  rejections: RelayRejectionCounters;
  audit?: ReturnType<RelayAuditSink['stats']>;
}

export interface CreateRelayStoreOptions {
  dbPath: string;
  auditSink?: RelayAuditSink;
  budget?: ScopedAttemptBudget;
  now?: () => number;
  extraSecretNeedles?: readonly string[];
  adminTokenSha256?: string;
  quotas?: { maxPerNamespace?: number; maxPerPrincipal?: number; maxGlobal?: number };
  maxPayloadBytes?: number;
  maxFailCount?: number;
  defaultLeaseMs?: number;
  defaultAskDedupTtlMs?: number;
  forbiddenDbPaths?: readonly string[];
}

export function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try { return JSON.parse(raw) as T; } catch { /* silent-read-ok: corrupted column falls back to null */ return null; }
}

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validatePositiveIntInRange(raw: unknown, field: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new RelayStoreError('INVALID_INPUT', `${field} must be between ${min} and ${max}.`);
  }
  return Math.floor(raw);
}

export function rowToScopedGrant(row: Record<string, unknown>): ScopedCapabilityGrant {
  const allowedTools = parseJsonOrNull<string[]>(row.allowed_tools_json) ?? [];
  const allowedSourceIds = parseJsonOrNull<string[]>(row.allowed_source_ids_json) ?? [];
  const allowedParticipants = parseJsonOrNull<string[]>(row.allowed_participants_json);
  return {
    grant_id: String(row.grant_id),
    token_sha256: String(row.token_sha256).toLowerCase(),
    namespace_id: String(row.namespace_id),
    agent_id: String(row.agent_id),
    worker_id: String(row.worker_id ?? row.agent_id),
    ...(row.run_id != null ? { run_id: String(row.run_id) } : {}),
    ...(row.assignment_id != null ? { assignment_id: String(row.assignment_id) } : {}),
    ...(row.question_id != null ? { question_id: String(row.question_id) } : {}),
    allowed_tools: allowedTools,
    allowed_source_ids: allowedSourceIds,
    ...(allowedParticipants ? { allowed_participants: allowedParticipants } : {}),
    read_only: true,
    allow_owner_only: false,
    expires_at_ms: Number(row.expires_at_ms),
    revoked_at_ms: row.revoked_at_ms == null ? null : Number(row.revoked_at_ms),
    max_reads: Number(row.max_reads),
    read_timeout_ms: Number(row.read_timeout_ms),
    max_result_bytes: Number(row.max_result_bytes),
    max_body_bytes: Number(row.max_body_bytes),
  };
}

export function rowToAskRecord(row: Record<string, unknown>, nowMs?: number): RelayAskRecord {
  const deadlineMs = Number(row.deadline_ms);
  let status = String(row.status) as RelayAskStatus;
  let leaseHolder = row.lease_holder == null ? null : String(row.lease_holder);
  let leaseGrantId = row.lease_grant_id == null ? null : String(row.lease_grant_id);
  let leaseExpiresAtMs = row.lease_expires_at_ms == null ? null : Number(row.lease_expires_at_ms);
  const failCount = Number(row.fail_count);
  const maxFailCount = Number(row.max_fail_count);
  const isPoisonPillExpired =
    nowMs !== undefined &&
    status === 'leased' &&
    leaseExpiresAtMs !== null &&
    leaseExpiresAtMs <= nowMs &&
    failCount + 1 >= maxFailCount;
  if (nowMs !== undefined && (((status === 'queued' || status === 'leased') && deadlineMs <= nowMs) || isPoisonPillExpired)) {
    status = 'expired';
    leaseHolder = null;
    leaseGrantId = null;
    leaseExpiresAtMs = null;
  }
  return {
    ask_id: String(row.ask_id),
    enqueue_seq: Number(row.enqueue_seq),
    namespace_id: String(row.namespace_id),
    thread_id: String(row.thread_id),
    logical_task_id: String(row.logical_task_id),
    step_id: String(row.step_id),
    idempotency_key: String(row.idempotency_key),
    sender_agent_id: String(row.sender_agent_id),
    recipient_agent_id: String(row.recipient_agent_id),
    sender_grant_id: row.sender_grant_id == null ? null : String(row.sender_grant_id),
    recipient_grant_id: row.recipient_grant_id == null ? null : String(row.recipient_grant_id),
    ...(row.run_id != null ? { run_id: String(row.run_id) } : {}),
    ...(row.assignment_id != null ? { assignment_id: String(row.assignment_id) } : {}),
    ...(row.question_id != null ? { question_id: String(row.question_id) } : {}),
    ...(row.worker_id != null ? { worker_id: String(row.worker_id) } : {}),
    status,
    epoch: Number(row.epoch),
    fail_count: Number(row.fail_count),
    max_fail_count: Number(row.max_fail_count),
    lease_holder: leaseHolder,
    lease_grant_id: leaseGrantId,
    lease_expires_at_ms: leaseExpiresAtMs,
    deadline_ms: deadlineMs,
    expires_at_ms: Number(row.expires_at_ms),
    question_text: String(row.question_text),
    question_sha256: String(row.question_sha256),
    reply_text: row.reply_text == null ? null : String(row.reply_text),
    reply_sha256: row.reply_sha256 == null ? null : String(row.reply_sha256),
    reply_envelope: parseJsonOrNull<RelayA2aEnvelope>(row.reply_envelope_json),
    source_ids: parseJsonOrNull<string[]>(row.source_ids_json),
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
  };
}

export function rowToThreadRecord(row: Record<string, unknown>): RelayThreadRecord {
  return {
    namespace_id: String(row.namespace_id),
    thread_id: String(row.thread_id),
    logical_task_id: String(row.logical_task_id),
    policy_epoch: Number(row.policy_epoch),
    state: parseJsonOrNull<Record<string, unknown>>(row.state_json),
    state_sha256: row.state_sha256 == null ? null : String(row.state_sha256),
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
    expires_at_ms: Number(row.expires_at_ms),
  };
}

export function rowToHandoffRecord(row: Record<string, unknown>, nowMs: number): RelayHandoffRecord {
  let status = String(row.status) as RelayHandoffStatus;
  const expiresAt = Number(row.expires_at_ms);
  if (status === 'active' && expiresAt <= nowMs) status = 'expired';
  return {
    handoff_id: String(row.handoff_id),
    namespace_id: String(row.namespace_id),
    thread_id: String(row.thread_id),
    logical_task_id: String(row.logical_task_id),
    sender_agent_id: String(row.sender_agent_id),
    recipient_agent_id: String(row.recipient_agent_id),
    from_grant_id: row.from_grant_id == null ? null : String(row.from_grant_id),
    to_grant_id: row.to_grant_id == null ? null : String(row.to_grant_id),
    ...(row.run_id != null ? { run_id: String(row.run_id) } : {}),
    ...(row.assignment_id != null ? { assignment_id: String(row.assignment_id) } : {}),
    ...(row.worker_id != null ? { worker_id: String(row.worker_id) } : {}),
    status,
    policy_epoch: Number(row.policy_epoch),
    checkpoint: parseJsonOrNull<Record<string, unknown>>(row.checkpoint_json),
    checkpoint_sha256: row.checkpoint_sha256 == null ? null : String(row.checkpoint_sha256),
    reason: row.reason == null ? null : String(row.reason),
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
    expires_at_ms: expiresAt,
    revoked_at_ms: row.revoked_at_ms == null ? null : Number(row.revoked_at_ms),
    completed_at_ms: row.completed_at_ms == null ? null : Number(row.completed_at_ms),
  };
}

export interface ExpectedLevel1Worker {
  worker_id: string;
  assignment_id: string;
  agent_id?: string;
  expected_source_ids?: readonly string[];
}

export interface VerifyLevel1ParticipationInput {
  run_id: string;
  expected_workers: readonly ExpectedLevel1Worker[];
  required_distinct_sources?: number;
  audit_records: readonly RelayAuditRecord[];
  dropped_for_run: number;
  hmac_secret?: string | Buffer;
}

export interface WorkerParticipationEvidence {
  worker_id: string;
  assignment_id: string;
  brain_lookup_count: number;
  distinct_peer_exchange_count: number;
  sources_read: string[];
  ok: boolean;
  missing: string[];
}

export interface Level1ParticipationVerdict {
  ok: boolean;
  run_id: string;
  chain: AuditChainVerificationResult;
  dropped_for_run: number;
  distinct_workers_verified: number;
  distinct_sources_read: string[];
  unique_peer_relationships: number;
  rejected_self_peer_count: number;
  workers: WorkerParticipationEvidence[];
  reasons: string[];
}
