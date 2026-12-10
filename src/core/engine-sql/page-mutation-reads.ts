/**
 * The read a page write makes before admission (src/core/persistence/page-mutations.ts `unquotedPutContent`) that ran
 * through `executeRaw`, as a typed member: SQL once for both SQL engines, so the Rust store serves the same member
 * (rust/docs/store/page-mutation-reads.md). The statement keeps the text its caller ran, less the page id: the caller
 * names the page by source and slug where it needs it.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The stored columns a put_page of a quoted read is unquoted against (no `deleted_at` filter: a soft-deleted page answers too). */
export interface StoredPageHead {
  type: string | null;
  trust_tier: string | null;
  title: string | null;
  /** JSONB: an object on the SQL engines; a caller that may see text parses it. */
  frontmatter: unknown;
  /** `inline`, or `segmented` for a page whose body is kept in segments. */
  body_storage: string | null;
}

export const STORED_PAGE_HEAD_SQL = 'SELECT type, trust_tier, title, frontmatter, body_storage FROM pages WHERE source_id = $1 AND slug = $2';

/** The stored type, tier, title, frontmatter and body storage of the page at (`sourceId`, `slug`), soft-deleted or not, or null. */
export async function readStoredPageHead(tx: Raw, sourceId: string, slug: string): Promise<StoredPageHead | null> {
  const [stored] = await tx.executeRaw<StoredPageHead>(STORED_PAGE_HEAD_SQL, [sourceId, slug]);
  return stored ?? null;
}
