/** One human line per `search` / `query` row; a saved-fact row is named by its fact id and entity, never a page slug (#8411). */
import type { SearchResult } from '../core/types.ts';
import { rowPreview } from '../core/search/transcript-quote.ts';
import { guestWarningLine } from '../core/guests/marker.ts';
import { MAX_LINE_ANCHOR_SPAN } from '../core/line-anchors.ts';
import { formatDatedChunkHeader } from '../core/search/chunk-header.ts';

type Row = SearchResult & { fact_id?: string; page_slug?: string; follow_up?: { args?: Record<string, string> } };

/** GBRA-504: a guest row is preceded by its warning line, rendered from the stamped guest fields. */
export function formatSearchRow(r: Row): string {
  return r.guest ? `${guestWarningLine(r.guest)}
${formatRow(r)}` : formatRow(r);
}

function formatRow(r: Row): string {
  const score = `[${r.score?.toFixed(4) || '?'}]`;
  const source = r.source_id ? ` [${r.source_id}]` : '';
  const preview = rowPreview(r, 100);
  if (r.result_type !== 'fact') {
    const anchor = typeof r.line_start === 'number' && Number.isSafeInteger(r.line_start) && r.line_start >= 1
      ? `#line=${r.line_start}${typeof r.line_end === 'number' && Number.isSafeInteger(r.line_end) && r.line_end > r.line_start && r.line_end - r.line_start + 1 <= MAX_LINE_ANCHOR_SPAN ? `-${r.line_end}` : ''}`
      : '';
    const dateTitle = formatDatedChunkHeader(r);
    const header = dateTitle ? ` ${dateTitle}` : '';
    return `${score}${source} ${r.slug}${anchor}${header} -- ${preview}${r.stale ? ' (stale)' : ''}`;
  }
  if (r.fact_ids) return `${score}${source} closest saved facts, may not apply: ${rowPreview({ ...r, chunk_text: r.chunk_text.slice(r.chunk_text.indexOf('\n- ') + 1) }, 400).replace(/\s*\n\s*/g, ' ')}`;
  const entity = r.page_slug ?? r.follow_up?.args?.entity;
  return `${score}${source} fact:${r.fact_id}${entity ? ` ${entity}` : ''} -- ${preview.replace(/\s*\n\s*/g, ' ')}`;
}
