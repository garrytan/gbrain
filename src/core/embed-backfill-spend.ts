import { randomUUID } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import type { MinionJobContext } from './minions/types.ts';
import { parseUsdLimit } from './spend-posture.ts';

export const EMBED_BACKFILL_ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('embed-backfill:' || $1))";
export const DEFAULT_JOB_CAP_USD = 10;
const DAY = 86_400_000;
const LIVE = new Set(['waiting', 'active', 'delayed', 'paused', 'waiting-children']);

export interface EmbedBackfillSpendAttempt {
  attempt: number;
  execution_id: string;
  started_at: string;
  updated_at: string;
  charged_at: string;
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
  id: number; status: string; data: Record<string, unknown>; progress: Progress | null;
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

export async function readEmbedBackfill24hLedger(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, opts: {
  nowMs: number; defaultJobCapUsd: number; excludeReservationForJobId?: number; startingAttempt?: boolean;
}): Promise<EmbedBackfill24hLedger> {
  const cutoff = opts.nowMs - DAY;
  const rows = await tx.executeRaw<Job>(
    `SELECT id, status, data, progress, result, started_at, finished_at, updated_at, created_at
       FROM minion_jobs WHERE name = 'embed-backfill' AND data->>'sourceId' = $1
        AND (status IN ('waiting','active','delayed','paused','waiting-children')
          OR COALESCE(finished_at, updated_at, created_at) > $2::timestamptz OR updated_at > $2::timestamptz)`,
    [sourceId, new Date(cutoff).toISOString()]);
  let settled24hUsd = 0, reservedUsd = 0, unknownCostUsd = 0, unknownCostJobs = 0, earliest = Infinity;
  for (const row of rows) {
    const excluded = Number(row.id) === opts.excludeReservationForJobId;
    const live = LIVE.has(row.status);
    const cap = amount(row.data.reservedBudgetUsd) ?? amount(row.data.maxCostUsd) ?? amount(opts.defaultJobCapUsd) ?? DEFAULT_JOB_CAP_USD;
    let settled = 0, reserved = 0, unknown = 0;
    const charge = (value: number, at: string, uncertain = false) => {
      const time = new Date(at).getTime();
      if (!(time > cutoff) || value <= 0) return;
      earliest = Math.min(earliest, time);
      if (uncertain) unknown += value;
      else settled += value;
    };
    const attempts = row.progress?.spend_attempts;
    if (Array.isArray(attempts)) {
      let jobAccounted = 0;
      let hasActiveReservation = false;
      for (const a of attempts) {
        const spent = amount(a.spent_usd) ?? 0;
        charge(spent, a.charged_at ?? a.settled_at ?? a.updated_at ?? a.started_at);
        if (a.settled) { jobAccounted += spent; continue; }
        const hold = Math.max(0, (amount(a.reserved_usd) ?? cap) - spent);
        jobAccounted += spent + hold;
        if (row.status === 'active' && a === attempts.at(-1) && !(excluded && opts.startingAttempt)) {
          hasActiveReservation = true;
          if (!excluded) reserved += hold;
        } else {
          charge(hold, a.updated_at ?? row.finished_at ?? row.updated_at ?? a.started_at, true);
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
    settled24hUsd += settled;
    reservedUsd += reserved;
    unknownCostUsd += unknown;
    if (unknown > 0) unknownCostJobs++;
  }
  return { settled24hUsd, reservedUsd, unknownCostUsd, unknownCostJobs,
    totalAccountedUsd: settled24hUsd + reservedUsd + unknownCostUsd,
    nextRecheckAt: Number.isFinite(earliest) ? new Date(earliest + DAY).toISOString() : null };
}

export async function beginBackfillAttempt(engine: BrainEngine, job: MinionJobContext, sourceId: string,
  jobCap: number | undefined, dailyCap: number, defaultJobCapUsd: number, opts: { ignorePersistedCap?: boolean } = {}) {
  const { progress, attempt, capUsd } = await engine.transaction(async tx => {
    await tx.executeRaw(EMBED_BACKFILL_ADVISORY_LOCK_SQL, [sourceId]);
    const [row] = await tx.executeRaw<Pick<Job, 'progress' | 'status' | 'started_at' | 'updated_at' | 'created_at'>>(
      'SELECT progress, status, started_at, updated_at, created_at FROM minion_jobs WHERE id = $1 FOR UPDATE', [job.id]);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const live = await readEmbedBackfill24hLedger(tx, sourceId, {
      nowMs, defaultJobCapUsd, excludeReservationForJobId: job.id, startingAttempt: true,
    });
    const existingAttempts = row?.progress?.spend_attempts;
    const legacySpent = !Array.isArray(existingAttempts) ? (amount(row?.progress?.spentUsd) ?? 0) : 0;
    const priorAttempts: EmbedBackfillSpendAttempt[] = Array.isArray(existingAttempts)
      ? existingAttempts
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
    const priorJobAccounted = priorAttempts.reduce((sum, a) => {
      const spent = amount(a.spent_usd) ?? 0;
      return sum + (a.settled ? spent : Math.max(spent, amount(a.reserved_usd) ?? fallbackCap));
    }, 0);
    const remainingJobCap = jobCap !== undefined ? Math.max(0, jobCap - priorJobAccounted) : undefined;
    const persistedCap = opts.ignorePersistedCap ? undefined : amount(job.data.maxCostUsd);
    const remainingPersistedCap = persistedCap !== undefined ? Math.max(0, persistedCap - priorJobAccounted) : undefined;
    const capUsd = minFiniteUsd(remainingJobCap, remainingPersistedCap, Math.max(0, dailyCap - live.totalAccountedUsd));
    const attempt: EmbedBackfillSpendAttempt = {
      attempt: job.attempts_made + 1, execution_id: randomUUID(), started_at: now, updated_at: now, charged_at: now,
      spent_usd: 0, reserved_usd: capUsd ?? null, settled: false,
    };
    const progress: Progress = { ...row?.progress, spentUsd: 0, spend_attempts: [...priorAttempts, attempt] };
    if (row?.status === 'active') {
      await tx.executeRaw(`UPDATE minion_jobs SET progress=$2::jsonb, updated_at=now() WHERE id=$1 AND status='active'`, [job.id, progress]);
    } else {
      await job.updateProgress(progress);
    }
    return { progress, attempt, capUsd };
  });
  let tail = Promise.resolve();
  function save(spentUsd: number, extra: Progress = {}, outcome?: string) {
    const now = new Date().toISOString();
    Object.assign(attempt, { spent_usd: spentUsd, charged_at: now, updated_at: now },
      outcome ? { settled: true, settled_at: now, outcome } : {});
    Object.assign(progress, extra, { spentUsd });
    const snapshot = { ...progress, spend_attempts: progress.spend_attempts!.map(a => ({ ...a })) };
    tail = tail.catch(() => undefined).then(() => job.updateProgress(snapshot));
    return tail;
  }
  return { capUsd, save };
}
