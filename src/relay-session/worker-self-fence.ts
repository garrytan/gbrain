/**
 * Wall-clock self-fence monitor for Relay v2 worker daemons
 * (5s heartbeat / 20s self-fence < 30s lease TTL).
 *
 * Strictly engine-free; zero src/relay/ imports.
 */
export const RELAY_V2_WORKER_HEARTBEAT_INTERVAL_MS = 5_000;
export const RELAY_V2_WORKER_SELF_FENCE_MS = 20_000;

export interface SelfFenceMonitorOptions {
  selfFenceMs?: number;
  now?: () => number;
  onFenceSession: (sessionId: string, reason: string) => void;
}

export class WorkerSelfFenceMonitor {
  private readonly selfFenceMs: number;
  private readonly now: () => number;
  private readonly onFenceSession: (sessionId: string, reason: string) => void;
  private readonly sessions = new Map<string, { lastConfirmedWallMs: number; fenced: boolean }>();
  private lastWorkerHeartbeatWallMs: number;

  constructor(opts: SelfFenceMonitorOptions) {
    this.selfFenceMs = opts.selfFenceMs ?? RELAY_V2_WORKER_SELF_FENCE_MS;
    this.now = opts.now ?? Date.now;
    this.onFenceSession = opts.onFenceSession;
    this.lastWorkerHeartbeatWallMs = this.now();
  }

  trackSession(sessionId: string, nowMs: number = this.now()): void {
    this.sessions.set(sessionId, { lastConfirmedWallMs: nowMs, fenced: false });
  }

  untrackSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  recordHeartbeatSuccess(confirmedSessionIds: readonly string[], nowMs: number = this.now()): void {
    this.lastWorkerHeartbeatWallMs = nowMs;
    for (const sid of confirmedSessionIds) {
      const entry = this.sessions.get(sid);
      if (entry && !entry.fenced) {
        entry.lastConfirmedWallMs = nowMs;
      }
    }
  }

  markFenced(sessionId: string, reason: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry?.fenced) return;
    if (entry) entry.fenced = true;
    this.onFenceSession(sessionId, reason);
  }

  /**
   * Synchronous wall-clock check executed BEFORE emitting ANY stdout byte
   * (handles SIGSTOP/SIGCONT or host sleep/wake immediately on the first tick!).
   */
  checkSessionSync(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return true;
    if (entry.fenced) return false;
    const elapsed = this.now() - entry.lastConfirmedWallMs;
    if (elapsed >= this.selfFenceMs) {
      entry.fenced = true;
      this.onFenceSession(sessionId, `wall_clock_self_fence_exceeded_${elapsed}ms`);
      return false;
    }
    return true;
  }

  /** Sweep all tracked sessions against wall clock (e.g., immediately after sleep/SIGCONT). */
  sweepAll(): string[] {
    const fencedNow: string[] = [];
    const cur = this.now();
    for (const [sid, entry] of this.sessions) {
      if (entry.fenced) continue;
      if (cur - entry.lastConfirmedWallMs >= this.selfFenceMs) {
        entry.fenced = true;
        fencedNow.push(sid);
        this.onFenceSession(sid, `wall_clock_self_fence_exceeded_${cur - entry.lastConfirmedWallMs}ms`);
      }
    }
    return fencedNow;
  }

  getLastWorkerHeartbeatWallMs(): number {
    return this.lastWorkerHeartbeatWallMs;
  }
}
