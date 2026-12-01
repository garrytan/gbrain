/**
 * Doctor checkpoint reads (src/core/engine-sql/doctor-checkpoints.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs, rust/docs/store/cli-reads-doctor-checkpoints.md).
 *
 * Served from the store: the managed-sync and checkpoint reads (purge parks, unfinished cursors, pass stops, backlog headers,
 * pass rows, checkpoint-blocked sources, open identity downgrades and held managed atoms: the checkpoint, source and page
 * records, persistence/managed_checkpoint_reads.rs; the writers they read are the typed `writeOpCheckpointRecord(s)` and
 * the managed-sync members), the doctor last-known pair, the latest connector receipt and the facts-absorb failure groups
 * (`ingest_log`), the sync-admission setting's config value, the fence census candidate rows (written by the census,
 * rust/docs/store/cli-reads-doctor-fence.md), and the derived-origin parks whose page is a tombstone (the checkpoint and
 * page records, persistence/diagnostic_checkpoints.rs; any typed `writeOpCheckpointRecord(s)` writes a park), and the
 * soak counter rows (`readSoakCounterRows`, written by the typed `addSoakCounterEvent`).
 *
 * Empty, no writer: `listCredentialResealHoldRows` only. A credential re-chunk hold is written through `executeRaw`, which a Rust
 * brain refuses, so no row of it exists there; the member answers `[]` without a store call. That is a known loss: a Rust
 * brain never reports a credential re-chunk hold (TODOS.md, doctor-checkpoints-no-managed-writer).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The parks whose page is still a tombstone, oldest first (rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs). */
export const listDerivedOriginParks: Member<'listDerivedOriginParks'> = async (brain, op) =>
  ((await storeCall({ member: 'listDerivedOriginParks' }, () => brain.listDerivedOriginParks(op))) as Array<{ park: unknown }>)
    .map(row => row.park) as Awaited<ReturnType<BrainEngine['listDerivedOriginParks']>>;
/** The purge-failure records whose tombstone still stands as recorded, by fingerprint (rust/crates/gbrain-store/src/persistence/managed_checkpoint_reads.rs). */
export const listPurgeParks: Member<'listPurgeParks'> = async (brain, op) =>
  await storeCall({ member: 'listPurgeParks' }, () => brain.listPurgeParks(op)) as Awaited<ReturnType<BrainEngine['listPurgeParks']>>;
/** The soak counter record of each named day (`completed_keys->0` of each found row; a day with none is absent), from the checkpoint records `addSoakCounterEvent` writes. */
export const readSoakCounterRows: Member<'readSoakCounterRows'> = async (brain, op, days) =>
  await storeCall({ member: 'readSoakCounterRows' }, () => brain.readOpCheckpointRecords(op, [...days])) as Array<Record<string, unknown>>;
const sourceList = (sourceIds?: readonly string[]) => (sourceIds ? [...sourceIds] : null);
export const listUnfinishedManagedSyncCursors: Member<'listUnfinishedManagedSyncCursors'> = async (brain) =>
  await storeCall({ member: 'listUnfinishedManagedSyncCursors' }, () => brain.listUnfinishedManagedSyncCursors()) as string[];
export const listManagedSyncPassStops: Member<'listManagedSyncPassStops'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listManagedSyncPassStops' }, () => brain.listManagedSyncPassStops(sourceList(sourceIds))) as Awaited<ReturnType<BrainEngine['listManagedSyncPassStops']>>;
export const listManagedSyncBacklogHeaders: Member<'listManagedSyncBacklogHeaders'> = async (brain) =>
  await storeCall({ member: 'listManagedSyncBacklogHeaders' }, () => brain.listManagedSyncBacklogHeaders()) as Awaited<ReturnType<BrainEngine['listManagedSyncBacklogHeaders']>>;
export const readManagedSyncPassRow: Member<'readManagedSyncPassRow'> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readManagedSyncPassRow' }, () => brain.readManagedSyncPassRow(op, fingerprint)) ?? null) as Awaited<ReturnType<BrainEngine['readManagedSyncPassRow']>>;
export const listLiveManagedSyncPassRows: Member<'listLiveManagedSyncPassRows'> = async (brain, op, sourceIds) =>
  await storeCall({ member: 'listLiveManagedSyncPassRows' }, () => brain.listLiveManagedSyncPassRows(op, sourceList(sourceIds))) as Awaited<ReturnType<BrainEngine['listLiveManagedSyncPassRows']>>;
export const listCheckpointBlockedSources: Member<'listCheckpointBlockedSources'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listCheckpointBlockedSources' }, () => brain.listCheckpointBlockedSources(sourceList(sourceIds))) as string[];
/** The same open-record read the sync status uses (`readIdentityDowngradeRows`), over the op the caller names. */
export const listOpenIdentityDowngrades: Member<'listOpenIdentityDowngrades'> = async (brain, op, sourceIds) =>
  await storeCall({ member: 'listOpenIdentityDowngrades' }, () => brain.readIdentityDowngradeRows({ op, sourceIds: sourceList(sourceIds) })) as Awaited<ReturnType<BrainEngine['listOpenIdentityDowngrades']>>;
export const listHeldManagedAtomRows: Member<'listHeldManagedAtomRows'> = async (brain, sourceIds, excludedRole) =>
  await storeCall({ member: 'listHeldManagedAtomRows' }, () => brain.listHeldManagedAtomRows(sourceList(sourceIds), excludedRole)) as Awaited<ReturnType<BrainEngine['listHeldManagedAtomRows']>>;
/** No Rust brain writes a credential re-chunk hold (the writer is `executeRaw`, which a Rust brain refuses), so none exists: the empty answer is what a brain nothing wrote to gives. */
export const listCredentialResealHoldRows: Member<'listCredentialResealHoldRows'> = async () => [];

/** The candidate parts the census wrote (`upsertFenceCandidatePart`), of live source incarnations, by fingerprint. */
export const listFenceCandidateRecords: Member<'listFenceCandidateRecords'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listFenceCandidateRecords' }, () => brain.listFenceCandidateRecords({ op, sourceIds: sourceIds ? [...sourceIds] : null }));

export const readDoctorLastKnown: Member<'readDoctorLastKnown'> = (brain, op) =>
  storeCall({ member: 'readDoctorLastKnown' }, () => brain.readDoctorLastKnown(op));

export const writeDoctorLastKnown: Member<'writeDoctorLastKnown'> = async (brain, op, rows) => {
  if (!rows.length) return;
  await storeCall({ member: 'writeDoctorLastKnown' }, () => brain.writeDoctorLastKnown({ op, rows }));
};

/** The store keeps the config value; the dating row is an `op_checkpoints` row only `writeSyncAdmission` writes (through `executeRaw`), so none exists. */
export const readSyncAdmissionSettingRow: Member<'readSyncAdmissionSettingRow'> = async (brain, key) =>
  ({ stored: (await storeCall({ member: 'getConfig' }, () => brain.getConfig(key))) ?? null, row_value: null, set_at: null });

export const readLatestConnectorReceipt: Member<'readLatestConnectorReceipt'> = async (brain) =>
  (await storeCall({ member: 'readLatestConnectorReceipt' }, () => brain.readLatestConnectorReceipt())) ?? null;

export const listFactsAbsorbFailureGroups: Member<'listFactsAbsorbFailureGroups'> = (brain) =>
  storeCall({ member: 'listFactsAbsorbFailureGroups' }, () => brain.listFactsAbsorbFailureGroups());
