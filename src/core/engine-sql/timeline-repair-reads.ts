import type {LegacyUnscopedRead} from './brands.ts';
import {sqlFragment} from './fragment.ts';
import {rows} from './search-reads.ts';
export interface TimelineRepairPage { id: number; source_id: string; slug: string; compiled_truth: string; timeline: string | null }

export type TimelineHistoryQuery = { afterId: number; limit: number } | { ids: readonly number[] };

export async function listTimelineHistoryPages(exec: LegacyUnscopedRead, sourceIds: readonly string[], q: TimelineHistoryQuery): Promise<TimelineRepairPage[]> {
  const found = 'ids' in q
    ? await rows<TimelineRepairPage>(exec, sqlFragment`SELECT p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM pages p
    WHERE p.id = ANY(${q.ids.map(Number)}::bigint[]) AND p.source_id=ANY(${[...sourceIds]}::text[]) AND p.deleted_at IS NULL AND p.body_storage='inline'`)
    : await rows<TimelineRepairPage>(exec, sqlFragment`SELECT p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM pages p
      WHERE p.source_id=ANY(${[...sourceIds]}::text[]) AND p.deleted_at IS NULL AND p.id>${q.afterId} AND p.body_storage='inline'
        AND EXISTS (SELECT 1 FROM timeline_entries t WHERE t.page_id=p.id AND t.event_page_id IS NULL)
      ORDER BY p.id LIMIT ${Math.max(1, Math.floor(q.limit))}`);
  return found.map(page => ({ ...page, id: Number(page.id) }));
}
