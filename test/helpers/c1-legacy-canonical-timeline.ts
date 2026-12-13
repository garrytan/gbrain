import type {BrainEngine} from '../../src/core/engine.ts';
export const SQL=`DELETE FROM timeline_entries t USING jsonb_to_recordset($2::text::jsonb) AS d(id integer,date date,source text,summary text,detail text,removed boolean)
        WHERE t.page_id=$1 AND t.event_page_id IS NULL AND t.id=d.id AND t.date=d.date AND t.source=d.source
          AND t.summary=d.summary AND t.detail=d.detail RETURNING t.date::text AS date, d.removed`;
export function legacyCanonicalDelete(tx:BrainEngine,pageId:number,json:string){return tx.executeRaw<{date:string;removed:boolean}>(SQL,[pageId,json]);}
/** The canonical timeline INSERT persistence/canonical-projections.ts sent through executeRaw before TIMELINE-1, byte for byte. */
export const INSERT_SQL=`INSERT INTO timeline_entries (page_id,date,source,summary,detail)
    SELECT $1,r.date::date,r.source,r.summary,r.detail FROM jsonb_to_recordset($2::text::jsonb) AS r(ord integer,date text,source text,summary text,detail text)
    ORDER BY r.ord
    ON CONFLICT (page_id,date,md5(summary),source) DO NOTHING`;
export function legacyCanonicalInsert(tx:BrainEngine,pageId:number,rows:ReadonlyArray<{date:string;source:string;summary:string;detail:string}>){
 return tx.executeRaw(INSERT_SQL,[pageId,JSON.stringify(rows.map((row,ord)=>({ord,date:row.date,source:row.source,summary:row.summary,detail:row.detail})))]);
}
