import type { PageInput } from '../types.ts';
import { contentHash } from '../utils.ts';

/**
 * #11933: until this fix a page was stored, hashed and purged without the indentation of its first line, so a purge
 * tombstone (`page_purges`) of such a page holds this hash and not the one its file has now. Null when neither the text
 * nor the timeline starts indented: the page then has one hash. A purge writes both, and every check compares both.
 */
export function flushContentHash(page: PageInput): string | null {
  const truth = page.compiled_truth ?? '', timeline = page.timeline || '';
  const flush = { compiled_truth: truth.trimStart(), timeline: timeline.trimStart() };
  return flush.compiled_truth === truth && flush.timeline === timeline ? null : contentHash({ ...page, ...flush });
}

/**
 * Refuses a write of a page whose `flush` hash (`flushContentHash`) was purged, as the database trigger refuses its
 * `hash` (purge-schema.ts `gbrain_refuse_purged_page`), which is all the trigger sees. As there, a write that leaves the
 * page's content as it is passes, unless `slug` is null.
 */
export async function refusePurgedFlush(read: (sql: string, params: unknown[]) => Promise<unknown[]>, page: { sourceId: string; slug: string | null; hash: string; flush: string | null | undefined }): Promise<void> {
  if (!page.flush) return;
  const purged = await read(`SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=$4
    AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND content_hash=$3) LIMIT 1`, [page.sourceId, page.slug, page.hash, page.flush]);
  if (purged.length) throw Object.assign(new Error('purged_content: this page content was purged from this source and cannot be saved again'),
    { code: 'P0001', detail: JSON.stringify({ table: 'pages', hash8: page.hash.slice(0, 8) }) });
}
