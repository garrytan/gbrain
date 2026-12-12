/** Part 5/6 members that the 8.5 callers call, carried from the part 5/6 donor, declared here so 8.5 stands on its own. */
import type * as DoctorFactsTrustSql from '../engine-sql/doctor-facts-trust.ts';
import type * as DoctorPagesSql from '../engine-sql/doctor-pages.ts';
import type * as TrustWithdrawalsSql from '../engine-sql/trust-withdrawals.ts';
import type * as CycleReadsSql from '../engine-sql/cycle-reads.ts';
import type { WithdrawalChunkKey, WithdrawalChunkRow } from '../engine-sql/chunk-reads.ts';
import type { TrustTable } from '../trust/schema.ts';
import type { TrustProposalRow } from '../engine-sql/trust-proposals.ts';
import type { BeliefCoverageEventRow } from '../engine-sql/belief-ledger.ts';
import type * as FactsTrustSql from '../engine-sql/facts-trust.ts';

export interface Part56Carried85Members {
  countClaimLiftedRows(table: DoctorFactsTrustSql.ClaimLiftTable): Promise<number>;
  /** Page rows per stored `trust_tier`. */
  countPageTrustTiers(): Promise<DoctorPagesSql.TrustTierCount[]>;
  countRowTrustTiers(table: DoctorFactsTrustSql.TrustTierTable): Promise<DoctorFactsTrustSql.RowTrustTierCount[]>;
  deleteChunksForPages(pageIds: readonly number[]): Promise<void>;
  /** Remove the live or deleted page's receipts whose content hash is not `contentHash` (null keeps none). */
  deleteStalePageWriteGateReceipts(sourceId: string, slug: string, contentHash: string | null): Promise<void>;
  /** Per claim row with a matching withdrawal (same visibility, its fingerprint or v1 fingerprint, subject '*' or `subject`; any subject when null): the earliest withdrawal time. No set order. */
  listFactWithdrawalDates(sourceId: string, claims: readonly TrustWithdrawalsSql.WithdrawalClaimRow[], subject: string | null): Promise<TrustWithdrawalsSql.WithdrawalDateRow[]>;
  /** The source's open lifetimes with no page at their slug and, when `deep`, events naming a lifetime that does not exist: the count and the first `limit` by slug then lifetime bytes. */
  listOrphanLifetimes(sourceId: string, limit: number, deep: boolean): Promise<CycleReadsSql.OrphanLifetimeSamples>;
  listTrustClaimTargets(mode: DoctorFactsTrustSql.TrustClaimTargetMode, sourceIds?: readonly string[]): Promise<DoctorFactsTrustSql.TrustClaimTargetRow[]>;
  listTrustColumns(): Promise<DoctorFactsTrustSql.TrustColumnRow[]>;
  listWithdrawalChunks(sourceId: string, keys: WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }): Promise<WithdrawalChunkRow[]>;
  /** The pending trust proposals naming a row as target or related, by id. */
  pendingTrustProposalsFor(table: TrustTable, id: number): Promise<TrustProposalRow[]>;
  /** and a source's belief-ledger coverage events of its current incarnation, by id (belief/coverage-report.ts). */
  readBeliefCoverageEvents(sourceId: string): Promise<BeliefCoverageEventRow[]>;
  /** The fact an owner action targets, with its stored trust tier, or null when no fact has the id. */
  readFactForOwnerAction(id: number): Promise<FactsTrustSql.OwnerActionFactRow | null>;
}
