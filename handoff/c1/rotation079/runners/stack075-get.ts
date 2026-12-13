import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeFileSync } from 'node:fs';
const root='/var/tmp/c1r3/stack075';
const home='/var/tmp/c1r3/stack075-homes/rust-mcp';
const env={HOME:home,GBRAIN_HOME:'',TMPDIR:`${home}/tmp`,PATH:process.env.PATH??'',LANG:'C.UTF-8',TZ:'UTC',GBRAIN_RUST_ENGINE_ADDON:'/code/wt/c1-matrix067-probe/rust/target/addon/gbrain_engine.linux-x64-glibc.node',GBRAIN_DIAG_EXECUTE_RAW_STACK:'1',GBRAIN_NO_ONBOARD_NUDGE:'1'};
const t=new StdioClientTransport({command:process.execPath,args:['--no-env-file',`${root}/src/cli.ts`,'serve'],cwd:home,env,stderr:'pipe'});
let err='';t.stderr?.on('data',(b:Buffer)=>err+=b.toString());
const c=new Client({name:'c1-stack075-get',version:'1.0.0'},{capabilities:{}});
try { await c.connect(t,{timeout:120000}); const r=await c.callTool({name:'get_page',arguments:{slug:'notes/bicycle'}},undefined,{timeout:120000}); writeFileSync('/var/tmp/c1r3/stack075-get.stdout',JSON.stringify(r,null,1)); }
finally { await c.close().catch(()=>{}); writeFileSync('/var/tmp/c1r3/stack075-get.stderr',err); }
