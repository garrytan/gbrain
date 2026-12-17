/**
 * Public contracts, row mappers, and shared validation helpers for Level 1
 * RelayStore Scoped Grants (MR-279104 M1B PR 1/2 / GST-6802).
 */
import type { RelayAuditSink } from './audit-receipts.ts';
import { RelayStoreError } from './relay-store-schema.ts';
import type { ScopedAttemptBudget } from './scope-grant-store.ts';
import type { ScopedCapabilityGrant } from './scope-middleware.ts';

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

export interface RelayRejectionCounters {
  total_rejected: number;
  secret_blocked: number;
  idempotency_conflict: number;
}

export interface RelayStoreStats {
  grants_total: number;
  grants_active: number;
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
