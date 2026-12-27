import type { PageReadScope } from '../types.ts';
import { TIMELINE_SEPARATOR } from '../page-window/separator.ts';
import { pageReadFilter } from './read-policy-sql.ts';
import { safeChunksFilter, requiresSafeChunks, servedTextProjectionFilter } from './safe-chunks.ts';

export function longPageSizeStatement(ids: readonly number[], scope: PageReadScope, timeline: boolean, includeDateMeta = false): { text: string; params: unknown[] } {
  const params: unknown[] = [[...ids]];
  const filter = pageReadFilter('p', scope, params, true);
  const tl = timeline ? `CASE WHEN COALESCE(p.timeline, '') !~ '\\S' THEN 0 ELSE ${TIMELINE_SEPARATOR.length} + ` : null;
  const dateCols = includeDateMeta ? ', p.slug, p.frontmatter, p.import_filename' : '';
  return {
    text: `SELECT p.id, char_length(COALESCE(p.compiled_truth, ''))${tl ? ` + ${tl}char_length(p.timeline) END` : ''} AS chars,
              octet_length(COALESCE(p.compiled_truth, '')) + ${tl ? `${tl}octet_length(p.timeline) END` : `octet_length(COALESCE(p.timeline, ''))`} AS bytes${dateCols} FROM pages p
        WHERE p.id = ANY($1::int[]) AND ${filter} AND ${servedTextProjectionFilter('p')}${requiresSafeChunks(scope) ? ` AND ${safeChunksFilter('p')}` : ''}`,
    params,
  };
}
