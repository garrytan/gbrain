import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
const base='/var/tmp/c1/051';
const repo=process.argv[2]??`${base}/overlay`, label=process.argv[3]??'overlay';
if (!repo.startsWith('/var/tmp/c1/051/') && repo !== '/code/c1-053-stacktop-probe') throw new Error('unexpected repo');
const addon='/code/c1-stacktop-probe/rust/target/addon/gbrain_engine.linux-x64-glibc.node';
const { Client }=await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`);
const { StdioClientTransport }=await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`);
for(const kind of ['rust','pglite']) {
 const home=`${base}/${label}-${kind}-home`;mkdirSync(home,{recursive:true});
 const env={PATH:process.env.PATH??'',HOME:home,TMPDIR:'/var/tmp',TZ:'UTC',GBRAIN_HOME:'',GBRAIN_RUST_ENGINE_ADDON:addon,GBRAIN_SELF_UPGRADE_MODE:'off',GBRAIN_SKIP_STARTUP_HOOKS:'1',GBRAIN_SWEEP:'0',GBRAIN_SURFACE:'full',GBRAIN_INIT_SKIP_EMBED_CHECK:'1',GBRAIN_NO_ONBOARD_NUDGE:'1',GBRAIN_NO_SNAPSHOT:'1',DO_NOT_TRACK:'1'};
 const proc=Bun.spawn(['bun','--no-env-file','run','src/cli.ts','init',`--${kind}`,...(kind==='pglite'?['--db-only']:[]),'--no-embedding','--non-interactive','--json'],{cwd:repo,env,stdout:'pipe',stderr:'pipe'});
 const [stdout,stderr,rc]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
 writeFileSync(`${base}/${label}-${kind}-init.json`,JSON.stringify({rc,stdout,stderr},null,2));
 if(rc) throw new Error(`${label} ${kind} init failed rc ${rc}`);
 const cfg=JSON.parse(readFileSync(`${home}/.gbrain/config.json`,'utf8'));
 if(!cfg.database_path.startsWith(home)) throw new Error('database escaped home');
 const trace=`${base}/${label}-${kind}-trace.jsonl`;writeFileSync(trace,'');
 const transport=new StdioClientTransport({command:'bun',args:['--no-env-file','--preload',`${base}/preload.ts`,'src/cli.ts','serve'],cwd:repo,env:{...env,C1_PROBE_REPO:repo,C1_PROBE_ENGINE:kind,C1_PROBE_TRACE:trace},stderr:'pipe'});
 const chunks:string[]=[];transport.stderr?.on('data',x=>chunks.push(Buffer.from(x).toString()));
 const client=new Client({name:'051-cache-trace',version:'1'},{capabilities:{}});
 const rows:any[]=[];
 try{
  await client.connect(transport);
  const listed=await client.listTools();
  for(const [name,args] of [['search',{query:'rivers sea',limit:5}],['query',{query:'where do rivers meet the sea',limit:5}],['search',{query:'rivers sea',limit:5,match:'keyword'}],['cache_stats',{}]] as const){
   if(!listed.tools.find(x=>x.name===name)){rows.push({name,args,not_advertised:true});continue;}
   try{rows.push({name,args,response:await client.callTool({name,arguments:args},undefined,{timeout:30000})});}
   catch(e:any){rows.push({name,args,error:{name:e.name,message:e.message}});}
  }
 }finally{await client.close();await transport.close();writeFileSync(`${base}/${label}-${kind}-mcp.json`,JSON.stringify({transport:'actual SDK stdio',repo,kind,home,rows,stderr:chunks.join('')},null,2));}
 console.log(JSON.stringify({label,kind,rows:rows.map(x=>({name:x.name,match:x.args.match,isError:x.response?.isError,error:x.error,text:x.response?.content?.[0]?.text?.slice(0,1000)}))}));
}
