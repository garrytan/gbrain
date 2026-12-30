import {openedFactRowSql} from '../persistence/context.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export interface QuotedTakeRow { row_num: number; claim: string }

const QUOTED_TAKES_SQL = 'SELECT row_num,claim FROM takes WHERE page_id=$1 AND row_num=ANY($2::integer[])';

export async function listQuotedTakeRows(raw: Raw, pageId: number, rowNums: readonly number[]): Promise<QuotedTakeRow[]> {
  return raw.executeRaw<QuotedTakeRow>(QUOTED_TAKES_SQL, [pageId, [...rowNums]]);
}

export interface PageFenceFactCell { row_num: number; fact: string; visibility: string }

const PAGE_FENCE_CELLS_SQL = `SELECT row_num,fact,visibility FROM facts
      WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL`;

const POSITIONED_FACTS_SQL = `SELECT 1 FROM facts WHERE source_id=$1 AND source_markdown_slug=$2
        AND row_num IS NOT NULL AND COALESCE(source,'') NOT LIKE 'cli:extract-conversation-facts%' LIMIT 1`;

const FENCE_ABSENT_HOLD_SQL = `SELECT 1 FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND held_reason='fence_absent'`;

const PAGE_TAKE_ROWS_SQL = 'SELECT row_num FROM takes WHERE page_id=$1';

export async function listPageFenceFactCells(raw: Raw, sourceId: string, slug: string): Promise<PageFenceFactCell[]> {
  return raw.executeRaw<PageFenceFactCell>(PAGE_FENCE_CELLS_SQL, [sourceId, slug]);
}

export async function hasPositionedPageFacts(raw: Raw, sourceId: string, slug: string): Promise<boolean> {
  return (await raw.executeRaw(POSITIONED_FACTS_SQL, [sourceId, slug])).length > 0;
}

export async function hasFenceAbsentHold(raw: Raw, sourceId: string, kind: string, ownerKey: string): Promise<boolean> {
  return (await raw.executeRaw(FENCE_ABSENT_HOLD_SQL, [sourceId, kind, ownerKey])).length > 0;
}

export async function listPageTakeRowNums(raw: Raw, pageId: number): Promise<number[]> {
  return (await raw.executeRaw<{ row_num: number }>(PAGE_TAKE_ROWS_SQL, [pageId])).map(r => Number(r.row_num));
}

const FIELD_ROWS_SQL = `UPDATE facts f SET kind=r.kind,notability=r.notability,context=CASE WHEN f.expired_at IS NOT NULL AND r.expired_at IS NOT NULL AND f.superseded_by IS NOT NULL AND (r.context ~* '^superseded by #[0-9]+$' OR regexp_replace(r.context,'^superseded by #[0-9]+ [|] ','','i') IS DISTINCT FROM r.context AND regexp_replace(r.context,'^superseded by #[0-9]+ [|] ','','i')=btrim(f.context)) THEN f.context ELSE r.context END,
        valid_from=CASE WHEN r.valid_from IS NULL OR date_trunc('second', f.valid_from) = r.valid_from::timestamptz THEN f.valid_from ELSE r.valid_from::timestamptz END,valid_until=CASE WHEN f.expired_at IS NOT NULL AND r.expired_at IS NOT NULL AND (NOT r.until_cell OR date_trunc('second', f.valid_until) = r.valid_until::timestamptz) THEN f.valid_until ELSE r.valid_until::timestamptz END,expired_at=CASE WHEN r.expired_at IS NULL THEN NULL ELSE COALESCE(f.expired_at, r.expired_at::timestamptz) END,
        source=r.source,confidence=r.confidence,claim_metric=r.claim_metric,claim_value=r.claim_value,claim_unit=r.claim_unit,
        claim_period=r.claim_period,attributed_to=r.attributed_to
      FROM jsonb_to_recordset($3::text::jsonb) AS r(row_num integer,kind text,notability text,context text,valid_from text,valid_until text,until_cell boolean,
        expired_at text,source text,confidence real,claim_metric text,claim_value double precision,claim_unit text,claim_period text,attributed_to text)
      WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.row_num=r.row_num
        AND (f.kind,f.notability,f.context,f.valid_from,f.valid_until,f.expired_at,f.source,f.confidence,f.claim_metric,f.claim_value,f.claim_unit,
          f.claim_period,f.attributed_to) IS DISTINCT FROM (r.kind,r.notability,CASE WHEN f.expired_at IS NOT NULL AND r.expired_at IS NOT NULL AND f.superseded_by IS NOT NULL AND (r.context ~* '^superseded by #[0-9]+$' OR regexp_replace(r.context,'^superseded by #[0-9]+ [|] ','','i') IS DISTINCT FROM r.context AND regexp_replace(r.context,'^superseded by #[0-9]+ [|] ','','i')=btrim(f.context)) THEN f.context ELSE r.context END,CASE WHEN r.valid_from IS NULL OR date_trunc('second', f.valid_from) = r.valid_from::timestamptz THEN f.valid_from ELSE r.valid_from::timestamptz END,
          CASE WHEN f.expired_at IS NOT NULL AND r.expired_at IS NOT NULL AND (NOT r.until_cell OR date_trunc('second', f.valid_until) = r.valid_until::timestamptz) THEN f.valid_until ELSE r.valid_until::timestamptz END,CASE WHEN r.expired_at IS NULL THEN NULL ELSE COALESCE(f.expired_at, r.expired_at::timestamptz) END,r.source,r.confidence,r.claim_metric,r.claim_value,r.claim_unit,r.claim_period,r.attributed_to)`;

export async function expireFenceFacts(raw: Raw, sourceId: string, slug: string, incoming: string, ids: readonly number[]): Promise<void> {
  const { text, params } = renderFragment(sqlFragment`${trustedSql(`UPDATE facts f SET expired_at=COALESCE(expired_at,now()),row_num=NULL
      WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL AND f.id=ANY($4::bigint[])
      AND (COALESCE(f.source,'') NOT LIKE 'cli:extract-conversation-facts%'
        OR EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS c(row_num integer) WHERE c.row_num=f.row_num))
      AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS n(row_num integer,fact text,visibility text)
        WHERE n.row_num=f.row_num AND n.fact=f.fact AND n.visibility=f.visibility)
      AND NOT `)}${trustedSql(openedFactRowSql('f', '$3'))}`);
  if (params.length) throw new Error('expireFenceFacts: the statement must bind no fragment values');
  await raw.executeRaw(text, [sourceId, slug, incoming, `{${ids.join(',')}}`]);
}

export async function refreshFenceFactFields(raw: Raw, sourceId: string, slug: string, fieldRows: string): Promise<void> {
  await raw.executeRaw(FIELD_ROWS_SQL, [sourceId, slug, fieldRows]);
}

const CLEAR_CHANGED_RESOLUTIONS_SQL = `UPDATE takes k SET resolved_at=NULL,resolved_quality=NULL,
        resolved_outcome=NULL,resolved_source=NULL,resolved_value=NULL,resolved_unit=NULL,resolved_by=NULL
      FROM jsonb_to_recordset($2::text::jsonb) AS n(row_num integer,claim text)
      WHERE k.page_id=$1 AND k.row_num=n.row_num AND k.resolved_at IS NOT NULL AND k.claim IS DISTINCT FROM n.claim`;

const WRITE_RESOLUTIONS_SQL = `UPDATE takes k SET resolved_at=r.resolved_at::timestamptz,resolved_quality=r.resolved_quality,
        resolved_outcome=r.resolved_outcome,resolved_source=r.resolved_source,resolved_value=r.resolved_value,resolved_unit=r.resolved_unit,
        resolved_by=r.resolved_by
      FROM jsonb_to_recordset($2::text::jsonb) AS r(row_num integer,resolved_at text,resolved_quality text,resolved_outcome boolean,
        resolved_source text,resolved_value real,resolved_unit text,resolved_by text)
      WHERE k.page_id=$1 AND k.row_num=r.row_num AND (k.resolved_at,k.resolved_quality,k.resolved_outcome,k.resolved_source,k.resolved_value,k.resolved_unit,
        k.resolved_by) IS DISTINCT FROM (r.resolved_at::timestamptz,r.resolved_quality,r.resolved_outcome,r.resolved_source,r.resolved_value,r.resolved_unit,
        r.resolved_by)`;

export async function clearChangedTakeResolutions(raw: Raw, pageId: number, claims: string): Promise<void> {
  await raw.executeRaw(CLEAR_CHANGED_RESOLUTIONS_SQL, [pageId, claims]);
}

export async function writeFenceTakeResolutions(raw: Raw, pageId: number, resolutions: string): Promise<void> {
  await raw.executeRaw(WRITE_RESOLUTIONS_SQL, [pageId, resolutions]);
}
