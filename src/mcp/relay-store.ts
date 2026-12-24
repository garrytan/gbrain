/**
 * Durable Level 1 Relay & Handoff Store (MR-279104 M1B / GST-6802).
 *
 * Implements:
 * - Durable SQLite-backed ScopedGrantStore compatible with M1A's 4-tool scoped MCP middleware
 * - Monotonic token revocation floor (relay_l1_revoked_tokens) surviving restarts and rotations
 * - Bounded Level 1 Ask FSM with P10 invariants, lease reclaim, cross-run isolation, and poison-pill cap
 * - Atomic expected_epoch-fenced thread state & admin handoff lifecycle
 * - Strict distinct-peer enforcement (sender_agent_id !== recipient_agent_id, normalized)
 * - Secret-free payload admission via fail-closed containsRelayL1Token + relayV2Sanitize
 * - Sanitized tamper-evident audit receipts on grant, ask, handoff, and denial events
 */
import { randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { relayV2Sanitize } from '../relay-session/sanitize.ts';
import type { RelayAuditSink } from './audit-receipts.ts';
import {
  clampListLimit,
  computeCanonicalHash,
  containsRelayL1Token,
  decodeRelayCursor,
  encodeRelayCursor,
  normalizePeerAgentId,
  openHardenedRelayL1Db,
  RELAY_L1_DEFAULT_ASK_DEDUP_TTL_MS,
  RELAY_L1_DEFAULT_LEASE_MS,
  RELAY_L1_DEFAULT_MAX_FAIL_COUNT,
  RELAY_L1_DEFAULT_QUOTA_GLOBAL,
  RELAY_L1_DEFAULT_QUOTA_NAMESPACE,
  RELAY_L1_DEFAULT_QUOTA_PRINCIPAL,
  RELAY_L1_DEFAULT_TTL_MS,
  RELAY_L1_MAX_ASK_TTL_MS,
  RELAY_L1_MAX_GRANT_TTL_MS,
  RELAY_L1_MAX_LEASE_MS,
  RELAY_L1_MAX_PARTICIPANTS_PER_GRANT,
  RELAY_L1_MAX_PAYLOAD_BYTES,
  RELAY_L1_MAX_REASON_BYTES,
  RELAY_L1_MAX_SOURCES_PER_GRANT,
  RELAY_L1_MIN_LEASE_MS,
  RELAY_L1_MIN_TTL_MS,
  RelayStoreError,
  tightenRelayDbPerms,
  validateOptionalSafeIdentifier,
  validateSafeIdentifier,
  validateUrlSegmentIdentifier,
} from './relay-store-schema.ts';
import {
  cloneScopedGrant,
  ScopedAttemptBudget,
  timingSafeEqualHex,
} from './scope-grant-store.ts';
import {
  generateOpaqueId128,
  grantAllowedSources,
  hashBearerToken,
  SCOPED_ALLOWED_READ_OPS,
  SCOPED_MAX_HTTP_BODY_BYTES,
  SCOPED_MAX_MCP_READS_PER_ATTEMPT,
  SCOPED_MAX_RESULT_BYTES,
  SCOPED_READ_TIMEOUT_MS,
  validateScopedGrantPolicy,
  type ScopedCapabilityGrant,
  type ScopedGrantStore,
} from './scope-middleware.ts';
import {
  cancelAskOp,
  createAskOp,
  getAskOp,
  leaseAskOp,
  listAsksOp,
  reclaimExpiredInTxOp,
  replyAskOp,
  type RelayStoreAsksHost,
} from './relay-store-asks.ts';
import {
  completeHandoffOp,
  createHandoffOp,
  getHandoffOp,
  getThreadStateOp,
  listHandoffsOp,
  listHandoffsPageOp,
  putThreadStateOp,
  revokeHandoffOp,
  verifyLevel1Participation,
  type RelayStoreHandoffHost,
} from './relay-store-handoff.ts';
import {
  rowToScopedGrant,
  validatePositiveIntInRange,
  type CreateRelayAskInput,
  type CreateRelayAskResult,
  type CreateRelayHandoffInput,
  type CreateRelayHandoffResult,
  type CreateRelayStoreOptions,
  type ExpectedLevel1Worker,
  type IssueRelayGrantInput,
  type IssueRelayGrantResult,
  type LeaseRelayAskInput,
  type Level1ParticipationVerdict,
  type ListRelayAsksFilter,
  type ListRelayGrantsFilter,
  type ListRelayGrantsPage,
  type ListRelayHandoffsFilter,
  type ListRelayHandoffsPage,
  type PutRelayThreadStateInput,
  type RelayA2aEnvelope,
  type RelayAskRecord,
  type RelayAskStatus,
  type RelayGrantView,
  type RelayHandoffRecord,
  type RelayHandoffStatus,
  type RelayHandoffSummary,
  type RelayRejectionCounters,
  type RelayReplyTerminalStatus,
  type RelayStoreStats,
  type RelayThreadRecord,
  type ReplyRelayAskInput,
  type ReplyRelayAskResult,
  type RevokeRelayGrantResult,
  type RevokeRelayHandoffResult,
  type VerifyLevel1ParticipationInput,
  type WorkerParticipationEvidence,
} from './relay-store-types.ts';

export { RelayStoreError } from './relay-store-schema.ts';
export { verifyLevel1Participation };
export type {
  CreateRelayAskInput,
  CreateRelayAskResult,
  CreateRelayHandoffInput,
  CreateRelayHandoffResult,
  CreateRelayStoreOptions,
  ExpectedLevel1Worker,
  IssueRelayGrantInput,
  IssueRelayGrantResult,
  LeaseRelayAskInput,
  Level1ParticipationVerdict,
  ListRelayAsksFilter,
  ListRelayGrantsFilter,
  ListRelayGrantsPage,
  ListRelayHandoffsFilter,
  ListRelayHandoffsPage,
  PutRelayThreadStateInput,
  RelayA2aEnvelope,
  RelayAskRecord,
  RelayAskStatus,
  RelayGrantView,
  RelayHandoffRecord,
  RelayHandoffStatus,
  RelayHandoffSummary,
  RelayRejectionCounters,
  RelayReplyTerminalStatus,
  RelayStoreStats,
  RelayThreadRecord,
  ReplyRelayAskInput,
  ReplyRelayAskResult,
  RevokeRelayGrantResult,
  RevokeRelayHandoffResult,
  VerifyLevel1ParticipationInput,
  WorkerParticipationEvidence,
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const AUDIT_TOOL_RE = /^[A-Za-z0-9._:@/ -]{1,128}$/;

function validateAllowedTools(raw: unknown, defaultAll: boolean): string[] {
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new RelayStoreError('DENIED', 'allowed_tools must be an array of Level 1 read tools.');
  }
  const rawTools = raw === undefined
    ? (defaultAll ? [...SCOPED_ALLOWED_READ_OPS] : [])
    : raw;
  if (rawTools.length === 0) {
    throw new RelayStoreError('DENIED', 'allowed_tools must include at least one Level 1 read tool.');
  }
  const seenTools = new Set<string>();
  const uniqueTools: string[] = [];
  for (const t of rawTools) {
    if (typeof t !== 'string') {
      throw new RelayStoreError('DENIED', 'allowed_tools entries must be strings in the Level 1 4-tool allowlist.');
    }
    if (!SCOPED_ALLOWED_READ_OPS.has(t)) {
      throw new RelayStoreError('DENIED', 'Requested tool is outside the Level 1 4-tool allowlist.');
    }
    if (!seenTools.has(t)) {
      seenTools.add(t);
      uniqueTools.push(t);
    }
  }
  return uniqueTools;
}

function validateAllowedParticipants(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new RelayStoreError('INVALID_INPUT', 'allowed_participants must be an array.');
  }
  if (raw.length > RELAY_L1_MAX_PARTICIPANTS_PER_GRANT) {
    throw new RelayStoreError('INVALID_INPUT', `allowed_participants exceeds maximum of ${RELAY_L1_MAX_PARTICIPANTS_PER_GRANT}.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of raw) {
    const normalized = normalizePeerAgentId(p, 'allowed_participants');
    if (!seen.has(normalized.canonical)) {
      seen.add(normalized.canonical);
      out.push(normalized.display);
    }
  }
  return out;
}

export interface RelayPayloadAuditContext {
  namespace_id: string;
  agent_id: string;
  grant_id?: string;
  run_id?: string;
  assignment_id?: string;
  worker_id?: string;
  tool: string;
}

export class RelayStore {
  readonly dbPath: string;
  readonly budget: ScopedAttemptBudget;
  readonly auditSink?: RelayAuditSink;
  readonly grantStore: ScopedGrantStore;

  private readonly db: Database;
  private readonly nowFn: () => number;
  private readonly extraSecretNeedles: readonly string[];
  private readonly adminTokenSha256?: string;
  private readonly maxPerNamespace: number;
  private readonly maxPerPrincipal: number;
  private readonly maxGlobal: number;
  private readonly maxPayloadBytes: number;
  private readonly defaultMaxFailCount: number;
  private readonly defaultLeaseMs: number;
  private readonly defaultAskDedupTtlMs: number;
  private readonly attachedBudgets = new Set<ScopedAttemptBudget>();
  private readonly waitAborts = new Map<string, Set<AbortController>>();
  private readonly stmtCache = new Map<string, ReturnType<Database['prepare']>>();
  private txDepth = 0;
  private closed = false;
  private readonly rejections: RelayRejectionCounters = {
    total_rejected: 0,
    self_peer_rejected: 0,
    secret_blocked: 0,
    stale_epoch_rejected: 0,
    idempotency_conflict: 0,
    capacity_rejected: 0,
  };

  constructor(opts: CreateRelayStoreOptions) {
    this.dbPath = opts.dbPath;
    this.db = openHardenedRelayL1Db(opts.dbPath, { forbiddenPaths: opts.forbiddenDbPaths });
    this.auditSink = opts.auditSink;
    this.budget = opts.budget ?? new ScopedAttemptBudget();
    this.attachedBudgets.add(this.budget);
    this.nowFn = opts.now ?? Date.now;
    this.extraSecretNeedles = opts.extraSecretNeedles ? [...opts.extraSecretNeedles] : [];
    this.adminTokenSha256 = opts.adminTokenSha256?.toLowerCase();
    const finiteOr = (v: number | undefined, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    this.maxPerNamespace = Math.max(1, Math.floor(finiteOr(opts.quotas?.maxPerNamespace, RELAY_L1_DEFAULT_QUOTA_NAMESPACE)));
    this.maxPerPrincipal = Math.max(1, Math.floor(finiteOr(opts.quotas?.maxPerPrincipal, RELAY_L1_DEFAULT_QUOTA_PRINCIPAL)));
    this.maxGlobal = Math.max(1, Math.floor(finiteOr(opts.quotas?.maxGlobal, RELAY_L1_DEFAULT_QUOTA_GLOBAL)));
    this.maxPayloadBytes = Math.min(
      RELAY_L1_MAX_PAYLOAD_BYTES,
      Math.max(256, Math.floor(finiteOr(opts.maxPayloadBytes, RELAY_L1_MAX_PAYLOAD_BYTES))),
    );
    this.defaultMaxFailCount = Math.max(1, Math.min(10, Math.floor(finiteOr(opts.maxFailCount, RELAY_L1_DEFAULT_MAX_FAIL_COUNT))));
    this.defaultLeaseMs = Math.max(RELAY_L1_MIN_LEASE_MS, Math.min(RELAY_L1_MAX_LEASE_MS, Math.floor(finiteOr(opts.defaultLeaseMs, RELAY_L1_DEFAULT_LEASE_MS))));
    this.defaultAskDedupTtlMs = Math.max(RELAY_L1_MIN_TTL_MS, Math.min(RELAY_L1_MAX_ASK_TTL_MS, Math.floor(finiteOr(opts.defaultAskDedupTtlMs, RELAY_L1_DEFAULT_ASK_DEDUP_TTL_MS))));

    this.grantStore = {
      budget: this.budget,
      attachBudget: (b: ScopedAttemptBudget) => { this.attachedBudgets.add(b); },
      lookupByTokenSha256: (tokenSha256: string) => this.lookupGrantByTokenSha256(tokenSha256),
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new RelayStoreError('RELAY_UNAVAILABLE', 'RelayStore is closed.');
  }

  private prepare(sql: string): ReturnType<Database['prepare']> {
    this.assertOpen();
    const cached = this.stmtCache.get(sql);
    if (cached) return cached;
    const stmt = this.db.prepare(sql);
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  private runInImmediateTx<T>(fn: () => T): T {
    this.assertOpen();
    const nested = this.txDepth > 0;
    const sp = nested ? `relay_l1_sp_${this.txDepth}` : '';
    this.db.run(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const result = fn();
      this.db.run(nested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
      if (!nested) tightenRelayDbPerms(this.dbPath);
      return result;
    } catch (err) {
      try {
        if (nested) {
          this.db.run(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.run(`RELEASE SAVEPOINT ${sp}`);
        } else {
          this.db.run('ROLLBACK');
        }
      } catch { /* silent-read-ok: best-effort rollback before rethrowing */ }
      throw err;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
    }
  }

  private isSecretString(s: string): boolean {
    return (
      containsRelayL1Token(s) ||
      !relayV2Sanitize(s, { detectOnly: true, blockLikelyKeys: true, extraNeedles: this.extraSecretNeedles }).ok
    );
  }

  private sanitizeAuditIdentifier(raw: string | undefined, fallback: string): string {
    if (raw === undefined) return fallback;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return fallback;
    let safe: string;
    try {
      safe = validateSafeIdentifier(trimmed, 'audit_field');
    } catch {
      return this.isSecretString(trimmed) ? 'redacted' : fallback;
    }
    return this.isSecretString(safe) ? 'redacted' : safe;
  }

  private sanitizeOptionalAuditIdentifier(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    let safe: string;
    try {
      safe = validateSafeIdentifier(trimmed, 'audit_field');
    } catch {
      return undefined;
    }
    return this.isSecretString(safe) ? undefined : safe;
  }

  private sanitizeAuditTool(raw: string | undefined): string {
    if (typeof raw !== 'string') return 'admin/unknown';
    const trimmed = raw.trim();
    if (trimmed.length === 0 || !AUDIT_TOOL_RE.test(trimmed)) return 'admin/unknown';
    return this.isSecretString(trimmed) ? 'redacted' : trimmed;
  }

  assertCleanPayload(value: unknown, context: RelayPayloadAuditContext): void {
    const hasL1Token = containsRelayL1Token(value);
    const res = hasL1Token
      ? { ok: false }
      : relayV2Sanitize(value, {
          detectOnly: true,
          blockLikelyKeys: true,
          extraNeedles: this.extraSecretNeedles,
        });
    if (!res.ok) {
      this.rejections.total_rejected++;
      this.rejections.secret_blocked++;
      const safeNs = this.sanitizeAuditIdentifier(context.namespace_id, 'unknown');
      const safeAgent = this.sanitizeAuditIdentifier(context.agent_id, 'unknown');
      const safeWorker = this.sanitizeAuditIdentifier(context.worker_id ?? context.agent_id, safeAgent);
      const safeGrant = this.sanitizeAuditIdentifier(context.grant_id, 'admin');
      const safeRun = this.sanitizeOptionalAuditIdentifier(context.run_id);
      const safeAssignment = this.sanitizeOptionalAuditIdentifier(context.assignment_id);
      const safeTool = this.sanitizeAuditTool(context.tool);
      this.emitAudit({
        namespace_id: safeNs,
        agent_id: safeAgent,
        worker_id: safeWorker,
        grant_id: safeGrant,
        token_sha256: '0'.repeat(64),
        tool: safeTool,
        outcome: 'deny',
        status: 403,
        code: 'SECRET_BLOCKED',
        latency_ms: 0,
        ...(safeRun ? { run_id: safeRun } : {}),
        ...(safeAssignment ? { assignment_id: safeAssignment } : {}),
      });
      throw new RelayStoreError('SECRET_BLOCKED', 'Payload rejected: secret or forbidden path detected.');
    }
  }

  private emitAudit(entry: Parameters<RelayAuditSink['record']>[0]): void {
    this.auditSink?.record(entry);
  }

  private notifyRevoked(grantId: string, tokenSha256: string): void {
    for (const b of this.attachedBudgets) b.evictGrant(grantId, tokenSha256);
    const waiters = this.waitAborts.get(grantId);
    if (waiters) {
      this.waitAborts.delete(grantId);
      for (const ac of waiters) {
        try { ac.abort(new Error('grant_revoked')); } catch { /* silent-read-ok: abort listener error ignored */ }
      }
    }
  }

  private toGrantView(row: Record<string, unknown>, nowMs: number): RelayGrantView {
    const g = rowToScopedGrant(row);
    const revokedAt = g.revoked_at_ms ?? null;
    const status: RelayGrantView['status'] =
      revokedAt !== null && revokedAt <= nowMs
        ? 'revoked'
        : g.expires_at_ms <= nowMs
          ? 'expired'
          : 'active';
    const budgetKey = `${g.token_sha256}:${g.grant_id}`;
    return {
      grant_id: g.grant_id,
      token_sha256_prefix: g.token_sha256.slice(0, 12),
      namespace_id: g.namespace_id,
      agent_id: g.agent_id,
      worker_id: g.worker_id ?? g.agent_id,
      ...(g.run_id ? { run_id: g.run_id } : {}),
      ...(g.assignment_id ? { assignment_id: g.assignment_id } : {}),
      ...(g.question_id ? { question_id: g.question_id } : {}),
      allowed_tools: [...g.allowed_tools],
      allowed_source_ids: [...(g.allowed_source_ids ?? [])],
      read_only: true,
      allow_owner_only: false,
      max_reads: g.max_reads ?? SCOPED_MAX_MCP_READS_PER_ATTEMPT,
      read_timeout_ms: g.read_timeout_ms ?? SCOPED_READ_TIMEOUT_MS,
      max_result_bytes: g.max_result_bytes ?? SCOPED_MAX_RESULT_BYTES,
      max_body_bytes: g.max_body_bytes ?? SCOPED_MAX_HTTP_BODY_BYTES,
      created_at_ms: Number(row.created_at_ms),
      expires_at_ms: g.expires_at_ms,
      revoked_at_ms: revokedAt,
      status,
      reads_used: this.budget.readsUsed(budgetKey, nowMs),
    };
  }

  private lookupGrantByTokenSha256(tokenSha256: string): ScopedCapabilityGrant | null {
    if (this.closed) return null;
    const normalized = tokenSha256.toLowerCase();
    if (!SHA256_HEX_RE.test(normalized)) return null;
    if (this.adminTokenSha256 && timingSafeEqualHex(this.adminTokenSha256, normalized)) return null;
    const row = this.prepare('SELECT * FROM relay_l1_grants WHERE token_sha256 = ? LIMIT 1')
      .get(normalized) as Record<string, unknown> | null;
    if (!row) {
      const revokedRow = this.prepare('SELECT grant_id, revoked_at_ms FROM relay_l1_revoked_tokens WHERE token_sha256 = ? LIMIT 1')
        .get(normalized) as { grant_id?: string; revoked_at_ms?: number } | null;
      if (!revokedRow || typeof revokedRow.revoked_at_ms !== 'number') return null;
      const byId = typeof revokedRow.grant_id === 'string' && revokedRow.grant_id.length > 0
        ? (this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ? LIMIT 1').get(revokedRow.grant_id) as Record<string, unknown> | null)
        : null;
      const now = this.nowFn();
      const clampedRevokedAt = revokedRow.revoked_at_ms <= now ? revokedRow.revoked_at_ms : 0;
      if (byId) {
        const rotated = rowToScopedGrant(byId);
        rotated.token_sha256 = normalized;
        rotated.allowed_tools = [];
        rotated.allowed_source_ids = [];
        rotated.revoked_at_ms = clampedRevokedAt;
        rotated.expires_at_ms = Math.min(rotated.expires_at_ms, clampedRevokedAt);
        return cloneScopedGrant(rotated);
      }
      return {
        grant_id: String(revokedRow.grant_id ?? 'revoked'),
        token_sha256: normalized,
        namespace_id: 'revoked',
        agent_id: 'revoked',
        worker_id: 'revoked',
        allowed_tools: [],
        allowed_source_ids: [],
        read_only: true,
        allow_owner_only: false,
        expires_at_ms: clampedRevokedAt,
        revoked_at_ms: clampedRevokedAt,
        max_reads: 1,
        read_timeout_ms: SCOPED_READ_TIMEOUT_MS,
        max_result_bytes: SCOPED_MAX_RESULT_BYTES,
        max_body_bytes: SCOPED_MAX_HTTP_BODY_BYTES,
      };
    }
    const grant = rowToScopedGrant(row);
    if (!timingSafeEqualHex(grant.token_sha256, normalized)) return null;
    const floorRow = this.prepare('SELECT revoked_at_ms FROM relay_l1_revoked_tokens WHERE token_sha256 = ? LIMIT 1')
      .get(normalized) as { revoked_at_ms?: number } | null;
    if (floorRow && typeof floorRow.revoked_at_ms === 'number') {
      grant.revoked_at_ms = grant.revoked_at_ms != null
        ? Math.min(grant.revoked_at_ms, floorRow.revoked_at_ms)
        : floorRow.revoked_at_ms;
    }
    return cloneScopedGrant(grant);
  }

  registerWaitAbort(grantId: string, controller: AbortController): () => void {
    let set = this.waitAborts.get(grantId);
    if (!set) {
      set = new Set();
      this.waitAborts.set(grantId, set);
    }
    set.add(controller);
    return () => {
      const cur = this.waitAborts.get(grantId);
      if (!cur) return;
      cur.delete(controller);
      if (cur.size === 0) this.waitAborts.delete(grantId);
    };
  }

  issueGrant(input: IssueRelayGrantInput): IssueRelayGrantResult {
    const startedMs = Date.now();
    const nowMs = this.nowFn();
    const namespaceId = validateSafeIdentifier(input.namespace_id, 'namespace_id');
    const peer = normalizePeerAgentId(input.agent_id, 'agent_id');
    const workerPeer = input.worker_id !== undefined ? normalizePeerAgentId(input.worker_id, 'worker_id') : peer;
    const runId = validateOptionalSafeIdentifier(input.run_id, 'run_id');
    const assignmentId = validateOptionalSafeIdentifier(input.assignment_id, 'assignment_id');
    const questionId = validateOptionalSafeIdentifier(input.question_id, 'question_id');
    const idempotencyKey = validateOptionalSafeIdentifier(input.idempotency_key, 'idempotency_key');

    if (input.read_only !== undefined && input.read_only !== true) {
      throw new RelayStoreError('DENIED', 'Level 1 grants must be strictly read_only: true.');
    }
    if (input.allow_owner_only !== undefined && input.allow_owner_only !== false) {
      throw new RelayStoreError('DENIED', 'allow_owner_only must be false in Level 1.');
    }
    if (input.allowed_slug_prefixes !== undefined && input.allowed_slug_prefixes !== null) {
      throw new RelayStoreError('DENIED', 'allowed_slug_prefixes is deferred and forbidden in Level 1.');
    }
    const uniqueTools = validateAllowedTools(input.allowed_tools, true);

    if (input.allowed_source_ids !== undefined && !Array.isArray(input.allowed_source_ids)) {
      throw new RelayStoreError('DENIED', 'allowed_source_ids must be an array of explicit source IDs.');
    }
    if (input.source_id !== undefined && typeof input.source_id !== 'string') {
      throw new RelayStoreError('DENIED', 'source_id must be a string.');
    }
    const rawSources = input.allowed_source_ids !== undefined
      ? input.allowed_source_ids
      : input.source_id !== undefined
        ? [input.source_id]
        : [];
    const seenSources = new Set<string>();
    const uniqueSources: string[] = [];
    for (const s of rawSources) {
      if (typeof s !== 'string') throw new RelayStoreError('DENIED', 'allowed_source_ids must contain strings.');
      const trimmed = s.trim();
      if (trimmed.length === 0 || trimmed === '__all__') {
        throw new RelayStoreError('DENIED', 'allowed_source_ids must contain explicit non-__all__ source IDs.');
      }
      if (!seenSources.has(trimmed)) {
        seenSources.add(trimmed);
        if (uniqueSources.length >= RELAY_L1_MAX_SOURCES_PER_GRANT) {
          throw new RelayStoreError('INVALID_INPUT', `allowed_source_ids exceeds maximum of ${RELAY_L1_MAX_SOURCES_PER_GRANT}.`);
        }
        uniqueSources.push(trimmed);
      }
    }
    if (input.allowed_source_ids !== undefined && input.source_id !== undefined) {
      const sTrim = input.source_id.trim();
      if (!sTrim || !seenSources.has(sTrim)) {
        throw new RelayStoreError('DENIED', 'source_id conflicts with allowed_source_ids.');
      }
    }
    if (uniqueSources.length === 0) {
      throw new RelayStoreError('DENIED', 'At least one explicit allowed source ID is required.');
    }

    const requestedGrantId = input.grant_id !== undefined ? validateUrlSegmentIdentifier(input.grant_id, 'grant_id') : undefined;
    const ttlMs = validatePositiveIntInRange(input.ttl_ms, 'ttl_ms', RELAY_L1_MIN_TTL_MS, RELAY_L1_MAX_GRANT_TTL_MS, RELAY_L1_DEFAULT_TTL_MS);
    const maxReads = validatePositiveIntInRange(input.max_reads, 'max_reads', 1, SCOPED_MAX_MCP_READS_PER_ATTEMPT, SCOPED_MAX_MCP_READS_PER_ATTEMPT);
    const readTimeoutMs = validatePositiveIntInRange(input.read_timeout_ms, 'read_timeout_ms', 100, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
    const maxResultBytes = validatePositiveIntInRange(input.max_result_bytes, 'max_result_bytes', 256, SCOPED_MAX_RESULT_BYTES, SCOPED_MAX_RESULT_BYTES);
    const maxBodyBytes = validatePositiveIntInRange(input.max_body_bytes, 'max_body_bytes', 256, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);

    const allowedParticipants = validateAllowedParticipants(input.allowed_participants);

    this.assertCleanPayload(
      {
        namespaceId,
        grant_id: requestedGrantId,
        idempotency_key: idempotencyKey,
        agent_id: peer.display,
        worker_id: workerPeer.display,
        runId,
        assignmentId,
        questionId,
        uniqueSources,
        allowedParticipants,
      },
      {
        namespace_id: namespaceId,
        agent_id: peer.display,
        worker_id: workerPeer.display,
        grant_id: requestedGrantId,
        run_id: runId,
        assignment_id: assignmentId,
        tool: 'admin/grants/issue',
      },
    );

    const requestHash = computeCanonicalHash({
      namespace_id: namespaceId,
      grant_id: requestedGrantId ?? null,
      agent_canonical: peer.canonical,
      worker_canonical: workerPeer.canonical,
      run_id: runId ?? null,
      assignment_id: assignmentId ?? null,
      question_id: questionId ?? null,
      allowed_tools: [...uniqueTools].sort(),
      allowed_source_ids: [...uniqueSources].sort(),
      allowed_participants: allowedParticipants ? [...allowedParticipants].sort() : null,
      ttl_ms: ttlMs,
      max_reads: maxReads,
      read_timeout_ms: readTimeoutMs,
      max_result_bytes: maxResultBytes,
      max_body_bytes: maxBodyBytes,
    });

    const outcome = this.runInImmediateTx(() => {
      if (idempotencyKey) {
        const existing = this.prepare(
          'SELECT * FROM relay_l1_grants WHERE namespace_id = ? AND idempotency_key = ? LIMIT 1',
        ).get(namespaceId, idempotencyKey) as Record<string, unknown> | null;
        if (existing) {
          if (String(existing.request_hash ?? '') !== requestHash) {
            this.rejections.total_rejected++;
            this.rejections.idempotency_conflict++;
            throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'idempotency_key already used with different grant parameters.');
          }
          return { grant: this.toGrantView(existing, nowMs), token: null, tokenSha: String(existing.token_sha256), idempotent_replay: true };
        }
      }

      const grantId = requestedGrantId ?? generateOpaqueId128();
      if (requestedGrantId) {
        const dup = this.prepare('SELECT 1 FROM relay_l1_grants WHERE grant_id = ? LIMIT 1').get(grantId);
        if (dup) {
          this.rejections.total_rejected++;
          this.rejections.idempotency_conflict++;
          throw new RelayStoreError('IDEMPOTENCY_CONFLICT', 'grant_id already exists.');
        }
      }
      const token = `gbrain_l1_${randomBytes(32).toString('hex')}`;
      const tokenSha = hashBearerToken(token);
      if (this.adminTokenSha256 && timingSafeEqualHex(this.adminTokenSha256, tokenSha)) {
        throw new RelayStoreError('DENIED', 'Generated token collided with admin credential.');
      }

      const grantObj: ScopedCapabilityGrant = {
        grant_id: grantId,
        token_sha256: tokenSha,
        namespace_id: namespaceId,
        agent_id: peer.display,
        worker_id: workerPeer.display,
        ...(runId ? { run_id: runId } : {}),
        ...(assignmentId ? { assignment_id: assignmentId } : {}),
        ...(questionId ? { question_id: questionId } : {}),
        allowed_tools: uniqueTools,
        allowed_source_ids: uniqueSources,
        ...(allowedParticipants ? { allowed_participants: allowedParticipants } : {}),
        read_only: true,
        allow_owner_only: false,
        expires_at_ms: nowMs + ttlMs,
        revoked_at_ms: null,
        max_reads: maxReads,
        read_timeout_ms: readTimeoutMs,
        max_result_bytes: maxResultBytes,
        max_body_bytes: maxBodyBytes,
      };
      if (!validateScopedGrantPolicy(grantObj)) {
        throw new RelayStoreError('DENIED', 'Grant failed Level 1 capability policy validation.');
      }

      this.prepare(`
        INSERT INTO relay_l1_grants (
          grant_id, token_sha256, namespace_id, agent_id, agent_canonical, worker_id,
          run_id, assignment_id, question_id, allowed_tools_json, allowed_source_ids_json,
          allowed_participants_json, read_only, allow_owner_only, max_reads, read_timeout_ms,
          max_result_bytes, max_body_bytes, idempotency_key, request_hash, created_at_ms, expires_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        grantId, tokenSha, namespaceId, peer.display, peer.canonical, workerPeer.display,
        runId ?? null, assignmentId ?? null, questionId ?? null,
        JSON.stringify(uniqueTools), JSON.stringify(uniqueSources),
        allowedParticipants ? JSON.stringify(allowedParticipants) : null,
        maxReads, readTimeoutMs, maxResultBytes, maxBodyBytes,
        idempotencyKey ?? null, requestHash, nowMs, nowMs + ttlMs,
      );

      const inserted = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ?').get(grantId) as Record<string, unknown>;
      return { grant: this.toGrantView(inserted, nowMs), token, tokenSha, idempotent_replay: false };
    });

    this.emitAudit({
      namespace_id: namespaceId,
      agent_id: peer.display,
      worker_id: workerPeer.display,
      grant_id: outcome.grant.grant_id,
      token_sha256: outcome.tokenSha,
      tool: 'admin/grants/issue',
      outcome: 'allow',
      status: outcome.idempotent_replay ? 200 : 201,
      code: outcome.idempotent_replay ? 'IDEMPOTENT_REPLAY' : 'OK',
      latency_ms: Math.max(0, Date.now() - startedMs),
      ...(runId ? { run_id: runId } : {}),
      ...(assignmentId ? { assignment_id: assignmentId } : {}),
      ...(questionId ? { question_id: questionId } : {}),
    });

    return { grant: outcome.grant, token: outcome.token, idempotent_replay: outcome.idempotent_replay };
  }

  putGrant(grant: ScopedCapabilityGrant): ScopedCapabilityGrant {
    if (grant.allow_owner_only !== undefined && grant.allow_owner_only !== false) {
      throw new RelayStoreError('DENIED', 'allow_owner_only must be false in Level 1.');
    }
    const uniqueTools = validateAllowedTools(grant.allowed_tools, false);
    const allowedParticipants = validateAllowedParticipants(grant.allowed_participants);
    const copy = cloneScopedGrant({
      ...grant,
      allowed_tools: uniqueTools,
      ...(allowedParticipants !== undefined ? { allowed_participants: allowedParticipants } : {}),
    });
    const grantId = validateUrlSegmentIdentifier(copy.grant_id, 'grant_id');
    const namespaceId = validateSafeIdentifier(copy.namespace_id, 'namespace_id');
    if (typeof copy.expires_at_ms !== 'number' || !Number.isSafeInteger(copy.expires_at_ms) || copy.expires_at_ms <= 0) {
      throw new RelayStoreError('INVALID_INPUT', 'expires_at_ms must be a positive safe integer.');
    }
    const maxReads = validatePositiveIntInRange(copy.max_reads, 'max_reads', 1, SCOPED_MAX_MCP_READS_PER_ATTEMPT, SCOPED_MAX_MCP_READS_PER_ATTEMPT);
    const readTimeoutMs = validatePositiveIntInRange(copy.read_timeout_ms, 'read_timeout_ms', 100, SCOPED_READ_TIMEOUT_MS, SCOPED_READ_TIMEOUT_MS);
    const maxResultBytes = validatePositiveIntInRange(copy.max_result_bytes, 'max_result_bytes', 256, SCOPED_MAX_RESULT_BYTES, SCOPED_MAX_RESULT_BYTES);
    const maxBodyBytes = validatePositiveIntInRange(copy.max_body_bytes, 'max_body_bytes', 256, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_MAX_HTTP_BODY_BYTES);
    const runId = validateOptionalSafeIdentifier(copy.run_id, 'run_id');
    const assignmentId = validateOptionalSafeIdentifier(copy.assignment_id, 'assignment_id');
    const questionId = validateOptionalSafeIdentifier(copy.question_id, 'question_id');
    if (!SHA256_HEX_RE.test(copy.token_sha256)) {
      throw new RelayStoreError('INVALID_INPUT', 'token_sha256 must be 64-char hex.');
    }
    if (this.adminTokenSha256 && timingSafeEqualHex(this.adminTokenSha256, copy.token_sha256)) {
      throw new RelayStoreError('DENIED', 'Scoped grant cannot use admin token hash.');
    }
    if (!validateScopedGrantPolicy(copy)) {
      throw new RelayStoreError('DENIED', 'Grant failed Level 1 capability policy validation.');
    }
    const peer = normalizePeerAgentId(copy.agent_id, 'agent_id');
    const worker = copy.worker_id ? normalizePeerAgentId(copy.worker_id, 'worker_id') : peer;
    const sources = [...grantAllowedSources(copy)];
    if (sources.length > RELAY_L1_MAX_SOURCES_PER_GRANT) {
      throw new RelayStoreError('INVALID_INPUT', `allowed_source_ids exceeds maximum of ${RELAY_L1_MAX_SOURCES_PER_GRANT}.`);
    }
    this.assertCleanPayload(
      {
        grant_id: grantId,
        namespace_id: namespaceId,
        agent_id: peer.display,
        worker_id: worker.display,
        run_id: runId,
        assignment_id: assignmentId,
        question_id: questionId,
        sources,
        allowed_participants: allowedParticipants,
      },
      {
        namespace_id: namespaceId,
        agent_id: peer.display,
        worker_id: worker.display,
        grant_id: grantId,
        run_id: runId,
        assignment_id: assignmentId,
        tool: 'admin/grants/put',
      },
    );
    const nowMs = this.nowFn();

    const toNotify: Array<{ grantId: string; tokenSha: string }> = [];
    const saved = this.runInImmediateTx(() => {
      const floorRow = this.prepare('SELECT revoked_at_ms FROM relay_l1_revoked_tokens WHERE token_sha256 = ?')
        .get(copy.token_sha256) as { revoked_at_ms?: number } | null;
      const existingByToken = this.prepare('SELECT grant_id, revoked_at_ms FROM relay_l1_grants WHERE token_sha256 = ?')
        .get(copy.token_sha256) as { grant_id?: string; revoked_at_ms?: number | null } | null;
      const existingById = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ?')
        .get(grantId) as Record<string, unknown> | null;
      const existingByIdToken = typeof existingById?.token_sha256 === 'string' ? existingById.token_sha256 : undefined;
      const existingByIdRevoked = typeof existingById?.revoked_at_ms === 'number' && Number.isFinite(existingById.revoked_at_ms)
        ? existingById.revoked_at_ms
        : null;

      let effectiveRevoked: number | null = copy.revoked_at_ms != null
        ? (Number.isFinite(copy.revoked_at_ms) ? copy.revoked_at_ms : nowMs)
        : null;
      const clampedFloor = !existingByToken && typeof floorRow?.revoked_at_ms === 'number' && Number.isFinite(floorRow.revoked_at_ms)
        ? (floorRow.revoked_at_ms <= nowMs ? floorRow.revoked_at_ms : 0)
        : floorRow?.revoked_at_ms;
      for (const candidate of [clampedFloor, existingByToken?.revoked_at_ms, existingByIdRevoked]) {
        if (typeof candidate === 'number' && Number.isFinite(candidate)) {
          effectiveRevoked = effectiveRevoked === null ? candidate : Math.min(effectiveRevoked, candidate);
        }
      }

      const incomingActive = copy.expires_at_ms > nowMs && (effectiveRevoked === null || effectiveRevoked > nowMs);
      if (existingById && existingByIdToken && existingByIdToken !== copy.token_sha256 && !incomingActive) {
        const incomingFloorMs = Math.min(effectiveRevoked ?? nowMs, copy.expires_at_ms, nowMs);
        this.prepare(`
          INSERT INTO relay_l1_revoked_tokens (token_sha256, grant_id, revoked_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(token_sha256) DO UPDATE SET revoked_at_ms = MIN(revoked_at_ms, excluded.revoked_at_ms)
        `).run(copy.token_sha256, grantId, incomingFloorMs);
        if (existingByToken?.grant_id && existingByToken.grant_id !== grantId) {
          this.prepare('DELETE FROM relay_l1_grants WHERE grant_id = ?').run(existingByToken.grant_id);
          toNotify.push({ grantId: String(existingByToken.grant_id), tokenSha: copy.token_sha256 });
        }
        toNotify.push({ grantId, tokenSha: copy.token_sha256 });
        return rowToScopedGrant(existingById);
      }

      if (effectiveRevoked !== null) {
        this.prepare(`
          INSERT INTO relay_l1_revoked_tokens (token_sha256, grant_id, revoked_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(token_sha256) DO UPDATE SET revoked_at_ms = MIN(revoked_at_ms, excluded.revoked_at_ms)
        `).run(copy.token_sha256, grantId, effectiveRevoked);
      }

      if (existingByIdToken && existingByIdToken !== copy.token_sha256) {
        this.prepare(`
          INSERT INTO relay_l1_revoked_tokens (token_sha256, grant_id, revoked_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(token_sha256) DO UPDATE SET revoked_at_ms = MIN(revoked_at_ms, excluded.revoked_at_ms)
        `).run(existingByIdToken, grantId, nowMs);
        toNotify.push({ grantId, tokenSha: existingByIdToken });
      }
      if (existingByToken?.grant_id && existingByToken.grant_id !== grantId) {
        this.prepare('DELETE FROM relay_l1_grants WHERE grant_id = ?').run(existingByToken.grant_id);
        toNotify.push({ grantId: String(existingByToken.grant_id), tokenSha: copy.token_sha256 });
      }

      this.prepare(`
        INSERT INTO relay_l1_grants (
          grant_id, token_sha256, namespace_id, agent_id, agent_canonical, worker_id,
          run_id, assignment_id, question_id, allowed_tools_json, allowed_source_ids_json,
          allowed_participants_json, read_only, allow_owner_only, max_reads, read_timeout_ms,
          max_result_bytes, max_body_bytes, idempotency_key, request_hash, created_at_ms, expires_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
        ON CONFLICT(grant_id) DO UPDATE SET
          token_sha256 = excluded.token_sha256,
          namespace_id = excluded.namespace_id,
          agent_id = excluded.agent_id,
          agent_canonical = excluded.agent_canonical,
          worker_id = excluded.worker_id,
          run_id = excluded.run_id,
          assignment_id = excluded.assignment_id,
          question_id = excluded.question_id,
          allowed_tools_json = excluded.allowed_tools_json,
          allowed_source_ids_json = excluded.allowed_source_ids_json,
          allowed_participants_json = excluded.allowed_participants_json,
          max_reads = excluded.max_reads,
          read_timeout_ms = excluded.read_timeout_ms,
          max_result_bytes = excluded.max_result_bytes,
          max_body_bytes = excluded.max_body_bytes,
          idempotency_key = NULL,
          request_hash = NULL,
          expires_at_ms = excluded.expires_at_ms,
          revoked_at_ms = CASE
            WHEN relay_l1_grants.revoked_at_ms IS NOT NULL AND excluded.revoked_at_ms IS NOT NULL
              THEN MIN(relay_l1_grants.revoked_at_ms, excluded.revoked_at_ms)
            WHEN excluded.revoked_at_ms IS NOT NULL THEN excluded.revoked_at_ms
            ELSE relay_l1_grants.revoked_at_ms
          END
      `).run(
        grantId, copy.token_sha256, namespaceId, peer.display, peer.canonical, worker.display,
        runId ?? null, assignmentId ?? null, questionId ?? null,
        JSON.stringify(uniqueTools), JSON.stringify(sources),
        allowedParticipants ? JSON.stringify(allowedParticipants) : null,
        maxReads,
        readTimeoutMs,
        maxResultBytes,
        maxBodyBytes,
        nowMs, copy.expires_at_ms, effectiveRevoked,
      );

      if (effectiveRevoked !== null && effectiveRevoked <= nowMs) {
        toNotify.push({ grantId, tokenSha: copy.token_sha256 });
      }
      const row = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ?').get(grantId) as Record<string, unknown>;
      return rowToScopedGrant(row);
    });

    for (const item of toNotify) this.notifyRevoked(item.grantId, item.tokenSha);
    return saved;
  }

  getGrant(grantId: string): RelayGrantView | null {
    const cleanId = validateUrlSegmentIdentifier(grantId, 'grant_id');
    const row = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ? LIMIT 1')
      .get(cleanId) as Record<string, unknown> | null;
    if (!row) return null;
    return this.toGrantView(row, this.nowFn());
  }

  listGrantsPage(filter: ListRelayGrantsFilter = {}): ListRelayGrantsPage {
    const nowMs = this.nowFn();
    const limit = clampListLimit(filter.limit);
    const cursor = decodeRelayCursor(filter.cursor);
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const namespaceId = validateOptionalSafeIdentifier(filter.namespace_id, 'namespace_id');
    const runId = validateOptionalSafeIdentifier(filter.run_id, 'run_id');
    const assignmentId = validateOptionalSafeIdentifier(filter.assignment_id, 'assignment_id');
    const workerId = validateOptionalSafeIdentifier(filter.worker_id, 'worker_id');

    if (namespaceId) { clauses.push('namespace_id = ?'); params.push(namespaceId); }
    if (runId) { clauses.push('run_id = ?'); params.push(runId); }
    if (assignmentId) { clauses.push('assignment_id = ?'); params.push(assignmentId); }
    if (workerId) { clauses.push('worker_id = ?'); params.push(workerId); }
    if (filter.agent_id) {
      clauses.push('agent_canonical = ?');
      params.push(normalizePeerAgentId(filter.agent_id, 'agent_id').canonical);
    }
    if (filter.include_revoked === false) {
      clauses.push('(revoked_at_ms IS NULL OR revoked_at_ms > ?)');
      params.push(nowMs);
    }
    if (filter.include_expired === false) {
      clauses.push('expires_at_ms > ?');
      params.push(nowMs);
    }
    if (cursor) {
      clauses.push('(created_at_ms < ? OR (created_at_ms = ? AND grant_id > ?))');
      params.push(cursor.created_at_ms, cursor.created_at_ms, cursor.id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.prepare(
      `SELECT * FROM relay_l1_grants ${where} ORDER BY created_at_ms DESC, grant_id ASC LIMIT ?`,
    ).all(...params, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const grants = sliced.map(r => this.toGrantView(r, nowMs));
    const last = grants.length > 0 ? grants[grants.length - 1]! : null;
    return {
      grants,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeRelayCursor(last.created_at_ms, last.grant_id) : null,
    };
  }

  listGrants(filter: ListRelayGrantsFilter = {}): RelayGrantView[] {
    return this.listGrantsPage(filter).grants;
  }

  private revokeGrantInTx(grantIdOrTokenSha: string, nowMs: number, requestedRevokedAtMs?: number): {
    found: boolean;
    grant_id: string;
    token_sha256: string;
    namespace_id: string;
    agent_id: string;
    worker_id: string;
    run_id?: string;
    assignment_id?: string;
    question_id?: string;
    already_revoked: boolean;
    revoked_at_ms: number;
  } {
    const effective = requestedRevokedAtMs !== undefined && Number.isFinite(requestedRevokedAtMs)
      ? Math.floor(requestedRevokedAtMs)
      : nowMs;
    const lowered = grantIdOrTokenSha.toLowerCase();
    let row = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ? LIMIT 1').get(grantIdOrTokenSha) as Record<string, unknown> | null;
    if (!row && SHA256_HEX_RE.test(lowered)) {
      row = this.prepare('SELECT * FROM relay_l1_grants WHERE token_sha256 = ? LIMIT 1').get(lowered) as Record<string, unknown> | null;
    }
    if (!row) {
      return { found: false, grant_id: grantIdOrTokenSha, token_sha256: '0'.repeat(64), namespace_id: 'unknown', agent_id: 'unknown', worker_id: 'unknown', already_revoked: false, revoked_at_ms: effective };
    }
    const grantId = String(row.grant_id);
    const tokenSha = String(row.token_sha256).toLowerCase();
    const prevRevoked = row.revoked_at_ms == null ? null : Number(row.revoked_at_ms);
    const nextRevoked = prevRevoked !== null ? Math.min(prevRevoked, effective) : effective;

    this.prepare(`
      INSERT INTO relay_l1_revoked_tokens (token_sha256, grant_id, revoked_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(token_sha256) DO UPDATE SET revoked_at_ms = MIN(revoked_at_ms, excluded.revoked_at_ms)
    `).run(tokenSha, grantId, nextRevoked);
    this.prepare('UPDATE relay_l1_grants SET revoked_at_ms = ? WHERE grant_id = ?').run(nextRevoked, grantId);

    return {
      found: true,
      grant_id: grantId,
      token_sha256: tokenSha,
      namespace_id: String(row.namespace_id),
      agent_id: String(row.agent_id),
      worker_id: String(row.worker_id ?? row.agent_id),
      ...(row.run_id != null ? { run_id: String(row.run_id) } : {}),
      ...(row.assignment_id != null ? { assignment_id: String(row.assignment_id) } : {}),
      ...(row.question_id != null ? { question_id: String(row.question_id) } : {}),
      already_revoked: prevRevoked !== null && prevRevoked <= nowMs,
      revoked_at_ms: nextRevoked,
    };
  }

  revokeGrant(grantIdOrTokenSha256: string, opts?: { revokedAtMs?: number; reason?: string }): RevokeRelayGrantResult {
    const startedMs = Date.now();
    const nowMs = this.nowFn();
    const clean = validateUrlSegmentIdentifier(grantIdOrTokenSha256, 'grant_id');
    let cleanReason: string | undefined;
    if (opts?.reason !== undefined) {
      if (typeof opts.reason !== 'string') {
        throw new RelayStoreError('INVALID_INPUT', 'reason must be a string.');
      }
      const trimmed = opts.reason.trim();
      if (Buffer.byteLength(trimmed, 'utf8') > RELAY_L1_MAX_REASON_BYTES) {
        throw new RelayStoreError('PAYLOAD_TOO_LARGE', `reason exceeds ${RELAY_L1_MAX_REASON_BYTES} UTF-8 bytes.`);
      }
      if (trimmed.length > 0) {
        this.assertCleanPayload(
          { reason: trimmed },
          { namespace_id: 'admin', agent_id: 'admin', grant_id: clean, tool: 'admin/grants/revoke' },
        );
        cleanReason = trimmed;
      }
    }

    const res = this.runInImmediateTx(() => this.revokeGrantInTx(clean, nowMs, opts?.revokedAtMs));
    if (!res.found) {
      throw new RelayStoreError('NOT_FOUND', 'Grant not found.');
    }
    if (res.revoked_at_ms <= nowMs) {
      this.notifyRevoked(res.grant_id, res.token_sha256);
    }
    this.emitAudit({
      namespace_id: res.namespace_id,
      agent_id: res.agent_id,
      worker_id: res.worker_id,
      grant_id: res.grant_id,
      token_sha256: res.token_sha256,
      tool: 'admin/grants/revoke',
      outcome: 'allow',
      status: 200,
      code: res.already_revoked ? 'ALREADY_REVOKED' : 'REVOKED',
      latency_ms: Math.max(0, Date.now() - startedMs),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(res.run_id ? { run_id: res.run_id } : {}),
      ...(res.assignment_id ? { assignment_id: res.assignment_id } : {}),
      ...(res.question_id ? { question_id: res.question_id } : {}),
    });
    return {
      grant_id: res.grant_id,
      revoked: true,
      already_revoked: res.already_revoked,
      revoked_at_ms: res.revoked_at_ms,
    };
  }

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
  }): void {
    this.rejections.total_rejected++;
    this.rejections.self_peer_rejected++;
    const safeNs = this.sanitizeAuditIdentifier(details.namespace_id, 'unknown');
    const safeSender = this.sanitizeAuditIdentifier(details.sender_agent_id, 'unknown');
    const safeRecipient = this.sanitizeAuditIdentifier(details.recipient_agent_id, 'unknown');
    const safeWorker = this.sanitizeAuditIdentifier(details.worker_id ?? details.sender_agent_id, safeSender);
    const safeGrant = this.sanitizeAuditIdentifier(details.grant_id, 'unknown');
    const safeRun = this.sanitizeOptionalAuditIdentifier(details.run_id);
    const safeAssignment = this.sanitizeOptionalAuditIdentifier(details.assignment_id);
    const safeQuestion = this.sanitizeOptionalAuditIdentifier(details.question_id);
    const safeThread = this.sanitizeOptionalAuditIdentifier(details.thread_id);
    const safeAsk = this.sanitizeOptionalAuditIdentifier(details.ask_id);
    const safeTool = this.sanitizeAuditTool(details.tool);
    this.emitAudit({
      namespace_id: safeNs,
      agent_id: safeSender,
      worker_id: safeWorker,
      sender_agent_id: safeSender,
      recipient_agent_id: safeRecipient,
      grant_id: safeGrant,
      token_sha256: '0'.repeat(64),
      tool: safeTool,
      outcome: 'deny',
      status: 403,
      code: 'SELF_PEER_FORBIDDEN',
      latency_ms: 0,
      ...(safeRun ? { run_id: safeRun } : {}),
      ...(safeAssignment ? { assignment_id: safeAssignment } : {}),
      ...(safeQuestion ? { question_id: safeQuestion } : {}),
      ...(safeThread ? { thread_id: safeThread } : {}),
      ...(safeAsk ? { peer_exchange_id: safeAsk } : {}),
    });
  }

  private verifyActiveGrantForPeerInTx(
    grantId: string,
    namespaceId: string,
    peerCanonical: string,
    nowMs: number,
  ): ScopedCapabilityGrant {
    const row = this.prepare('SELECT * FROM relay_l1_grants WHERE grant_id = ? LIMIT 1')
      .get(grantId) as Record<string, unknown> | null;
    if (!row || String(row.namespace_id) !== namespaceId) {
      throw new RelayStoreError('DENIED', 'Grant is invalid for this namespace.');
    }
    if (String(row.agent_canonical) !== peerCanonical) {
      throw new RelayStoreError('DENIED', 'Grant does not belong to the declared peer.');
    }
    const grant = rowToScopedGrant(row);
    const floorRow = this.prepare('SELECT revoked_at_ms FROM relay_l1_revoked_tokens WHERE token_sha256 = ? LIMIT 1')
      .get(grant.token_sha256) as { revoked_at_ms?: number } | null;
    const revokedAt = floorRow && typeof floorRow.revoked_at_ms === 'number'
      ? (grant.revoked_at_ms != null ? Math.min(grant.revoked_at_ms, floorRow.revoked_at_ms) : floorRow.revoked_at_ms)
      : grant.revoked_at_ms;
    if ((revokedAt != null && revokedAt <= nowMs) || grant.expires_at_ms <= nowMs) {
      throw new RelayStoreError('REVOKED', 'Grant is revoked or expired.');
    }
    return grant;
  }

  private asksHost(): RelayStoreAsksHost {
    return {
      nowFn: () => this.nowFn(),
      maxPayloadBytes: this.maxPayloadBytes,
      defaultMaxFailCount: this.defaultMaxFailCount,
      defaultLeaseMs: this.defaultLeaseMs,
      defaultAskDedupTtlMs: this.defaultAskDedupTtlMs,
      maxPerNamespace: this.maxPerNamespace,
      maxPerPrincipal: this.maxPerPrincipal,
      maxGlobal: this.maxGlobal,
      rejections: this.rejections,
      prepare: (sql: string) => this.prepare(sql),
      runInImmediateTx: <T>(fn: () => T) => this.runInImmediateTx(fn),
      assertCleanPayload: (value, context) => this.assertCleanPayload(value, context),
      recordDistinctPeerViolation: (details) => this.recordDistinctPeerViolation(details),
      verifyActiveGrantForPeerInTx: (grantId, ns, peer, nowMs) =>
        this.verifyActiveGrantForPeerInTx(grantId, ns, peer, nowMs),
      emitAudit: (entry) => this.emitAudit(entry),
    };
  }

  reclaimExpired(nowMs = this.nowFn()): { expired: number; reclaimed: number; pruned: number } {
    return this.runInImmediateTx(() => reclaimExpiredInTxOp(this.asksHost(), nowMs));
  }

  createAsk(input: CreateRelayAskInput): CreateRelayAskResult {
    return createAskOp(this.asksHost(), input);
  }

  leaseAsk(input: LeaseRelayAskInput): RelayAskRecord | null {
    return leaseAskOp(this.asksHost(), input);
  }

  replyAsk(input: ReplyRelayAskInput): ReplyRelayAskResult {
    return replyAskOp(this.asksHost(), input);
  }

  cancelAsk(askId: string, namespaceId: string): RelayAskRecord {
    return cancelAskOp(this.asksHost(), askId, namespaceId);
  }

  getAsk(askId: string, namespaceId: string): RelayAskRecord | null {
    return getAskOp(this.asksHost(), askId, namespaceId);
  }

  listAsks(filter: ListRelayAsksFilter): RelayAskRecord[] {
    return listAsksOp(this.asksHost(), filter);
  }

  private handoffHost(): RelayStoreHandoffHost {
    return {
      nowFn: () => this.nowFn(),
      maxPayloadBytes: this.maxPayloadBytes,
      defaultAskDedupTtlMs: this.defaultAskDedupTtlMs,
      rejections: this.rejections,
      prepare: (sql: string) => this.prepare(sql),
      runInImmediateTx: <T>(fn: () => T) => this.runInImmediateTx(fn),
      assertCleanPayload: (value, context) => this.assertCleanPayload(value, context),
      recordDistinctPeerViolation: (details) => this.recordDistinctPeerViolation(details),
      verifyActiveGrantForPeerInTx: (grantId, ns, peer, nowMs) =>
        this.verifyActiveGrantForPeerInTx(grantId, ns, peer, nowMs),
      revokeGrantInTx: (id, nowMs, req) => this.revokeGrantInTx(id, nowMs, req),
      notifyRevoked: (grantId, tokenSha256) => this.notifyRevoked(grantId, tokenSha256),
      emitAudit: (entry) => this.emitAudit(entry),
    };
  }

  getThreadState(namespaceId: string, threadId: string): RelayThreadRecord | null {
    return getThreadStateOp(this.handoffHost(), namespaceId, threadId);
  }

  putThreadState(input: PutRelayThreadStateInput): RelayThreadRecord {
    return putThreadStateOp(this.handoffHost(), input);
  }

  createHandoff(input: CreateRelayHandoffInput): CreateRelayHandoffResult {
    return createHandoffOp(this.handoffHost(), input);
  }

  getHandoff(handoffId: string): RelayHandoffRecord | null {
    return getHandoffOp(this.handoffHost(), handoffId);
  }

  listHandoffsPage(filter: ListRelayHandoffsFilter = {}): ListRelayHandoffsPage {
    return listHandoffsPageOp(this.handoffHost(), filter);
  }

  listHandoffs(filter: ListRelayHandoffsFilter = {}): RelayHandoffRecord[] {
    return listHandoffsOp(this.handoffHost(), filter);
  }

  revokeHandoff(handoffId: string, opts?: { revokeToGrant?: boolean; reason?: string }): RevokeRelayHandoffResult {
    return revokeHandoffOp(this.handoffHost(), handoffId, opts);
  }

  completeHandoff(handoffId: string, opts?: { expectedEpoch?: number }): RelayHandoffRecord {
    return completeHandoffOp(this.handoffHost(), handoffId, opts);
  }

  stats(): RelayStoreStats {
    this.assertOpen();
    const nowMs = this.nowFn();
    const gTot = this.prepare('SELECT COUNT(*) AS c FROM relay_l1_grants').get() as { c: number };
    const gAct = this.prepare(
      'SELECT COUNT(*) AS c FROM relay_l1_grants WHERE expires_at_ms > ? AND (revoked_at_ms IS NULL OR revoked_at_ms > ?)',
    ).get(nowMs, nowMs) as { c: number };
    const aTot = this.prepare('SELECT COUNT(*) AS c FROM relay_l1_asks').get() as { c: number };
    const hTot = this.prepare('SELECT COUNT(*) AS c FROM relay_l1_handoffs').get() as { c: number };
    return {
      grants_total: Number(gTot.c),
      grants_active: Number(gAct.c),
      asks_total: Number(aTot.c),
      handoffs_total: Number(hTot.c),
      rejections: { ...this.rejections },
      ...(this.auditSink ? { audit: this.auditSink.stats() } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controllers of this.waitAborts.values()) {
      for (const ac of controllers) {
        try { ac.abort(new Error('store_closed')); } catch { /* silent-read-ok: abort cleanup */ }
      }
    }
    this.waitAborts.clear();
    for (const stmt of this.stmtCache.values()) {
      try { stmt.finalize(); } catch { /* silent-read-ok: best-effort statement finalize before db.close */ }
    }
    this.stmtCache.clear();
    try {
      tightenRelayDbPerms(this.dbPath);
    } finally {
      this.db.close();
    }
  }
}

export function createRelayStore(opts: CreateRelayStoreOptions): RelayStore {
  return new RelayStore(opts);
}
