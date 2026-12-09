/** Contract: chat census groups selected live source/type rows and counts direct messages separately. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const hide of [false,true])parityTest(`chat census counts selected channels with privacy filter ${hide}`,{methods:['readChatCensusRows']},async engine=>{
 for(const [slug,type,channel] of [['chats/a','chat','general'],['chats/b','chat','general'],['chats/c','dm','general'],['notes/a','note','other']])await engine.putPage(slug!,{type:type!,title:'Fixture',compiled_truth:'body',frontmatter:{channel}});
 const rows=await engine.readChatCensusRows(['default'],['chat','dm'],['dm'],hide);for(const row of rows){expect(typeof row.chat_pages).toBe('number');expect(typeof row.channels).toBe('number');}expect(rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}))).toEqual([{source:'default',pages:3,channels:2}]);expect(await engine.readChatCensusRows(['missing'],['chat'],[],hide)).toEqual([]);return rows.map(r=>({source:r.source_id,pages:Number(r.chat_pages),channels:Number(r.channels)}));
});
