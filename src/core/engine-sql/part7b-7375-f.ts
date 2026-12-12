/** Part 7b (7.5 fence and timeline scans): the SQL each member runs, moved from its caller at master 509054b0be. */
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as doctorDerived from './doctor-derived.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { AtomFenceCandidate, AtomFenceQuery, ContactRowQuery, RepairPageRef, SplitFactsPages, TimelineMarkupQuery, TimelineMarkupRow, TimelineScanPage } from '../engine-members/part7b-7375-f.ts';

const withId = <T extends { id: number }>(rows: T[]): T[] => rows.map(row => ({ ...row, id: Number(row.id) }));
/** A page limit as the literal master spliced (`LIMIT 200`); a whole number checked finite, so the splice is constant text. */
function limitSql(limit: number) {
  const n = Math.max(1, Math.floor(limit));
  if (!Number.isFinite(n)) throw new Error('page limit must be a finite number');
  return trustedSql(`${n}`);
}

/** repair/contact-rows.ts scan: the live inline pages with two or more contact rows, by id. */
export async function listContactRowPages(raw: EngineRawRead, sourceIds: readonly string[], q: ContactRowQuery): Promise<RepairPageRef[]> {
  const slugs = [...q.slugs];
  const { text, params } = renderFragment(sqlFragment`SELECT id, source_id, slug FROM pages
        WHERE source_id=ANY(${[...sourceIds]}::text[]) AND deleted_at IS NULL AND body_storage='inline' AND id>${q.afterId}
          AND CASE WHEN jsonb_typeof(frontmatter->'contacts')='array' THEN jsonb_array_length(frontmatter->'contacts') ELSE 0 END>1
          AND (cardinality(${slugs}::text[])=0 OR slug=ANY(${slugs}::text[]))
        ORDER BY id LIMIT ${limitSql(q.limit)}`);
  return withId(await raw<RepairPageRef>(text, params));
}

/** repair/split-facts.ts preview: inline pages with a facts fence in both sections, segmented pages whose live manifest has one in both regions. */
export async function listSplitFactsPages(raw: EngineRawRead, sourceIds: readonly string[]): Promise<SplitFactsPages> {
  const inline = await raw<RepairPageRef>(
    `SELECT id, source_id, slug FROM pages
        WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND compiled_truth LIKE '%gbrain:facts:begin%' AND timeline LIKE '%gbrain:facts:begin%' ORDER BY id`,
    [[...sourceIds]]);
  const segmented = await raw<{ source_id: string; slug: string }>(`SELECT p.source_id, p.slug FROM pages p
      WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND p.body_storage='segmented'
        AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id=p.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.region='truth'
          AND m.protected_regions @> '[{"kind":"facts"}]'::jsonb)
        AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id=p.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.region='timeline'
          AND m.protected_regions @> '[{"kind":"facts"}]'::jsonb)
      ORDER BY p.id`, [[...sourceIds]]);
  return { inline: withId(inline), segmented };
}

/** doctor-derived.ts listAtomFenceCandidates (the atom-fence-rows scan), with its ids and flag normalised. */
export async function listAtomFenceCandidates(raw: EngineRawRead, sourceIds: readonly string[], q: AtomFenceQuery): Promise<AtomFenceCandidate[]> {
  const rows = await doctorDerived.listAtomFenceCandidates(raw, { sourceIds: [...sourceIds], atomId: q.atomId, after: q.afterId, limit: q.limit, timeoutMs: q.timeoutMs });
  return rows.map(row => ({ ...row, id: Number(row.id), origin_id: Number(row.origin_id), origin_unread: row.origin_unread === true }));
}

/** doctor-derived.ts readPageCompiledTruths (the atom-fence-rows origin read). */
export async function listPageTruths(raw: EngineRawRead, ids: readonly number[], timeoutMs?: number): Promise<Array<{ id: number; body: string | null }>> {
  return withId(await doctorDerived.readPageCompiledTruths(raw, ids.map(Number), timeoutMs));
}

const MARKUP_SQL = `(t.summary LIKE '%<!--%' OR t.summary LIKE '%-->%' OR t.source LIKE '%<!--%' OR t.source LIKE '%-->%'
  OR t.detail LIKE '%<!--%' OR t.detail LIKE '%-->%')`;

/** repair/timeline-comments.ts markupRows: the non-event rows with comment markup, by page then id. */
export async function listTimelineMarkupRows(raw: EngineRawRead, q: TimelineMarkupQuery): Promise<TimelineMarkupRow[]> {
  const where = 'pageId' in q ? sqlFragment`t.page_id=${q.pageId}` : sqlFragment`p.source_id=ANY(${[...q.sourceIds]}::text[]) AND p.id>${q.afterId}`;
  const { text, params } = renderFragment(sqlFragment`SELECT t.id, t.page_id, p.source_id, p.slug, t.date::text AS date, t.source, t.summary, t.detail, p.body_storage
    FROM timeline_entries t JOIN pages p ON p.id=t.page_id
    WHERE t.event_page_id IS NULL AND p.deleted_at IS NULL AND ${trustedSql(MARKUP_SQL)} AND ${where} ORDER BY t.page_id, t.id`);
  return (await raw<TimelineMarkupRow>(text, params)).map(row => ({ ...row, id: Number(row.id), page_id: Number(row.page_id) }));
}

/** repair/timeline-comments.ts plan: live pages past `afterId` with a materialized-row marker, by id. */
export async function listMaterializedMarkerPages(raw: EngineRawRead, sourceIds: readonly string[], afterId: number): Promise<TimelineScanPage[]> {
  return withId(await raw<TimelineScanPage>(
    `SELECT id, source_id, slug, compiled_truth, timeline FROM pages WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND id>$2
         AND (compiled_truth LIKE '%gbrain:materialized%' OR timeline LIKE '%gbrain:materialized%') ORDER BY id`, [[...sourceIds], afterId]));
}

/** repair/timeline-order.ts scan: live inline pages past `afterId` holding a dated bullet, among `slugs` when not empty, by id. */
export async function listDateBulletPages(raw: EngineRawRead, sourceIds: readonly string[], afterId: number, slugs: readonly string[], limit: number): Promise<TimelineScanPage[]> {
  const slugList = [...slugs];
  const { text, params } = renderFragment(sqlFragment`SELECT id, source_id, slug, compiled_truth, timeline FROM pages
        WHERE source_id=ANY(${[...sourceIds]}::text[]) AND deleted_at IS NULL AND body_storage='inline' AND id>${afterId}
          AND (timeline LIKE '%- **____-__-__**%' OR compiled_truth LIKE '%- **____-__-__**%')
          AND (cardinality(${slugList}::text[])=0 OR slug=ANY(${slugList}::text[]))
        ORDER BY id LIMIT ${limitSql(limit)}`);
  return withId(await raw<TimelineScanPage>(text, params));
}

/** repair/connector-fences.ts candidates and segmentedCandidates: live pages of connector sources (master spliced the kind list; it binds as `= ANY`), by id. */
export async function listConnectorFencePages(raw: EngineRawRead, sourceIds: readonly string[], kinds: readonly string[], segmented: boolean): Promise<TimelineScanPage[]> {
  return withId(await raw<TimelineScanPage>(segmented
    ? `SELECT p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM pages p JOIN sources s ON s.id=p.source_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND s.config->>'kind' = ANY($2::text[]) AND p.body_storage='segmented' ORDER BY p.id`
    : `SELECT p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM pages p JOIN sources s ON s.id=p.source_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND s.config->>'kind' = ANY($2::text[])
      AND (p.timeline LIKE '%gbrain:facts:%' OR p.timeline LIKE '%gbrain:takes:%') ORDER BY p.id`, [[...sourceIds], [...kinds]]));
}
