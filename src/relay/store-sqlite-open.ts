/**
 * Opening the relay's standalone SQLite file safely.
 *
 * The relay store holds bearer-token digests and kid messages, so the file is
 * owner-only from its first byte: a mode-0700 parent directory, an exclusive
 * mode-0600 create, and a refusal (never a silent chmod) when an existing
 * path is a symlink, belongs to another user, or is readable by group/other.
 * The same checks cover the WAL sidecars once WAL is active.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, writeSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export class RelayStoreSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayStoreSecurityError';
  }
}

export function resolveDefaultRelayDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.GBRAIN_HOME || join(homedir(), '.gbrain'), 'relay');
}

export function resolveDefaultRelayDbPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_DB_PATH || join(resolveDefaultRelayDir(env), 'relay.sqlite');
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function assertOwnerOnly(st: Stats, what: string, path: string): void {
  if (process.platform === 'win32') return;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new RelayStoreSecurityError(`Refusing ${what} owned by another user: ${path}`);
  if ((st.mode & 0o077) !== 0) {
    throw new RelayStoreSecurityError(`Refusing ${what} readable or writable by group/other (mode ${(st.mode & 0o777).toString(8)}): ${path}`);
  }
}

/** Throw unless `path` is a regular, non-symlink file owned by this user with no group/other bits. */
export function assertPrivateFile(path: string, what: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) throw new RelayStoreSecurityError(`Refusing ${what} that is a symlink: ${path}`);
  if (!st.isFile()) throw new RelayStoreSecurityError(`Refusing ${what} that is not a regular file: ${path}`);
  assertOwnerOnly(st, what, path);
}

/** Create `dir` at mode 0700, or verify an existing one is a real directory private to this user. */
export function ensurePrivateDir(dir: string, what = 'relay directory'): void {
  if (!lstatOrNull(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw new RelayStoreSecurityError(`Refusing ${what} that is a symlink: ${dir}`);
  if (!st.isDirectory()) throw new RelayStoreSecurityError(`Refusing ${what} that is not a directory: ${dir}`);
  assertOwnerOnly(st, what, dir);
}

/** Create `path` exclusively at mode 0600 (regardless of umask) holding `content`. Returns false when it already exists. */
export function createPrivateFile(path: string, content = ''): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    fchmodSync(fd, 0o600);
    if (content !== '') {
      writeSync(fd, content);
      fsyncSync(fd);
    }
  } finally {
    closeSync(fd);
  }
  return true;
}

export const RELAY_SQLITE_SCHEMA_VERSION = 1;
export const RELAY_SQLITE_ADDITIVE_SCHEMA_VERSION = 2;

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS relay_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS relay_tokens (
     token_id TEXT PRIMARY KEY,
     token_sha256 TEXT NOT NULL UNIQUE,
     device_id TEXT NOT NULL,
     child_id TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('kid_agent', 'parent_device')),
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     revoked_at TEXT,
     last_used_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS relay_endpoints (
     endpoint_id TEXT PRIMARY KEY,
     harness_id TEXT NOT NULL,
     status TEXT NOT NULL,
     last_seen_at TEXT NOT NULL,
     capabilities_json TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_threads (
     child_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (child_id, thread_id)
   )`,
  `CREATE TABLE IF NOT EXISTS relay_child_seq (child_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS relay_messages (
     child_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     op_id TEXT NOT NULL UNIQUE,
     queue_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     lane TEXT NOT NULL,
     device_id TEXT NOT NULL,
     token_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     intent TEXT,
     subject_id TEXT,
     payload_json TEXT,
     text TEXT,
     idempotency_key TEXT NOT NULL,
     request_hash TEXT NOT NULL,
     reply_to TEXT,
     status TEXT NOT NULL,
     response_json TEXT,
     result_ref TEXT,
     result_parts INTEGER,
     lease_epoch INTEGER NOT NULL DEFAULT 0,
     lease_owner TEXT,
     lease_expires_at TEXT,
     error_code TEXT,
     cancel_reason TEXT,
     channel_title TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     PRIMARY KEY (child_id, message_id),
     UNIQUE (child_id, idempotency_key),
     FOREIGN KEY (child_id, thread_id) REFERENCES relay_threads (child_id, thread_id)
   )`,
  `CREATE INDEX IF NOT EXISTS relay_messages_status_idx ON relay_messages (status, created_at)`,
  `CREATE INDEX IF NOT EXISTS relay_messages_child_created_idx ON relay_messages (child_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS relay_messages_child_subject_idx ON relay_messages (child_id, intent, subject_id)`,
  `CREATE TABLE IF NOT EXISTS relay_events (
     child_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     message_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     lane TEXT NOT NULL,
     status TEXT NOT NULL,
     kind TEXT NOT NULL,
     intent TEXT,
     payload_json TEXT,
     text TEXT,
     result_ref TEXT,
     result_parts INTEGER,
     created_at TEXT NOT NULL,
     PRIMARY KEY (child_id, seq)
   )`,
  `CREATE INDEX IF NOT EXISTS relay_events_thread_idx ON relay_events (child_id, thread_id, seq)`,
  `CREATE TABLE IF NOT EXISTS relay_results (
     child_id TEXT NOT NULL,
     result_ref TEXT NOT NULL,
     part INTEGER NOT NULL,
     total_parts INTEGER NOT NULL,
     content TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (child_id, result_ref, part)
   )`,
  `CREATE TABLE IF NOT EXISTS relay_audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     token_id TEXT,
     child_id TEXT,
     tool TEXT NOT NULL,
     intent TEXT,
     status TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     latency_ms INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_canary_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     release_sha TEXT NOT NULL,
     config_hash TEXT NOT NULL,
     passed INTEGER NOT NULL,
     owner_brain_reads INTEGER NOT NULL,
     sentinel_bytes_leaked INTEGER NOT NULL,
     expires_at TEXT NOT NULL,
     receipt_json TEXT NOT NULL,
     recorded_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS relay_canary_runs_release_idx ON relay_canary_runs (release_sha, config_hash, id)`,
  `CREATE TABLE IF NOT EXISTS relay_catalogs (
     child_id TEXT PRIMARY KEY,
     age_band TEXT NOT NULL,
     catalog_version TEXT NOT NULL,
     summary_json TEXT NOT NULL,
     signed_envelope_json TEXT NOT NULL,
     generated_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     generation INTEGER NOT NULL DEFAULT 1
   )`,
  `CREATE TABLE IF NOT EXISTS relay_catalog_versions (
     child_id TEXT NOT NULL,
     catalog_version TEXT NOT NULL,
     envelope_sha256 TEXT NOT NULL,
     PRIMARY KEY (child_id, catalog_version)
   )`,
  `CREATE TABLE IF NOT EXISTS relay_star_ledger (
     child_id TEXT PRIMARY KEY,
     total_stars INTEGER NOT NULL DEFAULT 0,
     balance_version INTEGER NOT NULL DEFAULT 0,
     streak_days INTEGER NOT NULL DEFAULT 0,
     last_credited_date TEXT,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_star_awards (
     op_id TEXT PRIMARY KEY,
     child_id TEXT NOT NULL,
     stars_awarded INTEGER NOT NULL,
     balance_version INTEGER NOT NULL,
     total_stars INTEGER NOT NULL,
     streak_days INTEGER NOT NULL,
     applied_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_channel_title_cache (channel_id TEXT PRIMARY KEY, title TEXT, expires_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS relay_reconciler_state (
     queue_id TEXT PRIMARY KEY,
     state TEXT NOT NULL,
     record_json TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_video_permission_audit (
     op_id TEXT PRIMARY KEY,
     queue_id TEXT NOT NULL UNIQUE,
     request_id TEXT NOT NULL,
     child_id TEXT NOT NULL,
     video_id TEXT NOT NULL,
     decision TEXT NOT NULL,
     decided_by TEXT NOT NULL,
     reply_message TEXT,
     risk_level TEXT NOT NULL,
     intelligibility_score REAL NOT NULL,
     requires_parent_pin INTEGER NOT NULL DEFAULT 0,
     undoable_until TEXT,
     override_decision TEXT,
     override_reply_message TEXT,
     overridden_at TEXT,
     override_op_id TEXT,
     override_resolved_at TEXT,
     undone_override_op_ids_json TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_relay_vp_audit_child ON relay_video_permission_audit(child_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS relay_activity_digests (
     child_id TEXT NOT NULL,
     digest_id TEXT NOT NULL,
     window_start_iso TEXT NOT NULL,
     window_end_iso TEXT NOT NULL,
     child_age_band TEXT NOT NULL,
     total_watch_minutes INTEGER NOT NULL,
     payload_json TEXT NOT NULL,
     recorded_at TEXT NOT NULL,
     PRIMARY KEY (child_id, digest_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_relay_digests_child_window ON relay_activity_digests(child_id, window_end_iso DESC)`,
  `CREATE TABLE IF NOT EXISTS relay_homework_snapshots (
     child_id TEXT PRIMARY KEY,
     synced_at_iso TEXT NOT NULL,
     assignments_json TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relay_homework_checkins (
     child_id TEXT NOT NULL,
     assignment_id TEXT NOT NULL,
     completed_at TEXT NOT NULL,
     self_checked INTEGER NOT NULL,
     needs_parent_review INTEGER NOT NULL DEFAULT 0,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (child_id, assignment_id)
   )`,
  `CREATE TABLE IF NOT EXISTS relay_karma_state (
     child_id TEXT PRIMARY KEY,
     total_karma INTEGER NOT NULL,
     level_title TEXT NOT NULL,
     bedtime_9pm_streak INTEGER NOT NULL,
     tomorrow_bonus_watch_minutes INTEGER NOT NULL,
     meals_completed_today INTEGER NOT NULL,
     state_json TEXT NOT NULL,
     synced_at_iso TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
];

function applyPragmas(db: Database, expectWal: boolean): void {
  db.run('PRAGMA busy_timeout = 5000');
  const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | null;
  if (expectWal && mode?.journal_mode !== 'wal') {
    throw new RelayStoreSecurityError(`Relay database did not enter WAL mode (journal_mode=${String(mode?.journal_mode)})`);
  }
  db.run('PRAGMA foreign_keys = ON');
  db.run('PRAGMA synchronous = FULL');
}

function applySchema(db: Database): void {
  db.run('BEGIN IMMEDIATE');
  try {
    for (const statement of SCHEMA_STATEMENTS) db.run(statement);
    const catalogCols = db.prepare('PRAGMA table_info(relay_catalogs)').all() as Array<{ name: string }>;
    if (!catalogCols.some((c) => c.name === 'generation')) {
      db.run('ALTER TABLE relay_catalogs ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
    }
    const ledgerCols = db.prepare('PRAGMA table_info(relay_star_ledger)').all() as Array<{ name: string }>;
    if (!ledgerCols.some((c) => c.name === 'last_credited_date')) {
      db.run('ALTER TABLE relay_star_ledger ADD COLUMN last_credited_date TEXT');
    }
    const vpAuditCols = db.prepare('PRAGMA table_info(relay_video_permission_audit)').all() as Array<{ name: string }>;
    if (!vpAuditCols.some((c) => c.name === 'requires_parent_pin')) {
      db.run('ALTER TABLE relay_video_permission_audit ADD COLUMN requires_parent_pin INTEGER NOT NULL DEFAULT 0');
    }
    if (!vpAuditCols.some((c) => c.name === 'override_op_id')) {
      db.run('ALTER TABLE relay_video_permission_audit ADD COLUMN override_op_id TEXT');
    }
    if (!vpAuditCols.some((c) => c.name === 'override_resolved_at')) {
      db.run('ALTER TABLE relay_video_permission_audit ADD COLUMN override_resolved_at TEXT');
    }
    if (!vpAuditCols.some((c) => c.name === 'undone_override_op_ids_json')) {
      db.run("ALTER TABLE relay_video_permission_audit ADD COLUMN undone_override_op_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    const row = db.prepare('SELECT value FROM relay_meta WHERE key = ?').get('schema_version') as { value: string } | null;
    if (!row) {
      db.prepare('INSERT INTO relay_meta (key, value) VALUES (?, ?)').run('schema_version', String(RELAY_SQLITE_SCHEMA_VERSION));
    } else if (Number(row.value) > RELAY_SQLITE_SCHEMA_VERSION) {
      throw new RelayStoreSecurityError(`Relay database schema ${row.value} is newer than this gbrain supports (${RELAY_SQLITE_SCHEMA_VERSION})`);
    }
    db.prepare(
      'INSERT INTO relay_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ).run('additive_schema_version', String(RELAY_SQLITE_ADDITIVE_SCHEMA_VERSION));
    db.run('COMMIT');
  } catch (err) {
    db.run('ROLLBACK');
    throw err;
  }
}

/** Verify the WAL sidecars that exist beside `dbPath` are private too. */
export function assertPrivateSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    if (lstatOrNull(dbPath + suffix)) assertPrivateFile(dbPath + suffix, `relay database ${suffix.slice(1)} file`);
  }
}

/**
 * Open (creating if absent) the relay database at `dbPath` with WAL, foreign
 * keys, synchronous=FULL and a 5s busy timeout. `:memory:` skips the
 * filesystem checks and is for tests only.
 */
export function openHardenedRelayDb(dbPath: string): { db: Database; location: string } {
  if (dbPath === ':memory:') {
    const db = new Database(':memory:', { strict: true });
    applyPragmas(db, false);
    applySchema(db);
    return { db, location: dbPath };
  }
  const location = resolve(dbPath);
  ensurePrivateDir(dirname(location));
  createPrivateFile(location);
  assertPrivateFile(location, 'relay database');
  assertPrivateSidecars(location);
  const db = new Database(location, { readwrite: true, create: false, strict: true });
  try {
    applyPragmas(db, true);
    applySchema(db);
    assertPrivateSidecars(location);
  } catch (err) {
    db.close();
    throw err;
  }
  return { db, location };
}
