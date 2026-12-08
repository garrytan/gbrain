import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export interface QuotedTakeRow { row_num: number; claim: string }

const QUOTED_TAKES_SQL = 'SELECT row_num,claim FROM takes WHERE page_id=$1 AND row_num=ANY($2::integer[])';

export async function listQuotedTakeRows(raw: Raw, pageId: number, rowNums: readonly number[]): Promise<QuotedTakeRow[]> {
  return raw.executeRaw<QuotedTakeRow>(QUOTED_TAKES_SQL, [pageId, [...rowNums]]);
}
