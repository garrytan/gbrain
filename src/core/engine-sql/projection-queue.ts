/**
 * The projection queue's two selection reads (`listPendingSegmentedProjections`, page-body/projection.ts
 * rebuildPendingSegmentedProjections, and `selectProjectionWindowJobs`, page-state/projections.ts selectWindowJobs) and
 * the fragments they share with the queue's other statements. Each read is its caller's former `executeRaw` statement,
 * moved with its text and positional parameters unchanged, so PGLite and Postgres send the same bytes as before; the
 * Rust engine answers both from its queue records (rust/crates/gbrain-store/src/persistence/projection_queue.rs).
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { DEFERRED_CHUNK_CLAIM } from './projection-rebuild.ts';
import { residentWindowCtes, type ProjectionScanCursor } from '../page-state/projection-window.ts';

/** The queue rows the segmented route (page-body/projection.ts) rebuilds: live segmented pages of active sources. */
export const SEGMENTED_JOB_PROBES = `JOIN sources s ON s.incarnation=j.source_incarnation AND NOT s.archived
    JOIN pages p ON p.source_id=s.id AND p.slug=j.slug AND p.deleted_at IS NULL AND p.body_storage='segmented'`;

/**
 * The queue reason of a segmented page whose projection a process is building (buildSegmentedProjection): the claim
 * holds while its `updated_at`, renewed with each chunk batch, is younger than SEGMENTED_PROJECTION_LEASE_SECONDS.
 * A build writes it as `segmented_projecting:<uuid>`, a token per acquisition that its renewals, seal and release match
 * (a bare `segmented_projecting`, written by an older binary, is a claim too); a deferral or failure mark skips a live claim.
 */
export const SEGMENTED_PROJECTION_CLAIM = 'segmented_projecting';
export const SEGMENTED_PROJECTION_LEASE_SECONDS = 60;

/**
 * #5401: a failed rebuild waits this long before the resident retries it, and
 * a segmented projection another process holds is left to it. One fragment
 * over `page_projection_jobs j`, shared by the consumer's idle probe and the
 * resident's selector.
 */
export const SEGMENTED_PROJECTION_CLAIMED_SQL = `(split_part(j.reason,':',1)='${SEGMENTED_PROJECTION_CLAIM}' AND j.updated_at>=now()-interval '${SEGMENTED_PROJECTION_LEASE_SECONDS} seconds')`;
export const PROJECTION_RETRY_READY_SQL = "(j.reason IS DISTINCT FROM 'rebuild_failed' OR j.updated_at<now()-interval '30 seconds')"
  + ` AND NOT ${SEGMENTED_PROJECTION_CLAIMED_SQL}`
  // #7172: a chunk replacement a continuation holds renews its claim each step (continueDeferredProjectionStep), under the same lease.
  + ` AND NOT (split_part(j.reason,':',1)='${DEFERRED_CHUNK_CLAIM}' AND j.updated_at>=now()-interval '${SEGMENTED_PROJECTION_LEASE_SECONDS} seconds')`;

/** Which segmented queue rows `rebuildPendingSegmentedProjections` takes. */
export interface SegmentedProjectionFilter {
  limit: number; notAfter?: string; reasons?: readonly string[];
  /** Rows to skip, as `<source_incarnation>/<slug>`. */
  exclude?: readonly string[];
  /** false takes a row in its retry cooldown (still not one another process's live claim holds). */
  retryCooldown?: boolean;
}

export interface PendingSegmentedProjection { source_id: string; source_incarnation: string; slug: string; revision: string }

/** The queued rows of live segmented pages of active sources that `filter` admits, oldest first, at most max(1, limit). */
export async function listPendingSegmentedProjections(raw: EngineRawRead, filter: SegmentedProjectionFilter): Promise<PendingSegmentedProjection[]> {
  const params: unknown[] = [Math.max(1, filter.limit)];
  const filters = [filter.retryCooldown === false ? `NOT ${SEGMENTED_PROJECTION_CLAIMED_SQL}` : PROJECTION_RETRY_READY_SQL];
  if (filter.notAfter !== undefined) filters.push(`j.updated_at<=$${params.push(filter.notAfter)}::text::timestamptz`);
  if (filter.reasons) filters.push(`j.reason=ANY($${params.push(filter.reasons)}::text[])`);
  if (filter.exclude?.length) filters.push(`NOT (j.source_incarnation::text || '/' || j.slug)=ANY($${params.push(filter.exclude)}::text[])`);
  return raw<PendingSegmentedProjection>(`SELECT s.id AS source_id,
      j.source_incarnation::text AS source_incarnation, j.slug, j.revision::text AS revision
    FROM page_projection_jobs j ${SEGMENTED_JOB_PROBES}
    WHERE ${filters.join(' AND ')} ORDER BY j.updated_at, j.slug LIMIT $1`, params);
}

/** One row of the resident's selection; every key but `high_water` is null on the one row an empty selection returns. `ord` is bigint text on Postgres. */
export interface ProjectionWindowRow {
  lane: 'recent' | 'window' | null; ord: number | string | null; source_incarnation: string | null; slug: string | null; revision: string | null; high_water: string | null;
}

/**
 * #6803: the resident's bounded selection (`residentWindowCtes`): the recency lane, then the key window after
 * `cursor.after`, each row carrying the queue's `max(updated_at)` as text. `retryCooldown` skips failed rows inside
 * their retry window and rows another process's live claim holds.
 */
export async function selectProjectionWindowJobs(raw: EngineRawRead, cursor: Pick<ProjectionScanCursor, 'after' | 'highWater'>, retryCooldown: boolean): Promise<ProjectionWindowRow[]> {
  const params: unknown[] = [];
  const ctes = residentWindowCtes(cursor, params, retryCooldown ? PROJECTION_RETRY_READY_SQL : 'TRUE');
  return raw<ProjectionWindowRow>(`WITH ${ctes}
    SELECT r.lane,r.ord,r.source_incarnation::text AS source_incarnation,r.slug,r.revision::text AS revision,h.at AS high_water
    FROM high_water h LEFT JOIN (SELECT source_incarnation,slug,revision,updated_at,lane,ord FROM recent
      UNION ALL SELECT source_incarnation,slug,revision,updated_at,lane,ord FROM win) r ON true
    ORDER BY r.lane,r.ord`, params);
}
