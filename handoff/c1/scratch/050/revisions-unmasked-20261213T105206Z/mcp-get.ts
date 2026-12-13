import {writeFileSync} from 'node:fs';
const [repo,home,out]=process.argv.slice(2);
const {Client}=await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`);
const {StdioClientTransport}=await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`);
const fields=['knowledge_revision','text_projection_revision','revision'];
const cleanEnv={PATH:process.env.PATH??'',HOME:home,TMPDIR:'/var/tmp',TZ:'UTC',GBRAIN_HOME:'',GBRAIN_RUST_ENGINE_ADDON:process.env.GBRAIN_RUST_ENGINE_ADDON!,GBRAIN_SELF_UPGRADE_MODE:'off',GBRAIN_SKIP_STARTUP_HOOKS:'1',GBRAIN_SWEEP:'0',GBRAIN_SURFACE:'full',OPENAI_API_KEY:'archival-placeholder',OPENAI_BASE_URL:process.env.OPENAI_BASE_URL!,C1_EMBED_DIMS:'1536',GBRAIN_INIT_SKIP_EMBED_CHECK:'1',GBRAIN_NO_ONBOARD_NUDGE:'1'};
const transport=new StdioClientTransport({command:'bun',args:['--no-env-file','run',`${repo}/src/cli.ts`,'serve'],cwd:repo,env:cleanEnv,stderr:'pipe'});
let stderr=''; transport.stderr?.on('data',c=>stderr+=String(c));
const client=new Client({name:'c1-050-unmasked-revisions',version:'1.0.0'},{capabilities:{}});
const rows:any[]=[]; let error:any=null;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
try {
 await client.connect(transport,{timeout:60000});
 const listed=await client.listTools(undefined,{timeout:60000});
 if(!listed.tools.some(t=>t.name==='get_page')) throw Error('get_page absent');
 for(let i=0;i<2;i++) {
   const response=await client.callTool({name:'get_page',arguments:{slug:'notes/rivers'}},undefined,{timeout:60000});
   const texts=(response.content as any[]??[]).filter(c=>c.type==='text').map(c=>c.text);
   let page:any=null;
   for(const t of texts) {try {const j=JSON.parse(t);if(j&&fields.every(f=>f in j)) page=j;}catch{}}
   rows.push({attempt:i+1,tool:'get_page',arguments:{slug:'notes/rivers'},response,page_fields:page?Object.fromEntries(fields.map(f=>[f,{value:page[f],js_type:typeof page[f],json_type:page[f]===null?'null':typeof page[f],uuid_v4:typeof page[f]==='string'&&uuid.test(page[f])}])):null,relationships:page?{knowledge_equals_projection:page.knowledge_revision===page.text_projection_revision,revision_equals_knowledge:page.revision===page.knowledge_revision}:null});
   if(response.isError || !page) throw Error('get_page error or missing unmasked fields');
 }
} catch(e) {error={name:(e as Error).name,message:(e as Error).message};}
finally {await client.close().catch(()=>{});await transport.close().catch(()=>{});writeFileSync(out,JSON.stringify({transport:'actual-mcp-stdio',repo,home,rows,error,stderr},null,2)+'\n');}
if(error) process.exitCode=1;
