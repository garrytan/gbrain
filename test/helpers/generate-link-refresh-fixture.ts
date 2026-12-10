// Run with: bun test/helpers/generate-link-refresh-fixture.ts
import { setSystemTime } from 'bun:test';
import { join } from 'node:path';
import {buildRelationshipStateWrite} from '../../src/core/link-relationships.ts';
import {setPackRelationSemantics} from '../../src/core/link-validity.ts';
const cases=[];
const now=new Date('2026-12-09T00:00:00.000Z');
setSystemTime(now);
const key={from_page_id:1,to_page_id:2,link_type:'advises'};
const a=(origin_id:number,tense='present',origin_public=true)=>({...key,origin_id,tense,origin_public,created_at:'2020-01-01T00:00:00.000Z',source_id:'default'});
const t=(kind:string,occurred_on:string,producer='manual',origin_id:number|null=null,origin_public=true)=>({...key,kind,occurred_on,producer,origin_id,origin_public,created_at:'2021-01-01T00:00:00.000Z',source_id:'default'});
const patterns=[[],[t('start','2020-01-01')],[t('end','2021-01-01')],[t('start','2099-01-01')],[t('end','2020-01-01'),t('start','2020-01-01')],[t('start','2020-01-01'),t('end','2021-01-01','dream'),t('end','2022-01-01')],[t('start','2020-01-01'),t('end','2023-01-01','dream'),t('end','2022-01-01')],[t('end','2020-01-01'),t('end','2021-01-01')],[t('start','2020-01-01'),t('start','2021-01-01'),t('end','2022-01-01')],[t('start','2020-01-01'),t('end','2021-01-01'),t('start','2021-01-01'),t('end','2022-01-01')],[t('end','2020-01-01','dream'),t('end','2020-01-01','manual')],[t('start','2020-01-01','manual',3,false)]];
for(const semantics of ['state','event'] as const) for(const assertions of [[],[a(1)],[a(1,'past')],[a(1),a(1,'past')],[a(1),a(3,'past',false)],[a(1),a(3,'past')]]) for(const transitions of patterns) {
 setPackRelationSemantics(new Map([['advises',semantics]]));
 const evidence={assertions,transitions,existing:[{...key,scope:'all' as const,recorded_at:'2010-01-01T00:00:00.000Z',retired_at:'2022-01-01T00:00:00.000Z',evidence_hash:'prior'}]};
 cases.push({semantics,keys:[key],evidence,expected:buildRelationshipStateWrite([key],evidence,now)});
}
setPackRelationSemantics(new Map());
await Bun.write(join(import.meta.dir,'../../rust/crates/gbrain-store/tests/fixtures/link_refresh.json'),'[\n'+cases.map(row => JSON.stringify(row)).join(',\n')+'\n]\n');
setSystemTime();
