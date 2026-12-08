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
