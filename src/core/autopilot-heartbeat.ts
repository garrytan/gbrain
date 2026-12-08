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
import { readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { autopilotHeartbeatPath, autopilotLockPath } from './autopilot-paths.ts';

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

const BEHAVIOR_URL_PARAMS = new Set(['search_path', 'options', 'currentSchema']);
const VALID_ENGINES = new Set<AutopilotHeartbeatEngine>(['postgres', 'pglite', 'rust']);
const SHA256_HEX = /^[0-9a-f]{64}$/i;

/**
 * Credential-free SHA-256 fingerprint of a database URL's target identity
 * (normalized scheme, lowercase host, port, database path, user, and schema
 * routing params; passwords and non-behavioral query params are stripped).
 */
export function databaseUrlFingerprint(databaseUrl: string | null | undefined): string | null {
  const trimmed = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
  if (!trimmed) return null;
  let canonical: string;
  try {
    const url = new URL(trimmed);
    const params = [...url.searchParams.entries()]
      .filter(([key]) => BEHAVIOR_URL_PARAMS.has(key))
      .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
    canonical = JSON.stringify({
      protocol: url.protocol === 'postgres:' ? 'postgresql:' : url.protocol.toLowerCase(),
      host: url.hostname.toLowerCase(),
      port: url.port || '5432',
      database: decodeURIComponent(url.pathname) || '/',
      user: decodeURIComponent(url.username),
      params: new URLSearchParams(params).toString(),
    });
  } catch {
    canonical = `unparsed:${trimmed}`;
  }
  return createHash('sha256').update(canonical).digest('hex');
}

/** Best-effort: a heartbeat that cannot be written leaves --status on the flag fallback. */
export function writeAutopilotHeartbeat(fields: Omit<AutopilotHeartbeat, 'pid' | 'written_at'>, path = autopilotHeartbeatPath(), now = new Date()): void {
  try {
    const body: AutopilotHeartbeat = { pid: process.pid, written_at: now.toISOString(), ...fields };
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(body) + '\n');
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
