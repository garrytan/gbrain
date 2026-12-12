/** Part 5/6 members that the 8.4 callers call (carried from the part 5/6 donor), declared here so 8.4 stands on its own. */
import type * as HealthSql from '../engine-sql/health.ts';
import type * as JobsStatusSql from '../engine-sql/jobs-status.ts';
import type * as JobsChecksSql from '../engine-sql/jobs-checks.ts';
import type * as RepairPageScansSql from '../engine-sql/repair-page-scans.ts';
import type * as ChunkReadsSql from '../engine-sql/chunk-reads.ts';
import type * as DoctorDerivedSql from '../engine-sql/doctor-derived.ts';
import type { FirstDueRow } from '../engine-sql/notifier.ts';
import type { RenameIdentityRow } from '../engine-sql/sources.ts';

export interface Part56Carried84Members {
  /** Chunks of live pages per source and those embedded in `column`, the active embedding column (`gbrain sources status`; SQL in engine-sql/health.ts). */
  countChunksBySource(column: string): Promise<HealthSql.ChunksBySourceRow[]>;
  /** Job counts by status, in status order, over the jobs a filter (name, queue, statuses) matches; no filter counts all. */
  countJobsByStatus(filter?: JobsStatusSql.JobStatusFilter): Promise<JobsStatusSql.JobStatusCount[]>;
  /** Live pages per source, one row per source that has any (`gbrain sources status`; SQL in engine-sql/health.ts). */
  countLivePagesBySource(): Promise<HealthSql.LivePagesBySourceRow[]>;
  /** Forgets a page's recorded file (`source_path`, `source_uri`) and marks it database-only with `reason`; the knowledge revision stays. */
  detachPageOrigin(pageId: number, reason: string): Promise<void>;
  /** Live pages of the source recording any of `paths`, by id. */
  listLiveOriginPages(sourceId: string, paths: readonly string[]): Promise<RepairPageScansSql.LiveOriginPage[]>;
  /** The live pages at these slugs (in the source when given) with their recorded file, by source then slug (sync-git.ts). */
  listLiveSlugOrigins(slugs: readonly string[], sourceId?: string): Promise<Array<{ slug: string; source_path: string | null }>>;
  /** The paths several live pages of a source record, with their slugs in order (sync-git.ts). */
  listPathTwinSlugs(sourceId: string, paths: readonly string[]): Promise<Array<{ source_path: string; slugs: string[] }>>;
  /** The ghost-pages and legacy-twins page reads of one source, by id (engine-sql/repair-page-scans.ts `RepairScanQuery`). */
  listRepairScanPages(sourceId: string, q: RepairPageScansSql.RepairScanQuery): Promise<RepairPageScansSql.RepairScanPage[]>;
  /** The two-pass walk's chunk ids defining the near symbol or the unresolved edge targets, of `sourceId` when named, at most 50. */
  listSymbolChunkIds(lookup: 'near_symbol' | 'edge_targets', symbols: readonly string[], sourceId?: string): Promise<number[]>;
  /** The visible chunks among `chunkIds` with their pages, in `chunkIds` order (the structural walk's hydration). */
  listWalkChunkRows(chunkIds: readonly number[]): Promise<ChunkReadsSql.WalkChunkRow[]>;
  /** The embed-backfill jobs of each named source: queued, active and last completion. */
  readEmbedBackfillBySource(sourceIds: readonly string[]): Promise<JobsStatusSql.EmbedBackfillState[]>;
  /** Per source among `sourceIds`: the live-body chunks with no vector in `column`, the unstamped ones and the oldest pending-since stamp. */
  readEmbedBacklogRows(column: string, sourceIds: string[]): Promise<DoctorDerivedSql.EmbedBacklogRow[]>;
  /** Per existing source of `sourceIds`: the notifier's observed head and first due time, current incarnation only (sync-pending.ts readFirstDue). */
  readFirstDue(sourceIds: string[]): Promise<FirstDueRow[]>;
  /** The slug of the first live page, by source then slug, that records `path` as its file (sync-git.ts). */
  readFirstLiveSlugAtPath(path: string): Promise<string | null>;
  /** The newest `sync` job of a source, for doctor `sync_freshness`; `freshSince` (ISO) also reads the usage-limited run. */
  readLastSyncJob(sourceId: string, freshSince: string | null): Promise<JobsChecksSql.LastSyncJobRow | null>;
  /** The live pages of one source whose source_path is in `paths` or whose slug is in `slugs`, in no set order (engine-sql/sources.ts). */
  readRenameIdentityRows(sourceId: string, paths: readonly string[], slugs: readonly string[]): Promise<RenameIdentityRow[]>;
  /** Per-source failure, queue and embed-backfill counts over the `sync` and `embed-backfill` jobs. */
  readSourceJobCounts(failedWithinSeconds: number): Promise<JobsStatusSql.SourceJobCounts[]>;
}
