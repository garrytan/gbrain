/**
 * Canonical leaf probe for whether a live, healthy `gbrain autopilot` daemon is
 * actively running for this brain home.
 *
 * Composes the existing filesystem signals without importing `commands/autopilot.ts`
 * (see `autopilot-paths.ts` for why command imports must stay out of leaf helpers):
 *   - disabled / paused markers, or turned off after freezing (#14386) -> not live
 *   - `autopilot.lock` PID classified via `classifyAutopilotLockHolder` (rejects
 *     dead PIDs, recycled foreign PIDs, and self)
 *   - lock mtime graded against `daemonStaleAfterSeconds` from
 *     `autopilot.heartbeat.json` (falling back to 1800s when no matching sidecar
 *     is present, matching `classifyAutopilotStatus`)
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  autopilotDisabledMarkerPath,
  autopilotHeartbeatPath,
  autopilotLockPath,
  autopilotPaused,
} from '../core/autopilot-paths.ts';
import { autopilotSelfStop } from '../core/autopilot-stops.ts';
import {
  classifyAutopilotLockHolder,
  type AutopilotLockProbeDeps,
} from '../core/autopilot-lock.ts';
import {
  daemonStaleAfterSeconds,
  readAutopilotHeartbeat,
  type AutopilotHeartbeatEngine,
} from '../core/autopilot-heartbeat.ts';

/** Fallback staleness threshold (6 x default 300s interval) when no matching heartbeat sidecar exists. */
export const DEFAULT_AUTOPILOT_STALE_AFTER_SECONDS = 1800;

export type LiveAutopilotStatus =
  | {
      live: true;
      pid: number;
      heartbeat_age_seconds: number;
      stale_after_seconds: number;
      phase: 'cycle' | 'sleep' | null;
      next_tick_at: string | null;
      repo_path?: string | null;
      engine?: AutopilotHeartbeatEngine | null;
      brain_id?: string | null;
      db_url_sha256?: string | null;
    }
  | {
      live: false;
      reason:
        | 'disabled'
        | 'paused'
        | 'not_running'
        | 'invalid_lock'
        | 'dead_pid'
        | 'foreign_pid'
        | 'self'
        | 'stale_heartbeat';
      pid?: number | null;
      heartbeat_age_seconds?: number | null;
      stale_after_seconds?: number | null;
    };

export interface ProbeLiveAutopilotDeps {
  lockPath?: string;
  heartbeatPath?: string;
  disabledPath?: string;
  isPaused?: () => boolean;
  nowMs?: number;
  currentPid?: number;
  lockProbeDeps?: AutopilotLockProbeDeps;
  defaultStaleAfterSeconds?: number;
}

export function probeLiveAutopilot(deps: ProbeLiveAutopilotDeps = {}): LiveAutopilotStatus {
  const disabledPath = deps.disabledPath ?? autopilotDisabledMarkerPath();
  if (existsSync(disabledPath)) {
    return { live: false, reason: 'disabled' };
  }

  const isPaused = deps.isPaused ?? (() => autopilotPaused() || autopilotSelfStop() !== null);
  if (isPaused()) {
    return { live: false, reason: 'paused' };
  }

  const lockPath = deps.lockPath ?? autopilotLockPath();
  let mtimeMs: number;
  let rawPid: string;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
    rawPid = readFileSync(lockPath, 'utf-8').trim();
  } catch {
    return { live: false, reason: 'not_running' };
  }

  const pid = Number.parseInt(rawPid, 10);
  if (!Number.isFinite(pid) || pid <= 0 || String(pid) !== rawPid) {
    return { live: false, reason: 'invalid_lock', pid: null };
  }

  const holder = classifyAutopilotLockHolder(pid, deps.currentPid ?? process.pid, deps.lockProbeDeps);
  if (holder.state === 'self') return { live: false, reason: 'self', pid };
  if (holder.state === 'dead') return { live: false, reason: 'dead_pid', pid };
  if (holder.state === 'alive-foreign') return { live: false, reason: 'foreign_pid', pid };

  const nowMs = deps.nowMs ?? Date.now();
  const heartbeatAgeSeconds = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000));
  const heartbeatPath = deps.heartbeatPath ?? autopilotHeartbeatPath();
  const heartbeat = readAutopilotHeartbeat(heartbeatPath);
  const daemonThreshold = daemonStaleAfterSeconds(heartbeat, { mtimeMs, pid });
  const fallbackStale = deps.defaultStaleAfterSeconds ?? DEFAULT_AUTOPILOT_STALE_AFTER_SECONDS;
  const staleAfter = daemonThreshold?.staleAfter ?? fallbackStale;

  if (heartbeatAgeSeconds > staleAfter) {
    return {
      live: false,
      reason: 'stale_heartbeat',
      pid,
      heartbeat_age_seconds: heartbeatAgeSeconds,
      stale_after_seconds: staleAfter,
    };
  }

  const repoPath = daemonThreshold && heartbeat?.repo_path ? heartbeat.repo_path : null;
  const engine = daemonThreshold && heartbeat?.engine ? heartbeat.engine : null;
  const brainId = daemonThreshold && heartbeat?.brain_id ? heartbeat.brain_id : null;
  const dbUrlSha256 = daemonThreshold && heartbeat?.db_url_sha256 ? heartbeat.db_url_sha256 : null;
  return {
    live: true,
    pid,
    heartbeat_age_seconds: heartbeatAgeSeconds,
    stale_after_seconds: staleAfter,
    phase: daemonThreshold ? (heartbeat?.phase ?? null) : null,
    next_tick_at: daemonThreshold?.nextTickAt ?? null,
    ...(repoPath ? { repo_path: repoPath } : {}),
    ...(engine ? { engine } : {}),
    ...(brainId ? { brain_id: brainId } : {}),
    ...(dbUrlSha256 ? { db_url_sha256: dbUrlSha256 } : {}),
  };
}
