
import type * as DoctorCheckpointsSql from '../engine-sql/doctor-checkpoints.ts';
import type * as DoctorDerivedSql from '../engine-sql/doctor-derived.ts';
import type * as DoctorPersistenceSql from '../engine-sql/doctor-persistence.ts';
import type * as DoctorTerminalSql from '../engine-sql/doctor-terminal.ts';
import type { PageReadScope } from '../types.ts';
import type * as ProjectionBacklogSql from '../engine-sql/projection-backlog.ts';

export interface DoctorMembers {
  /** Expired tombstones of a source the belief ledger records, in scan order. */
  listRecordedTombstones(hours: string, released: readonly number[]): Promise<DoctorDerivedSql.RecordedTombstoneRow[]>;
  /** The online-built request indexes by name, in order: valid, missing (valid null) or building (phase set); a purge's preparation read too. */
  readRequestIndexStates(names: readonly string[]): Promise<DoctorPersistenceSql.RequestIndexRow[]>;
  /** The projection queue by class (pending text, failed, sealable and reimport images, protected, archived) in a read scope, the age of the oldest job that needs work, and the database time of the count. */
  readProjectionBacklog(scope: PageReadScope): Promise<ProjectionBacklogSql.ProjectionBacklogCounts>;
  /** Every derived-origin park whose page is still a tombstone, oldest first. */
  listDerivedOriginParks(op: string): Promise<DoctorCheckpointsSql.DerivedOriginPark[]>;
  /** Every purge-failure record whose tombstone still exists as recorded, by fingerprint. */
  listPurgeParks(op: string): Promise<DoctorCheckpointsSql.PurgeParkRow[]>;
  // Doctor terminal reads: the grouped terminal write failure aggregate, its drill-down batch and the open-pass blocker statements doctor ran through executeRaw
  /** The terminal receipts of the window and every receipt holding a recovery record, grouped on the columns the classifier reads, with the per-source totals row (`opts` bounds the statement on Postgres). */
  readTerminalFailureGroups(query: DoctorTerminalSql.TerminalGroupsQuery, opts?: DoctorTerminalSql.TerminalReadOpts): Promise<DoctorTerminalSql.TerminalGroupRow[]>;
  /** One source's terminal receipts and recovery holders, newest first by sequence, each with the later request that made it moot. */
  listTerminalFailureBatch(query: DoctorTerminalSql.TerminalBatchQuery, opts?: DoctorTerminalSql.TerminalReadOpts): Promise<DoctorTerminalSql.TerminalBatchRow[]>;
  /** Non-archived sources whose open pass has its managed-sync checkpoint request pending, with the worktree and checkpoint request. */
  listOpenPassCheckpointBlockers(passOp: string, sourceIds: readonly string[] | null): Promise<DoctorTerminalSql.OpenPassCheckpoint[]>;
  /** The recovery rows and pending sync page or checkpoint requests of a worktree that block its pass checkpoint, other than the checkpoint itself. */
  listWorktreeBlockerRequests(worktreeId: string, checkpoint: string): Promise<DoctorTerminalSql.WorktreeBlockerRequest[]>;
}
