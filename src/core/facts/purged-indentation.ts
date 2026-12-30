import type { PageInput } from '../types.ts';
import { contentHash } from '../utils.ts';
import { withoutIndentation } from '../trim-body.ts';

/**
 * #11933: the hash a page had when gbrain still stored it without the indentation of its first line, which is the one the
 * purge of such a page holds. Null when neither region starts indented: the page then has one hash.
 */
export function flushContentHash(page: PageInput): string | null {
  const compiled_truth = withoutIndentation(page.compiled_truth), timeline = withoutIndentation(page.timeline || '');
  return compiled_truth === page.compiled_truth && timeline === (page.timeline || '') ? null : contentHash({ ...page, compiled_truth, timeline });
}

/**
 * Refuses a page whose `flush` hash was purged, as the database trigger refuses its stored hash (purge-schema.ts
 * `gbrain_refuse_purged_page`), which is all the trigger sees. As there, a write that leaves the page's content as it is
 * passes: `unchanged` names the live page (null: the caller checked) and the hash it is written with.
 */
export async function refusePurgedFlushHash(read: (sql: string, params: unknown[]) => Promise<unknown[]>, sourceId: string, flush: string | null, unchanged: { slug: string | null; hash: string }): Promise<void> {
  if (flush === null) return;
  const purged = await read(`SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=$2
    AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id=$1 AND slug=$3 AND content_hash=$4) LIMIT 1`, [sourceId, flush, unchanged.slug, unchanged.hash]);
  if (purged.length) throw Object.assign(new Error('purged_content: this page content was purged from this source and cannot be saved again'),
    { code: 'P0001', detail: JSON.stringify({ table: 'pages', hash8: unchanged.hash.slice(0, 8) }) });
}
