/** Part 7b (7.3 purge, 7.5 repair): the SQL facade of group r, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import type { BrainEngine } from '../engine.ts';
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as r from './part7b-7375-r.ts';
import type { AttributionTable } from './part7b-7375-s.ts';
import { deadlineRead } from './deadline-read.ts';

export class Part7b7375RepairSqlMembers extends Part7b7375Base {
  readRepairCursor(fingerprint: string) { return r.readRepairCursor(this._part7bSql, fingerprint); }
  writeRepairCursor(fingerprint: string, record: unknown) { return r.writeRepairCursor(this._part7bSql, fingerprint, record); }
  deleteRepairCursor(fingerprint: string) { return r.deleteRepairCursor(this._part7bSql, fingerprint); }
  readJournalCounterTotals(keys: readonly string[]) { return r.readJournalCounterTotals(this._part7bSql, keys); }
  listRequestStates(principalKind: string, principalId: string, requestIds: readonly string[]) { return r.listRequestStates(this._part7bSql, principalKind, principalId, requestIds); }
  listFactExtractionRequests(sourceIds: readonly string[], digests: readonly string[]) { return r.listFactExtractionRequests(this._part7bSql, sourceIds, digests); }
  readLivePageIdText(sourceId: string, slug: string) { return r.readLivePageIdText(this._part7bSql, sourceId, slug); }
  readFactsAbsorbRun(key: string) { return r.readFactsAbsorbRun(this._part7bSql, key); }
  listLostCallerWrites(sourceIds: readonly string[], replayable: readonly string[]) { return deadlineRead(this, () => this._part7bSql, exec => r.listLostCallerWrites(exec, sourceIds, replayable)); }
  countCompactedCallerRefusals(sourceIds: readonly string[], operations: readonly string[]) { return deadlineRead(this, () => this._part7bSql, exec => r.countCompactedCallerRefusals(exec, sourceIds, operations)); }
  listCommittedSlugSpans(sourceIds: readonly string[], slugs: readonly string[], removals: readonly string[]) { return deadlineRead(this, () => this._part7bSql, exec => r.listCommittedSlugSpans(exec, sourceIds, slugs, removals)); }
  listCommittedDigestSpans(sourceIds: readonly string[], slugs: readonly string[], digests: readonly string[]) { return deadlineRead(this, () => this._part7bSql, exec => r.listCommittedDigestSpans(exec, sourceIds, slugs, digests)); }
  listRequestStatesByIds(requestIds: readonly string[]) { return deadlineRead(this, () => this._part7bSql, exec => r.listRequestStatesByIds(exec, requestIds)); }
  readLivePageRevisionText(sourceId: string, slug: string) { return r.readLivePageRevisionText(this._part7bSql, sourceId, slug); }
  readWriteRequestRowByRequestId(requestId: string) { return r.readWriteRequestRowByRequestId(this._part7bSql, requestId); }
  listLaterRequestCounts(ids: readonly string[]) { return r.listLaterRequestCounts(this._part7bSql, ids); }
  readPageUpdatedAfter(sourceId: string, slug: string, at: string | Date) { return r.readPageUpdatedAfter(this._part7bSql, sourceId, slug, at); }
  listSupersedingRequests(ids: readonly string[]) { return r.listSupersedingRequests(this._part7bSql, ids); }
  listAdmittedRequestIds(requestIds: readonly string[]) { return r.listAdmittedRequestIds(this._part7bSql, requestIds); }
  readPlannerNestLoop() { return r.readPlannerNestLoop(this._part7bSql); }
  disablePlannerNestLoop() { return r.disablePlannerNestLoop(this._part7bSql); }
  restorePlannerNestLoop(prior: string) { return r.restorePlannerNestLoop(this._part7bSql, prior); }
  listProvenAttributionBatch(table: AttributionTable, sourceIds: readonly string[], first: number, last: number) { return r.listProvenAttributionBatch(this._part7bSql, table, sourceIds, first, last); }
  fillProvenAttribution(table: AttributionTable, sourceIds: readonly string[], first: number, last: number) { return r.fillProvenAttribution(this._part7bSql, table, sourceIds, first, last); }
  readReplayedPage(intent: { source_id: string; content_hashes?: readonly string[]; lifetimes: readonly string[]; slug?: string }, ledger: boolean) { return r.readReplayedPage(this._part7bSql, intent, ledger); }
  setWriteSources(sourceIds: readonly string[]) { return r.setWriteSources(this._part7bSql, sourceIds); }
  listFactsByFingerprint(sourceId: string, factHash: string, visibility: string, subject: string) { return r.listFactsByFingerprint(this._part7bSql, sourceId, factHash, visibility, subject); }
  listTakesByFingerprint(sourceId: string, claimHash: string, subject: string) { return r.listTakesByFingerprint(this._part7bSql, sourceId, claimHash, subject); }
  listPagesBySlugsOrIds(sourceId: string, slugs: readonly string[], pageIds: readonly number[]) { return r.listPagesBySlugsOrIds(this._part7bSql, sourceId, slugs, pageIds); }
  readKnownFactBeliefKey(sourceId: string, claimFp: string) { return r.readKnownFactBeliefKey(this._part7bSql, sourceId, claimFp); }
  hasPurgeTombstoneForRequest(requestId: string) { return r.hasPurgeTombstoneForRequest(this._part7bSql, requestId); }
  hasCoverageBeliefEvent(sourceId: string, incarnation: string) { return r.hasCoverageBeliefEvent(this._part7bSql, sourceId, incarnation); }
  listRestoreCoverageEvents() { return r.listRestoreCoverageEvents(this._part7bSql); }
  listFactPurgeTombstones() { return r.listFactPurgeTombstones(this._part7bSql); }
  listTakePurgeTombstones() { return r.listTakePurgeTombstones(this._part7bSql); }
  listPagePurgeTombstones() { return r.listPagePurgeTombstones(this._part7bSql); }
  listAllSourceIncarnations() { return r.listAllSourceIncarnations(this._part7bSql); }
}

export interface Part7b7375RepairSqlMembers extends Pick<BrainEngine, 'executeRaw'> {}
