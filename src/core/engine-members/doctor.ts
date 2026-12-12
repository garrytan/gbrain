import type * as Receipts from '../engine-sql/people-promotions.ts';
import type * as DoctorJoinSql from '../engine-sql/doctor-join.ts';
import type * as DoctorAccSql from '../engine-sql/doctor-acc.ts';
import type * as DoctorCheckpointsSql from '../engine-sql/doctor-checkpoints.ts';
import type * as DoctorPersistenceSql from '../engine-sql/doctor-persistence.ts';
import type { CandidateRecord } from '../fence-repair/census-store.ts';
import type { DerivedOriginPark } from '../persistence/derived-origin-hold.ts';
import type * as FenceCensusSql from '../engine-sql/fence-census.ts';
import type * as AtomBacklogSql from '../engine-sql/atom-backlog.ts';
import type { ExtractKindRollupRow } from '../engine-sql/doctor-derived.ts';
import type { FileFinding, PageFinding, ScanRecord } from '../fence-repair/census-store.ts';

export interface DoctorMembers {
  readPeoplePromotionReceipt(q: Receipts.PeoplePromotionQuery): Promise<Receipts.PeoplePromotionReceipt | null>;
  listPendingPeoplePromotions(sourceIds?: readonly string[]): Promise<Receipts.PeoplePromotionReceipt[] | null>;
  insertPeoplePromotionReceipt(row: Receipts.PeoplePromotionInsert): Promise<boolean>;
  patchPeoplePromotionReceipt(id: string, patch: Receipts.PeoplePromotionPatch): Promise<void>;
  acquirePeoplePromotionLease(id: string, holder: string): Promise<boolean>;
  releasePeoplePromotionLease(id: string, holder: string): Promise<void>;
  listAccessGroupMemberships(): Promise<DoctorJoinSql.AccessGroupMembershipRow[]>;
  listAccessMemberStatuses(): Promise<DoctorJoinSql.AccessMemberStatusRow[]>;
  readFeedbackStatus(): Promise<DoctorAccSql.FeedbackStatusRow>;
  listAccessMemberRows(includeRemoved: boolean): Promise<DoctorAccSql.Row[]>;
  isAccessStateUnreadable(): Promise<boolean>;
  readRequestIndexStates(names: readonly string[]): Promise<DoctorPersistenceSql.RequestIndexRow[]>;
  readSyncAdmissionSettingRow(key: string, op: string, fingerprint: string): Promise<DoctorCheckpointsSql.SyncAdmissionSettingRecord>;
  listCapacityCounters(): Promise<DoctorPersistenceSql.CapacityCounterRow[]>;
  /** Every active source bound to a worktree, with the worktree's owner host, in source id order (of `sourceIds` when given). */
  listSourceBindingsForMovement(sourceIds: string[] | null): Promise<DoctorPersistenceSql.MovementBindingRow[]>;
  listHostCheckoutBindings(sourceIds: readonly string[], hostId: string): Promise<DoctorPersistenceSql.HostCheckoutBindingRow[]>;
  /** The fence candidate records of live source incarnations (one source's when `sourceIds` is given), by fingerprint. */
  listFenceCandidateRecords(op: string, sourceIds?: readonly string[]): Promise<CandidateRecord[]>;
  /** Every derived-origin park whose page is still a tombstone, oldest first. */
  listDerivedOriginParks(op: string): Promise<DerivedOriginPark[]>;
  /** The headers of unfinished managed-sync cursors of registered sources, archived ones too (the current incarnation, or a cursor that recorded none). */
  listManagedSyncBacklogHeaders(): Promise<DoctorCheckpointsSql.ManagedSyncBacklogHeader[]>;
  // Fence census reads and writes (engine-sql/fence-census.ts).
  listFenceCensusSources(sourceIds: readonly string[] | null): Promise<FenceCensusSql.FenceCensusSource[]>;
  readFencePassHorizon(graceMs: number): Promise<string>;
  listFenceCensusPagesById(sourceId: string, afterId: number, limit: number): Promise<FenceCensusSql.FenceCensusPage[]>;
  listFenceCensusPagesUpdated(sourceId: string, lower: string, after: { at: string; id: number } | null, limit: number): Promise<FenceCensusSql.FenceCensusPage[]>;
  listLiveFencePageIds(pageIds: readonly number[]): Promise<number[]>;
  readFenceScanRecord(op: string, fingerprint: string): Promise<ScanRecord | null>;
  writeFenceScanRecord(op: string, fingerprint: string, record: ScanRecord): Promise<void>;
  upsertFenceCandidatePart(op: string, fingerprint: string, ids: { sourceId: string; incarnation: string; key: string }, part: 'page' | 'file', finding: PageFinding | FileFinding): Promise<void>;
  clearFenceCandidateParts(op: string, fingerprints: readonly string[], part: 'page' | 'file'): Promise<void>;
  readFenceTrendRecords(op: string, sourceIds: readonly string[], fromDay: string): Promise<FenceCensusSql.FenceTrendRecord[]>;
  /** `extract --explain <kind>`: that kind's 7-day extract rollup aggregate (null columns when it has none). */
  readExtractKindRollup7d(kind: string): Promise<ExtractKindRollupRow | null>;
  /** Pages awaiting atom extraction (no atom of their current content yet, no held or tombstoned disposition) in the query's source scope; `opts.signal` cancels the count on the SQL engines. */
  countAtomExtractionBacklog(query: AtomBacklogSql.AtomBacklogQuery, opts?: { signal?: AbortSignal }): Promise<number>;
}
