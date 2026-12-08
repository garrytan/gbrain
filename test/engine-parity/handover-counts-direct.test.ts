/** Contract: handover counts read only live pages and their facts by exact slug; prefix pages follow the folder-rule match; handover rows and bound credentials of an unknown member read none. Stored handover rows and positive credential counts are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
const page=(title:string)=>({type:'note' as const,title,compiled_truth:'fixture',timeline:'',frontmatter:{}});
parityTest('handover counts read live pages and their facts by exact slug',{methods:['countMemberPage','countMemberPageFacts','countMemberBoundCredentials']},async engine=>{
 await engine.putPage('memory/members/alice-example',page('Alice'));await engine.putPage('memory/members/alice-example-2',page('Other'));
 await engine.insertFacts([1,2].map(row_num=>({fact:`Fixture ${row_num}`,row_num,source:'test',source_markdown_slug:'memory/members/alice-example',entity_slug:'people/alice-example',visibility:'private'})) as never,{source_id:'default'});
 const live={pages:await engine.countMemberPage('memory/members/alice-example'),facts:await engine.countMemberPageFacts('memory/members/alice-example'),creds:await engine.countMemberBoundCredentials('alice-example')};
 expect(live).toEqual({pages:1,facts:2,creds:0});
 await engine.softDeletePage('memory/members/alice-example');
 const gone={pages:await engine.countMemberPage('memory/members/alice-example'),facts:await engine.countMemberPageFacts('memory/members/alice-example'),missing:await engine.countMemberPage('memory/members/nobody')};
 expect(gone).toEqual({pages:0,facts:0,missing:0});
 return {live,gone};
});
parityTest('handover prefix pages match the exact slug or every live slug under a folder prefix',{methods:['listHandoverPrefixPages']},async engine=>{
 for(const slug of ['notes/a','notes/b','notesx/c','notes'])await engine.putPage(slug,page(slug));
 await engine.softDeletePage('notes/b');
 const sorted=async(prefix:string)=>(await engine.listHandoverPrefixPages('default',prefix)).map(r=>r.slug).sort();
 const out={folder:await sorted('notes/'),exact:await sorted('notes'),none:await sorted('other/'),otherSource:(await engine.listHandoverPrefixPages('missing-source','notes/')).length};
 expect(out).toEqual({folder:['notes/a'],exact:['notes'],none:[],otherSource:0});
 return out;
});
parityTest('handover record reads refuse when Rust has no handover store',{methods:['readLastUndoneHandoverId','readHandoverRow']},async(engine,backend)=>{
 if(backend==='rust')return refusal(()=>engine.readLastUndoneHandoverId('alice-example'));
 const out={undone:await engine.readLastUndoneHandoverId('alice-example'),byId:await engine.readHandoverRow('id','no-such-handover'),byHash:await engine.readHandoverRow('plan_hash','no-such-hash')};
 expect(out).toEqual({undone:null,byId:null,byHash:null});
 return out;
});
parityTest('handover row lookup refuses when Rust has no handover store',{methods:['readHandoverRow']},async(engine,backend)=>{
 if(backend==='rust')return refusal(()=>engine.readHandoverRow('id','no-such-handover'));
 expect(await engine.readHandoverRow('id','no-such-handover')).toBeNull();return null;
});
