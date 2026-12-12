/**
 * Part 7b (7.4, group c2): the Rust store adapters for the members in engine-members/part7b-74-c2.ts.
 *
 * - `readRepairBusyRows`: rust/crates/gbrain-store/src/repair_plan_scans.rs (the open requests, managed sync cursors and holds).
 * - `readReindexSpendInputs`: rust/crates/gbrain-store/src/chunk_queries/walk_reads.rs, from the page records.
 * - `listFactRowsByIds`: rust/crates/gbrain-store/src/facts/remember_reads.rs, whole rows with the SQL fence columns and nulls.
 */
import type { BrainEngine } from '../../engine.ts';
import { uuidText, withDates } from '../store-codec.ts';
import { FACT_DATES, withVector } from './fact-codec.ts';
import { checkPgIntegerList, checkPgIntegers } from './pg-integer.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readRepairBusyRows: Member<'readRepairBusyRows'> = async (brain, sourceId, incarnation, opts) => {
  const { excludeIds, ignoreNonSyncQueued } = takeOptions('readRepairBusyRows', opts, ['excludeIds', 'ignoreNonSyncQueued']);
  const excluded = ((excludeIds as string[] | undefined) ?? []).map(uuidText); // `$2::uuid[]`: Postgres's uuid spellings, or its 22P02 before any read
  return storeCall({ member: 'readRepairBusyRows', sourceId }, () =>
    brain.readRepairBusyRows(sourceId, incarnation, { excludeIds: [...new Set(excluded)], ignoreNonSyncQueued: ignoreNonSyncQueued === true }));
};

export const readReindexSpendInputs: Member<'readReindexSpendInputs'> = async (brain, chunkerVersion, type) => {
  if (!Number.isSafeInteger(chunkerVersion)) refuseMember('readReindexSpendInputs', 'a chunker version that is not an integer');
  return storeCall({ member: 'readReindexSpendInputs' }, () => brain.readReindexSpendInputs({ chunkerVersion, type: type ?? null }));
};

export const listFactRowsByIds: Member<'listFactRowsByIds'> = async (brain, sourceIds, ids) => {
  checkPgIntegerList('int8', ids); // `facts.id` is a bigint: the whole error the cast gives, past 2^53 too
  const rows: Record<string, unknown>[] = await storeCall({ member: 'listFactRowsByIds' }, () => brain.listFactRowsByIds({ sourceIds: [...sourceIds], ids: [...ids] }));
  return rows.map(row => withDates(withVector(row), FACT_DATES)) as never;
};
