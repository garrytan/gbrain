/** Part 7b (7.4, group c2): the BrainEngine members this group adds. */
import type { FactRowSqlShape } from '../engine-sql/facts.ts';
import type { ReindexSpendInputs } from '../engine-sql/part7b-74-c2.ts';
import type { RepairBusyOptions, RepairBusyRows } from '../engine-sql/repair-busy.ts';

export interface Part7b74C2Members {
  /** The open requests, unfinished managed sync cursors and held paths a repair's busy set is built from (persistence/repair-busy.ts). */
  readRepairBusyRows(sourceId: string, incarnation: string, opts?: RepairBusyOptions): Promise<RepairBusyRows>;
  /** The live markdown pages a reindex would re-embed and their summed text length (reindex-consent.ts). */
  readReindexSpendInputs(chunkerVersion: number, type: string | null): Promise<ReindexSpendInputs>;
  /** The whole fact rows of these ids within these sources, by id. */
  listFactRowsByIds(sourceIds: readonly string[], ids: readonly number[]): Promise<FactRowSqlShape[]>;
}
