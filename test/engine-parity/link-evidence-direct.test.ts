/** Contract: relationship evidence uses exact edge keys and live endpoint pages. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('relationship evidence reads the exact asserted edge and public origin',{methods:['readLinkRelationshipEvidence']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');const key={from_page_id:a.id,to_page_id:b.id,link_type:'related'};
 const rows=await engine.readLinkRelationshipEvidence([key]);expect(rows.assertions).toHaveLength(1);expect(rows.assertions[0]).toMatchObject({...key,origin_public:true,source_id:'default'});
 const missing=await engine.readLinkRelationshipEvidence([{...key,link_type:'other'}]);expect(missing.assertions).toEqual([]);
 return {assertions:rows.assertions.map(r=>({type:r.link_type,public:r.origin_public,tense:r.tense})),transitions:rows.transitions.length};
});
parityTest('relationship evidence excludes deleted endpoints and handles no keys',{methods:['readLinkRelationshipEvidence']},async engine=>{
 expect(await engine.readLinkRelationshipEvidence([])).toEqual({assertions:[],transitions:[],existing:[]});
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');await engine.softDeletePage('notes/b');const rows=await engine.readLinkRelationshipEvidence([{from_page_id:a.id,to_page_id:b.id,link_type:'related'}]);expect(rows.assertions).toEqual([]);return {assertions:rows.assertions};
});
