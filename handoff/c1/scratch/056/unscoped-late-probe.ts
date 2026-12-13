import type { DoctorContext } from '/code/c1-056-crashers/src/commands/doctor/context.ts';
import { unscopedMultiUserTokenEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/unscoped-multi-user-token.ts';
const refusal=Object.assign(new Error('not served'), {code:'engine_capability_missing'}); let i=0;
const e={capabilities:new Set(), getConfig:async(k:string)=>k==='access.serves'?'several':null,executeRaw:async(q:string)=> {console.log(++i,q.slice(0,90).replace(/\s+/g,' ')); if(i===1)return []; if(i===2)return [{id:'t',name:'t',scopes:'read'}]; if(i===3)throw refusal; return [{source_id:'default',chat_pages:2,channels:2}]}};
try{console.log(await unscopedMultiUserTokenEntry.run({engine:e,args:[],remote:true} as unknown as DoctorContext))}catch(e){console.log('THREW',e)}
