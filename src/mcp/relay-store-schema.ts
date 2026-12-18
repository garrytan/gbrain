/**
 * Hardened SQLite schema, constants, error model, peer-ID normalization,
 * fail-closed L1 token scanning, and canonical hashing for Level 1 RelayStore
 * (MR-279104 M1B / GST-6802).
 *
 * Strictly isolated from Relay v1 (relay.sqlite), Relay v2 (relay-v2.sqlite),
 * and the owner BrainEngine database (zero BrainEngine schema mutations).
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

export const RELAY_L1_MAX_PAYLOAD_BYTES = 64 * 1024;
export const RELAY_L1_MIN_TTL_MS = 1_000;
export const RELAY_L1_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const RELAY_L1_MAX_GRANT_TTL_MS = 60 * 60 * 1000;
export const RELAY_L1_MAX_HANDOFF_TTL_MS = 60 * 60 * 1000;
export const RELAY_L1_DEFAULT_ASK_DEDUP_TTL_MS = 2 * 60 * 60 * 1000;
export const RELAY_L1_MAX_ASK_TTL_MS = 24 * 60 * 60 * 1000;
export const RELAY_L1_DEFAULT_LEASE_MS = 30_000;
export const RELAY_L1_MIN_LEASE_MS = 1_000;
export const RELAY_L1_MAX_LEASE_MS = 5 * 60 * 1000;
export const RELAY_L1_DEFAULT_MAX_FAIL_COUNT = 3;
export const RELAY_L1_DEFAULT_QUOTA_NAMESPACE = 256;
export const RELAY_L1_DEFAULT_QUOTA_PRINCIPAL = 64;
export const RELAY_L1_DEFAULT_QUOTA_GLOBAL = 16_384;
export const RELAY_L1_DEFAULT_LIST_LIMIT = 50;
export const RELAY_L1_MAX_LIST_LIMIT = 200;
export const RELAY_L1_MAX_SOURCES_PER_GRANT = 256;
export const RELAY_L1_MAX_PARTICIPANTS_PER_GRANT = 256;
export const RELAY_L1_MAX_REASON_BYTES = 512;
export const RELAY_L1_MAX_SCAN_DEPTH = 64;
export const RELAY_L1_MAX_SCAN_NODES = 20_000;
export const RELAY_L1_TOKEN_RE = /gbrain_l1_[0-9a-f]{16,}/i;

export type RelayStoreErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_PEER_ID'
  | 'UNAUTHORIZED'
  | 'REVOKED'
  | 'DENIED'
  | 'SELF_PEER_FORBIDDEN'
  | 'SECRET_BLOCKED'
  | 'NOT_FOUND'
  | 'STALE_EPOCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'TERMINAL_STATE'
  | 'INVALID_TRANSITION'
  | 'EXPIRED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'CAPACITY_FULL'
  | 'RELAY_UNAVAILABLE'
  | 'TIMEOUT';

const RELAY_ERROR_HTTP_STATUS: Readonly<Record<RelayStoreErrorCode, number>> = Object.freeze({
  INVALID_INPUT: 400,
  INVALID_PEER_ID: 400,
  UNAUTHORIZED: 401,
  REVOKED: 401,
  DENIED: 403,
  SELF_PEER_FORBIDDEN: 403,
  SECRET_BLOCKED: 403,
  NOT_FOUND: 404,
  STALE_EPOCH: 409,
  IDEMPOTENCY_CONFLICT: 409,
  TERMINAL_STATE: 409,
  INVALID_TRANSITION: 409,
  EXPIRED: 410,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  CAPACITY_FULL: 429,
  RELAY_UNAVAILABLE: 503,
  TIMEOUT: 504,
});

export class RelayStoreError extends Error {
  readonly code: RelayStoreErrorCode;
  readonly http_status: number;
  readonly retry_after_ms?: number;

  constructor(code: RelayStoreErrorCode, message: string, opts?: { retry_after_ms?: number }) {
    super(message);
    this.name = 'RelayStoreError';
    this.code = code;
    this.http_status = RELAY_ERROR_HTTP_STATUS[code];
    if (opts?.retry_after_ms !== undefined) this.retry_after_ms = opts.retry_after_ms;
  }

  toSanitizedJson(): Record<string, unknown> {
    return {
      error: this.code,
      code: this.code,
      http_status: this.http_status,
      message: this.message,
      side_effects: 'none',
      ...(this.retry_after_ms !== undefined ? { retry_after_ms: this.retry_after_ms } : {}),
    };
  }
}

export interface NormalizedPeerId {
  display: string;
  canonical: string;
}

const PEER_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const INVISIBLE_OR_CTRL_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const URL_SEGMENT_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

export function normalizePeerAgentId(raw: unknown, field = 'agent_id'): NormalizedPeerId {
  if (typeof raw !== 'string') {
    throw new RelayStoreError('INVALID_PEER_ID', `${field} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || INVISIBLE_OR_CTRL_RE.test(trimmed) || !PEER_ID_RE.test(trimmed)) {
    throw new RelayStoreError('INVALID_PEER_ID', `${field} must match ^[A-Za-z0-9._:@/-]{1,128}$ after trimming.`);
  }
  return { display: trimmed, canonical: trimmed.toLowerCase() };
}

export function assertDistinctPeers(
  senderRaw: unknown,
  recipientRaw: unknown,
  senderField = 'sender_agent_id',
  recipientField = 'recipient_agent_id',
): { sender: NormalizedPeerId; recipient: NormalizedPeerId } {
  const sender = normalizePeerAgentId(senderRaw, senderField);
  const recipient = normalizePeerAgentId(recipientRaw, recipientField);
  if (sender.canonical === recipient.canonical) {
    throw new RelayStoreError(
      'SELF_PEER_FORBIDDEN',
      `${senderField} and ${recipientField} must be distinct peers.`,
    );
  }
  return { sender, recipient };
}

export function validateSafeIdentifier(raw: unknown, field: string, maxLen = 128): string {
  if (typeof raw !== 'string') {
    throw new RelayStoreError('INVALID_INPUT', `${field} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || INVISIBLE_OR_CTRL_RE.test(trimmed) || !SAFE_ID_RE.test(trimmed)) {
    throw new RelayStoreError('INVALID_INPUT', `${field} is invalid.`);
  }
  return trimmed;
}

export function validateOptionalSafeIdentifier(raw: unknown, field: string, maxLen = 128): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  return validateSafeIdentifier(raw, field, maxLen);
}

export function validateUrlSegmentIdentifier(raw: unknown, field: string, maxLen = 128): string {
  if (typeof raw !== 'string') {
    throw new RelayStoreError('INVALID_INPUT', `${field} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    trimmed === '.' ||
    trimmed === '..' ||
    INVISIBLE_OR_CTRL_RE.test(trimmed) ||
    !URL_SEGMENT_ID_RE.test(trimmed)
  ) {
    throw new RelayStoreError('INVALID_INPUT', `${field} is invalid.`);
  }
  return trimmed;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(src).sort()) {
      if (src[k] === undefined) continue;
      Object.defineProperty(out, k, {
        value: sortKeysDeep(src[k]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

export function computeCanonicalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortKeysDeep(value)), 'utf8').digest('hex');
}

export function computeServerIdempotencyKey(
  namespaceId: string,
  logicalTaskId: string,
  stepId: string,
  runId?: string,
): string {
  return createHash('sha256').update(JSON.stringify([namespaceId, runId ?? null, logicalTaskId, stepId]), 'utf8').digest('hex');
}

export function clampListLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return RELAY_L1_DEFAULT_LIST_LIMIT;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 1) return RELAY_L1_DEFAULT_LIST_LIMIT;
  return Math.min(RELAY_L1_MAX_LIST_LIMIT, Math.floor(n));
}

const FORBIDDEN_DB_BASENAMES = new Set(['relay-v2.sqlite', 'relay.sqlite']);
const FOREIGN_MARKER_TABLES = [
  'relay_tokens',
  'relay_requests',
  'relay_v2_grants',
  'relay_v2_sessions',
  'relay_v2_mailbox_routes',
  'pages',
  'oauth_clients',
] as const;

export const RELAY_L1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS relay_l1_grants (
    grant_id TEXT PRIMARY KEY,
    token_sha256 TEXT NOT NULL UNIQUE,
    namespace_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_canonical TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    run_id TEXT,
    assignment_id TEXT,
    question_id TEXT,
    allowed_tools_json TEXT NOT NULL,
    allowed_source_ids_json TEXT NOT NULL,
    allowed_participants_json TEXT,
    read_only INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
    allow_owner_only INTEGER NOT NULL DEFAULT 0 CHECK (allow_owner_only = 0),
    max_reads INTEGER NOT NULL,
    read_timeout_ms INTEGER NOT NULL,
    max_result_bytes INTEGER NOT NULL,
    max_body_bytes INTEGER NOT NULL,
    idempotency_key TEXT,
    request_hash TEXT,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER,
    UNIQUE (namespace_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_grants_ns ON relay_l1_grants (namespace_id, created_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_grants_run ON relay_l1_grants (run_id, assignment_id, worker_id)`,
  `CREATE TABLE IF NOT EXISTS relay_l1_revoked_tokens (
    token_sha256 TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    revoked_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS relay_l1_threads (
    namespace_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    logical_task_id TEXT NOT NULL,
    policy_epoch INTEGER NOT NULL DEFAULT 0,
    state_json TEXT,
    state_sha256 TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (namespace_id, thread_id),
    UNIQUE (namespace_id, logical_task_id)
  )`,
  `CREATE TABLE IF NOT EXISTS relay_l1_asks (
    enqueue_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ask_id TEXT NOT NULL UNIQUE,
    namespace_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    logical_task_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    sender_agent_id TEXT NOT NULL,
    sender_canonical TEXT NOT NULL,
    recipient_agent_id TEXT NOT NULL,
    recipient_canonical TEXT NOT NULL,
    sender_grant_id TEXT,
    recipient_grant_id TEXT,
    run_id TEXT,
    assignment_id TEXT,
    question_id TEXT,
    worker_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'leased', 'answered', 'withheld', 'denied', 'expired', 'cancelled')),
    epoch INTEGER NOT NULL DEFAULT 1,
    fail_count INTEGER NOT NULL DEFAULT 0,
    max_fail_count INTEGER NOT NULL DEFAULT 3,
    lease_holder TEXT,
    lease_grant_id TEXT,
    lease_expires_at_ms INTEGER,
    deadline_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    question_text TEXT NOT NULL,
    question_sha256 TEXT NOT NULL,
    reply_text TEXT,
    reply_sha256 TEXT,
    reply_envelope_json TEXT,
    source_ids_json TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    CHECK (sender_canonical <> recipient_canonical),
    UNIQUE (namespace_id, logical_task_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_asks_fairness ON relay_l1_asks (namespace_id, recipient_canonical, status, deadline_ms ASC, fail_count ASC, enqueue_seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_asks_lease ON relay_l1_asks (status, lease_expires_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_asks_expires ON relay_l1_asks (expires_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_asks_thread ON relay_l1_asks (namespace_id, thread_id, enqueue_seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_asks_ns_sender ON relay_l1_asks (namespace_id, sender_canonical, expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS relay_l1_handoffs (
    handoff_id TEXT PRIMARY KEY,
    namespace_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    logical_task_id TEXT NOT NULL,
    idempotency_key TEXT,
    request_hash TEXT NOT NULL,
    sender_agent_id TEXT NOT NULL,
    sender_canonical TEXT NOT NULL,
    recipient_agent_id TEXT NOT NULL,
    recipient_canonical TEXT NOT NULL,
    from_grant_id TEXT,
    to_grant_id TEXT,
    run_id TEXT,
    assignment_id TEXT,
    worker_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'revoked', 'expired')),
    policy_epoch INTEGER NOT NULL,
    checkpoint_json TEXT,
    checkpoint_sha256 TEXT,
    reason TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER,
    completed_at_ms INTEGER,
    CHECK (sender_canonical <> recipient_canonical),
    UNIQUE (namespace_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_handoffs_ns ON relay_l1_handoffs (namespace_id, created_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_handoffs_run ON relay_l1_handoffs (run_id, assignment_id, worker_id)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_l1_handoffs_thread ON relay_l1_handoffs (namespace_id, thread_id, created_at_ms DESC)`,
];

function lstatOrNull(p: string) {
  try { return lstatSync(p); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function statOrNull(p: string) {
  try { return statSync(p); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function tightenRelayDbPerms(dbPath: string): void {
  if (dbPath === ':memory:' || process.platform === 'win32') return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (lstatOrNull(p)?.isSymbolicLink()) continue;
      chmodSync(p, 0o600);
    } catch { /* silent-read-ok: sidecar wal/shm may not exist yet */ }
  }
}

export function openHardenedRelayL1Db(
  dbPath: string,
  opts?: { forbiddenPaths?: readonly string[] },
): Database {
  if (dbPath !== ':memory:') {
    const absPath = resolve(dbPath);
    if (FORBIDDEN_DB_BASENAMES.has(basename(absPath).toLowerCase())) {
      throw new RelayStoreError('DENIED', `Refusing to alias reserved relay database name: ${basename(absPath)}`);
    }
    const parentDir = dirname(absPath);
    const parentExisted = lstatOrNull(parentDir) !== null;
    if (!parentExisted) {
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        chmodSync(parentDir, 0o700);
      }
    }
    const realParent = realpathSync(parentDir);
    const canonicalDbPath = join(realParent, basename(absPath));
    for (const candidate of [absPath, `${absPath}-wal`, `${absPath}-shm`, canonicalDbPath, `${canonicalDbPath}-wal`, `${canonicalDbPath}-shm`]) {
      const st = lstatOrNull(candidate);
      if (st?.isSymbolicLink()) {
        throw new RelayStoreError('DENIED', 'Refusing symlinked Level 1 relay database or WAL sidecar.');
      }
    }
    const targetStat = statOrNull(canonicalDbPath);
    if (opts?.forbiddenPaths) {
      for (const fp of opts.forbiddenPaths) {
        const absForbidden = resolve(fp);
        let canonicalForbidden = absForbidden;
        try {
          canonicalForbidden = join(realpathSync(dirname(absForbidden)), basename(absForbidden));
        } catch { /* silent-read-ok: forbidden path parent may not exist */ }
        if (absForbidden === absPath || canonicalForbidden === canonicalDbPath) {
          throw new RelayStoreError('DENIED', 'Refusing to alias forbidden database path.');
        }
        const fStat = statOrNull(canonicalForbidden);
        if (targetStat && fStat && targetStat.dev === fStat.dev && targetStat.ino === fStat.ino) {
          throw new RelayStoreError('DENIED', 'Refusing to alias forbidden database inode.');
        }
      }
    }
  }

  const db = new Database(dbPath, { create: true });
  try {
    if (dbPath !== ':memory:') {
      tightenRelayDbPerms(dbPath);
    }
    const existingTables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name),
    );
    for (const marker of FOREIGN_MARKER_TABLES) {
      if (existingTables.has(marker)) {
        throw new RelayStoreError('DENIED', `Refusing to open foreign database containing table '${marker}'.`);
      }
    }
    if (dbPath !== ':memory:') {
      db.run('PRAGMA journal_mode = WAL');
      db.run('PRAGMA synchronous = FULL');
      db.run('PRAGMA busy_timeout = 5000');
      db.run('PRAGMA wal_autocheckpoint = 1000');
    }
    db.run('PRAGMA foreign_keys = ON');
    for (const stmt of RELAY_L1_SCHEMA_STATEMENTS) {
      db.run(stmt);
    }
    if (dbPath !== ':memory:') {
      tightenRelayDbPerms(dbPath);
    }
    return db;
  } catch (err) {
    try { db.close(); } catch { /* silent-read-ok: best-effort close before rethrowing init error */ }
    throw err;
  }
}

/**
 * Iterative, cycle-safe, fail-closed scanner for Level 1 tokens (`gbrain_l1_`).
 * Returns `true` if a token is detected OR if nesting depth, node count,
 * cyclic/shared object graphs, non-plain/symbol containers, or getter errors
 * prevent proving the value clean.
 */
export function containsRelayL1Token(value: unknown): boolean {
  try {
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      return false;
    }
    if (typeof value === 'string') {
      return RELAY_L1_TOKEN_RE.test(value);
    }
    if (typeof value !== 'object') {
      return true;
    }

    const seen = new WeakSet<object>();
    const stack: Array<{ node: object; depth: number }> = [{ node: value, depth: 0 }];
    let visited = 0;

    while (stack.length > 0) {
      const { node, depth } = stack.pop()!;
      if (depth > RELAY_L1_MAX_SCAN_DEPTH) return true;
      if (seen.has(node)) return true;
      seen.add(node);
      if (++visited > RELAY_L1_MAX_SCAN_NODES) return true;

      if (Array.isArray(node)) {
        if (node.length > RELAY_L1_MAX_SCAN_NODES) return true;
      } else {
        const proto = Object.getPrototypeOf(node);
        if (proto !== Object.prototype && proto !== null) return true;
      }
      if (Object.getOwnPropertySymbols(node).length > 0) return true;

      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (++visited > RELAY_L1_MAX_SCAN_NODES) return true;
        if (RELAY_L1_TOKEN_RE.test(k)) return true;
        if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') {
          continue;
        }
        if (typeof v === 'string') {
          if (RELAY_L1_TOKEN_RE.test(v)) return true;
        } else if (typeof v === 'object') {
          if (depth + 1 > RELAY_L1_MAX_SCAN_DEPTH) return true;
          stack.push({ node: v, depth: depth + 1 });
        } else {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

export interface RelayListCursor {
  created_at_ms: number;
  id: string;
}

export function encodeRelayCursor(createdAtMs: number, id: string): string {
  return Buffer.from(JSON.stringify({ ts: createdAtMs, id }), 'utf8').toString('base64url');
}

export function decodeRelayCursor(raw: string | undefined): RelayListCursor | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    throw new RelayStoreError('INVALID_INPUT', 'Malformed pagination cursor.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new RelayStoreError('INVALID_INPUT', 'Malformed pagination cursor.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RelayStoreError('INVALID_INPUT', 'Malformed pagination cursor.');
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.ts !== 'number' || !Number.isSafeInteger(rec.ts) || rec.ts < 0) {
    throw new RelayStoreError('INVALID_INPUT', 'Malformed pagination cursor.');
  }
  const id = validateSafeIdentifier(rec.id, 'cursor.id');
  return { created_at_ms: rec.ts, id };
}
