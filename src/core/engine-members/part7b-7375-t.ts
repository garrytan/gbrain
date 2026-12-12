/** Part 7b (7.5 takes, versions and receipt reads): the BrainEngine members of group t. */
import type { AcceptedTakeRemoval } from '../engine-sql/takes-reads.ts';
import type { ArchivedVersionBody, ContentReceiptBinding, OverwriteContentRow } from '../engine-sql/part7b-7375-t.ts';

export interface Part7b7375TakesVersionsMembers {
  /** The accepted `forget` proposals on takes of `sourceIds` joined to the committed `takes_remove` that applied them; `proposalId` narrows to one (repair accepted-takes). */
  listAcceptedTakeRemovals(sourceIds: readonly string[], proposalId: number | null): Promise<AcceptedTakeRemoval[]>;
  /** The row number and stored `superseded_by` of every take on page `pageId` (repair take-supersession). */
  listTakePointers(pageId: number): Promise<Array<{ row_num: number; superseded_by: number | null }>>;
  /** The `old_row` / `new_row` outcome text of the committed `takes_supersede` requests of the page (or, with none recorded, of `slug`) in `sourceId`. */
  listTakeSupersedeReceipts(sourceId: string, pageId: number, slug: string): Promise<Array<{ old_row: string | null; new_row: string | null }>>;
  /** The live pages of `sourceIds` with an inactive take or one whose source cell says `superseded by #`, by id. */
  listTakeSupersessionCandidates(sourceIds: readonly string[]): Promise<Array<{ id: number; source_id: string; slug: string }>>;
  /** The id and stored trust tier of the take in row `rowNum` of page `pageId`, or null. */
  readTakeRowTier(pageId: number, rowNum: number): Promise<{ id: number; trust_tier: string } | null>;
  /** The newest version of page `pageId` that request `receiptId` archived, or null (repair accepted-takes). */
  readArchivedVersionBody(pageId: number, receiptId: string): Promise<ArchivedVersionBody | null>;
  /** The content columns of version `versionId` of page `pageId`, or null (repair overwritten-edits). */
  readVersionContent(versionId: number, pageId: number): Promise<OverwriteContentRow | null>;
  /** The page's versions that keep an inline body, newest first, at most `limit` (repair redacted-facts). */
  listRetainedVersionBodies(pageId: number, limit: number): Promise<Array<{ id: number; compiled_truth: string }>>;
  /** The config value under `key` with its row locked `FOR UPDATE` in the caller's transaction; null when no row. */
  readConfigForUpdate(key: string): Promise<string | null>;
  /** A source's content receipt with its owner binding (any worktree state), or null when it has none (repair content-receipt-root). */
  readContentReceiptBinding(sourceId: string): Promise<ContentReceiptBinding | null>;
}
