/**
 * The fact reads and writes of `gbrain repair conversation-labels` (repair/conversation-labels.ts) and `gbrain repair
 * redacted-facts` (repair/redacted-facts.ts): each statement and bind vector is the caller's master text, moved here.
 * A context append is `concat_ws(' | ', NULLIF(context, ''), note)`.
 */
import type { SqlExecutor } from './executor.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql, notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import type { FactTextRestore, LabelFactArgs, LabelFactCandidateRow, LabelFactCountArgs, RedactedFactRow, SegmentedLabelPage } from '../engine-members/part7b-74-b.ts';

type Raw = Pick<SqlExecutor, 'executeRaw'>;
const ascending = (a: number, b: number) => a - b;
/** `source=$3` for one source, `source IN ($3,$4)` for two: the spelling each master caller used (binds start at $3). */
const sourceMatch = (n: number) => n === 1 ? 'source=$3' : `source IN (${Array.from({ length: n }, (_, i) => `$${i + 3}`).join(',')})`;

export async function listLabelFactCandidates(raw: Raw, sourceIds: string[], slug: string | null, args: LabelFactArgs): Promise<LabelFactCandidateRow[]> {
  const rows = await raw.executeRaw<LabelFactCandidateRow>(`
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.context, f.entity_slug, f.visibility,
           f.superseded_by IS NOT NULL AS superseded,
           ${isWithdrawnFactSql({ subjectSql: "(w.subject='*' OR w.subject=f.entity_slug)", fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })} AS withdrawn,
           EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id) AS referenced,
           EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id=f.id) AS open_loop,
           EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
             AND o.source IN ($3, $4) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$') AS outcome_stamped
      FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
      ${factFingerprintsLateralSql('f', 'fp')}
     WHERE f.source_id=ANY($1::text[]) AND f.source=$5 AND f.expired_at IS NULL
       AND ($2::text IS NULL OR f.source_markdown_slug=$2::text)
       AND (p.compiled_truth ~* $6 OR COALESCE(p.timeline,'') ~* $6)
     ORDER BY f.source_id, f.source_markdown_slug, f.id`,
  [sourceIds, slug, args.terminalSource, args.nonExtractableSource, args.segmentSource, args.labelLine]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

export async function listSegmentedLabelPages(raw: Raw, sourceIds: string[], args: Omit<LabelFactArgs, 'labelLine'>): Promise<SegmentedLabelPage[]> {
  const rows = await raw.executeRaw<SegmentedLabelPage>(`SELECT p.source_id, p.slug, count(*)::int AS n
        FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
       WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL AND p.body_storage='segmented'
         AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
           AND o.source IN ($3, $4) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$')
       GROUP BY p.id, p.source_id, p.slug ORDER BY p.id`, [sourceIds, args.segmentSource, args.terminalSource, args.nonExtractableSource]);
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug, n: Number(row.n) }));
}

export async function hasActiveAuditMarker(raw: Raw, sourceId: string, slug: string, sources: readonly string[]): Promise<boolean> {
  const rows = await raw.executeRaw(`SELECT 1 FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND ${sourceMatch(sources.length)} AND expired_at IS NULL LIMIT 1`,
    [sourceId, slug, ...sources]);
  return rows.length > 0;
}

export async function countLabelFacts(raw: Raw, sourceIds: string[], cap: number, args: LabelFactCountArgs): Promise<{ count: number; capped: boolean }> {
  const rows = await raw.executeRaw<{ id: number }>(`SELECT f.id FROM facts f
      JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
      ${factFingerprintsLateralSql('f', 'fp')}
     WHERE f.source_id=ANY($1::text[]) AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source=$2 AND f.expired_at IS NULL
       AND f.context LIKE $3 AND (p.compiled_truth ~* $4 OR COALESCE(p.timeline,'') ~* $4)
       AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
         AND o.source IN ($6, $7) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$')
       AND f.superseded_by IS NULL AND NOT EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id)
       AND NOT EXISTS (SELECT 1 FROM open_loops l WHERE l.fact_id=f.id)
       AND ${notWithdrawnFactSql({ subjectSql: "(w.subject='*' OR w.subject=f.entity_slug)", fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1', keyMatch: 'distinct' })}
     LIMIT $5`, [sourceIds, args.segmentSource, args.contextLike, args.labelLine, cap + 1, args.terminalSource, args.nonExtractableSource]);
  return { count: Math.min(rows.length, cap), capped: rows.length > cap };
}

export async function listRedactedFactCandidates(raw: Raw, sourceIds: readonly string[], ids: readonly number[] | null): Promise<RedactedFactRow[]> {
  const rows = await raw.executeRaw<RedactedFactRow>(`
    SELECT f.id, f.source_id, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug, f.context, f.source
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND f.fact LIKE '%[redacted%' AND ($2::bigint[] IS NULL OR f.id=ANY($2::bigint[]))
     ORDER BY f.source_id, f.id`, [[...sourceIds], ids === null ? null : [...ids]]);
  return rows.map(row => ({ ...row, id: Number(row.id), row_num: row.row_num == null ? null : Number(row.row_num) }));
}

export async function restoreRedactedFactTexts(raw: Raw, sourceId: string, restores: readonly FactTextRestore[], marker: string): Promise<number[]> {
  const rows = await raw.executeRaw<{ id: number | string }>(`UPDATE facts f
    SET fact=r.to_text, context=concat_ws(' | ', NULLIF(f.context,''), $3::text)
   FROM jsonb_to_recordset($2::text::jsonb) AS r(id bigint, from_text text, to_text text, visibility text, entity_slug text, source_markdown_slug text, row_num int)
  WHERE f.source_id=$1 AND f.id=r.id AND f.fact=r.from_text AND f.visibility=r.visibility AND f.entity_slug IS NOT DISTINCT FROM r.entity_slug
    AND f.source_markdown_slug IS NOT DISTINCT FROM r.source_markdown_slug AND f.expired_at IS NULL AND f.superseded_by IS NULL
    AND f.row_num IS NOT DISTINCT FROM r.row_num AND (r.row_num IS NULL OR f.source LIKE 'cli:extract-conversation-facts%')
  RETURNING f.id`,
  [sourceId, JSON.stringify(restores.map(r => ({ id: r.id, from_text: r.from_text, to_text: r.to_text, visibility: r.visibility, entity_slug: r.entity_slug,
    source_markdown_slug: r.source_markdown_slug, row_num: r.row_num }))), marker]);
  return rows.map(row => Number(row.id)).sort(ascending);
}

export async function listProjectedFenceRows(raw: Raw, sourceId: string, slug: string, rowNums: readonly number[], texts: readonly string[]): Promise<number[]> {
  const rows = await raw.executeRaw<{ row_num: number | string }>(`SELECT row_num FROM facts
    WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL AND row_num=ANY($3::int[]) AND fact=ANY($4::text[])`,
  [sourceId, slug, [...rowNums], [...texts]]);
  return rows.map(row => Number(row.row_num)).sort(ascending);
}

export async function listUnexpiredFactIds(raw: Raw, ids: readonly number[]): Promise<number[]> {
  const rows = await raw.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE id=ANY($1::bigint[]) AND expired_at IS NULL', [[...ids]]);
  return rows.map(row => Number(row.id)).sort(ascending);
}

export async function lockFactRows(raw: Raw, sourceId: string, ids: readonly number[]): Promise<void> {
  await raw.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) FOR UPDATE', [sourceId, [...ids]]);
}

export async function expireFactWithNote(raw: Raw, sourceId: string, id: number, note: string): Promise<boolean> {
  const rows = await raw.executeRaw(`UPDATE facts SET expired_at=now(), context=concat_ws(' | ', NULLIF(context, ''), $3::text)
      WHERE source_id=$1 AND id=$2 AND expired_at IS NULL RETURNING id`, [sourceId, id, note]);
  return rows.length > 0;
}

/** Expires the page's unexpired facts whose source is one of `sources`; how many. The statement has no RETURNING, as on master. */
export async function expirePageFactsBySource(exec: Pick<SqlExecutor, 'query'>, sourceId: string, slug: string, sources: readonly string[]): Promise<number> {
  const { affectedRows } = await exec.query(`UPDATE facts SET expired_at=now() WHERE source_id=$1 AND source_markdown_slug=$2 AND ${sourceMatch(sources.length)} AND expired_at IS NULL`,
    [sourceId, slug, ...sources]);
  return affectedRows;
}

export async function readMaxFactRowNum(raw: Raw, sourceId: string, slug: string): Promise<number | null> {
  const [top] = await raw.executeRaw<{ n: number | string | null }>('SELECT max(row_num) AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [sourceId, slug]);
  return top?.n == null ? null : Number(top.n);
}
