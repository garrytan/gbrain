import type {BrainEngine} from '../../src/core/engine.ts';
export const SQL=`DELETE FROM timeline_entries t USING jsonb_to_recordset($2::text::jsonb) AS d(id integer,date date,source text,summary text,detail text,removed boolean)
        WHERE t.page_id=$1 AND t.event_page_id IS NULL AND t.id=d.id AND t.date=d.date AND t.source=d.source
          AND t.summary=d.summary AND t.detail=d.detail RETURNING t.date::text AS date, d.removed`;
export function legacyCanonicalDelete(tx:BrainEngine,pageId:number,json:string){return tx.executeRaw<{date:string;removed:boolean}>(SQL,[pageId,json]);}
