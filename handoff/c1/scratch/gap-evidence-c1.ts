#!/usr/bin/env bun
/** Existing-isolated-brain C1 gap evidence: a distinct real MCP remember, direct
 * Rust drain before observation, typed effect receipt reads, and typed vectors. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
const [repoArg, homeArg, engineKind, outArg] = process.argv.slice(2);
if (!repoArg || !homeArg || !engineKind || !outArg) throw new Error('usage: gap-evidence-c1.ts <repo> <home> <engine> <out>');
const repo=resolve(repoArg), home=resolve(homeArg), out=resolve(outArg), addon=process.env.GBRAIN_RUST_ENGINE_ADDON!;
const { Client } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`) as any;
const { StdioClientTransport } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`) as any;
const { createEngine } = await import(`${repo}/src/core/engine-factory.ts`);
const { runPersistenceEffects } = await import(`${repo}/src/core/persistence/effects.ts`);
const env={PATH:process.env.PATH??'',HOME:home,TMPDIR:'/var/tmp',TZ:'UTC',GBRAIN_HOME:'',GBRAIN_RUST_ENGINE_ADDON:addon,GBRAIN_SELF_UPGRADE_MODE:'off',GBRAIN_SKIP_STARTUP_HOOKS:'1',GBRAIN_SWEEP:'0',GBRAIN_SURFACE:'full',GBRAIN_INIT_SKIP_EMBED_CHECK:'1',GBRAIN_NO_ONBOARD_NUDGE:'1',OPENAI_API_KEY:'archival-placeholder',OPENAI_BASE_URL:'http://127.0.0.1:1/v1',C1_EMBED_DIMS:'1536'};
const stderr:string[]=[]; const terr:string[]=[];
const tr=new StdioClientTransport({command:'bun',args:['--no-env-file','run','src/cli.ts','serve'],cwd:repo,env,stderr:'pipe'});
tr.stderr?.on('data',(c:Uint8Array)=>stderr.push(Buffer.from(c).toString('utf8'))); tr.onerror=(e:Error)=>terr.push(`${e.name}: ${e.message}`);
const client=new Client({name:'c1-gap-evidence',version:'1.0.0'},{capabilities:{}});
const timeout=<T>(p:Promise<T>)=>Promise.race([p,new Promise<T>((_,r)=>setTimeout(()=>r(new Error('timeout 30000ms')),30000))]);
const capture=async(name:string, f:()=>Promise<any>)=>{try{return {name,outcome:'ok',response:await timeout(f())}}catch(e){const x=e instanceof Error?e:new Error(String(e));return{name,outcome:'error',error:{name:x.name,message:x.message}}}};
const unique=`C1 MCP distinct ${engineKind} ${randomUUID()}`;
const config=JSON.parse(readFileSync(join(home,'.gbrain','config.json'),'utf8')); let direct:any={};
try {
 await client.connect(tr); const listed=await client.listTools(); const rem=listed.tools.find((x:any)=>x.name==='remember'); const props=rem?.inputSchema?.properties??{};
 const args:any={}; if('claim'in props)args.claim=unique; else args.fact=unique; if('entity'in props)args.entity='notes/rivers'; if('provenance'in props)args.provenance='C1 real stdio distinct admission'; if('content_origin'in props)args.content_origin='inferred';
 const remember=await capture('mcp_remember_distinct',()=>client.callTool({name:'remember',arguments:args}));
 const text=remember.response?.content?.[0]?.text; let body:any;try{body=JSON.parse(text)}catch{}
 const requestId=body?.request_id??body?.write_request?.request_id??null;
 const polls:any[]=[];
 // Keep the real stdio server alive while asking its advertised receipt tool to
 // report the distinct request. This is an admission/commit probe, not a direct dispatch call.
 if (requestId) for (let i=0;i<8;i++) {
   await new Promise(resolve=>setTimeout(resolve,1000));
   const poll=await capture(`get_write_request_${i+1}`,()=>client.callTool({name:'get_write_request',arguments:{request_id:requestId,applied:true}}));
   polls.push(poll);
   const s=poll.response?.content?.[0]?.text??'';
   if (/\"state\"\s*:\s*\"(?:committed|failed|conflict|duplicate)\"/.test(s)) break;
 }
 // Client.close ends stdin; close the stdio transport before locally opening the
 // same isolated PGLite brain. The actual direct drain remains before observation.
 await client.close(); await tr.close();
 // Drain BEFORE opening a typed observer. Rust's direct stop must be seen first.
 const e:any=await createEngine(config); await e.connect(config);
 direct.drain=await capture('runPersistenceEffects_before_observe',()=>runPersistenceEffects(e,config,{hostId:randomUUID(),limit:20}));
 direct.request_id=requestId;
 direct.typed_effects=requestId?await capture('readRequestEffects_typed',()=>e.readRequestEffects(requestId)):null;
 direct.vectors=await capture('getChunks_includeEmbedding',async()=>{
   const chunks=await e.getChunks('notes/rivers',{sourceId:'default',includeEmbedding:true});
   return chunks.map((c:any)=>({chunk_id:c.id??c.chunk_id,chunk_index:c.chunk_index,embedding_is_array:Array.isArray(c.embedding),embedding_is_typed_array:ArrayBuffer.isView(c.embedding),embedding_length:(Array.isArray(c.embedding)||ArrayBuffer.isView(c.embedding))?c.embedding.length:null,embedding_null:c.embedding==null}));
 });
 direct.stale=await capture('countStaleChunks_typed',()=>e.countStaleChunks({sourceId:'default'}));
 await e.disconnect();
 writeFileSync(out,JSON.stringify({engine:engineKind,transport:'real-mcp-stdio',unique_fact:unique,remember,polls,server_stderr:stderr.join(''),transport_errors:terr,direct},null,2)+'\n');
} finally {await client.close().catch(()=>{});await tr.close().catch(()=>{});}
