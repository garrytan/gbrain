/** Part 8 (8.5 trust tiers, beliefs, contradictions, decide store and withdrawals): the BrainEngine members this area adds. */
import type * as BeliefLedgerSql from '../engine-sql/belief-ledger.ts';

export interface Part885Members {
  /** Opens `mint.lifetime` at the (incarnation, slug) pair; when a lifetime is already open there, returns that one instead. */
  mintBeliefLifetime(mint: BeliefLedgerSql.BeliefLifetimeMint): Promise<string>;
}
