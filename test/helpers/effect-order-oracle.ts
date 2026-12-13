/**
 * ORDER-MODEL reference state machine for persistence effects, written from the effect contract only: due time, id,
 * lease, token, owner, recovery and retry rules. It imports nothing from src/ and copies no worker predicate or
 * comparator; test/effect-order-model.test.ts drives the production claim, settle, re-arm and recovery-scan code against
 * it on a controlled database clock and compares every effect row after each step.
 *
 * Contract it encodes:
 * - Time is integer microseconds. A lease runs 2 minutes from its claim or renewal.
 * - Claimable: queued, or running with a lease strictly before now, or running with no recovery and an owner the
 *   caller proved dead; due at or before now; on no worktree or one the host owns; neither it nor any effect on its
 *   worktree holds a recovery; not behind a queued or running withdrawal mirror of its request (a mirror is never
 *   behind itself). The oldest due wins, then the smallest numeric id. One claim mints a new token and counts an attempt.
 * - Every settle names the token it holds. A token that is not the effect's current token changes nothing.
 *   Renew, complete, park and requeue also refuse a recovering effect; a plain retry does not.
 * - Complete: committed, or failed `targets_parked` when targets are parked; it clears the per-target and busy scratch.
 * - A plain retry is systemic: it changes no data, so it charges no per-target budget. A busy retry backs off 250 ms
 *   doubling to 60 s per consecutive busy retry, and a streak whose last busy retry is two caps old starts again.
 * - A batch re-arm queues each links effect of the named requests once, due now, unclaimed, and drops its outcome.
 * - The recovery scan lists due recovering effects on worktrees the host owns in id order after a per-store cursor,
 *   at most `limit`; an empty page wraps to the start once; a host change starts from the beginning.
 */

export const LEASE_US = 120_000_000n;
export const BUSY_CAP_MS = 60_000;

export type OracleState = 'queued' | 'running' | 'committed' | 'failed';

export interface OracleEffect {
  id: bigint;
  request: string;
  kind: string;
  source: string | null;
  worktree: string | null;
  state: OracleState;
  due: bigint;
  lease: bigint | null;
  token: string | null;
  owner: string | null;
  recovery: boolean;
  attempts: number;
  error: string | null;
  outcome: Record<string, unknown> | null;
  data: Record<string, unknown>;
}

/** The comparable view of one effect: what the test reads back from the store, with tokens as labels. */
export interface EffectView {
  id: string;
  state: OracleState;
  due: string;
  lease: string | null;
  token: string | null;
  owner: string | null;
  attempts: number;
  error: string | null;
  outcome: Record<string, unknown> | null;
  data: Record<string, unknown>;
}

const SCRATCH = ['retry_slugs', 'target_failures', 'failing_target', 'busy_retries', 'busy_since', 'busy_at'];

export class EffectOracle {
  now = 0n;
  readonly effects = new Map<bigint, OracleEffect>();
  /** worktree id -> owning host id. */
  readonly worktrees = new Map<string, string>();
  private minted = 0;
  private cursor: { host: string; after: bigint } | null = null;

  advance(us: bigint): void { if (us < 0n) throw new Error('the clock only moves forward'); this.now += us; }
  set(at: bigint): void { if (at < this.now) throw new Error('the clock only moves forward'); this.now = at; }

  add(effect: Partial<OracleEffect> & Pick<OracleEffect, 'id' | 'request' | 'kind'>): OracleEffect {
    const row: OracleEffect = {
      source: null, worktree: null, state: 'queued', due: this.now, lease: null, token: null, owner: null, recovery: false,
      attempts: 0, error: null, outcome: null, data: {}, ...effect,
    };
    if (this.effects.has(row.id)) throw new Error(`effect ${row.id} exists`);
    this.effects.set(row.id, row);
    return row;
  }

  private eligible(e: OracleEffect, host: string, dead: readonly string[]): boolean {
    const free = e.state === 'queued'
      || (e.state === 'running' && e.lease !== null && e.lease < this.now)
      || (e.state === 'running' && !e.recovery && e.owner !== null && dead.includes(e.owner));
    if (!free || e.due > this.now || e.recovery) return false;
    if (e.worktree !== null) {
      if (this.worktrees.get(e.worktree) !== host) return false;
      for (const other of this.effects.values()) if (other.worktree === e.worktree && other.recovery) return false;
    }
    if (e.kind !== 'withdrawal-mirror') {
      for (const other of this.effects.values()) {
        if (other.request === e.request && other.kind === 'withdrawal-mirror' && (other.state === 'queued' || other.state === 'running')) return false;
      }
    }
    return true;
  }

  /** The next claim for `host`: the minted token label, or null when nothing is claimable. */
  claim(host: string, dead: readonly string[] = [], owner = 'self'): { id: bigint; token: string } | null {
    let best: OracleEffect | null = null;
    for (const e of this.effects.values()) {
      if (!this.eligible(e, host, dead)) continue;
      if (!best || e.due < best.due || (e.due === best.due && e.id < best.id)) best = e;
    }
    if (!best) return null;
    const token = `t${++this.minted}`;
    Object.assign(best, { state: 'running', token, owner, lease: this.now + LEASE_US, attempts: best.attempts + 1 });
    return { id: best.id, token };
  }

  private held(id: bigint, token: string | null, allowRecovery = false): OracleEffect | null {
    const e = this.effects.get(id);
    if (!e || token === null || e.token !== token) return null;
    if (e.recovery && !allowRecovery) return null;
    return e;
  }

  private release(e: OracleEffect): void { e.token = null; e.lease = null; e.owner = null; }

  renew(id: bigint, token: string | null): boolean {
    const e = this.held(id, token);
    if (!e || e.state !== 'running') return false;
    e.lease = this.now + LEASE_US;
    return true;
  }

  complete(id: bigint, token: string | null, outcome: Record<string, unknown>): void {
    const e = this.held(id, token);
    if (!e) return;
    const parked = Array.isArray(e.data.parked) && e.data.parked.length > 0;
    e.state = parked ? 'failed' : 'committed';
    e.error = parked ? 'targets_parked' : null;
    e.data = Object.fromEntries(Object.entries(e.data).filter(([key]) => !SCRATCH.includes(key)));
    e.outcome = outcome;
    this.release(e);
  }

  retry(id: bigint, token: string | null, reason: string, delayMs: number): void {
    const e = this.held(id, token, true);
    if (!e) return;
    e.state = 'queued'; e.error = reason; e.due = this.now + BigInt(delayMs) * 1000n;
    this.release(e);
  }

  /** `nowMs` is the worker's wall clock for the streak; the due time uses the store clock. */
  retryBusy(id: bigint, token: string | null, nowMs: number): void {
    const e = this.held(id, token, true);
    if (!e) return;
    const last = typeof e.data.busy_at === 'string' ? Date.parse(e.data.busy_at) : NaN;
    const streak = Number.isFinite(last) && nowMs - last < 2 * BUSY_CAP_MS ? Number(e.data.busy_retries ?? 0) + 1 : 1;
    const since = streak > 1 && typeof e.data.busy_since === 'string' ? e.data.busy_since : new Date(nowMs).toISOString();
    const delayMs = Math.min(BUSY_CAP_MS, 250 * 2 ** Math.min(streak - 1, 8));
    e.data = { ...e.data, busy_retries: streak, busy_since: since, busy_at: new Date(nowMs).toISOString() };
    e.state = 'queued'; e.error = 'writer_busy'; e.due = this.now + BigInt(delayMs) * 1000n;
    this.release(e);
  }

  park(id: bigint, token: string | null, data: Record<string, unknown>): void {
    const e = this.held(id, token);
    if (!e) return;
    e.state = 'failed'; e.error = 'targets_parked'; e.data = data;
    this.release(e);
  }

  rearmLinks(source: string, requests: readonly string[]): number {
    let count = 0;
    for (const e of this.effects.values()) {
      if (e.kind !== 'links' || e.source !== source || !requests.includes(e.request) || 'batch_reconciled' in e.data || e.recovery) continue;
      e.state = 'queued'; e.due = this.now; e.error = null; e.outcome = null; e.data = { ...e.data, batch_reconciled: true };
      this.release(e);
      count++;
    }
    return count;
  }

  recoveryScan(host: string, limit: number): bigint[] {
    const page = (after: bigint | null) => [...this.effects.values()]
      .filter(e => e.recovery && e.worktree !== null && this.worktrees.get(e.worktree) === host && e.due <= this.now && (after === null || e.id > after))
      .map(e => e.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, limit);
    const resumes = this.cursor !== null && this.cursor.host === host;
    let ids = page(resumes ? this.cursor!.after : null);
    if (!ids.length && resumes) ids = page(null);
    this.cursor = ids.length ? { host, after: ids[ids.length - 1]! } : null;
    return ids;
  }

  view(): EffectView[] {
    return [...this.effects.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(e => ({
      id: String(e.id), state: e.state, due: String(e.due), lease: e.lease === null ? null : String(e.lease), token: e.token,
      owner: e.owner, attempts: e.attempts, error: e.error, outcome: e.outcome, data: e.data,
    }));
  }
}
