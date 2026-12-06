
import type * as DoctorAccSql from '../engine-sql/doctor-acc.ts';
import type * as DoctorCheckpointsSql from '../engine-sql/doctor-checkpoints.ts';
import type * as DoctorPersistenceSql from '../engine-sql/doctor-persistence.ts';
import type * as FenceCensusSql from '../engine-sql/fence-census.ts';

export interface DoctorMembers {
  // Doctor persistence reads (engine-sql/doctor-persistence.ts): the statements the persistence checks ran through executeRaw.
  /** Every counter row of the brain and of each principal, in key order. */
  listCapacityCounters(): Promise<DoctorPersistenceSql.CapacityCounterRow[]>;
  /** The online-built request indexes by name, in order: valid, missing (valid null) or building (phase set); a purge's preparation read too. */
  readRequestIndexStates(names: readonly string[]): Promise<DoctorPersistenceSql.RequestIndexRow[]>;
  // Doctor reads, second set (engine-sql/doctor-acc.ts): the access, token, OAuth, request-log, decide, chronicle, feedback, belief and volunteer statements doctor checks ran through executeRaw.
  /** Whether the database role cannot read the folder access tables (row-level security hides them). */
  isAccessStateUnreadable(): Promise<boolean>;
  /** Every access member row with its groups, removed members only with `includeRemoved`. */
  listAccessMemberRows(includeRemoved: boolean): Promise<DoctorAccSql.Row[]>;
  /** Every derived-origin park whose page is still a tombstone, oldest first. */
  listDerivedOriginParks(op: string): Promise<DoctorCheckpointsSql.DerivedOriginPark[]>;
  /** The sync-admission setting: the config value at `key` and the dating row's value and `set_at` (null when none). */
  readSyncAdmissionSettingRow(key: string, op: string, fingerprint: string): Promise<DoctorCheckpointsSql.SyncAdmissionSettingRecord>;
  // Fence census reads and writes (engine-sql/fence-census.ts).
  listFenceCensusSources(sourceIds: readonly string[] | null): Promise<FenceCensusSql.FenceCensusSource[]>;
}
