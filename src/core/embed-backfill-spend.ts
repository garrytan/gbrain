import { randomUUID } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { BACKFILL_LEDGER_SQL, freezeInactiveBackfills, keepBackfillEvidence, raiseBackfillHold, readBackfillHolds, reserveBackfill, saveBackfill } from './engine-sql/embed-backfill-spend.ts';
import type { MinionJobContext } from './minions/types.ts';
import { lockTokenForJob } from './minions/job-context.ts';
import { parseUsdLimit } from './spend-posture.ts';

export const EMBED_BACKFILL_ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('embed-backfill:' || $1))";
export const DEFAULT_JOB_CAP_USD = 10;
const DAY = 86_400_000;
/** The most an attempt holds beyond what its sent calls can cost, so a run writes its hold once per this much spend. */
const HOLD_AHEAD_USD = 0.1;
const LIVE = new Set(['waiting', 'active', 'delayed', 'paused', 'waiting-children']);

export interface EmbedBackfillSpendAttempt {
  attempt: number;
  execution_id: string;
  started_at: string;
  updated_at: string;
  charged_at: string;
  interrupted_at?: string;
  charges?: Array<{ at: string; usd: number }>;
  settled_at?: string;
  spent_usd: number;
  reserved_usd: number | null;
  settled: boolean;
  outcome?: string;
}

export interface EmbedBackfill24hLedger {
  settled24hUsd: number;
  reservedUsd: number;
  unknownCostUsd: number;
  unknownCostJobs: number;
  totalAccountedUsd: number;
  nextRecheckAt: string | null;
}

type Progress = Record<string, unknown> & { spend_attempts?: EmbedBackfillSpendAttempt[] };
type Job = {
  id: number; status: string; lock_token?: string | null; data: Record<string, unknown>; progress: Progress | null;
  result: { spentUsd?: number } | null; started_at: string | null; created_at: string;
  updated_at: string; finished_at: string | null;
};

function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function minFiniteUsd(...values: Array<number | null | undefined>): number | undefined {
  const valid = values.filter((v): v is number => amount(v) !== undefined);
  return valid.length ? Math.min(...valid) : undefined;
}

export async function readEmbedBackfillJobCap(tx: BrainEngine) {
  return parseUsdLimit(await tx.getConfig('embed.backfill_max_usd'), DEFAULT_JOB_CAP_USD);
}

function legacyBackfillSpend(row: Job, defaultCap: number, durable: Map<string, string>, excluded = false, startingAttempt = false) {
  const live = LIVE.has(row.status);
  const cap = amount(row.data.reservedBudgetUsd) ?? amount(row.data.maxCostUsd) ?? amount(defaultCap) ?? DEFAULT_JOB_CAP_USD;
  const events: Array<{ usd: number; at: string; uncertain: boolean }> = [];
  const charge = (usd: number, at: string, uncertain = false) => {
    if (usd > 0) events.push({ usd, at, uncertain });
  };
  let reserved = 0;
  const attempts = row.progress?.spend_attempts;
  if (Array.isArray(attempts)) {
    let jobAccounted = 0;
    let hasActiveReservation = false;
    for (const a of attempts) {
      const spent = amount(a.spent_usd) ?? 0;
      const hold = a.settled ? 0 : Math.max(0, (amount(a.reserved_usd) ?? cap) - spent);
      jobAccounted += spent + hold;
      if (durable.has(a.execution_id)) {
        if (durable.get(a.execution_id) === 'pending') hasActiveReservation = true;
        continue;
      }
      let sum = 0;
      if (Array.isArray(a.charges)) {
        for (const c of a.charges) { const u = amount(c.usd) ?? 0; sum += u; charge(u, c.at); }
      }
      if (spent > sum) charge(spent - sum, a.charged_at ?? a.settled_at ?? a.updated_at ?? a.started_at);
      if (a.settled) continue;
      const isLast = a === attempts.at(-1);
      if (row.status === 'active' && isLast && !a.interrupted_at && !(excluded && startingAttempt)) {
        hasActiveReservation = true;
        if (!excluded) reserved += hold;
      } else {
        charge(hold, a.interrupted_at ?? (isLast ? row.finished_at : null) ?? a.updated_at ?? a.started_at, true);
      }
    }
    if (live && !excluded && !hasActiveReservation) reserved += Math.max(0, cap - jobAccounted);
  } else {
    const observed = amount(row.progress?.spentUsd);
    if (live) {
      charge(observed ?? 0, row.updated_at ?? row.created_at);
      if (!excluded) reserved = Math.max(0, cap - (observed ?? 0));
    } else {
      const time = row.finished_at ?? row.updated_at ?? row.created_at;
      const spent = amount(row.result?.spentUsd) ?? (['completed', 'cancelled'].includes(row.status) ? observed : undefined);
      if (spent !== undefined) charge(spent, time);
      else if (row.status !== 'cancelled' || row.started_at) charge(cap, time, true);
    }
  }
  return { reserved, events };
}

export async function keepRemovedBackfillSpend(tx: BrainEngine, rows: Record<string, unknown>[]) {
  for (const raw of rows) {
    if (raw.name !== 'embed-backfill') continue;
    const row = raw as Job;
    const source = row.data.sourceId;
    if (typeof source !== 'string') continue;
    const attempts = row.progress?.spend_attempts;
    const cap = amount(row.data.reservedBudgetUsd) ?? amount(row.data.maxCostUsd) ?? await readEmbedBackfillJobCap(tx);
    await keepBackfillEvidence(tx, source, row.id, row.finished_at, Array.isArray(attempts) ? attempts.at(-1)?.execution_id : undefined,
      durable => legacyBackfillSpend(row, cap, durable).events);
  }
}

export async function readEmbedBackfill24hLedger(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, opts: {
  nowMs: number; defaultJobCapUsd: number; excludeReservationForJobId?: number; startingAttempt?: boolean;
}): Promise<EmbedBackfill24hLedger> {
  const cutoff = opts.nowMs - DAY;
  await freezeInactiveBackfills(tx, sourceId, opts.startingAttempt ? opts.excludeReservationForJobId : undefined);
  const evidence = await tx.executeRaw<{
    job: Job | null; execution_id: string | null; job_id: number | null; status: string; expires_at: string; usd: number;
  }>(BACKFILL_LEDGER_SQL, [sourceId, new Date(opts.nowMs).toISOString()]);
  const rows: Job[] = [];
  const durable = new Map<string, string>();
  const unknownJobs = new Set<number>();
  let settled24hUsd = 0, reservedUsd = 0, unknownCostUsd = 0, earliest = Infinity;
  for (const item of evidence) {
    if (item.job) { rows.push(item.job); continue; }
    const jobId = Number(item.job_id);
    if (item.execution_id) durable.set(item.execution_id, item.status);
    if (item.status === 'pending') {
      if (jobId !== opts.excludeReservationForJobId) reservedUsd += item.usd;
      continue;
    }
    const expiry = new Date(item.expires_at).getTime();
    if (expiry <= opts.nowMs || item.usd <= 0) continue;
    earliest = Math.min(earliest, expiry);
    if (item.status === 'charge') settled24hUsd += item.usd;
    else if (item.status === 'expired') {
      unknownCostUsd += item.usd;
      unknownJobs.add(jobId);
    }
  }
  for (const row of rows) {
    const { reserved, events } = legacyBackfillSpend(row, opts.defaultJobCapUsd, durable,
      Number(row.id) === opts.excludeReservationForJobId, opts.startingAttempt);
    reservedUsd += reserved;
    for (const { at, usd, uncertain } of events) {
      const time = new Date(at).getTime();
      if (!(time > cutoff)) continue;
      earliest = Math.min(earliest, time + DAY);
      if (uncertain) {
        unknownCostUsd += usd;
        unknownJobs.add(Number(row.id));
      } else settled24hUsd += usd;
    }
  }
  return { settled24hUsd, reservedUsd, unknownCostUsd, unknownCostJobs: unknownJobs.size,
    totalAccountedUsd: settled24hUsd + reservedUsd + unknownCostUsd,
    nextRecheckAt: Number.isFinite(earliest) ? new Date(earliest).toISOString() : null };
}

/**
 * Admit one attempt of a backfill job and open its durable hold. An attempt that never settles counts its hold as
 * spent, against the job's cap and the source's 24-hour cap.
 *
 * When the most each call can cost is known (`embeddingRateUsd` is $0, or it is set and the attempt has a cap, so its
 * calls reserve their ceiling), the hold starts at $0 and the caller awaits `raiseHold(worstCaseUsd)` before each
 * provider call. A worker that stops then leaves what it could have spent, not the whole cap (#13159). Any other
 * attempt holds its whole cap from the start.
 */
export async function beginBackfillAttempt(engine: BrainEngine, job: MinionJobContext, sourceId: string,
  jobCap: number | undefined, dailyCap: number, defaultJobCapUsd: number, opts: { ignorePersistedCap?: boolean; embeddingRateUsd?: number | null; sourceLock?: { id: string; acquisitionToken: string } } = {}) {
  const { progress, attempt, capUsd, token, openingHoldUsd, holdAheadUsd } = await engine.transaction(async tx => {
    await tx.executeRaw(EMBED_BACKFILL_ADVISORY_LOCK_SQL, [sourceId]);
    const [row] = await tx.executeRaw<Pick<Job, 'progress' | 'status' | 'lock_token' | 'started_at' | 'finished_at' | 'updated_at' | 'created_at'>>(
      'SELECT progress, status, lock_token, started_at, finished_at, updated_at, created_at FROM minion_jobs WHERE id = $1 FOR UPDATE', [job.id]);
    const claimToken = lockTokenForJob(job);
    if (claimToken !== undefined) {
      if (!row || row.status !== 'active' || row.lock_token !== claimToken) {
        throw new Error(`embed-backfill: job ${job.id} is no longer actively claimed; refusing spend admission`);
      }
    } else if (row && row.status !== 'active') {
      throw new Error(`embed-backfill: job ${job.id} is ${row.status} (not active); refusing spend admission`);
    } else if (!row && !(await job.isActive())) {
      throw new Error(`embed-backfill: job ${job.id} is no longer active; refusing spend admission`);
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const live = await readEmbedBackfill24hLedger(tx, sourceId, {
      nowMs, defaultJobCapUsd, excludeReservationForJobId: job.id, startingAttempt: true,
    });
    const existingAttempts = row?.progress?.spend_attempts;
    const legacySpent = !Array.isArray(existingAttempts) ? (amount(row?.progress?.spentUsd) ?? 0) : 0;
    const priorAttempts: EmbedBackfillSpendAttempt[] = Array.isArray(existingAttempts)
      ? existingAttempts.map(a => a.settled || a.interrupted_at ? a : {
          ...a, interrupted_at: row?.finished_at ?? a.updated_at ?? a.started_at,
        })
      : legacySpent > 0
        ? [{
            attempt: Math.max(1, job.attempts_made), execution_id: 'legacy-carryover',
            started_at: row?.started_at ?? row?.created_at ?? now,
            updated_at: row?.updated_at ?? row?.created_at ?? now,
            charged_at: row?.updated_at ?? row?.created_at ?? now,
            settled_at: row?.updated_at ?? row?.created_at ?? now,
            spent_usd: legacySpent, reserved_usd: null, settled: true, outcome: 'legacy_carryover',
          }]
        : [];
    const fallbackCap = amount(job.data.reservedBudgetUsd) ?? amount(job.data.maxCostUsd) ?? amount(defaultJobCapUsd) ?? DEFAULT_JOB_CAP_USD;
    const holds = await readBackfillHolds(tx, sourceId, job.id);
    const priorJobAccounted = priorAttempts.reduce((sum, a) => {
      const spent = amount(a.spent_usd) ?? 0;
      return sum + (a.settled ? spent : Math.max(spent, amount(a.reserved_usd) ?? fallbackCap, holds.get(a.execution_id) ?? 0));
    }, 0);
    const remainingJobCap = jobCap !== undefined ? Math.max(0, jobCap - priorJobAccounted) : undefined;
    const persistedCap = opts.ignorePersistedCap ? undefined : amount(job.data.maxCostUsd);
    const remainingPersistedCap = persistedCap !== undefined ? Math.max(0, persistedCap - priorJobAccounted) : undefined;
    const capUsd = minFiniteUsd(remainingJobCap, remainingPersistedCap, Math.max(0, dailyCap - live.totalAccountedUsd));
    const holdPerCall = opts.embeddingRateUsd === 0 || (opts.embeddingRateUsd != null && capUsd !== undefined);
    const openingHoldUsd = holdPerCall ? 0 : capUsd ?? fallbackCap;
    const attempt: EmbedBackfillSpendAttempt = {
      attempt: job.attempts_made + 1, execution_id: randomUUID(), started_at: now, updated_at: now, charged_at: now,
      spent_usd: 0, reserved_usd: holdPerCall ? 0 : capUsd ?? null, settled: false, charges: [],
    };
    const progress: Progress = { ...row?.progress, spentUsd: 0, spend_attempts: [...priorAttempts, attempt] };
    if (row) {
      const updated = await tx.executeRaw<{ id: number }>(
        claimToken !== undefined
          ? `UPDATE minion_jobs SET progress=$2::jsonb, updated_at=now() WHERE id=$1 AND status='active' AND lock_token=$3 RETURNING id`
          : `UPDATE minion_jobs SET progress=$2::jsonb, updated_at=now() WHERE id=$1 AND status='active' AND lock_token IS NOT DISTINCT FROM $3 RETURNING id`,
        [job.id, progress, claimToken ?? row.lock_token ?? null]);
      if (updated.length !== 1) throw new Error(`embed-backfill: job ${job.id} claim lost during spend admission`);
      await reserveBackfill(tx, sourceId, job.id, attempt, openingHoldUsd);
    } else {
      await job.updateProgress(progress);
    }
    return { progress, attempt, capUsd, token: row ? claimToken ?? row.lock_token ?? null : undefined, openingHoldUsd,
      holdAheadUsd: Math.min(HOLD_AHEAD_USD, (capUsd ?? fallbackCap) / 100) };
  });
  let tail = Promise.resolve();
  let savedCents = 0;
  let heldUsd = openingHoldUsd;
  let requestedUsd = openingHoldUsd;
  let holdWrite = Promise.resolve();
  /** Resolves once the durable hold covers `worstCaseUsd`; rejects when it cannot be written or the claim moved on. */
  async function raiseHold(worstCaseUsd: number): Promise<void> {
    if (token === undefined || worstCaseUsd <= heldUsd) return;
    if (worstCaseUsd > requestedUsd) {
      const target = Math.ceil(Math.min(worstCaseUsd + holdAheadUsd, Math.max(worstCaseUsd, capUsd ?? Infinity)) * 1e6) / 1e6;
      requestedUsd = target;
      holdWrite = tail = tail.catch(() => undefined).then(async () => {
        if (target <= heldUsd) return;
        try {
          if (!await raiseBackfillHold(engine, job.id, token, attempt.execution_id, target, opts.sourceLock)) {
            throw new Error(`embed-backfill: job ${job.id} or its source is no longer claimed by this worker; refusing to spend`);
          }
          heldUsd = attempt.reserved_usd = target;
        } catch (error) {
          requestedUsd = heldUsd;
          throw error;
        }
      });
    }
    return holdWrite;
  }
  function save(spentUsd: number, extra: Progress = {}, outcome?: string) {
    const now = new Date().toISOString();
    const delta = spentUsd - (attempt.spent_usd ?? 0);
    if (delta > 0) (attempt.charges ??= []).push({ at: now, usd: delta });
    Object.assign(attempt, { spent_usd: spentUsd, charged_at: delta > 0 ? now : attempt.charged_at, updated_at: now },
      outcome ? { settled: true, settled_at: now, outcome } : {});
    Object.assign(progress, extra, { spentUsd });
    const snapshot = { ...progress, spend_attempts: progress.spend_attempts!.map(a => ({ ...a, ...(a.charges ? { charges: [...a.charges] } : {}) })) };
    tail = tail.catch(() => undefined).then(async () => {
      snapshot.spend_attempts.at(-1)!.reserved_usd = attempt.reserved_usd;
      if (token === undefined) return job.updateProgress(snapshot);
      const cents = Math.round(spentUsd * 1e6) / 1e4;
      await saveBackfill(engine, sourceId, job.id, token, attempt.execution_id, snapshot, now, cents, cents - savedCents, !!outcome);
      savedCents = cents;
    });
    return tail;
  }
  return { capUsd, save, raiseHold };
}
