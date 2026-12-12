/**
 * Minion job counts for the sync status surfaces (8.4): the per-status count `gbrain sync`'s cost gate reads, the
 * per-source job counts of the source health report, and the embed-backfill state of the sync status report. Each is
 * one aggregate over `minion_jobs`. SQL once for both engines, so a store that is not SQL can serve the same members.
 *
 * Every function takes the engine (or the transaction) it runs on. Time windows are seconds, so a caller's "24 hours"
 * is 86400 and a store with its own clock can serve the same window. Orders the callers left open carry a tiebreaker
 * so every engine lists ties the same way.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

type Timestamp = Date | string;
const date = (v: Timestamp): Date => (v instanceof Date ? v : new Date(v));
const dateOrNull = (v: Timestamp | null | undefined): Date | null => (v == null ? null : date(v));

/** Which jobs `countJobsByStatus` counts: a name, a queue and a set of statuses; an absent field matches everything. */
export interface JobStatusFilter { name?: string | null; queue?: string | null; statuses?: readonly string[] | null }

/** `{ status, count }` per job status. */
export interface JobStatusCount { status: string; count: number }

/** Per-source job counts for the source health report (jobs of name `sync` and `embed-backfill`). */
export interface SourceJobCounts {
  source_id: string;
  failed_24h: number;
  queue_depth: number;
  backfill_active: number;
  backfill_queued: number;
}

/** Per-source embed-backfill state for the sync status report. */
export interface EmbedBackfillState { source_id: string; queued: number; active: number; last_completed_at: Date | null }

/** Job counts by status, in status order, over the jobs `filter` matches (no filter counts every job, with no time window). */
export async function countJobsByStatus(tx: Raw, filter: JobStatusFilter = {}): Promise<JobStatusCount[]> {
  const rows = await tx.executeRaw<{ status: string; count: number | string }>(
    `SELECT status, count(*)::int AS count FROM minion_jobs
      WHERE ($1::text IS NULL OR name = $1::text)
        AND ($2::text IS NULL OR queue = $2::text)
        AND ($3::text[] IS NULL OR status = ANY($3::text[]))
      GROUP BY status
      ORDER BY status COLLATE "C"`,
    [filter.name ?? null, filter.queue ?? null, filter.statuses ? [...filter.statuses] : null]);
  return rows.map(r => ({ status: r.status, count: Number(r.count) }));
}

/**
 * Per-source counts over the `sync` and `embed-backfill` jobs that name a `sourceId`: failures created within the
 * last `failedWithinSeconds`, live queue depth, and the embed-backfill jobs running and queued. By source id.
 */
export async function readSourceJobCounts(tx: Raw, failedWithinSeconds: number): Promise<SourceJobCounts[]> {
  const rows = await tx.executeRaw<{
    source_id: string; failed_24h: number | string; queue_depth: number | string; backfill_active: number | string; backfill_queued: number | string;
  }>(
    `SELECT * FROM (
       SELECT data->>'sourceId' AS source_id,
              COUNT(*) FILTER (WHERE status IN ('failed','dead') AND created_at > now() - ($1::float8 * interval '1 second'))::int AS failed_24h,
              COUNT(*) FILTER (WHERE status IN ('waiting','active','delayed'))::int AS queue_depth,
              COUNT(*) FILTER (WHERE name = 'embed-backfill' AND status = 'active')::int AS backfill_active,
              COUNT(*) FILTER (WHERE name = 'embed-backfill' AND status IN ('waiting','delayed','waiting-children'))::int AS backfill_queued
         FROM minion_jobs
        WHERE name IN ('sync','embed-backfill')
          AND data->>'sourceId' IS NOT NULL
        GROUP BY data->>'sourceId') per_source
      ORDER BY source_id COLLATE "C"`,
    [failedWithinSeconds]);
  return rows.map(r => ({
    source_id: r.source_id,
    failed_24h: Number(r.failed_24h),
    queue_depth: Number(r.queue_depth),
    backfill_active: Number(r.backfill_active),
    backfill_queued: Number(r.backfill_queued),
  }));
}

/** The embed-backfill jobs of each named source: queued, active, and when one last completed. By source id. */
export async function readEmbedBackfillBySource(tx: Raw, sourceIds: readonly string[]): Promise<EmbedBackfillState[]> {
  const rows = await tx.executeRaw<{ source_id: string; queued: number | string; active: number | string; last_completed_at: Timestamp | null }>(
    `SELECT * FROM (
       SELECT data->>'sourceId' AS source_id,
              COUNT(*) FILTER (WHERE status IN ('waiting','delayed','waiting-children'))::int AS queued,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              MAX(finished_at) FILTER (WHERE status = 'completed') AS last_completed_at
         FROM minion_jobs
        WHERE name = 'embed-backfill' AND data->>'sourceId' = ANY($1::text[])
        GROUP BY data->>'sourceId') per_source
      ORDER BY source_id COLLATE "C"`,
    [[...sourceIds]]);
  return rows.map(r => ({
    source_id: r.source_id,
    queued: Number(r.queued),
    active: Number(r.active),
    last_completed_at: dateOrNull(r.last_completed_at),
  }));
}

