/**
 * #7003: the autopilot daemon's heartbeat sidecar, and how `gbrain autopilot --status` grades staleness from it.
 *
 * The lock file's mtime stays the liveness signal (refreshed at the top of every tick). Before this, `--status`
 * judged it against 6 x the status caller's `--interval` flag (default 300 s), but the daemon sleeps an adaptive
 * interval (2 x its own `--interval` on a brain scoring 90 or more), so a healthy daemon started with
 * `--interval 1500` read stale on every long sleep. The daemon now writes this sidecar at the top of each tick
 * (phase `cycle`) and before each sleep (phase `sleep`, with `next_tick_at`). Grading:
 * - phase sleep: stale once the lock is older than (next_tick_at - lock mtime) + a grace of max(base interval, 120 s),
 *   the time the next tick has to refresh the lock;
 * - phase cycle: stale after 6 x the daemon's own base interval (a cycle in progress has no next tick yet);
 * - no sidecar, one written by another pid than the lock holder, or one older than the lock (a daemon binary that
 *   does not write it): the caller's flag, as before.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { autopilotHeartbeatPath, autopilotLockPath } from './autopilot-paths.ts';
import { isPidAlive } from './autopilot-lock.ts';

export type AutopilotHeartbeatEngine = 'postgres' | 'pglite' | 'rust';

export interface AutopilotHeartbeat {
  pid: number;
  written_at: string;
  phase: 'cycle' | 'sleep';
  /** The sleep the daemon chose after its last cycle (adaptive), null during a cycle. */
  interval_s: number | null;
  base_interval_s: number;
  next_tick_at: string | null;
  /** Absolute path to the repo checkout this daemon syncs in its cycle (optional for older daemons). */
  repo_path?: string | null;
  /** Engine kind the daemon is connected to (optional for older daemons). */
  engine?: AutopilotHeartbeatEngine | null;
  /** Persistence brain UUID the daemon is connected to (optional for older daemons). */
  brain_id?: string | null;
  /** Credential-free SHA-256 fingerprint of the Postgres target URL (optional for older daemons). */
  db_url_sha256?: string | null;
}

const SUPAVISOR_POOLER_HOST = /(^|\.)pooler\.supabase\.com$/i;
const ROUTING_URL_PARAMS = new Set([
  'search_path',
  'options',
  'currentSchema',
  'target_session_attrs',
  'role',
  'host',
  'hostaddr',
  'port',
]);
const VALID_ENGINES = new Set<AutopilotHeartbeatEngine>(['postgres', 'pglite', 'rust']);
const SHA256_HEX = /^[0-9a-f]{64}$/i;

function normalizePostgresHostPort(host: string, port: string, defaultPort: string): { host: string; port: string } {
  const lower = host.toLowerCase();
  const effectivePort = port || defaultPort;
  if (SUPAVISOR_POOLER_HOST.test(lower) && (effectivePort === '5432' || effectivePort === '6543')) {
    return { host: lower, port: 'pooler' };
  }
  return { host: lower, port: effectivePort };
}

/**
 * Credential-free SHA-256 fingerprint of a Postgres URL's effective target
 * (normalized scheme, single or multi-host entries with Supavisor pooler port
 * equivalence, effective database and user including PGPORT/PGDATABASE/PGUSER
 * defaults, and routing/session query params; passwords and driver-only
 * parameters are stripped). Returns null on any unparseable or non-Postgres
 * DSN so raw credentials are never hashed.
 */
export function databaseUrlFingerprint(
  databaseUrl: string | null | undefined,
  env: Record<string, string | undefined> = {},
): string | null {
  const trimmed = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
  if (!trimmed) return null;
  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx <= 0) return null;
  const scheme = trimmed.slice(0, schemeIdx).toLowerCase();
  if (scheme !== 'postgres' && scheme !== 'postgresql') return null;

  try {
    const afterScheme = trimmed.slice(schemeIdx + 3);
    const pathOrQueryIdx = afterScheme.search(/[/?#]/);
    const authority = pathOrQueryIdx === -1 ? afterScheme : afterScheme.slice(0, pathOrQueryIdx);
    const rest = pathOrQueryIdx === -1 ? '' : afterScheme.slice(pathOrQueryIdx);

    const atIdx = authority.lastIndexOf('@');
    const userInfo = atIdx === -1 ? '' : authority.slice(0, atIdx);
    const rawHostList = atIdx === -1 ? authority : authority.slice(atIdx + 1);

    const colonIdx = userInfo.indexOf(':');
    const rawUser = colonIdx === -1 ? userInfo : userInfo.slice(0, colonIdx);
    const decodedUser = decodeURIComponent(rawUser);

    const defaultPort = env.PGPORT?.trim() || '5432';
    const hostEntries = rawHostList.length > 0 ? rawHostList.split(',') : [''];
    const hosts: Array<{ host: string; port: string }> = [];
    for (const rawEntry of hostEntries) {
      const entry = decodeURIComponent(rawEntry);
      if (entry === '') {
        hosts.push({ host: '', port: defaultPort });
        continue;
      }
      const probe = new URL(`postgresql://${entry}/`);
      hosts.push(normalizePostgresHostPort(probe.hostname, probe.port, defaultPort));
    }

    const tailUrl = new URL(`postgresql://placeholder.invalid${rest.startsWith('/') ? rest : '/' + rest}`);
    const queryDb = tailUrl.searchParams.get('database')
      ?? tailUrl.searchParams.get('dbname')
      ?? tailUrl.searchParams.get('db');
    const pathDb = decodeURIComponent(tailUrl.pathname).replace(/^\/+/, '');
    const effectiveDb = (queryDb !== null ? queryDb : pathDb) || env.PGDATABASE?.trim() || '';
    const queryUser = tailUrl.searchParams.get('user');
    const effectiveUser = (queryUser !== null ? queryUser : decodedUser) || env.PGUSER?.trim() || '';

    const params = [...tailUrl.searchParams.entries()]
      .filter(([key]) => ROUTING_URL_PARAMS.has(key))
      .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));

    const canonical = JSON.stringify({
      protocol: 'postgresql:',
      hosts,
      database: effectiveDb,
      user: effectiveUser,
      params: new URLSearchParams(params).toString(),
    });
    return createHash('sha256').update(canonical).digest('hex');
  } catch { // silent-read-ok: unparseable DSN returns null instead of hashing raw credentials
    return null;
  }
}

/** Best-effort: a heartbeat that cannot be written leaves --status on the flag fallback. */
export function writeAutopilotHeartbeat(fields: Omit<AutopilotHeartbeat, 'pid' | 'written_at'>, path = autopilotHeartbeatPath(), now = new Date()): void {
  try {
    const body: AutopilotHeartbeat = { pid: process.pid, written_at: now.toISOString(), ...fields };
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(body) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* status falls back to the flag */ }
}

export function readAutopilotHeartbeat(path = autopilotHeartbeatPath()): AutopilotHeartbeat | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<AutopilotHeartbeat>;
    if (typeof raw.pid !== 'number' || typeof raw.written_at !== 'string' || (raw.phase !== 'cycle' && raw.phase !== 'sleep')
      || typeof raw.base_interval_s !== 'number') return null;
    const repoPath = typeof raw.repo_path === 'string' && raw.repo_path.trim().length > 0 ? raw.repo_path.trim() : null;
    const engine = typeof raw.engine === 'string' && VALID_ENGINES.has(raw.engine as AutopilotHeartbeatEngine)
      ? (raw.engine as AutopilotHeartbeatEngine)
      : null;
    const brainId = typeof raw.brain_id === 'string' && raw.brain_id.trim().length > 0 ? raw.brain_id.trim() : null;
    const dbUrlSha256 = typeof raw.db_url_sha256 === 'string' && SHA256_HEX.test(raw.db_url_sha256.trim())
      ? raw.db_url_sha256.trim().toLowerCase()
      : null;
    return { pid: raw.pid, written_at: raw.written_at, phase: raw.phase, interval_s: typeof raw.interval_s === 'number' ? raw.interval_s : null,
      base_interval_s: raw.base_interval_s, next_tick_at: typeof raw.next_tick_at === 'string' ? raw.next_tick_at : null,
      ...(repoPath ? { repo_path: repoPath } : {}),
      ...(engine ? { engine } : {}),
      ...(brainId ? { brain_id: brainId } : {}),
      ...(dbUrlSha256 ? { db_url_sha256: dbUrlSha256 } : {}) };
  } catch { return null; }
}

/** Tolerance for the clock gap between the lock refresh and the sidecar write at the top of a tick. */
const WRITE_SKEW_MS = 5_000;

/**
 * The daemon's own staleness threshold in seconds of lock age, or null when the sidecar is absent, foreign or stale
 * (the caller then uses its flag).
 */
export function daemonStaleAfterSeconds(heartbeat: AutopilotHeartbeat | null, lock: { mtimeMs: number; pid: number | null } | null): { staleAfter: number; nextTickAt: string | null } | null {
  if (!heartbeat || !lock) return null;
  if (lock.pid !== null && heartbeat.pid !== lock.pid) return null;
  const writtenMs = Date.parse(heartbeat.written_at);
  if (!Number.isFinite(writtenMs) || writtenMs < lock.mtimeMs - WRITE_SKEW_MS) return null;
  const base = Number.isFinite(heartbeat.base_interval_s) && heartbeat.base_interval_s > 0 ? heartbeat.base_interval_s : null;
  if (base === null) return null;
  if (heartbeat.phase === 'cycle') return { staleAfter: base * 6, nextTickAt: null };
  const nextMs = heartbeat.next_tick_at ? Date.parse(heartbeat.next_tick_at) : NaN;
  if (!Number.isFinite(nextMs)) return null;
  return { staleAfter: Math.max(0, Math.ceil((nextMs - lock.mtimeMs) / 1000)) + Math.max(base, 120), nextTickAt: heartbeat.next_tick_at };
}

/** The live daemon's threshold for `gbrain autopilot --status`: its sidecar graded against the lock's mtime and holder pid. */
export function readDaemonStaleAfter(lockPath = autopilotLockPath(), heartbeatPath = autopilotHeartbeatPath()): { staleAfter: number; nextTickAt: string | null } | null {
  let lock: { mtimeMs: number; pid: number | null };
  try { lock = { mtimeMs: statSync(lockPath).mtimeMs, pid: null }; } catch { return null; }
  try { const n = parseInt(readFileSync(lockPath, 'utf-8').trim(), 10); lock.pid = Number.isFinite(n) ? n : null; } catch { /* unreadable: pid unknown */ }
  return daemonStaleAfterSeconds(readAutopilotHeartbeat(heartbeatPath), lock);
}

/** Read lock mtime and strict holder PID from the same fd so a restart race cannot mix files. */
function inspectAutopilotLock(path: string): { available: true; mtimeMs: number; pid: number | null } | { available: false } {
  try {
    const fd = openSync(path, 'r');
    try {
      const { mtimeMs } = fstatSync(fd);
      const value = readFileSync(fd, 'utf-8').trim();
      const parsed = Number(value);
      const pid = /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(parsed) && parsed <= 0x7fffffff ? parsed : null;
      return { available: true, mtimeMs, pid };
    } finally {
      closeSync(fd);
    }
  } catch {
    try { return { available: true, mtimeMs: statSync(path).mtimeMs, pid: null }; }
    catch { return { available: false }; }
  }
}

export function readAutopilotStatusHeartbeat(lockPath = autopilotLockPath(), heartbeatPath = autopilotHeartbeatPath()) {
  const snapshot = inspectAutopilotLock(lockPath);
  const lock = snapshot.available ? snapshot : null;
  const heartbeatAgeSeconds = lock ? Math.max(0, Math.floor((Date.now() - lock.mtimeMs) / 1000)) : null;
  const heartbeatOwnerExited = lock?.pid != null && !isPidAlive(lock.pid);
  const rawHeartbeat = readAutopilotHeartbeat(heartbeatPath);
  const daemon = heartbeatOwnerExited ? null : daemonStaleAfterSeconds(rawHeartbeat, lock);
  const verifiedHeartbeat = lock !== null && rawHeartbeat !== null && (lock.pid === null || rawHeartbeat.pid === lock.pid);
  const daemonObserved = verifiedHeartbeat && (daemon !== null || heartbeatOwnerExited);
  return { heartbeatAgeSeconds, heartbeatOwnerExited, daemon, daemonObserved };
}
