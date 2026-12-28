/** Contract: chat census groups selected live source/type rows and counts direct messages separately. */
import {expect} from 'bun:test';
import {withCallerAccess} from '../../src/core/search/private-visibility.ts';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const hide of [false,true])parityTest(`chat census counts selected channels with privacy filter ${hide}`,{methods:['readChatCensusRows']},async engine=>{
 for(const [slug,type,channel] of [['chats/a','chat','general'],['chats/b','chat','general'],['chats/c','dm','general'],['notes/a','note','other']])await engine.putPage(slug!,{type:type!,title:'Fixture',compiled_truth:'body',frontmatter:{channel}});
 const rows=await engine.readChatCensusRows(['default'],['chat','dm'],['dm'],hide);for(const row of rows){expect(typeof row.chat_pages).toBe('number');expect(typeof row.channels).toBe('number');}expect(rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}))).toEqual([{source:'default',pages:3,channels:2}]);expect(await engine.readChatCensusRows(['missing'],['chat'],[],hide)).toEqual([]);return rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}));
});
parityTest('chat census keeps populated results under a member caller', {methods:['readChatCensusRows']}, async engine => {
 for(const [slug,type,channel] of [['chats/member-a','chat','general'],['chats/member-b','dm','direct']])await engine.putPage(slug!,{type:type!,title:'Fixture',compiled_truth:'body',frontmatter:{channel}});
 const result=await withCallerAccess({identity:['member:fixture']},()=>engine.readChatCensusRows(['default'],['chat','dm'],['dm'],true)).then(rows=>({rows,error:null}),error=>({rows:null,error}));
 expect(result.error).toBeNull();
 const rows=result.rows!;
 expect(rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}))).toEqual([{source:'default',pages:2,channels:2}]);
 return rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}));
});

for(const visibility of ['world',undefined])for(const owner of [false,true])parityTest(`chat census excludes owner-only origins visibility=${visibility} owner=${owner}`,{methods:['readChatCensusRows']},async(engine,backend)=>{
 await createSource(engine,backend,'vault',{owner_only:true});
 await engine.putPage('chats/private',{type:'chat',title:'Private',compiled_truth:'body',frontmatter:{channel:'ch1',...(visibility?{visibility}:{})}},{sourceId:'vault'});
 const read=()=>engine.readChatCensusRows(['vault'],['chat'],[],true);
 const rows=owner?await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},read):await read();
 expect(rows).toEqual([]);
 return rows;
});
