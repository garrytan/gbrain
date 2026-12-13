import type {BrainEngine} from '../../src/core/engine.ts';
export const TAKE_COLLISIONS_SQL = `SELECT k.row_num FROM takes k
    JOIN jsonb_to_recordset($2::text::jsonb) AS n(row_num integer,claim text,kind text,holder text) ON n.row_num=k.row_num
    WHERE k.page_id=$1 AND (k.claim,k.kind,k.holder) IS DISTINCT FROM (n.claim,n.kind,n.holder) ORDER BY k.row_num LIMIT $3`;
export async function legacyTakeCollisions(db:BrainEngine,pageId:number,rows:unknown[],limit:number){return(await db.executeRaw<{row_num:number}>(TAKE_COLLISIONS_SQL,[pageId,JSON.stringify(rows),limit])).map(r=>Number(r.row_num));}
