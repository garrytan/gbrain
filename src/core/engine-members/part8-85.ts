/** Part 8 (8.5 trust tiers, beliefs, contradictions, decide store and withdrawals): the BrainEngine members this area adds. */
import type * as BeliefLedgerSql from '../engine-sql/belief-ledger.ts';
import type * as TrustWithdrawalsSql from '../engine-sql/trust-withdrawals.ts';
import type { PendingContradictionFilter, PendingContradictionRow, TrustProposalStatus, TrustProposalTransition } from '../engine-sql/trust-proposals.ts';
import type * as FactsTrustSql from '../engine-sql/facts-trust.ts';
import type * as RetrievalFeedbackSql from '../engine-sql/retrieval-feedback.ts';
import type { TakeTrustRef } from '../engine-sql/takes-reads.ts';
import type { FlaggedPageRow } from '../engine-sql/trust-flagged-pages.ts';

export interface Part885Members {
  /** Opens `mint.lifetime` at the (incarnation, slug) pair; when a lifetime is already open there, returns that one instead. */
  mintBeliefLifetime(mint: BeliefLedgerSql.BeliefLifetimeMint): Promise<string>;
  /** Appends `note` to fact `id`'s context, after ' | ' when the context has text. */
  appendFactForgetReason(id: number, sourceId: string, note: string): Promise<void>;
  /** Gives the inline pages among `slugs` a new knowledge revision and clears their text projection revision and embedding signature. Returns them with the new revision. */
  bumpWithdrawnPageRevisions(sourceId: string, slugs: readonly string[]): Promise<TrustWithdrawalsSql.WithdrawnPageRevision[]>;
  /** How many distinct slugs of the source have a baseline event of run `runId`. */
  countBeliefBaselineSlugs(sourceId: string, runId: string): Promise<number>;
  /** Mark a held row released or dropped; false when it does not exist or was already decided. */
  decideWriteGateHold(id: number, status: 'released' | 'dropped', decidedBy: string): Promise<boolean>;
  /** Delete receipts not seen for `olderThanDays` days, except those of a hold still held. Returns how many. */
  deleteStaleWriteGateReceipts(olderThanDays: number): Promise<number>;
  /** Expires the old fact of an accepted supersede pair and links it to the new one; returns how many rows it touched. */
  expireSupersededFact(q: { oldId: number; sourceId: string; newId: number; until: string | null }): Promise<number>;
  /** Whether `slug` of the source has a baseline event of run `runId`. */
  hasBeliefBaseline(sourceId: string, slug: string, runId: string): Promise<boolean>;
  /** Copies one suppression onto a successor subject; returns the new suppression's id. */
  insertBeliefRedaction(row: BeliefLedgerSql.BeliefRedactionInsert): Promise<number>;
  /** The source's slugs (pages, then page-less database-only fact subjects) lacking a baseline of run `runId`, after `after` and not in `skip`; the first `limit` in byte order. */
  listBeliefBaselinePending(sourceId: string, runId: string, after: string, skip: readonly string[], limit: number): Promise<string[]>;
  /** The slugs the drift scan may check in the source's incarnation (pages, page-less fact subjects, open lifetimes), most recently touched first and in byte order within a tie. */
  listBeliefDriftCandidates(sourceId: string, incarnation: string): Promise<string[]>;
  /** The live pages the write gate withholds until the owner confirms them, oldest update first (at most 1000): not quarantined, not an unknown page of a claim still being lifted, and not already listed by a pending proposal. */
  listFlaggedPages(opts: { sourceId?: string; since?: Date }): Promise<FlaggedPageRow[]>;
  /** Which of `ids` name a page (deleted or not) the write gate withholds, by id, once each. */
  listActivationSuppressedPageIds(ids: readonly number[]): Promise<number[]>;
  /** The contradictions `trust review` lists: pending decide proposals whose two facts are both active, by source and creation time, oldest first (at most 1000). */
  listPendingContradictions(filter?: PendingContradictionFilter): Promise<PendingContradictionRow[]>;
  /** The segmented pages among `slugs` in the source (id, slug). */
  listSegmentedPagesBySlug(sourceId: string, slugs: readonly string[]): Promise<Array<{ id: number; slug: string }>>;
  /** Unconfirmed standing preferences and commitments the write gate flagged (needs write_gate_receipts; the caller probes it). */
  listStandingPreferences(opts: { sourceId?: string; since?: Date }): Promise<FactsTrustSql.StandingPreferenceRow[]>;
  /** Queues the overnight review of withdrawn fact `factRef`; a queued review stays. */
  queueWithdrawalReview(sourceId: string, factRef: string): Promise<void>;
  /** For a remote caller: whether the withdrawn rows backing this claim include one it can see (`visible`) and one it cannot (`hidden`). */
  readFactWithdrawnBacking(spec: TrustWithdrawalsSql.FactWithdrawnSpec): Promise<{ visible: boolean; hidden: boolean }>;
  /** The withdrawal a save of this claim meets (the refusal's `fact_withdrawn`); entity, owned-page and source-wide withdrawals, the entity's first; null when none. Remote callers see only withdrawals they can see a backing row of, or that none backs. */
  readFactWithdrawnRow(spec: TrustWithdrawalsSql.FactWithdrawnSpec): Promise<TrustWithdrawalsSql.FactWithdrawnRow | null>;
  /** The coverage state of the source's current incarnation: its newest coverage event other than `coverage.restored`, or null. */
  readLatestBeliefCoverage(sourceId: string): Promise<BeliefLedgerSql.BeliefCoverageRow | null>;
  /** The open lifetime of each of `pageIds` whose page still has the lifetime's slug. No set order. */
  readMovedBeliefLifetimes(pageIds: readonly number[]): Promise<BeliefLedgerSql.BeliefMovedLifetimeRow[]>;
  /** The newest event of `slug` in the source's incarnation other than a coverage event or a backfill, or null. */
  readNewestBeliefEvent(sourceId: string, incarnation: string, slug: string): Promise<BeliefLedgerSql.BeliefNewestEventRow | null>;
  /** Each page row's content hash and learned page weight (halved toward neutral after an edit), null without one (search/feedback-boost.ts); in no set order. */
  readPageFeedbackWeights(pageIds: readonly number[]): Promise<RetrievalFeedbackSql.PageFeedbackWeightRow[]>;
  /** One fact of a supersede pair by id, `lock` taking the row lock; the raw row, or null. */
  readPairFactRow(id: number, lock?: boolean): Promise<Record<string, unknown> | null>;
  /** A take by id with its page's source, its trust tier and origin, whether it is active and its page quarantined. */
  readTakeTrustRef(id: number): Promise<TakeTrustRef | null>;
  /** An owner release: binds the suppressions `ids` to `publicationId` and the hash of the value that replaced the redacted text. */
  releaseBeliefRedactions(ids: readonly number[], publicationId: string, releasedHash: string): Promise<void>;
  /** A rename keeps the page lifetime: it moves to `slug`, with `pageId` as its new hint. */
  renameBeliefLifetime(lifetime: string, slug: string, pageId: number): Promise<void>;
  /** Puts the old fact of an undone supersede pair back as it was; returns how many rows it touched. */
  restoreSupersededFact(q: { oldId: number; sourceId: string; expiredAt: string | null; validUntil: string | null; supersededBy: number | null; expectedSupersededBy: number | null }): Promise<number>;
  /** Compare-and-set on a trust proposal's status, recording an after state and the decider; false when it was not in `from`. */
  transitionTrustProposal(id: number, from: TrustProposalStatus, to: TrustProposalStatus, opts?: TrustProposalTransition): Promise<boolean>;
  /** Replaces a pending trust proposal's after state; a decided one is left alone. */
  updatePendingTrustProposalAfter(id: number, after: Record<string, unknown>): Promise<void>;
}
