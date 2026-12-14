import type {BrainEngine} from '../../src/core/engine.ts';
export const SQL=`UPDATE timeline_entries t SET detail=r.next FROM jsonb_to_recordset($2::text::jsonb) AS r(id integer,detail text,next text)
        WHERE t.page_id=$1 AND t.event_page_id IS NULL AND t.id=r.id AND t.detail=r.detail`;
export function legacyRefresh(tx:BrainEngine,pageId:number,json:string){return tx.executeRaw(SQL,[pageId,json]);}
