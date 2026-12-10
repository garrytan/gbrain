/**
 * Mixin installed into both SQL engines by the integration owner. Every member wraps its executor
 * at the facade boundary so replacing executeRaw preserves pre-abort and between-statement abort
 * refusal. The transaction is still supplied by the caller as on master.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as facts from './part7-facts.ts';
import * as factsPurge from './facts-purge.ts';
import * as repairApplies from './repair-applies.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { ClearConversationWindows, ConversationFactLink, ConversationSourceWindow, EmbeddingBatchQuery, FactEmbeddingInstall, FenceFactCells, RelinkPlacement, RowTrustTable } from '../engine-members/part7-facts.ts';
import { FACTS_DRAIN_PAGE_LIMIT } from '../facts/reconcile-watermark.ts';
import type { FactsReconcileOutcome, FactsReconcileDrainOpts } from '../facts/reconcile-watermark.ts';

export class Part7FactsSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  private get part7FactsSql() { return refuseAborted(this.engineSql); }
  clearConversationPageFacts(sourceId: string, slug: string, windows?: ClearConversationWindows) { return facts.clearConversationPageFacts(this.part7FactsSql, sourceId, slug, windows); }
  deleteConversationOutcomeRows(sourceId: string, slug: string) { return facts.deleteConversationOutcomeRows(this.part7FactsSql, sourceId, slug); }
  expireAndDetachFact(sourceId: string, id: number | string) { return facts.expireAndDetachFact(this.part7FactsSql, sourceId, id); }
  expireFactInPlace(sourceId: string, id: number | string) { return facts.expireFactInPlace(this.part7FactsSql, sourceId, id); }
  expireFactsByIds(sourceId: string, ids: readonly number[]) { return facts.expireFactsByIds(this.part7FactsSql, sourceId, ids); }
  factsOrAliasesMayMatch(sourceId: string, tokens: readonly string[], aliases: readonly string[]) { return facts.factsOrAliasesMayMatch(this.part7FactsSql, sourceId, tokens, aliases); }
  readStaleFactEmbeddingCensus(query: EmbeddingBatchQuery) { return facts.readStaleFactEmbeddingCensus(this.part7FactsSql, query); }
  listStaleFactEmbeddingBatch(query: EmbeddingBatchQuery) { return facts.listStaleFactEmbeddingBatch(this.part7FactsSql, query); }
  installFactEmbeddings(query: FactEmbeddingInstall) { return facts.installFactEmbeddings(this.part7FactsSql, query); }
  linkConversationFact(sourceId: string, link: ConversationFactLink) { return facts.linkConversationFact(this.part7FactsSql, sourceId, link); }
  lockPageById(pageId: number) { return facts.lockPageById(this.part7FactsSql, pageId); }
  maxConversationRowNum(sourceId: string, slug: string) { return facts.maxConversationRowNum(this.part7FactsSql, sourceId, slug); }
  moveConversationSourceWindows(sourceId: string, slug: string, moves: readonly { from: string; to: ConversationSourceWindow }[]) { return facts.moveConversationSourceWindows(this.part7FactsSql, sourceId, slug, moves); }
  narrowConversationExpiredCopies(sourceId: string, slug: string, claims: readonly string[]) { return facts.narrowConversationExpiredCopies(this.part7FactsSql, sourceId, slug, claims); }
  placeRelinkedFact(sourceId: string, placement: RelinkPlacement) { return facts.placeRelinkedFact(this.part7FactsSql, sourceId, placement); }
  scanUnfencedFactRows(sourceId: string) { return facts.scanUnfencedFactRows(this.part7FactsSql, sourceId); }
  setFactSupersededBy(sourceId: string, id: number | string, supersededBy: number | null) { return facts.setFactSupersededBy(this.part7FactsSql, sourceId, id, supersededBy); }
  stampConversationSourceWindows(pairs: readonly { id: number; w: ConversationSourceWindow | null }[]) { return facts.stampConversationSourceWindows(this.part7FactsSql, pairs); }
  updateFenceFactCells(sourceId: string, id: number | string, cells: FenceFactCells) { return facts.updateFenceFactCells(this.part7FactsSql, sourceId, id, cells); }
  adoptFactIntoFence(sourceId: string, id: string, rowNum: number, slug: string, fact: string) { return facts.adoptFactIntoFence(this.part7FactsSql, sourceId, id, rowNum, slug, fact); }
  clearFenceHoldRows(key: { sourceId: string; kind: string; ownerKey: string }) { return facts.clearFenceHoldRows(this.part7FactsSql, key); }
  moveKeptFactRows(sourceId: string, slug: string, ids: readonly number[], claimed: readonly number[]) { return facts.moveKeptFactRows(this.part7FactsSql, sourceId, slug, ids, claimed); }
  setRowTrustTier(table: RowTrustTable, id: number, tier: string, decision: string) { return facts.setRowTrustTier(this.part7FactsSql, table, id, tier, decision); }
  /** The raw read the facts-purge and repair-apply statements run on (master's `db.executeRaw`), still guarded for abort refusal. */
  private get factsPurgeRaw(): EngineRawRead { const exec = this.part7FactsSql; return exec.executeRaw.bind(exec); }
  settleFactsReconcile(sourceId: string, slug: string, outcome: FactsReconcileOutcome, revision?: string | null) { return factsPurge.settleFactsReconcile(this.factsPurgeRaw, sourceId, slug, outcome, revision); }
  lockReconcileRevision(sourceId: string, slug: string, revision: string | null) { return factsPurge.lockReconcileRevision(this.factsPurgeRaw, sourceId, slug, revision); }
  selectFactsReconcileDrain(sourceId: string, opts: FactsReconcileDrainOpts) { return factsPurge.selectFactsReconcileDrain(this.factsPurgeRaw, sourceId, opts.pageLimit ?? FACTS_DRAIN_PAGE_LIMIT); }
  supersedeDuplicateFacts(sourceId: string, factIds: readonly number[], keptId: number, visibility: string, fingerprint: string) { return repairApplies.supersedeDuplicateFacts(this.factsPurgeRaw, sourceId, factIds, keptId, visibility, fingerprint); }
  linkStruckDuplicateFacts(sourceId: string, factIds: readonly number[], keptId: number) { return repairApplies.linkStruckDuplicateFacts(this.factsPurgeRaw, sourceId, factIds, keptId); }
  restoreExtractorFact(sourceId: string, id: number, rowNum: number, expiredAt: string) { return repairApplies.restoreExtractorFact(this.factsPurgeRaw, sourceId, id, rowNum, expiredAt); }
  moveFactClaimDates(sourceId: string, rows: readonly repairApplies.ClaimDateMove[]) { return repairApplies.moveFactClaimDates(this.factsPurgeRaw, sourceId, rows); }
  detachFenceRowFacts(sourceId: string, slug: string, rowNum: number) { return repairApplies.detachFenceRowFacts(this.factsPurgeRaw, sourceId, slug, rowNum); }
}
