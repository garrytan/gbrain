/**
 * The page statements a fact withdrawal (recordFactWithdrawal, src/core/facts/withdrawal.ts) runs on the pages that
 * carry the withdrawn claim. They ran through `executeRaw` before they were typed members; each keeps the statement
 * text and parameter order its call site ran, so PGLite and Postgres answer exactly as before
 * (test/withdrawal-pages-sql-pin.test.ts pins the text). A Rust brain answers from its store
 * (rust/crates/gbrain-store/src/facts/withdrawal_pages.rs).
 *
 * - `listSegmentedPages`: the id and slug of the segmented pages among `slugs` in the source, which the withdrawal
 *   strikes segment by segment.
 * - `invalidateWithdrawnPages`: gives every other page among `slugs` in the source a new knowledge revision and
 *   clears its text projection revision and embedding signature, returning id, slug and the new revision. The
 *   revision triggers queue the page's projection rebuild in the same transaction.
 * - `deleteChunksForPages`: deletes every chunk of the invalidated pages. Trunk keeps it in engine-sql/chunk-reads.ts;
 *   the statement text and parameter are the same.
 *
 * Neither filters soft-deleted pages, as neither statement did. The withdrawal reads a segmented page's new revision
 * after its rewrite through `readWithdrawalDiscovery` (`target_pages`).
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** A page a withdrawal changes: its id, slug and (after invalidation) its new knowledge revision. */
export interface WithdrawnPageRow { id: number; slug: string; knowledge_revision: string }

const SEGMENTED_PAGES_SQL = `SELECT id,slug FROM pages
        WHERE source_id=$1 AND slug=ANY($2::text[]) AND body_storage='segmented'`;

const INVALIDATE_PAGES_SQL = `UPDATE pages SET knowledge_revision=gen_random_uuid(),text_projection_revision=NULL,embedding_signature=NULL
          WHERE source_id=$1 AND slug=ANY($2::text[]) AND body_storage<>'segmented' RETURNING id,slug,knowledge_revision`;

/** The segmented pages among `slugs` in `sourceId`. */
export async function listSegmentedPages(exec: Raw, sourceId: string, slugs: readonly string[]): Promise<Array<{ id: number; slug: string }>> {
  return exec.executeRaw<{ id: number; slug: string }>(SEGMENTED_PAGES_SQL, [sourceId, [...slugs]]);
}

/** New knowledge revisions for the inline pages among `slugs` in `sourceId`, with their projection and signature cleared. */
export async function invalidateWithdrawnPages(exec: Raw, sourceId: string, slugs: readonly string[]): Promise<WithdrawnPageRow[]> {
  return exec.executeRaw<WithdrawnPageRow>(INVALIDATE_PAGES_SQL, [sourceId, [...slugs]]);
}

/** Deletes every chunk of the pages with these ids; seals nothing (withdrawal). */
export async function deleteChunksForPages(exec: Raw, pageIds: readonly number[]): Promise<void> {
  await exec.executeRaw('DELETE FROM content_chunks WHERE page_id=ANY($1::integer[])', [[...pageIds]]);
}
