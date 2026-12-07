/**
 * Doctor checkpoint reads (src/core/engine-sql/doctor-checkpoints.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs, rust/docs/store/cli-reads-doctor-checkpoints.md).
 *
 * Served from the store: the doctor last-known pair, the latest connector receipt and the facts-absorb failure groups
 * (`ingest_log`), the sync-admission setting's config value, the fence census candidate rows (written by the census,
 * rust/docs/store/cli-reads-doctor-fence.md), and the derived-origin parks whose page is a tombstone (the checkpoint and
 * page records, persistence/diagnostic_checkpoints.rs; any typed `writeOpCheckpointRecord(s)` writes a park), and the
 * soak counter rows (`readSoakCounterRows`, written by the typed `addSoakCounterEvent`).
 *
 * The managed-sync reads (cursors, failure rows, pass rows, identity downgrades, purge parks) are in
 * managed-sync-rows.ts.
 *
 * Empty, no writer: the two reads whose rows are written only through `executeRaw`, which a Rust brain refuses (held
 * managed atoms, credential re-chunk holds). Those members answer the empty value without a store call: what the same
 * read finds on a PGLite brain nothing has written to.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The parks whose page is still a tombstone, oldest first (rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs). */
export const listDerivedOriginParks: Member<'listDerivedOriginParks'> = async (brain, op) =>
  ((await storeCall({ member: 'listDerivedOriginParks' }, () => brain.listDerivedOriginParks(op))) as Array<{ park: unknown }>)
    .map(row => row.park) as Awaited<ReturnType<BrainEngine['listDerivedOriginParks']>>;
/** The soak counter record of each named day (`completed_keys->0` of each found row; a day with none is absent), from the checkpoint records `addSoakCounterEvent` writes. */
export const readSoakCounterRows: Member<'readSoakCounterRows'> = async (brain, op, days) =>
  await storeCall({ member: 'readSoakCounterRows' }, () => brain.readOpCheckpointRecords(op, [...days])) as Array<Record<string, unknown>>;
/** Empty, no writer: the `managed-atoms` held rows are written only through `executeRaw` (persistence/atom-maintenance.ts), which a Rust brain refuses. */
export const listHeldManagedAtomRows: Member<'listHeldManagedAtomRows'> = async () => [];
/** Empty, no writer: the `credential-reseal-hold` rows are written only through `executeRaw` (page-state/credential-reseal.ts), which a Rust brain refuses. */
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
