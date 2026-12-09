/** Contract: relationship evidence uses exact edge keys and live endpoint pages. */
import {expect} from 'bun:test';
import {withCallerAccess} from '../../src/core/search/private-visibility.ts';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('relationship evidence reads the exact asserted edge and public origin',{methods:['readLinkRelationshipEvidence']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');const key={from_page_id:a.id,to_page_id:b.id,link_type:'related'};
 const rows=await withCallerAccess({identity:['member:fixture']},()=>engine.readLinkRelationshipEvidence([key]));expect(rows.assertions).toHaveLength(1);expect(rows.assertions[0]).toMatchObject({...key,origin_public:true,source_id:'default'});
 const missing=await engine.readLinkRelationshipEvidence([{...key,link_type:'other'}]);expect(missing.assertions).toEqual([]);
 return {assertions:rows.assertions.map(r=>({type:r.link_type,public:r.origin_public,tense:r.tense})),transitions:rows.transitions.length};
});
parityTest('relationship evidence excludes deleted endpoints and handles no keys',{methods:['readLinkRelationshipEvidence']},async engine=>{
 expect(await engine.readLinkRelationshipEvidence([])).toEqual({assertions:[],transitions:[],existing:[]});
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');await engine.softDeletePage('notes/b');const rows=await engine.readLinkRelationshipEvidence([{from_page_id:a.id,to_page_id:b.id,link_type:'related'}]);expect(rows.assertions).toEqual([]);return {assertions:rows.assertions};
});
parityTest('relationship evidence renders an owner-only origin without the caller policy',{methods:['readLinkRelationshipEvidence']},async(engine,backend)=>{
 await createSource(engine,backend,'vault',{owner_only:true});
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'vault'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'vault'});
 await engine.addLink('notes/a','notes/b','fixture','related',undefined,undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});const key={from_page_id:a.id,to_page_id:b.id,link_type:'related'};
 // Fixture only: seed an origin-bearing transition through each engine's real storage path.
 if(backend==='rust'){
  const {brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readLinkRelationshipEvidence');
  await brain.applyLinkTemporalRows({pageId:a.id,sourceId:'vault',tenseRows:[],transitions:[{from_slug:'notes/a',to_slug:'notes/b',link_type:'related',kind:'start',occurred_on:'2026-01-01',date_precision:'day',producer:'timeline',line_hash:'owner-origin'}],explicitTargets:[],producers:['timeline'],linkTypes:['related']});
 }else{
  await engine.executeRaw("INSERT INTO link_transitions(source_id,from_page_id,to_page_id,link_type,kind,occurred_on,date_precision,producer,origin_page_id,line_hash) VALUES ('vault',$1,$2,'related','start','2026-01-01','day','timeline',$1,'owner-origin')",[a.id,b.id]);
 }
 const result=await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},()=>engine.readLinkRelationshipEvidence([key])).then(rows=>({rows,error:null}),error=>({rows:null,error}));
 expect(result.error).toBeNull();
 const rows=result.rows!;
 expect(rows.assertions).toMatchObject([{...key,origin_public:false,source_id:'vault'}]);
 expect(rows.transitions).toMatchObject([{...key,origin_id:a.id,kind:'start',origin_public:false,source_id:'vault'}]);
 // Compare real evidence fields; normalize only generated IDs and wall-clock creation times.
 const page=(id:number|null)=>id===a.id?'notes/a':id===b.id?'notes/b':id;
 return {...rows,assertions:rows.assertions.map(({created_at,...row})=>({...row,from_page_id:page(row.from_page_id),to_page_id:page(row.to_page_id),origin_id:page(row.origin_id)})),transitions:rows.transitions.map(({created_at,...row})=>({...row,from_page_id:page(row.from_page_id),to_page_id:page(row.to_page_id),origin_id:page(row.origin_id)}))};
});
