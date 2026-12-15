/**
 * Standalone SQLite WAL store for GBrain Agent Relay v2 (relay-v2.sqlite).
 *
 * Uses bun:sqlite prepare()/run() ONLY (zero BrainEngine, zero Postgres, zero
 * PGLite, zero Rust, raw-SQL ratchet = 0). Implements grants, targets, sessions
 * (with max_concurrent_sessions / max_lanes quotas), append-only event WAL with
 * durable compaction-surviving dedupe + rolling_snapshot_json, scoped nonces,
 * and v2 canary receipts.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  relayEpochMismatchError,
  relayIdempotencyConflictError,
  relayQuotaExceededError,
  relayTargetCannotEnforceApprovalsError,
  relaySecretBlockedError,
} from './errors.ts';
import { resolveDefaultRelayV2DbPath } from './paths.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import { collectWebhookSecretNeedles, enqueueWebhookDeliveriesForEventInTx, scrubWebhookDeliveriesForSeqInTx } from './webhooks.ts';
import { openHardenedRelayV2Db } from './store-open.ts';
import {
  emptyRollingSnapshot,
  extractAdvertisedCapabilityId,
  foldEventIntoSnapshot,
  mapCanaryRow,
  mapEventRow,
  mapGrantRow,
  mapSessionRow,
  mapTargetRow,
  parseRollingSnapshot,
  parseStrictIsoMs,
  sha256Hex,
  stageRelayV2EventsForAppend,
} from './store-rows.ts';
import {
  RELAY_V2_DEFAULT_DEDUPE_TTL_MS,
  RELAY_V2_DEFAULT_MAX_RETAINED_BYTES,
  RELAY_V2_DEFAULT_MAX_RETAINED_EVENTS,
  RELAY_V2_NONCE_FUTURE_PAD_SEC,
  RELAY_V2_NONCE_MIN_RETENTION_SEC,
  RELAY_V2_TERMINAL_SESSION_STATUSES,
  type RelayV2ApprovalPolicy,
  type RelayV2CanaryReceipt,
  type RelayV2CanaryRunRecord,
  type RelayV2EventKind,
  type RelayV2EventRecord,
  type RelayV2GrantRecord,
  type RelayV2IsolationLevel,
  type RelayV2RequireRoute,
  type RelayV2Role,
  type RelayV2RollingSnapshot,
  type RelayV2SessionRecord,
  type RelayV2SessionStatus,
  type RelayV2SourceQuiescence,
  type RelayV2TargetKind,
  type RelayV2TargetRecord,
  type RelayV2TargetStatus,
  type RelayV2TargetTransport,
  type RelayV2WorkerTrustTier,
} from './types.ts';

export interface CreateGrantInput {
  grant_id?: string;
  principal_id: string;
  label: string;
  role: RelayV2Role;
  token_sha256?: string | null;
  ed25519_pubkey_b64url?: string | null;
  x25519_pubkey_b64url?: string | null;
  require_route?: RelayV2RequireRoute;
  allowed_tailnet_node_id?: string | null;
  allowed_tailnet_tag?: string | null;
  bound_target_id?: string | null;
  bound_session_id?: string | null;
  max_isolation_level?: RelayV2IsolationLevel | null;
  worker_trust_tier?: RelayV2WorkerTrustTier | null;
  worker_allowed_drivers?: string[] | null;
  worker_allowed_roots?: string[] | null;
  scopes: string[];
  allowed_targets?: string[];
  allowed_harnesses?: string[];
  max_concurrent_sessions?: number;
  max_lanes?: number;
  taint_flags?: string[];
  created_at?: string;
  expires_at: string;
}

export interface UpsertTargetInput {
  target_id: string;
  grant_id: string;
  label: string;
  kind: RelayV2TargetKind;
  isolation_level: RelayV2IsolationLevel;
  trust_tier: RelayV2WorkerTrustTier;
  can_enforce_approvals: boolean;
  allowed_workspace_roots: string[];
  worker_incarnation_id: string;
  drivers?: unknown[];
  harnesses?: string[];
  transport: RelayV2TargetTransport;
  status?: RelayV2TargetStatus;
  last_seen_at?: string;
  now?: Date;
  meta?: Record<string, unknown>;
}

export interface CreateSessionInput {
  session_id?: string;
  owner_principal_id: string;
  grant_id: string;
  parent_session_id?: string | null;
  forked_from_session_id?: string | null;
  source_quiescence?: RelayV2SourceQuiescence;
  title: string;
  harness_id: string;
  driver_id: string;
  lease_owner_target_id: string;
  lease_epoch?: number;
  lease_expires_at: string;
  lane?: string;
  status?: RelayV2SessionStatus;
  approval_policy?: RelayV2ApprovalPolicy;
  require_enforced_approvals?: boolean;
  auto_deny_tainted_high_risk?: boolean;
  native_session_id?: string | null;
  workspace_handle: string;
  workspace_meta?: Record<string, unknown>;
  taint_flags?: string[];
  idempotency_key: string;
  request_hash: string;
  expires_at: string;
  now?: Date;
}

export interface AppendEventInput {
  event_id: string;
  kind: RelayV2EventKind;
  ts: string;
  turn_id?: string | null;
  item_id?: string | null;
  redacted?: boolean;
  payload_json: string | null;
  payload_sha256?: string;
}

export interface AppendEventsResult {
  appended: Array<{ event_id: string; seq: number; deduplicated: boolean }>;
  last_seq: number;
  min_retained_seq: number;
  pruned_count: number;
}

export interface ReadSessionEventsResult {
  truncated: boolean;
  snapshot: RelayV2RollingSnapshot | null;
  snapshot_seq: number;
  current_status: RelayV2SessionStatus;
  events: RelayV2EventRecord[];
  next_after_seq: number;
  min_retained_seq: number;
  last_seq: number;
}

export interface RevokeGrantResult {
  revoked: boolean;
  stopped_sessions: number;
  offlined_targets: number;
  cancelled_webhooks: number;
}

export interface OpenRelayV2StoreOpts {
  dbPath?: string;
  env?: Record<string, string | undefined>;
  extraV1Paths?: readonly string[];
  sanitizeOpts?: RelayV2SanitizeOpts;
}

export class RelayV2Store {
  readonly db: Database;
  readonly dbPath: string;
  private readonly defaultSanitizeOpts: RelayV2SanitizeOpts;
  private readonly sessionSanitizeOpts = new Map<string, RelayV2SanitizeOpts>();
  private readonly stmtCache = new Map<string, ReturnType<Database['prepare']>>();
  private txDepth = 0;

  constructor(db: Database, dbPath: string, defaultSanitizeOpts: RelayV2SanitizeOpts = {}) {
    this.db = db;
    this.dbPath = dbPath;
    this.defaultSanitizeOpts = defaultSanitizeOpts;
  }

  private prepareCached(sql: string): ReturnType<Database['prepare']> {
    const existing = this.stmtCache.get(sql);
    if (existing) return existing;
    if (this.stmtCache.size >= 256) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.stmtCache.get(oldestKey);
        this.stmtCache.delete(oldestKey);
        try {
          oldest?.finalize();
        } catch { // silent-read-ok: best-effort statement finalize on eviction
        }
      }
    }
    const stmt = this.db.prepare(sql);
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  /** Expose cached prepared statement lookup for sibling store-ops modules so all statements finalize on close(). */
  prepareStatement(sql: string): ReturnType<Database['prepare']> {
    return this.prepareCached(sql);
  }

  /** Execute an atomic write transaction inside BEGIN IMMEDIATE / COMMIT / ROLLBACK. */
  runInImmediateTx<T>(fn: () => T): T {
    return this.inImmediateTx(fn);
  }

  /** Execute a consistent read transaction inside BEGIN DEFERRED / COMMIT / ROLLBACK. */
  runInReadTx<T>(fn: () => T): T {
    return this.inReadTx(fn);
  }

  /** Return effective sanitizer options configured for a session (including target repo roots & webhook secret needles). */
  getSanitizeOptsForSession(sessionId?: string): RelayV2SanitizeOpts {
    const base = sessionId ? (this.sessionSanitizeOpts.get(sessionId) ?? this.defaultSanitizeOpts) : this.defaultSanitizeOpts;
    const whNeedles = collectWebhookSecretNeedles(this);
    const mergedExtra = whNeedles.length > 0 ? [...(base.extraNeedles ?? []), ...whNeedles] : base.extraNeedles;
    if (!sessionId) return mergedExtra ? { ...base, extraNeedles: mergedExtra } : base;
    const row = this.prepareCached('SELECT t.allowed_workspace_roots_json FROM relay_v2_sessions s JOIN relay_v2_targets t ON t.target_id = s.lease_owner_target_id WHERE s.session_id = ?').get(sessionId) as { allowed_workspace_roots_json?: string } | null;
    let roots: string[] = [];
    try { const p = row?.allowed_workspace_roots_json ? JSON.parse(row.allowed_workspace_roots_json) : null; if (Array.isArray(p)) roots = p.filter((r): r is string => typeof r === 'string' && r.length > 0); } catch { /* silent-read-ok */ }
    return { ...base, ...(mergedExtra ? { extraNeedles: mergedExtra } : {}), ...(roots.length > 0 ? { allowedWorkspaceRoots: [...(base.allowedWorkspaceRoots ?? []), ...roots] } : {}) };
  }

  close(): void {
    for (const stmt of this.stmtCache.values()) {
      try {
        stmt.finalize();
      } catch { // silent-read-ok: best-effort statement finalize before db.close
      }
    }
    this.stmtCache.clear();
    this.db.close();
  }

  private inImmediateTx<T>(fn: () => T): T {
    const nested = this.txDepth > 0;
    const sp = nested ? `relay_v2_sp_${this.txDepth}` : '';
    this.db.run(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const res = fn();
      this.db.run(nested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
      return res;
    } catch (err) {
      try {
        if (nested) { this.db.run(`ROLLBACK TO SAVEPOINT ${sp}`); this.db.run(`RELEASE SAVEPOINT ${sp}`); }
        else this.db.run('ROLLBACK');
      } catch { // silent-read-ok: best-effort transaction rollback before rethrowing
      }
      throw err;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
    }
  }

  getSchemaVersion(): number {
    const row = this.prepareCached('SELECT value FROM relay_v2_meta WHERE key = ?')
      .get('schema_version') as { value?: string } | null;
    return row?.value ? Number.parseInt(row.value, 10) : 0;
  }

  getDataVersion(): number {
    const row = this.prepareCached('PRAGMA data_version').get() as { data_version?: number } | null;
    return Number(row?.data_version ?? 0);
  }

  explainQueryPlan(sql: string, params: unknown[] = []): Array<{ id: number; parent: number; detail: string }> {
    const stmt = this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
    try {
      return stmt.all(...(params as never[])) as Array<{ id: number; parent: number; detail: string }>;
    } finally {
      stmt.finalize();
    }
  }

  // ── Grants ────────────────────────────────────────────────────────────────

  createGrant(input: CreateGrantInput): RelayV2GrantRecord {
    const grantId = input.grant_id ?? `gr_${randomUUID().replace(/-/g, '')}`;
    const parsedCreatedMs = input.created_at ? Date.parse(input.created_at) : Date.now();
    if (!Number.isFinite(parsedCreatedMs)) {
      throw new Error(`Invalid created_at timestamp: ${String(input.created_at)}`);
    }
    const parsedExpiresMs = Date.parse(input.expires_at);
    if (!Number.isFinite(parsedExpiresMs)) {
      throw new Error(`Invalid expires_at timestamp: ${String(input.expires_at)}`);
    }
    const createdAt = new Date(parsedCreatedMs).toISOString();
    const expiresAt = new Date(parsedExpiresMs).toISOString();
    const requireRoute = input.require_route ?? 'any';
    const allowedTargets = input.allowed_targets ?? ['*'];
    const allowedHarnesses = input.allowed_harnesses ?? ['*'];
    const maxConcurrent = input.max_concurrent_sessions ?? 8;
    const maxLanes = input.max_lanes ?? 4;
    const taintFlags = input.taint_flags ?? [];

    return this.inImmediateTx(() => {
      if (input.ed25519_pubkey_b64url) {
        const activeKey = this.prepareCached(
            'SELECT grant_id, expires_at FROM relay_v2_grants WHERE ed25519_pubkey_b64url = ? AND revoked_at IS NULL',
          )
          .get(input.ed25519_pubkey_b64url) as { grant_id: string; expires_at: string } | null;
        if (activeKey) {
          const existingExpMs = parseStrictIsoMs(activeKey.expires_at);
          if (existingExpMs === null || existingExpMs <= parsedCreatedMs) {
            this.prepareCached('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
              .run(createdAt, activeKey.grant_id);
          }
        }
      }
      this.prepareCached(
          `INSERT INTO relay_v2_grants (
            grant_id, principal_id, label, role, token_sha256, ed25519_pubkey_b64url, x25519_pubkey_b64url,
            require_route, allowed_tailnet_node_id, allowed_tailnet_tag,
            bound_target_id, bound_session_id, max_isolation_level, worker_trust_tier,
            worker_allowed_drivers_json, worker_allowed_roots_json,
            scopes_json, allowed_targets_json, allowed_harnesses_json,
            max_concurrent_sessions, max_lanes, taint_flags_json,
            created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          grantId, input.principal_id, input.label, input.role,
          input.token_sha256 ?? null, input.ed25519_pubkey_b64url ?? null, input.x25519_pubkey_b64url ?? null,
          requireRoute, input.allowed_tailnet_node_id ?? null, input.allowed_tailnet_tag ?? null,
          input.bound_target_id ?? null, input.bound_session_id ?? null,
          input.max_isolation_level ?? null, input.worker_trust_tier ?? null,
          input.worker_allowed_drivers ? JSON.stringify(input.worker_allowed_drivers) : null,
          input.worker_allowed_roots ? JSON.stringify(input.worker_allowed_roots) : null,
          JSON.stringify(input.scopes), JSON.stringify(allowedTargets), JSON.stringify(allowedHarnesses),
          maxConcurrent, maxLanes, JSON.stringify(taintFlags), createdAt, expiresAt,
        );
      return this.getGrantById(grantId)!;
    });
  }

  getGrantById(grantId: string): RelayV2GrantRecord | null {
    const row = this.prepareCached('SELECT * FROM relay_v2_grants WHERE grant_id = ?')
      .get(grantId) as Record<string, unknown> | null;
    return row ? mapGrantRow(row) : null;
  }

  getGrantByTokenHash(tokenSha256: string): RelayV2GrantRecord | null {
    const row = this.prepareCached('SELECT * FROM relay_v2_grants WHERE token_sha256 = ?')
      .get(tokenSha256) as Record<string, unknown> | null;
    return row ? mapGrantRow(row) : null;
  }

  getGrantByPubkey(ed25519PubkeyB64url: string): RelayV2GrantRecord | null {
    const row = this.prepareCached(
        'SELECT * FROM relay_v2_grants WHERE ed25519_pubkey_b64url = ? ORDER BY (revoked_at IS NULL) DESC, created_at DESC LIMIT 1',
      )
      .get(ed25519PubkeyB64url) as Record<string, unknown> | null;
    return row ? mapGrantRow(row) : null;
  }

  listGrants(opts: { principal_id?: string; role?: RelayV2Role; include_revoked?: boolean } = {}): RelayV2GrantRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.principal_id) {
      where.push('principal_id = ?');
      params.push(opts.principal_id);
    }
    if (opts.role) {
      where.push('role = ?');
      params.push(opts.role);
    }
    if (!opts.include_revoked) {
      where.push('revoked_at IS NULL');
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.prepareCached(`SELECT * FROM relay_v2_grants ${clause} ORDER BY created_at DESC, grant_id ASC`)
      .all(...(params as never[])) as Record<string, unknown>[];
    return rows.map(mapGrantRow);
  }

  listGrantsByBoundSession(sessionId: string): RelayV2GrantRecord[] {
    const rows = this.prepareCached('SELECT * FROM relay_v2_grants WHERE bound_session_id = ?')
      .all(sessionId) as Record<string, unknown>[];
    return rows.map(mapGrantRow);
  }

  touchGrantLastUsed(grantId: string, nowIso: string = new Date().toISOString()): void {
    this.prepareCached('UPDATE relay_v2_grants SET last_used_at = ? WHERE grant_id = ?').run(nowIso, grantId);
  }

  /**
   * Atomically update last_used_at iff the grant is still active (unrevoked
   * and unexpired at nowIso). Returns false if revoked or expired mid-request.
   */
  touchActiveGrantLastUsed(grantId: string, nowIso: string = new Date().toISOString()): boolean {
    const res = this.prepareCached(
        'UPDATE relay_v2_grants SET last_used_at = ? WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ?',
      )
      .run(nowIso, grantId, nowIso);
    return res.changes > 0;
  }

  revokeGrant(grantId: string, opts: { stopSessions?: boolean; now?: Date } = {}): RevokeGrantResult {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const stopDeadlineIso = new Date(now.getTime() + 30_000).toISOString();

    return this.inImmediateTx(() => {
      const existing = this.getGrantById(grantId);
      if (!existing || existing.revoked_at !== null) {
        return { revoked: false, stopped_sessions: 0, offlined_targets: 0, cancelled_webhooks: 0 };
      }

      this.prepareCached('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
        .run(nowIso, grantId);

      const whRes = this.prepareCached(
          `UPDATE relay_v2_webhook_deliveries
           SET status = 'dlq', last_error = 'grant_revoked'
           WHERE status = 'pending'
             AND webhook_id IN (SELECT webhook_id FROM relay_v2_webhooks WHERE grant_id = ?)`,
        )
        .run(grantId);

      this.prepareCached("UPDATE relay_v2_webhooks SET status = 'disabled' WHERE grant_id = ? AND status != 'disabled'")
        .run(grantId);

      if (existing.role === 'peer') {
        this.prepareCached("UPDATE relay_v2_mailbox_messages SET status = 'queued', lease_id = NULL, lease_expires_at = NULL, leased_by_grant_id = NULL WHERE status = 'leased' AND leased_by_grant_id = ?").run(grantId);
      }

      let offlinedTargets = 0;
      let stoppedSessions = 0;

      if (existing.role === 'worker') {
        const targetRes = this.prepareCached("UPDATE relay_v2_targets SET status = 'offline' WHERE grant_id = ? AND status != 'offline'")
          .run(grantId);
        offlinedTargets = targetRes.changes;

        const toStop = this.prepareCached(
          `SELECT session_id, lease_owner_target_id, lease_epoch
           FROM relay_v2_sessions
           WHERE lease_owner_target_id IN (SELECT target_id FROM relay_v2_targets WHERE grant_id = ?)
             AND status NOT IN ('completed', 'failed', 'cancelled', 'stopping')`,
        ).all(grantId) as Array<{ session_id: string; lease_owner_target_id: string; lease_epoch: number }>;

        const sessRes = this.prepareCached(
            `UPDATE relay_v2_sessions
             SET status = 'stopping', stop_requested_at = COALESCE(stop_requested_at, ?),
                 stop_deadline_at = COALESCE(stop_deadline_at, ?), stop_reason = 'worker_grant_revoked', updated_at = ?
             WHERE lease_owner_target_id IN (SELECT target_id FROM relay_v2_targets WHERE grant_id = ?)
               AND status NOT IN ('completed', 'failed', 'cancelled', 'stopping')`,
          )
          .run(nowIso, stopDeadlineIso, nowIso, grantId);
        stoppedSessions += sessRes.changes;

        const cmdExpiresIso = new Date(now.getTime() + 300_000).toISOString();
        const insertStopCmd = this.prepareCached(
          `INSERT OR IGNORE INTO relay_v2_commands
           (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        );
        for (const s of toStop) {
          const idem = 'revoke:' + grantId + ':' + s.session_id;
          insertStopCmd.run(
            'cmd_' + randomUUID().replace(/-/g, ''),
            s.session_id,
            existing.principal_id,
            grantId,
            s.lease_owner_target_id,
            idem,
            sha256Hex(idem),
            s.lease_epoch,
            JSON.stringify({ mode: 'stop_session', reason: 'worker_grant_revoked' }),
            nowIso,
            nowIso,
            cmdExpiresIso,
          );
        }

        this.prepareCached(
            `UPDATE relay_v2_approvals
             SET status = 'cancelled', resolved_at = ?
             WHERE status = 'pending'
               AND session_id IN (
                 SELECT session_id FROM relay_v2_sessions
                 WHERE lease_owner_target_id IN (SELECT target_id FROM relay_v2_targets WHERE grant_id = ?)
               )`,
          )
          .run(nowIso, grantId);
      } else if (opts.stopSessions) {
        const toStop = this.prepareCached(
          `SELECT session_id, lease_owner_target_id, lease_epoch
           FROM relay_v2_sessions
           WHERE grant_id = ?
             AND status NOT IN ('completed', 'failed', 'cancelled', 'stopping')`,
        ).all(grantId) as Array<{ session_id: string; lease_owner_target_id: string; lease_epoch: number }>;

        const sessRes = this.prepareCached(
            `UPDATE relay_v2_sessions
             SET status = 'stopping', stop_requested_at = COALESCE(stop_requested_at, ?),
                 stop_deadline_at = COALESCE(stop_deadline_at, ?), stop_reason = 'grant_revoked', updated_at = ?
             WHERE grant_id = ?
               AND status NOT IN ('completed', 'failed', 'cancelled', 'stopping')`,
          )
          .run(nowIso, stopDeadlineIso, nowIso, grantId);
        stoppedSessions += sessRes.changes;

        const cmdExpiresIso = new Date(now.getTime() + 300_000).toISOString();
        const insertStopCmd = this.prepareCached(
          `INSERT OR IGNORE INTO relay_v2_commands
           (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        );
        for (const s of toStop) {
          const idem = 'revoke:' + grantId + ':' + s.session_id;
          insertStopCmd.run(
            'cmd_' + randomUUID().replace(/-/g, ''),
            s.session_id,
            existing.principal_id,
            grantId,
            s.lease_owner_target_id,
            idem,
            sha256Hex(idem),
            s.lease_epoch,
            JSON.stringify({ mode: 'stop_session', reason: 'grant_revoked' }),
            nowIso,
            nowIso,
            cmdExpiresIso,
          );
        }

        this.prepareCached(
            `UPDATE relay_v2_approvals
             SET status = 'cancelled', delivery_status = 'invalidated', resolved_at = ?
             WHERE (status = 'pending' OR delivery_status = 'queued')
               AND session_id IN (SELECT session_id FROM relay_v2_sessions WHERE grant_id = ?)`,
          )
          .run(nowIso, grantId);
      }

      return {
        revoked: true,
        stopped_sessions: stoppedSessions,
        offlined_targets: offlinedTargets,
        cancelled_webhooks: whRes.changes,
      };
    });
  }

  revokePrincipalGrants(
    principalId: string,
    opts: { now?: Date } = {},
  ): { revoked_grants: number; stopped_sessions: number; offlined_targets: number; cancelled_webhooks: number } {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const stopDeadlineIso = new Date(now.getTime() + 30_000).toISOString();

    return this.inImmediateTx(() => {
      const grantRes = this.prepareCached('UPDATE relay_v2_grants SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL')
        .run(nowIso, principalId);

      const whRes = this.prepareCached(
          `UPDATE relay_v2_webhook_deliveries
           SET status = 'dlq', last_error = 'principal_revoked'
           WHERE status = 'pending'
             AND webhook_id IN (
               SELECT w.webhook_id FROM relay_v2_webhooks w
               JOIN relay_v2_grants g ON g.grant_id = w.grant_id
               WHERE g.principal_id = ?
             )`,
        )
        .run(principalId);

      this.prepareCached(
          `UPDATE relay_v2_webhooks SET status = 'disabled'
           WHERE grant_id IN (SELECT grant_id FROM relay_v2_grants WHERE principal_id = ?)`,
        )
        .run(principalId);

      this.prepareCached("UPDATE relay_v2_mailbox_messages SET status = 'queued', lease_id = NULL, lease_expires_at = NULL, leased_by_grant_id = NULL WHERE status = 'leased' AND leased_by_grant_id IN (SELECT grant_id FROM relay_v2_grants WHERE principal_id = ?)").run(principalId);

      const targetRes = this.prepareCached(
          `UPDATE relay_v2_targets SET status = 'offline'
           WHERE status != 'offline'
             AND grant_id IN (SELECT grant_id FROM relay_v2_grants WHERE principal_id = ?)`,
        )
        .run(principalId);

      const sessRes = this.prepareCached(
          `UPDATE relay_v2_sessions
           SET status = 'stopping', stop_requested_at = COALESCE(stop_requested_at, ?),
               stop_deadline_at = COALESCE(stop_deadline_at, ?), stop_reason = 'principal_revoked', updated_at = ?
           WHERE status NOT IN ('completed', 'failed', 'cancelled', 'stopping')
             AND (
               owner_principal_id = ?
               OR lease_owner_target_id IN (
                 SELECT t.target_id FROM relay_v2_targets t
                 JOIN relay_v2_grants g ON g.grant_id = t.grant_id
                 WHERE g.principal_id = ?
               )
             )`,
        )
        .run(nowIso, stopDeadlineIso, nowIso, principalId, principalId);

      this.prepareCached(
          `UPDATE relay_v2_approvals
           SET status = 'cancelled', resolved_at = ?
           WHERE status = 'pending'
             AND session_id IN (
               SELECT session_id FROM relay_v2_sessions
               WHERE owner_principal_id = ?
                  OR lease_owner_target_id IN (
                    SELECT t.target_id FROM relay_v2_targets t
                    JOIN relay_v2_grants g ON g.grant_id = t.grant_id
                    WHERE g.principal_id = ?
                  )
             )`,
        )
        .run(nowIso, principalId, principalId);

      return {
        revoked_grants: grantRes.changes,
        stopped_sessions: sessRes.changes,
        offlined_targets: targetRes.changes,
        cancelled_webhooks: whRes.changes,
      };
    });
  }

  // ── Targets ───────────────────────────────────────────────────────────────

  upsertTarget(input: UpsertTargetInput): RelayV2TargetRecord {
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const lastSeenAt = input.last_seen_at ?? now.toISOString();
    return this.inImmediateTx(() => {
      const grant = this.getGrantById(input.grant_id);
      if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs)) {
        throw new Error(`Worker grant ${input.grant_id} is missing, revoked, or expired`);
      }
      if (grant.role !== 'worker') {
        throw new Error(`Grant ${input.grant_id} is not a worker grant`);
      }
      if (grant.bound_target_id !== input.target_id) {
        throw new Error(`Worker grant ${input.grant_id} is not bound to target ${input.target_id}`);
      }
      if (grant.max_isolation_level === 'same_uid_advisory' && input.isolation_level === 'os_isolated') {
        throw new Error(`Worker grant ${input.grant_id} cannot register isolation_level="os_isolated"`);
      }
      const trustOrder: Record<RelayV2WorkerTrustTier, number> = {
        sandboxed: 0,
        standard: 1,
        owner_only: 2,
      };
      if (
        grant.worker_trust_tier &&
        trustOrder[input.trust_tier] > trustOrder[grant.worker_trust_tier]
      ) {
        throw new Error(
          `Worker grant ${input.grant_id} max trust_tier is "${grant.worker_trust_tier}" (requested "${input.trust_tier}")`,
        );
      }
      if (grant.worker_allowed_roots !== null) {
        const allowedRoots = grant.worker_allowed_roots.map((r) => posix.normalize(r.replace(/\\/g, '/')).replace(/\/+$/, ''));
        for (const reqRoot of input.allowed_workspace_roots) {
          const normReq = posix.normalize(reqRoot.replace(/\\/g, '/')).replace(/\/+$/, '');
          const within = allowedRoots.some((ar) => normReq === ar || normReq.startsWith(`${ar}/`));
          if (!within) {
            throw new Error(`Requested workspace root "${reqRoot}" exceeds grant worker_allowed_roots`);
          }
        }
      }
      if (grant.worker_allowed_drivers !== null && input.drivers && input.drivers.length > 0) {
        const allowedDrivers = new Set(grant.worker_allowed_drivers);
        for (const drv of input.drivers) {
          const drvId =
            typeof drv === 'string'
              ? drv
              : drv && typeof drv === 'object' && typeof (drv as { driver_id?: unknown }).driver_id === 'string'
                ? (drv as { driver_id: string }).driver_id
                : drv && typeof drv === 'object' && typeof (drv as { id?: unknown }).id === 'string'
                  ? (drv as { id: string }).id
                  : null;
          if (!drvId || !allowedDrivers.has(drvId)) {
            throw new Error(`Requested driver "${String(drvId)}" exceeds grant worker_allowed_drivers`);
          }
        }
      }
      const sanTarget = relayV2Sanitize(
        {
          label: input.label,
          meta: input.meta ?? {},
          drivers: input.drivers ?? [],
          harnesses: input.harnesses ?? [],
        },
        { allowedWorkspaceRoots: input.allowed_workspace_roots },
      );
      if (!sanTarget.ok) {
        throw relaySecretBlockedError('target registration metadata matched secret or forbidden host path policy');
      }
      const effectiveIsolation: RelayV2IsolationLevel =
        grant.max_isolation_level === 'same_uid_advisory' ? 'same_uid_advisory' : input.isolation_level;
      const canEnforce = effectiveIsolation === 'os_isolated' && input.can_enforce_approvals ? 1 : 0;
      if (canEnforce === 0) {
        const terminalList = RELAY_V2_TERMINAL_SESSION_STATUSES.map(() => '?').join(', ');
        const activeEnforced = this.prepareCached(
            `SELECT COUNT(*) AS cnt FROM relay_v2_sessions
             WHERE lease_owner_target_id = ? AND require_enforced_approvals = 1 AND status NOT IN (${terminalList})`,
          )
          .get(input.target_id, ...RELAY_V2_TERMINAL_SESSION_STATUSES) as { cnt: number };
        if (activeEnforced.cnt > 0) {
          const osTargets = this.listTargets({ status: 'online' })
            .filter((t) => t.can_enforce_approvals && t.target_id !== input.target_id)
            .map((t) => t.target_id);
          throw relayTargetCannotEnforceApprovalsError(osTargets);
        }
      }
      this.prepareCached(
          `INSERT INTO relay_v2_targets (
            target_id, grant_id, label, kind, isolation_level, trust_tier,
            can_enforce_approvals, allowed_workspace_roots_json, worker_incarnation_id,
            drivers_json, harnesses_json, transport, status, last_seen_at, meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(target_id) DO UPDATE SET
            grant_id = excluded.grant_id,
            label = excluded.label,
            kind = excluded.kind,
            isolation_level = excluded.isolation_level,
            trust_tier = excluded.trust_tier,
            can_enforce_approvals = excluded.can_enforce_approvals,
            allowed_workspace_roots_json = excluded.allowed_workspace_roots_json,
            worker_incarnation_id = excluded.worker_incarnation_id,
            drivers_json = excluded.drivers_json,
            harnesses_json = excluded.harnesses_json,
            transport = excluded.transport,
            status = excluded.status,
            last_seen_at = excluded.last_seen_at,
            meta_json = excluded.meta_json`,
        )
        .run(
          input.target_id,
          input.grant_id,
          sanTarget.value.label,
          input.kind,
          effectiveIsolation,
          input.trust_tier,
          canEnforce,
          JSON.stringify(input.allowed_workspace_roots),
          input.worker_incarnation_id,
          JSON.stringify(sanTarget.value.drivers),
          JSON.stringify(sanTarget.value.harnesses),
          input.transport,
          input.status ?? 'online',
          lastSeenAt,
          JSON.stringify(sanTarget.value.meta),
        );
      return this.getTarget(input.target_id)!;
    });
  }

  getTarget(targetId: string): RelayV2TargetRecord | null {
    const row = this.prepareCached('SELECT * FROM relay_v2_targets WHERE target_id = ?')
      .get(targetId) as Record<string, unknown> | null;
    return row ? mapTargetRow(row) : null;
  }

  listTargets(opts: { status?: RelayV2TargetStatus } = {}): RelayV2TargetRecord[] {
    const rows = opts.status
      ? (this.prepareCached('SELECT * FROM relay_v2_targets WHERE status = ? ORDER BY target_id ASC')
          .all(opts.status) as Record<string, unknown>[])
      : (this.prepareCached('SELECT * FROM relay_v2_targets ORDER BY target_id ASC').all() as Record<string, unknown>[]);
    return rows.map(mapTargetRow);
  }

  // ── Sessions & Quotas ─────────────────────────────────────────────────────

  createSession(input: CreateSessionInput): { session: RelayV2SessionRecord; idempotent_replay: boolean } {
    const nowIso = (input.now ?? new Date()).toISOString();
    const lane = input.lane ?? 'default';

    const nowMs = (input.now ?? new Date()).getTime();

    return this.inImmediateTx(() => {
      const grant = this.getGrantById(input.grant_id);
      if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs)) {
        throw new Error(`Grant ${input.grant_id} is missing, revoked, or expired`);
      }
      if (grant.role !== 'admin') {
        if (grant.role !== 'controller' || !grant.scopes.includes('session:control')) {
          throw new Error(`Grant ${input.grant_id} lacks controller session:control scope`);
        }
        if (grant.principal_id !== input.owner_principal_id) {
          throw new Error(`Grant ${input.grant_id} principal mismatch for session creation`);
        }
        const targetAllowed =
          grant.allowed_targets.includes('*') || grant.allowed_targets.includes(input.lease_owner_target_id);
        if (!targetAllowed) {
          throw new Error(`Grant ${input.grant_id} is not authorized for target ${input.lease_owner_target_id}`);
        }
        const harnessAllowed =
          grant.allowed_harnesses.includes('*') || grant.allowed_harnesses.includes(input.harness_id);
        if (!harnessAllowed) {
          throw new Error(`Grant ${input.grant_id} is not authorized for harness ${input.harness_id}`);
        }
      }

      const existing = this.prepareCached('SELECT * FROM relay_v2_sessions WHERE owner_principal_id = ? AND idempotency_key = ?')
        .get(input.owner_principal_id, input.idempotency_key) as Record<string, unknown> | null;
      if (existing) {
        if (String(existing.request_hash) !== input.request_hash) {
          throw relayIdempotencyConflictError(input.idempotency_key);
        }
        return { session: mapSessionRow(existing), idempotent_replay: true };
      }

      const target = this.getTarget(input.lease_owner_target_id);
      if (!target || target.status !== 'online') {
        throw new Error(`Target ${input.lease_owner_target_id} is missing or offline`);
      }
      const workerGrant = this.getGrantById(target.grant_id);
      if (!workerGrant || workerGrant.revoked_at !== null || !(Date.parse(workerGrant.expires_at) > nowMs)) {
        throw new Error(`Target ${input.lease_owner_target_id} worker grant is revoked or expired`);
      }
      if (workerGrant.worker_allowed_drivers !== null && !workerGrant.worker_allowed_drivers.includes(input.driver_id)) {
        throw new Error(
          `Target ${input.lease_owner_target_id} worker grant does not permit driver "${input.driver_id}"`,
        );
      }
      const advertisedDrivers = new Set(
        target.drivers
          .map((d) => extractAdvertisedCapabilityId(d, ['driver_id', 'id']))
          .filter((id): id is string => id !== null),
      );
      if (!advertisedDrivers.has(input.driver_id)) {
        throw new Error(
          `Target ${input.lease_owner_target_id} does not advertise driver "${input.driver_id}"`,
        );
      }
      const advertisedHarnesses = new Set(
        target.harnesses
          .map((h) => extractAdvertisedCapabilityId(h, ['harness_id', 'id', 'name']))
          .filter((id): id is string => id !== null),
      );
      if (!advertisedHarnesses.has(input.harness_id)) {
        throw new Error(
          `Target ${input.lease_owner_target_id} does not advertise harness "${input.harness_id}"`,
        );
      }
      if (input.require_enforced_approvals && !target.can_enforce_approvals) {
        const osTargets = this.listTargets({ status: 'online' })
          .filter((t) => t.can_enforce_approvals)
          .map((t) => t.target_id);
        throw relayTargetCannotEnforceApprovalsError(osTargets);
      }

      const sanTitle = relayV2Sanitize(input.title);
      if (!sanTitle.ok) {
        throw relaySecretBlockedError('session title matched secret or forbidden host path policy');
      }
      const sanWorkspaceMeta = relayV2Sanitize(input.workspace_meta ?? {});
      if (!sanWorkspaceMeta.ok) {
        throw relaySecretBlockedError('session workspace_meta matched secret or forbidden host path policy');
      }

      const terminalList = RELAY_V2_TERMINAL_SESSION_STATUSES.map(() => '?').join(', ');
      const activeCountRow = this.prepareCached(
          `SELECT COUNT(*) AS cnt FROM relay_v2_sessions
           WHERE grant_id = ? AND status NOT IN (${terminalList})`,
        )
        .get(input.grant_id, ...RELAY_V2_TERMINAL_SESSION_STATUSES) as { cnt: number };
      if (activeCountRow.cnt >= grant.max_concurrent_sessions) {
        throw relayQuotaExceededError('max_concurrent_sessions', grant.max_concurrent_sessions);
      }

      const activeLaneRows = this.prepareCached(
          `SELECT DISTINCT lane FROM relay_v2_sessions
           WHERE grant_id = ? AND status NOT IN (${terminalList})`,
        )
        .all(input.grant_id, ...RELAY_V2_TERMINAL_SESSION_STATUSES) as Array<{ lane: string }>;
      const activeLanes = new Set(activeLaneRows.map((r) => r.lane));
      if (!activeLanes.has(lane) && activeLanes.size >= grant.max_lanes) {
        throw relayQuotaExceededError('max_lanes', grant.max_lanes);
      }

      const sessionId = input.session_id ?? `sess_${randomUUID().replace(/-/g, '')}`;
      const status = input.status ?? 'starting';
      const initialSnapshot: RelayV2RollingSnapshot = {
        ...emptyRollingSnapshot(),
        effective_status: status,
      };

      this.prepareCached(
          `INSERT INTO relay_v2_sessions (
            session_id, owner_principal_id, grant_id, parent_session_id, forked_from_session_id,
            source_quiescence, title, harness_id, driver_id, lease_owner_target_id,
            lease_epoch, lease_expires_at, lane, status, approval_policy,
            require_enforced_approvals, auto_deny_tainted_high_risk, native_session_id,
            workspace_handle, workspace_meta_json, latest_plan_json, rolling_snapshot_json,
            last_seq, min_retained_seq, taint_flags_json, idempotency_key, request_hash,
            created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          input.owner_principal_id,
          input.grant_id,
          input.parent_session_id ?? null,
          input.forked_from_session_id ?? null,
          input.source_quiescence ?? 'verified',
          sanTitle.value,
          input.harness_id,
          input.driver_id,
          input.lease_owner_target_id,
          input.lease_epoch ?? 1,
          input.lease_expires_at,
          lane,
          status,
          input.approval_policy ?? 'harness_default',
          input.require_enforced_approvals ? 1 : 0,
          input.auto_deny_tainted_high_risk ? 1 : 0,
          input.native_session_id ?? null,
          input.workspace_handle,
          JSON.stringify(sanWorkspaceMeta.value),
          null,
          JSON.stringify(initialSnapshot),
          0,
          1,
          JSON.stringify(input.taint_flags ?? []),
          input.idempotency_key,
          input.request_hash,
          nowIso,
          nowIso,
          input.expires_at,
        );

      return { session: this.getSession(sessionId)!, idempotent_replay: false };
    });
  }

  getSession(sessionId: string): RelayV2SessionRecord | null {
    const row = this.prepareCached('SELECT * FROM relay_v2_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | null;
    return row ? mapSessionRow(row) : null;
  }

  updateSessionStatus(
    sessionId: string,
    status: RelayV2SessionStatus,
    nowIso: string = new Date().toISOString(),
  ): boolean {
    const res = this.prepareCached('UPDATE relay_v2_sessions SET status = ?, updated_at = ? WHERE session_id = ?')
      .run(status, nowIso, sessionId);
    return res.changes > 0;
  }

  // ── Event WAL, Durable Dedupe & Rolling-Snapshot Compaction ───────────────

  private compactInsideTx(
    sessionId: string,
    maxRetainedEvents: number,
    maxRetainedBytes: number,
    nowIso: string,
    sanitizeOpts: RelayV2SanitizeOpts = {},
  ): { pruned_count: number; min_retained_seq: number } {
    const stats = this.prepareCached(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total_bytes FROM relay_v2_session_events WHERE session_id = ?',
      )
      .get(sessionId) as { cnt: number; total_bytes: number };

    if (stats.cnt <= maxRetainedEvents && stats.total_bytes <= maxRetainedBytes) {
      const sess = this.prepareCached('SELECT min_retained_seq FROM relay_v2_sessions WHERE session_id = ?')
        .get(sessionId) as { min_retained_seq: number };
      return { pruned_count: 0, min_retained_seq: sess.min_retained_seq };
    }

    const metaRows = this.prepareCached('SELECT seq, bytes FROM relay_v2_session_events WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as Array<{ seq: number; bytes: number }>;

    const targetEvents = maxRetainedEvents >= 10 ? Math.max(1, Math.floor(maxRetainedEvents * 0.9)) : maxRetainedEvents;
    const targetBytes = maxRetainedBytes >= 1024 ? Math.max(1, Math.floor(maxRetainedBytes * 0.9)) : maxRetainedBytes;

    let keepCount = metaRows.length;
    let keepBytes = stats.total_bytes;
    let pruneCount = 0;

    while (pruneCount < metaRows.length - 1 && (keepCount > targetEvents || keepBytes > targetBytes)) {
      keepCount--;
      keepBytes -= metaRows[pruneCount]!.bytes;
      pruneCount++;
    }

    if (pruneCount === 0) {
      const sess = this.prepareCached('SELECT min_retained_seq FROM relay_v2_sessions WHERE session_id = ?')
        .get(sessionId) as { min_retained_seq: number };
      return { pruned_count: 0, min_retained_seq: sess.min_retained_seq };
    }

    const newMinRetainedSeq = metaRows[pruneCount]!.seq;
    const prunedRows = this.prepareCached('SELECT * FROM relay_v2_session_events WHERE session_id = ? AND seq < ? ORDER BY seq ASC')
      .all(sessionId, newMinRetainedSeq) as Record<string, unknown>[];
    const pruned = prunedRows.map(mapEventRow);
    const sessRow = this.prepareCached('SELECT rolling_snapshot_json FROM relay_v2_sessions WHERE session_id = ?')
      .get(sessionId) as { rolling_snapshot_json: string };
    const snapshot = parseRollingSnapshot(sessRow.rolling_snapshot_json);

    let prunedHasPlan = false;
    for (const ev of pruned) {
      if (ev.kind === 'plan.update' && !ev.redacted && ev.payload_json) prunedHasPlan = true;
      foldEventIntoSnapshot(snapshot, ev, sanitizeOpts);
    }

    const newerRetainedPlan = this.prepareCached(
        "SELECT 1 FROM relay_v2_session_events WHERE session_id = ? AND seq >= ? AND kind = 'plan.update' AND redacted = 0 LIMIT 1",
      )
      .get(sessionId, newMinRetainedSeq);
    const compactedPlanJson = snapshot.latest_plan !== null ? JSON.stringify(snapshot.latest_plan) : null;
    const updateLatestPlanSql =
      prunedHasPlan && !newerRetainedPlan && compactedPlanJson !== null
        ? 'latest_plan_json = ?'
        : 'latest_plan_json = COALESCE(latest_plan_json, ?)';

    this.prepareCached(
        `UPDATE relay_v2_sessions
         SET rolling_snapshot_json = ?,
             ${updateLatestPlanSql},
             min_retained_seq = ?,
             updated_at = ?
         WHERE session_id = ?`,
      )
      .run(
        JSON.stringify(snapshot),
        compactedPlanJson,
        newMinRetainedSeq,
        nowIso,
        sessionId,
      );

    this.prepareCached('DELETE FROM relay_v2_session_events WHERE session_id = ? AND seq < ?')
      .run(sessionId, newMinRetainedSeq);

    return { pruned_count: pruneCount, min_retained_seq: newMinRetainedSeq };
  }

  appendEvents(
    sessionId: string,
    leaseEpoch: number,
    events: readonly AppendEventInput[],
    opts: {
      now?: Date;
      dedupeTtlMs?: number;
      maxRetainedEvents?: number;
      maxRetainedBytes?: number;
      sanitizeOpts?: RelayV2SanitizeOpts;
    } = {},
  ): AppendEventsResult {
    const now = opts.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const dedupeTtlMs = Math.max(opts.dedupeTtlMs ?? RELAY_V2_DEFAULT_DEDUPE_TTL_MS, RELAY_V2_DEFAULT_DEDUPE_TTL_MS);
    const dedupeExpiresAt = new Date(nowMs + dedupeTtlMs).toISOString();
    const maxRetainedEvents = opts.maxRetainedEvents ?? RELAY_V2_DEFAULT_MAX_RETAINED_EVENTS;
    const maxRetainedBytes = opts.maxRetainedBytes ?? RELAY_V2_DEFAULT_MAX_RETAINED_BYTES;
    const baseSan = opts.sanitizeOpts ?? this.sessionSanitizeOpts.get(sessionId) ?? this.defaultSanitizeOpts;
    const whNeedles = collectWebhookSecretNeedles(this);
    const sanitizeOpts: RelayV2SanitizeOpts = whNeedles.length > 0 ? { ...baseSan, extraNeedles: [...(baseSan.extraNeedles ?? []), ...whNeedles] } : baseSan;

    const result = this.inImmediateTx(() => {
      const sess = this.prepareCached(
          'SELECT lease_epoch, lease_expires_at, last_seq, min_retained_seq, rolling_snapshot_json FROM relay_v2_sessions WHERE session_id = ?',
        )
        .get(sessionId) as {
        lease_epoch: number;
        lease_expires_at: string;
        last_seq: number;
        min_retained_seq: number;
        rolling_snapshot_json: string;
      } | null;
      if (!sess) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (sess.lease_epoch !== leaseEpoch) {
        throw relayEpochMismatchError(sessionId, leaseEpoch, sess.lease_epoch);
      }
      if (!(Date.parse(sess.lease_expires_at) > nowMs)) {
        throw relayEpochMismatchError(sessionId, leaseEpoch, sess.lease_epoch);
      }

      const findDedupe = this.prepareCached(
        'SELECT seq, payload_sha256 FROM relay_v2_event_dedupe WHERE session_id = ? AND event_id = ?',
      );
      const findRetainedEvent = this.prepareCached(
        'SELECT seq, payload_sha256 FROM relay_v2_session_events WHERE session_id = ? AND event_id = ?',
      );
      const insertEvent = this.prepareCached(
        `INSERT INTO relay_v2_session_events (
          session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind,
          turn_id, item_id, redacted, payload_json, bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertDedupe = this.prepareCached(
        `INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const redactPriorEvent = this.prepareCached(
        'UPDATE relay_v2_session_events SET redacted = 1, payload_json = NULL, bytes = 0 WHERE session_id = ? AND seq = ?',
      );

      const snapshot = parseRollingSnapshot(sess.rolling_snapshot_json);
      const { staged, seqsToRedactInDb, taintedSnapshotItems } = stageRelayV2EventsForAppend({
        db: this.db,
        sessionId,
        events,
        snapshot,
        sanitizeOpts,
        isAlreadyCommitted: (eventId) =>
          Boolean(findDedupe.get(sessionId, eventId) || findRetainedEvent.get(sessionId, eventId)),
      });

      for (const seq of seqsToRedactInDb) { redactPriorEvent.run(sessionId, seq); scrubWebhookDeliveriesForSeqInTx(this, sessionId, seq, nowIso); }

      let lastSeq = sess.last_seq;
      let latestPlanJson: string | null = null;
      const appended: Array<{ event_id: string; seq: number; deduplicated: boolean }> = [];

      for (const item of staged) {
        const { ev, isRedacted, storedPayload, sanitizedObj, dedupePayloadSha } = item;
        const payloadSha = dedupePayloadSha;
        const existingDedupe = findDedupe.get(sessionId, ev.event_id) as { seq: number; payload_sha256: string } | null;
        if (existingDedupe) {
          if (existingDedupe.payload_sha256 !== payloadSha) {
            throw relayIdempotencyConflictError(ev.event_id, 'event_payload_mismatch');
          }
          appended.push({ event_id: ev.event_id, seq: existingDedupe.seq, deduplicated: true });
          continue;
        }
        const existingRetained = findRetainedEvent.get(sessionId, ev.event_id) as {
          seq: number;
          payload_sha256: string;
        } | null;
        if (existingRetained) {
          if (existingRetained.payload_sha256 !== payloadSha) {
            throw relayIdempotencyConflictError(ev.event_id, 'event_payload_mismatch');
          }
          insertDedupe.run(sessionId, ev.event_id, existingRetained.seq, payloadSha, dedupeExpiresAt);
          appended.push({ event_id: ev.event_id, seq: existingRetained.seq, deduplicated: true });
          continue;
        }

        const seq = ++lastSeq;
        const bytes = storedPayload === null ? 0 : Buffer.byteLength(storedPayload, 'utf8');
        insertEvent.run(
          sessionId,
          seq,
          ev.event_id,
          payloadSha,
          leaseEpoch,
          ev.ts,
          ev.kind,
          ev.turn_id ?? null,
          ev.item_id ?? null,
          isRedacted ? 1 : 0,
          storedPayload,
          bytes,
        );
        insertDedupe.run(sessionId, ev.event_id, seq, payloadSha, dedupeExpiresAt);
        enqueueWebhookDeliveriesForEventInTx(this, { sessionId, eventSeq: seq, eventId: ev.event_id, eventKind: ev.kind, eventTs: ev.ts, leaseEpoch, redacted: isRedacted, payloadJson: storedPayload, nowMs });
        if (ev.kind === 'plan.update' && !isRedacted && sanitizedObj !== null) {
          latestPlanJson = JSON.stringify(sanitizedObj.plan ?? sanitizedObj);
        }
        appended.push({ event_id: ev.event_id, seq, deduplicated: false });
      }

      if (taintedSnapshotItems.size > 0) {
        for (const itemId of taintedSnapshotItems) {
          const cur = snapshot.in_progress_items[itemId];
          if (cur) {
            snapshot.in_progress_items[itemId] = { ...cur, text: '[redacted]', redacted: true };
          }
        }
        this.prepareCached(
            `UPDATE relay_v2_sessions
             SET last_seq = ?,
                 latest_plan_json = COALESCE(?, latest_plan_json),
                 rolling_snapshot_json = ?,
                 updated_at = ?
             WHERE session_id = ?`,
          )
          .run(lastSeq, latestPlanJson, JSON.stringify(snapshot), nowIso, sessionId);
      } else {
        this.prepareCached(
            `UPDATE relay_v2_sessions
             SET last_seq = ?,
                 latest_plan_json = COALESCE(?, latest_plan_json),
                 updated_at = ?
             WHERE session_id = ?`,
          )
          .run(lastSeq, latestPlanJson, nowIso, sessionId);
      }

      const compacted = this.compactInsideTx(sessionId, maxRetainedEvents, maxRetainedBytes, nowIso, sanitizeOpts);
      return {
        appended,
        last_seq: lastSeq,
        min_retained_seq: compacted.min_retained_seq,
        pruned_count: compacted.pruned_count,
      };
    });
    if (opts.sanitizeOpts) {
      this.sessionSanitizeOpts.set(sessionId, opts.sanitizeOpts);
    }
    return result;
  }

  compactSessionEvents(
    sessionId: string,
    opts: {
      maxRetainedEvents?: number;
      maxRetainedBytes?: number;
      now?: Date;
      sanitizeOpts?: RelayV2SanitizeOpts;
    } = {},
  ): { pruned_count: number; min_retained_seq: number } {
    const nowIso = (opts.now ?? new Date()).toISOString();
    const maxRetainedEvents = opts.maxRetainedEvents ?? RELAY_V2_DEFAULT_MAX_RETAINED_EVENTS;
    const maxRetainedBytes = opts.maxRetainedBytes ?? RELAY_V2_DEFAULT_MAX_RETAINED_BYTES;
    const sanitizeOpts =
      opts.sanitizeOpts ?? this.sessionSanitizeOpts.get(sessionId) ?? this.defaultSanitizeOpts;
    return this.inImmediateTx(() =>
      this.compactInsideTx(sessionId, maxRetainedEvents, maxRetainedBytes, nowIso, sanitizeOpts),
    );
  }

  private inReadTx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.run('BEGIN DEFERRED');
    this.txDepth = 1;
    try {
      const res = fn();
      this.txDepth = 0;
      this.db.run('COMMIT');
      return res;
    } catch (err) {
      this.txDepth = 0;
      try {
        this.db.run('ROLLBACK');
      } catch { // silent-read-ok: best-effort ROLLBACK cleanup before rethrowing read error
      }
      throw err;
    }
  }

  readSessionEvents(
    sessionId: string,
    opts: {
      afterSeq?: number;
      limit?: number;
      from?: 'latest' | 'min_retained';
      sanitizeOpts?: RelayV2SanitizeOpts;
    } = {},
  ): ReadSessionEventsResult {
    return this.inReadTx(() => {
      const sess = this.getSession(sessionId);
      if (!sess) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const afterSeq = opts.afterSeq ?? 0;
      const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
      const from = opts.from ?? 'latest';

      if (afterSeq < sess.min_retained_seq - 1) {
        const snapshot = parseRollingSnapshot(JSON.stringify(sess.rolling_snapshot));
        const retainedRows = this.prepareCached('SELECT * FROM relay_v2_session_events WHERE session_id = ? ORDER BY seq ASC')
          .all(sessionId) as Record<string, unknown>[];
        const retainedEvents = retainedRows.map(mapEventRow);
        if (from === 'latest') {
          const readSanitizeOpts =
            opts.sanitizeOpts ?? this.sessionSanitizeOpts.get(sessionId) ?? this.defaultSanitizeOpts;
          for (const ev of retainedEvents) {
            foldEventIntoSnapshot(snapshot, ev, readSanitizeOpts);
          }
          // Reconcile effective_status against authoritative session status (e.g. live revocation -> stopping).
          snapshot.effective_status = sess.status;
          return {
            truncated: true,
            snapshot,
            snapshot_seq: sess.last_seq,
            current_status: sess.status,
            events: [],
            next_after_seq: sess.last_seq,
            min_retained_seq: sess.min_retained_seq,
            last_seq: sess.last_seq,
          };
        }
        // For from='min_retained', keep historical snapshot sequence-consistent as
        // of min_retained_seq - 1 and expose authoritative current_status separately.
        const snapshotSeq = Math.max(0, sess.min_retained_seq - 1);
        snapshot.as_of_seq = snapshotSeq;
        const page = retainedEvents.slice(0, limit);
        const nextAfterSeq = page.length > 0 ? page[page.length - 1]!.seq : snapshotSeq;
        return {
          truncated: true,
          snapshot,
          snapshot_seq: snapshotSeq,
          current_status: sess.status,
          events: page,
          next_after_seq: nextAfterSeq,
          min_retained_seq: sess.min_retained_seq,
          last_seq: sess.last_seq,
        };
      }

      if (afterSeq > sess.last_seq) {
        return {
          truncated: false,
          snapshot: null,
          snapshot_seq: sess.last_seq,
          current_status: sess.status,
          events: [],
          next_after_seq: sess.last_seq,
          min_retained_seq: sess.min_retained_seq,
          last_seq: sess.last_seq,
        };
      }

      const rows = this.prepareCached('SELECT * FROM relay_v2_session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(sessionId, afterSeq, limit) as Record<string, unknown>[];
      const events = rows.map(mapEventRow);
      const nextAfterSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
      return {
        truncated: false,
        snapshot: null,
        snapshot_seq: sess.last_seq,
        current_status: sess.status,
        events,
        next_after_seq: nextAfterSeq,
        min_retained_seq: sess.min_retained_seq,
        last_seq: sess.last_seq,
      };
    });
  }

  sweepExpiredEventDedupe(nowIso: string = new Date().toISOString()): number {
    // Keep dedupe records for events still retained in relay_v2_session_events
    // so retries on quiet sessions never collide with UNIQUE(session_id, event_id).
    return this.prepareCached(
        `DELETE FROM relay_v2_event_dedupe
         WHERE expires_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM relay_v2_session_events e
             WHERE e.session_id = relay_v2_event_dedupe.session_id
               AND e.event_id = relay_v2_event_dedupe.event_id
           )`,
      )
      .run(nowIso).changes;
  }

  // ── Scoped Nonces (>= 605s retention covering future-skewed timestamps) ───

  consumeNonce(
    grantId: string,
    nonce: string,
    requestTsSec: number,
    nowSec: number = Math.floor(Date.now() / 1000),
  ): { accepted: boolean; expires_at: string; nonce_hash: string } {
    const nonceHash = sha256Hex(`${grantId}\0${nonce}`);
    const nowIso = new Date(nowSec * 1000).toISOString();
    const expiresAtSec = Math.max(
      nowSec + RELAY_V2_NONCE_MIN_RETENTION_SEC,
      requestTsSec + RELAY_V2_NONCE_FUTURE_PAD_SEC,
    );
    const expiresAtIso = new Date(expiresAtSec * 1000).toISOString();

    const accepted = this.inImmediateTx(() => {
      this.prepareCached('DELETE FROM relay_v2_nonces WHERE nonce_hash = ? AND expires_at <= ?')
        .run(nonceHash, nowIso);
      const res = this.prepareCached('INSERT OR IGNORE INTO relay_v2_nonces (nonce_hash, expires_at) VALUES (?, ?)')
        .run(nonceHash, expiresAtIso);
      return res.changes === 1;
    });

    return { accepted, expires_at: expiresAtIso, nonce_hash: nonceHash };
  }

  getNonceRecord(grantId: string, nonce: string): { nonce_hash: string; expires_at: string } | null {
    const nonceHash = sha256Hex(`${grantId}\0${nonce}`);
    return this.prepareCached('SELECT nonce_hash, expires_at FROM relay_v2_nonces WHERE nonce_hash = ?')
      .get(nonceHash) as { nonce_hash: string; expires_at: string } | null;
  }

  sweepExpiredNonces(nowIso: string = new Date().toISOString()): number {
    return this.prepareCached('DELETE FROM relay_v2_nonces WHERE expires_at <= ?').run(nowIso).changes;
  }

  // ── v2 Canary Runs (strictly disjoint from v1 relay_canary_runs) ──────────

  recordCanaryRun(receipt: RelayV2CanaryReceipt): number {
    if (parseStrictIsoMs(receipt.recorded_at) === null || parseStrictIsoMs(receipt.expires_at) === null) {
      throw new Error('Canary receipt recorded_at and expires_at must be valid ISO-8601 timestamps');
    }
    const res = this.prepareCached(
        `INSERT INTO relay_v2_canary_runs (
          release_sha, driver_digests_json, trust_mode, config_hash, passed,
          owner_brain_reads, cross_profile_leaks, sentinel_bytes_leaked,
          expires_at, receipt_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.release_sha,
        JSON.stringify(receipt.driver_digests),
        receipt.trust_mode,
        receipt.config_hash,
        receipt.passed ? 1 : 0,
        receipt.owner_brain_reads,
        receipt.cross_profile_leaks,
        receipt.sentinel_bytes_leaked,
        receipt.expires_at,
        JSON.stringify(receipt),
        receipt.recorded_at,
      );
    return Number(res.lastInsertRowid);
  }

  /**
   * Admission gate query: inspects ONLY the newest relay_v2_canary_runs row
   * matching (release_sha, config_hash) and admits iff passed = 1 AND
   * expires_at > now (a newer failed run invalidates earlier passes).
   */
  getValidCanaryReceipt(opts: {
    release_sha: string;
    config_hash: string;
    now?: Date;
  }): RelayV2CanaryRunRecord | null {
    const row = this.prepareCached(
        `SELECT * FROM relay_v2_canary_runs
         WHERE release_sha = ? AND config_hash = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(opts.release_sha, opts.config_hash) as Record<string, unknown> | null;
    if (!row) return null;
    const record = mapCanaryRow(row);
    const recordedMs = parseStrictIsoMs(record.recorded_at);
    const expiresMs = parseStrictIsoMs(record.expires_at);
    const nowMs = (opts.now ?? new Date()).getTime();
    if (
      !record.passed ||
      recordedMs === null ||
      expiresMs === null ||
      !(recordedMs <= expiresMs) ||
      !(expiresMs > nowMs)
    ) {
      return null;
    }
    return record;
  }

  getLatestCanaryReceipt(): RelayV2CanaryRunRecord | null {
    const row = this.prepareCached('SELECT * FROM relay_v2_canary_runs ORDER BY id DESC LIMIT 1')
      .get() as Record<string, unknown> | null;
    return row ? mapCanaryRow(row) : null;
  }
}

export function openRelayV2Store(opts: OpenRelayV2StoreOpts = {}): RelayV2Store {
  const env = opts.env ?? process.env;
  const dbPath = opts.dbPath ?? resolveDefaultRelayV2DbPath(env);
  const { db, location } = openHardenedRelayV2Db({
    dbPath,
    env,
    extraV1Paths: opts.extraV1Paths,
  });
  return new RelayV2Store(db, location, opts.sanitizeOpts ?? { env });
}
