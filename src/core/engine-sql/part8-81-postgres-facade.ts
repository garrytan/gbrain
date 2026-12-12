/**
 * Part 8 (8.1 and the part 5 members it carries): the Postgres members installed beside PostgresFacadeMembers on
 * PostgresEngine's prototype (engine-sql, so the brand guard's engine-sql allowlist covers it). Each member runs the statement its caller ran on master, through the engine's own executor.
 * They live here, not in facade-members.ts, so the RLS scope inventory (test/postgres-rls-scope-inventory.test.ts, pinned
 * to master) keeps scanning exactly the members master has; their statements are pinned by the parity tests under
 * test/engine-parity/ and the SQL text goldens.
 */
import type { SqlExecutor } from './executor.ts';
import { unscopedExecutor } from './brands.ts';
import * as generationsImpl from './derived-generations.ts';
import * as generationRepairImpl from './generation-repair.ts';
import * as generationActivationsImpl from './generation-activations.ts';
import * as generationLedgerImpl from './generation-ledger.ts';
import * as mentionReadsImpl from './mention-reads.ts';
import * as pageExtractionStateImpl from './page-extraction-state.ts';
import type { PageExtractionCommit, PageExtractionPipeline } from './page-extraction-state.ts';
import * as extractBookkeeping from './extract-bookkeeping.ts';
import * as attendancePages from './attendance-pages.ts';
import * as atomBacklogImpl from './atom-backlog.ts';
import * as doctorDerivedImpl from './doctor-derived.ts';
import type { PageAtRevisionRef } from '../engine.ts';
import * as entityReadsImpl from './entity-reads.ts';
import type { BrainEngine } from '../engine.ts';
import * as cliReadsImpl from './cli-reads-import.ts';
import * as cliReadsOpsImpl from './cli-reads-ops.ts';
import * as dreamCycleImpl from './dream-cycle.ts';
import * as projectionRebuildImpl from './projection-rebuild.ts';
import * as factsRecallImpl from './facts-recall.ts';
import * as factsTrustImpl from './facts-trust.ts';
import * as versionPrune from './version-prune.ts';

// Installed by descriptor like PostgresFacadeMembers, so the engine receiver is kept.
export class Part881PostgresFacade {
  declare private readonly cliReads: ReturnType<typeof unscopedExecutor>;
  declare private readonly engineSql: SqlExecutor;
  declare private readonly autocommitSql: SqlExecutor;

    // Generation, dream, mention, extraction and doctor members (see the file comment).
    listDreamAtomPages(sourceId: string) { return dreamCycleImpl.listDreamAtomPages(this.executeRaw.bind(this), sourceId); }
    listSynthesisPageBodies(sourceId: string, slugs: string[]) { return dreamCycleImpl.listSynthesisPageBodies(this.executeRaw.bind(this), sourceId, slugs); }
    activateGenerationRows(key: generationsImpl.GenerationRowKey, liveId: number | null, row: generationsImpl.GenerationActivationRow, items: readonly generationsImpl.GenerationLedgerRow[]) { return generationsImpl.activateGenerationRows(this.executeRaw.bind(this), key, liveId, row, items); }
    heldGenerationRowsForInput(key: generationsImpl.GenerationRowKey, pin: string) { return generationsImpl.heldGenerationRowsForInput(this.executeRaw.bind(this), key, pin); }
    listHeldGenerationInputRows(kind: string) { return generationsImpl.listHeldGenerationInputRows(this.executeRaw.bind(this), kind); }
    readHeldGenerationContext(key: generationsImpl.GenerationRowKey, holdId: string) { return generationsImpl.readHeldGenerationContext(this.executeRaw.bind(this), key, holdId); }
    liveGenerationForOperation(operationId: string) { return generationsImpl.liveGenerationForOperation(this.executeRaw.bind(this), operationId); }
    countGenerationAttempt(key: generationsImpl.GenerationRowKey, holdId: string, code: string) { return generationsImpl.countGenerationAttempt(this.executeRaw.bind(this), key, holdId, code); }
    clearGenerationAttempts(holdId: string) { return generationsImpl.clearGenerationAttempts(this.executeRaw.bind(this), holdId); }
    readGenerationValve(key: generationsImpl.GenerationRowKey, windowKey: string) { return generationsImpl.readGenerationValve(this.executeRaw.bind(this), key, windowKey); }
    bumpGenerationValve(key: generationsImpl.GenerationRowKey, windowKey: string, retired: number) { return generationsImpl.bumpGenerationValve(this.executeRaw.bind(this), key, windowKey, retired); }
    scrubGenerationPageRows(sourceId: string, fenceKinds: readonly string[], slug: string) { return generationLedgerImpl.scrubGenerationPageRows(this.executeRaw.bind(this), sourceId, fenceKinds, slug); }
    scrubGenerationTextRows(sourceId: string, needles: readonly string[]) { return generationLedgerImpl.scrubGenerationTextRows(this.executeRaw.bind(this), sourceId, needles); }
    recordGenerationActivation(key: generationsImpl.GenerationRowKey, row: generationActivationsImpl.GenerationActivationRecord) { return generationActivationsImpl.recordGenerationActivation(this.executeRaw.bind(this), key, row); }
    markGenerationActivated(activationId: string, generationId: number) { return generationActivationsImpl.markGenerationActivated(this.executeRaw.bind(this), activationId, generationId); }
    readGenerationActivationState(activationId: string, slug: string, sourceId: string) { return generationActivationsImpl.readGenerationActivationState(this.executeRaw.bind(this), activationId, slug, sourceId); }
    settleGenerationMember(activationId: string, slug: string) { return generationActivationsImpl.settleGenerationMember(this.executeRaw.bind(this), activationId, slug); }
    listPendingGenerationMembers(sourceIds: readonly string[], kind: string | null) { return generationActivationsImpl.listPendingGenerationMembers(this.executeRaw.bind(this), sourceIds, kind); }
    listGenerationOrphanCandidates(sourceIds: readonly string[], kind: string | null) { return generationActivationsImpl.listGenerationOrphanCandidates(this.executeRaw.bind(this), sourceIds, kind); }
    listGenerationSourceIncarnations(sourceIds: readonly string[]) { return generationRepairImpl.listGenerationSourceIncarnations(this.executeRaw.bind(this), sourceIds); }
    readChunkInputHashes(pageId: number) { return projectionRebuildImpl.readChunkInputHashes(this.executeRaw.bind(this), pageId); }
    clearChunkEmbeddingsByIds(pageId: number, column: projectionRebuildImpl.KeepColumn, ids: readonly number[]) { return projectionRebuildImpl.clearChunkEmbeddingsByIds(this.executeRaw.bind(this), pageId, column, ids); }
    writeChunkInputHashes(pageId: number, ids: readonly number[], hashes: readonly string[]) { return projectionRebuildImpl.writeChunkInputHashes(this.executeRaw.bind(this), pageId, ids, hashes); }
    pruneInlineVersionsById(page: { pageId: number; sourceId: string; slug: string; type?: string | null; keep?: number | null }, versionIds: readonly number[]) { return this.transaction(tx => versionPrune.pruneInlineVersionsById(tx, page, versionIds)); }
    readPageRevisionForShare(sourceId: string, slug: string) { return mentionReadsImpl.readPageRevisionForShare(this, sourceId, slug); }
    readExplainPage(sourceId: string, slug: string) { return mentionReadsImpl.readExplainPage(this, sourceId, slug); }
    readExplainScanPage(sourceId: string, slug: string, version: number) { return mentionReadsImpl.readExplainScanPage(this, sourceId, slug, version); }
    countMentionLinksTo(pageId: number, sourceId: string, targets: readonly string[]) { return mentionReadsImpl.countMentionLinksTo(this, pageId, sourceId, targets); }
    readPageNameText(sourceId: string, slug: string) { return mentionReadsImpl.readPageNameText(this, sourceId, slug); }
    listFrontmatterAliasNorms(sourceId: string, slug: string) { return mentionReadsImpl.listFrontmatterAliasNorms(this, sourceId, slug); }
    listRejectedDeclarationPages(sourceId: string, types: readonly string[], pattern: string) { return mentionReadsImpl.listRejectedDeclarationPages(this, sourceId, types, pattern); }
    readPageExtractionWatermark(sourceId: string, slug: string, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.readPageExtractionWatermark(unscopedExecutor(this.autocommitSql, 'extraction watermark: read ran unscoped through executeRaw'), sourceId, slug, pipeline); }
    commitPageExtraction(commit: PageExtractionCommit) { return pageExtractionStateImpl.commitPageExtraction(this.autocommitSql, commit); }
    readPageExtractionReceipt(pageId: number, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.readPageExtractionReceipt(unscopedExecutor(this.autocommitSql, 'extraction receipt: read ran unscoped through executeRaw'), pageId, pipeline); }
    clearPageExtractionState(pageId: number, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.clearPageExtractionState(this.autocommitSql, pageId, pipeline); }
    writePageExtractionReceipt(pageId: number, pipeline: PageExtractionPipeline, pipelineVersion: number, receipt: Record<string, unknown>) { return pageExtractionStateImpl.writePageExtractionReceipt(this.autocommitSql, pageId, pipeline, pipelineVersion, receipt); }
    async readExtractReceiptSlot(sourceId: string, slug: string) { return extractBookkeeping.readExtractReceiptSlot(this, sourceId, slug); }
    async readExtractReceiptSeal(sourceId: string, slug: string, safeVersion: number) { return extractBookkeeping.readExtractReceiptSeal(this, sourceId, slug, safeVersion); }
    async upsertExtractRollupDay(d: extractBookkeeping.ExtractRollupDelta, opts?: { preV141?: boolean }) { return extractBookkeeping.upsertExtractRollupDay(this, d, opts); }
    readExtractionLagCounts(q: entityReadsImpl.ExtractionLagQuery) { return entityReadsImpl.readExtractionLagCounts(this, q); }
    readOntologyRival(sourceId: string, entitySlug: string, dimension: string, excludeId: number) { return factsTrustImpl.readOntologyRival(this.executeRaw.bind(this), sourceId, entitySlug, dimension, excludeId); }
    filterPagesAtRevision(refs: readonly PageAtRevisionRef[]) { return cliReadsImpl.filterPagesAtRevision(this.cliReads, refs); }
    listAttendanceMatches(sourceId: string, query: attendancePages.AttendanceMatchQuery) { return attendancePages.listAttendanceMatches(this, sourceId, query); }
    listExtractionPendingPages(opts: { sourceIds?: string[]; sourceId?: string; excludePrivate?: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listExtractionPendingPages(this.executeRaw.bind(this), opts); }
    readExtractKindRollup7d(kind: string) { return doctorDerivedImpl.readExtractKindRollup7d(this.executeRaw.bind(this), kind); }
    countAtomExtractionBacklog(query: atomBacklogImpl.AtomBacklogQuery, opts?: { signal?: AbortSignal }) {
      return atomBacklogImpl.countAtomExtractionBacklog((sql, params) => this.executeRaw(sql, params, opts?.signal ? { signal: opts.signal } : undefined), query);
    }
  readUnslottedTransitionRows(q: factsRecallImpl.UnslottedTransitionQuery) { return factsRecallImpl.readUnslottedTransitionRows(this.executeRaw.bind(this), q); }
}

export interface Part881PostgresFacade extends BrainEngine {}

/** The members this class installs on PostgresEngine. */
export type Part881PostgresFacadeName =
  | 'activateGenerationRows'
  | 'bumpGenerationValve'
  | 'clearChunkEmbeddingsByIds'
  | 'clearGenerationAttempts'
  | 'clearPageExtractionState'
  | 'commitPageExtraction'
  | 'countAtomExtractionBacklog'
  | 'countGenerationAttempt'
  | 'countMentionLinksTo'
  | 'filterPagesAtRevision'
  | 'heldGenerationRowsForInput'
  | 'listAttendanceMatches'
  | 'listDreamAtomPages'
  | 'listExtractionPendingPages'
  | 'listFrontmatterAliasNorms'
  | 'listGenerationOrphanCandidates'
  | 'listHeldGenerationInputRows'
  | 'listGenerationSourceIncarnations'
  | 'listPendingGenerationMembers'
  | 'listRejectedDeclarationPages'
  | 'listSynthesisPageBodies'
  | 'liveGenerationForOperation'
  | 'markGenerationActivated'
  | 'pruneInlineVersionsById'
  | 'readChunkInputHashes'
  | 'readExplainPage'
  | 'readExplainScanPage'
  | 'readExtractKindRollup7d'
  | 'readExtractReceiptSeal'
  | 'readExtractReceiptSlot'
  | 'readExtractionLagCounts'
  | 'readGenerationActivationState'
  | 'readGenerationValve'
  | 'readHeldGenerationContext'
  | 'readOntologyRival'
  | 'readPageExtractionReceipt'
  | 'readPageExtractionWatermark'
  | 'readPageNameText'
  | 'readPageRevisionForShare'
  | 'readUnslottedTransitionRows'
  | 'recordGenerationActivation'
  | 'scrubGenerationPageRows'
  | 'scrubGenerationTextRows'
  | 'settleGenerationMember'
  | 'upsertExtractRollupDay'
  | 'writeChunkInputHashes'
  | 'writePageExtractionReceipt';
