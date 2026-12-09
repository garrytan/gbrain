import {getFtsLanguage} from '../../fts-language.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
export const wordLexemes:StoreMember<[words:string[]],Map<string,string[]>>=async(brain,words)=>{
 const config=getFtsLanguage();
 if(config!=='english') refuseMember('wordLexemes','a non-English FTS configuration');
 const rows:Array<{w:string;lexemes:string[]}>=await storeCall({member:'wordLexemes'},()=>brain.wordLexemes(words,config));
 return new Map(rows.map(r=>[r.w,r.lexemes]));
};
export const matchHeadStems:StoreMember<[heads:readonly string[],terms:readonly string[]],Array<{h:string;i:number[]}>>=async(brain,heads,terms)=>{
 const config=getFtsLanguage();
 if(config!=='english') refuseMember('matchHeadStems','a non-English FTS configuration');
 if(heads.length===0)return [];
 const rows:Array<{h:string;i:Array<number|string>}>=await storeCall({member:'matchHeadStems'},()=>brain.matchHeadStems([...heads],[...terms],config));
 return rows.map(row=>({h:row.h,i:row.i.map(Number)}));
};
