/** Part 8 (8.5 trust tiers, beliefs, contradictions, decide store and withdrawals): the BrainEngine members this area adds. */
import type * as BeliefLedgerSql from '../engine-sql/belief-ledger.ts';

export interface Part885Members {
  /** Opens `mint.lifetime` at the (incarnation, slug) pair; when a lifetime is already open there, returns that one instead. */
  mintBeliefLifetime(mint: BeliefLedgerSql.BeliefLifetimeMint): Promise<string>;
  /** How many distinct slugs of the source have a baseline event of run `runId`. */
  countBeliefBaselineSlugs(sourceId: string, runId: string): Promise<number>;
  /** Whether `slug` of the source has a baseline event of run `runId`. */
  hasBeliefBaseline(sourceId: string, slug: string, runId: string): Promise<boolean>;
  /** Copies one suppression onto a successor subject; returns the new suppression's id. */
  insertBeliefRedaction(row: BeliefLedgerSql.BeliefRedactionInsert): Promise<number>;
  /** The source's slugs (pages, then page-less database-only fact subjects) lacking a baseline of run `runId`, after `after` and not in `skip`; the first `limit` in byte order. */
  listBeliefBaselinePending(sourceId: string, runId: string, after: string, skip: readonly string[], limit: number): Promise<string[]>;
  /** The slugs the drift scan may check in the source's incarnation (pages, page-less fact subjects, open lifetimes), most recently touched first and in byte order within a tie. */
  listBeliefDriftCandidates(sourceId: string, incarnation: string): Promise<string[]>;
  /** The coverage state of the source's current incarnation: its newest coverage event other than `coverage.restored`, or null. */
  readLatestBeliefCoverage(sourceId: string): Promise<BeliefLedgerSql.BeliefCoverageRow | null>;
  /** The open lifetime of each of `pageIds` whose page still has the lifetime's slug. No set order. */
  readMovedBeliefLifetimes(pageIds: readonly number[]): Promise<BeliefLedgerSql.BeliefMovedLifetimeRow[]>;
  /** The newest event of `slug` in the source's incarnation other than a coverage event or a backfill, or null. */
  readNewestBeliefEvent(sourceId: string, incarnation: string, slug: string): Promise<BeliefLedgerSql.BeliefNewestEventRow | null>;
  /** An owner release: binds the suppressions `ids` to `publicationId` and the hash of the value that replaced the redacted text. */
  releaseBeliefRedactions(ids: readonly number[], publicationId: string, releasedHash: string): Promise<void>;
  /** A rename keeps the page lifetime: it moves to `slug`, with `pageId` as its new hint. */
  renameBeliefLifetime(lifetime: string, slug: string, pageId: number): Promise<void>;
}
