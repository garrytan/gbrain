/** Part 7b (7.4, group c1): the BrainEngine members this group adds. */
import type { GenerationRepairFilter } from '../engine-sql/generation-repair.ts';
import type { GenerationRepairItemRow, MAINTENANCE_JOB, HeldGenerationProposalRow, RestorableGenerationRow, SyncHoldCode, UnmatchedGenerationRow } from '../engine-sql/part7b-74-c1.ts';

export interface Part7b74C1Members {
  /** The ledger items of the generations `generationIds` (no row order). */
  readGenerationItemsByIds(generationIds: readonly number[]): Promise<GenerationRepairItemRow[]>;
  /** The live generations of `kind` in `sourceIds` whose completeness lists unmatched predecessors, in id order. */
  listUnmatchedGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<UnmatchedGenerationRow[]>;
  /** The live generations of `kind` in `sourceIds` with the superseded generation each replaced, in id order. */
  listRestorableGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<RestorableGenerationRow[]>;
  /** The proposal and hold id of the held row `id`, or null when the row is gone or no longer held. */
  readHeldGenerationProposal(id: number): Promise<HeldGenerationProposalRow | null>;
  /** The latest `finished_at` of the completed global maintenance jobs, as UTC ISO seconds, or null. */
  readLastFinishedJobAt(name: typeof MAINTENANCE_JOB): Promise<string | null>;
  /** The earliest `held_at` of the sources' sync holds with hold code `code`, or null. */
  readOldestSyncHoldAt(code: SyncHoldCode, sourceIds: readonly string[]): Promise<string | null>;
}
