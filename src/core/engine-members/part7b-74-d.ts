/** Part 7b (7.4, group d): the BrainEngine members this group adds (the last page, version and fact reads and writes the repairs ran as raw SQL). */
import type { FactPreimage } from '../generations/adapters/fact-rows.ts';

/** One live page's id and name. */
export interface LivePageId { id: number; source_id: string; slug: string }
/** A page's inline bodies: both null for a segmented page, whose body the segments hold. */
export interface PageInlineBody { id: number; compiled_truth: string | null; timeline: string | null; body_storage: string | null }
/** One retained version whose body is stored inline. */
export interface RetainedVersionBody { id: number; compiled_truth: string }
/** One approved restore of a fact a fence generation retired: the fact as the ledger recorded it, and the instant it was retired at (UTC, microseconds). */
export interface UnwithdrawnFactRestore { sourceId: string; slug: string; id: number; retiredAt: string; preimage: FactPreimage }
/** The row a held fence generation is verified and deleted by. */
export interface OrphanedFenceHoldKey { id: number; sourceId: string; kind: string; ownerKey: string; holdId: string }

export interface Part7b74DMembers {
  /** Of these `[source_id, slug]` pairs, the live pages whose body is segmented (duplicate-facts). */
  listSegmentedPageSlugs(pages: ReadonlyArray<readonly [string, string]>): Promise<Array<{ source_id: string; slug: string }>>;
  /** The live pages whose source is one of `sourceIds` and whose slug is one of `slugs` (extractor-facts). */
  listLivePageIdsBySlugs(sourceIds: readonly string[], slugs: readonly string[]): Promise<LivePageId[]>;
  /** The sources among `sourceIds` that hold `slug` as a live page, in source order (fences). */
  listLiveSlugSources(slug: string, sourceIds: readonly string[]): Promise<string[]>;
  /** The page's versions that keep an inline body, newest first, at most `limit` (redacted-facts). */
  listRetainedVersionBodies(pageId: number, limit: number): Promise<RetainedVersionBody[]>;
  /** The source path of a live page, or null for a page that is not there (slug-conflicts). */
  readPageSourcePath(sourceId: string, slug: string): Promise<{ source_path: string | null } | null>;
  /** A page's bodies by id, in any page state, or null when no page has the id (unwithdrawn-facts). */
  readPageInlineBody(pageId: number): Promise<PageInlineBody | null>;
  /** Restores the retired fact on the caller's transaction when it is still as the retirement left it; whether it did (unwithdrawn-facts). */
  restoreUnwithdrawnFact(restore: UnwithdrawnFactRestore): Promise<boolean>;
  /** Deletes the held fence row when it is still an orphaned hold of that exact id, source, kind, owner and hold id; whether it did (repair generations). Call it under `lockGenerationKey`. */
  deleteOrphanedFenceHoldRow(row: OrphanedFenceHoldKey): Promise<boolean>;
}
