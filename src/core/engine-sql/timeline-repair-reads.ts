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

export interface TimelineVersionWitness { id: number; body_storage: string; page_id: number; generation: number | null; content_hash: string | null }

export interface TimelineVersionBody { compiled_truth: string; timeline: string | null; head: string; tail: string }

export async function listTimelineVersionWitnesses(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<TimelineVersionWitness[]> {
  const found = await exec.executeRaw<TimelineVersionWitness>(
    `SELECT v.id, v.body_storage, v.page_id, v.body_generation AS generation, v.content_hash FROM page_versions v JOIN pages p ON p.id = v.page_id
        WHERE p.source_id = $1 AND p.slug = $2 ORDER BY v.id DESC`, [sourceId, slug]);
  return found.map(row => ({ ...row, id: Number(row.id), page_id: Number(row.page_id), generation: row.generation === null ? null : Number(row.generation) }));
}

export async function readTimelineVersionBody(exec: LegacyUnscopedRead, pageId: number, versionId: number): Promise<TimelineVersionBody | null> {
  const [body] = await exec.executeRaw<TimelineVersionBody>(
    `SELECT compiled_truth, timeline, md5(compiled_truth) AS head, md5(coalesce(timeline, '')) AS tail FROM page_versions WHERE id = $1 AND page_id = $2`, [versionId, pageId]);
  return body ?? null;
}
