/** Part 7b (7.5 takes, versions and receipt reads): the SQL facade of group t, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as takesReads from './takes-reads.ts';
import * as t from './part7b-7375-t.ts';

export class Part7b7375TakesVersionsSqlMembers extends Part7b7375Base {
  listAcceptedTakeRemovals(sourceIds: readonly string[], proposalId: number | null) { return takesReads.listAcceptedTakeRemovals(this._part7bSql, sourceIds, proposalId); }
  listTakePointers(pageId: number) { return takesReads.listTakePointers(this._part7bSql, pageId); }
  listTakeSupersedeReceipts(sourceId: string, pageId: number, slug: string) { return takesReads.listTakeSupersedeReceipts(this._part7bSql, sourceId, pageId, slug); }
  listTakeSupersessionCandidates(sourceIds: readonly string[]) { return takesReads.listTakeSupersessionCandidates(this._part7bSql, sourceIds); }
  readTakeRowTier(pageId: number, rowNum: number) { return takesReads.readTakeRowTier(this._part7bSql, pageId, rowNum); }
  readArchivedVersionBody(pageId: number, receiptId: string) { return t.readArchivedVersionBody(this._part7bSql, pageId, receiptId); }
  readVersionContent(versionId: number, pageId: number) { return t.readVersionContent(this._part7bSql, versionId, pageId); }
  listRetainedVersionBodies(pageId: number, limit: number) { return t.listRetainedVersionBodies(this._part7bSql, pageId, limit); }
  readConfigForUpdate(key: string) { return t.readConfigForUpdate(this._part7bSql, key); }
  readContentReceiptBinding(sourceId: string) { return t.readContentReceiptBinding(this._part7bSql, sourceId); }
}
