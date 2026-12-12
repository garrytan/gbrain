/**
 * Part 8 (8.5): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { BrainEngine } from '../engine.ts';
import * as beliefLedger from './belief-ledger.ts';
import * as factsTrust from './facts-trust.ts';
import * as retrievalFeedback from './retrieval-feedback.ts';
import * as takesReads from './takes-reads.ts';
import * as trustFlaggedPages from './trust-flagged-pages.ts';
import * as trustProposals from './trust-proposals.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';
import * as trustWriteGate from './trust-write-gate.ts';

export class Part885SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part885Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part885Raw(): EngineRawRead { const exec = this._part885Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  /** The engine's `executeRaw`, for the carried SQL functions that take an engine; it runs on the engine's executor, in the caller's transaction. */
  private get _part885Engine(): Pick<BrainEngine, 'executeRaw'> { const exec = this._part885Sql; return { executeRaw: ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as BrainEngine['executeRaw'] }; }
  appendFactForgetReason(id: number, sourceId: string, note: string) { return trustWithdrawals.appendFactForgetReason(this._part885Sql, id, sourceId, note); }
  bumpWithdrawnPageRevisions(sourceId: string, slugs: readonly string[]) { return trustWithdrawals.bumpWithdrawnPageRevisions(this._part885Sql, sourceId, slugs); }
  countBeliefBaselineSlugs(sourceId: string, runId: string) { return beliefLedger.countBeliefBaselineSlugs(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId); }
  decideWriteGateHold(id: number, status: 'released' | 'dropped', decidedBy: string) { return trustWriteGate.decideWriteGateHold(this._part885Sql, id, status, decidedBy); }
  deleteStaleWriteGateReceipts(olderThanDays: number) { return trustWriteGate.deleteStaleWriteGateReceipts(this._part885Sql, olderThanDays); }
  expireSupersededFact(q: { oldId: number; sourceId: string; newId: number; until: string | null }) { return factsTrust.expireSupersededFact(this._part885Raw, q); }
  hasBeliefBaseline(sourceId: string, slug: string, runId: string) { return beliefLedger.hasBeliefBaseline(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, slug, runId); }
  insertBeliefRedaction(row: beliefLedger.BeliefRedactionInsert) { return beliefLedger.insertBeliefRedaction(this._part885Sql, row); }
  listBeliefBaselinePending(sourceId: string, runId: string, after: string, skip: readonly string[], limit: number) { return beliefLedger.listBeliefBaselinePending(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId, after, skip, limit); }
  listBeliefDriftCandidates(sourceId: string, incarnation: string) { return beliefLedger.listBeliefDriftCandidates(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation); }
  mintBeliefLifetime(mint: beliefLedger.BeliefLifetimeMint) { return beliefLedger.mintBeliefLifetime(this._part885Sql, mint); }
  listActivationSuppressedPageIds(ids: readonly number[]) { return trustFlaggedPages.listActivationSuppressedPageIds(this._part885Raw, ids); }
  listFlaggedPages(opts: { sourceId?: string; since?: Date }) { return trustFlaggedPages.listFlaggedPages(this._part885Raw, opts); }
  listPendingContradictions(filter: trustProposals.PendingContradictionFilter = {}) { return trustProposals.listPendingContradictions(unscopedExecutor(this._part885Sql, 'trust: the trust review contradiction read ran through executeRaw unscoped'), filter); }
  listSegmentedPagesBySlug(sourceId: string, slugs: readonly string[]) { return trustWithdrawals.listSegmentedPagesBySlug(unscopedExecutor(this._part885Sql, 'trust: the withdrawal and purge ledger read ran through executeRaw unscoped'), sourceId, slugs); }
  listStandingPreferences(opts: { sourceId?: string; since?: Date }) { return factsTrust.listStandingPreferences(this._part885Raw, opts); }
  queueWithdrawalReview(sourceId: string, factRef: string) { return trustWithdrawals.queueWithdrawalReview(this._part885Sql, sourceId, factRef); }
  readFactWithdrawnBacking(spec: trustWithdrawals.FactWithdrawnSpec) { return trustWithdrawals.readFactWithdrawnBacking(unscopedExecutor(this._part885Sql, 'trust: the withdrawal and purge ledger read ran through executeRaw unscoped'), spec); }
  readFactWithdrawnRow(spec: trustWithdrawals.FactWithdrawnSpec) { return trustWithdrawals.readFactWithdrawnRow(unscopedExecutor(this._part885Sql, 'trust: the withdrawal and purge ledger read ran through executeRaw unscoped'), spec); }
  readLatestBeliefCoverage(sourceId: string) { return beliefLedger.readLatestBeliefCoverage(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId); }
  readMovedBeliefLifetimes(pageIds: readonly number[]) { return beliefLedger.readMovedBeliefLifetimes(unscopedExecutor(this._part885Sql, 'belief: the ledger write path ran this read through executeRaw unscoped'), pageIds); }
  readNewestBeliefEvent(sourceId: string, incarnation: string, slug: string) { return beliefLedger.readNewestBeliefEvent(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation, slug); }
  readPageFeedbackWeights(pageIds: readonly number[]) { return retrievalFeedback.readPageFeedbackWeights(this._part885Engine, pageIds); }
  readPairFactRow(id: number, lock?: boolean) { return factsTrust.readPairFactRow(this._part885Raw, id, lock); }
  readTakeTrustRef(id: number) { return takesReads.readTakeTrustRef(this._part885Engine, id); }
  releaseBeliefRedactions(ids: readonly number[], publicationId: string, releasedHash: string) { return beliefLedger.releaseBeliefRedactions(this._part885Sql, ids, publicationId, releasedHash); }
  renameBeliefLifetime(lifetime: string, slug: string, pageId: number) { return beliefLedger.renameBeliefLifetime(this._part885Sql, lifetime, slug, pageId); }
  restoreSupersededFact(q: { oldId: number; sourceId: string; expiredAt: string | null; validUntil: string | null; supersededBy: number | null; expectedSupersededBy: number | null }) { return factsTrust.restoreSupersededFact(this._part885Raw, q); }
  transitionTrustProposal(id: number, from: trustProposals.TrustProposalStatus, to: trustProposals.TrustProposalStatus, opts: trustProposals.TrustProposalTransition = {}) { return trustProposals.transitionTrustProposal(this._part885Sql, id, from, to, opts); }
  updatePendingTrustProposalAfter(id: number, after: Record<string, unknown>) { return trustProposals.updatePendingTrustProposalAfter(this._part885Sql, id, after); }
}
