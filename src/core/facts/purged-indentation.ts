import type { PageInput } from '../types.ts';
import { contentHash } from '../utils.ts';

/**
 * #11933: `contentHash` leaves out the indentation of the first lines, but before that fix a write that didn't go through
 * the Markdown parser (an edit of a large page, a page put straight into the engine) hashed it, so the purge of such a page
 * holds the hash with it. Null when neither the text nor the timeline starts indented: the page then has one hash.
 */
export function indentedContentHash(page: PageInput): string | null {
  const hash = contentHash(page, true);
  return hash === contentHash(page) ? null : hash;
}

/**
 * Refuses a write of a page one of whose `hashes` was purged, as the database trigger refuses its stored `hash`
 * (purge-schema.ts `gbrain_refuse_purged_page`), which is all the trigger sees. As there, a write that leaves the page's
 * content as it is passes (`slug` null: the caller checked that).
 */
export async function refusePurgedHashes(read: (sql: string, params: unknown[]) => Promise<unknown[]>, page: { sourceId: string; slug: string | null; hash: string; hashes: readonly (string | null)[] }): Promise<void> {
  const hashes = page.hashes.filter(hash => hash !== null);
  if (!hashes.length) return;
  const purged = await read(`SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=ANY($4::text[])
    AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND content_hash=$3) LIMIT 1`, [page.sourceId, page.slug, page.hash, hashes]);
  if (purged.length) throw Object.assign(new Error('purged_content: this page content was purged from this source and cannot be saved again'),
    { code: 'P0001', detail: JSON.stringify({ table: 'pages', hash8: page.hash.slice(0, 8) }) });
}
