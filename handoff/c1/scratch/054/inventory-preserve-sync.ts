import { appendFileSync } from 'node:fs';
const root='/code/garrytan/gbrain';
const {loadConfig,toEngineConfig}=await import(root+'/src/core/config.ts');
const {createEngine}=await import(root+'/src/core/engine-factory.ts');
const {DOCTOR_CHECK_REGISTRY}=await import(root+'/src/commands/doctor/registry.ts');
const {createProgress}=await import(root+'/src/core/progress.ts');
const {resolveSkillsDir}=await import(root+'/src/commands/check-resolvable.ts');
const ec=toEngineConfig(loadConfig()!);const engine=await createEngine(ec);await engine.connect(ec);
let current='';const calls:any[]=[];
const proxy=new Proxy(engine,{get(target,key){const value=Reflect.get(target,key);if(typeof value!=='function')return value;return(...args:any[])=>{const capture=(e:any)=>{if(e.code==='engine_capability_missing'||e.code==='engine_kind_unsupported'){const row={entry:current,member:String(key),sql:String(key).startsWith('executeRaw')?args[0]:undefined,code:e.code,reason:e.reason,message:e.message,stack:e.stack};calls.push(row);appendFileSync(process.argv[2]+'.refusals.jsonl',JSON.stringify(row)+'\n');}throw e;};try{const result=value.apply(target,args);return result&&typeof result.then==='function'?result.catch(capture):result;}catch(e){return capture(e);}};}});
try{
for(const entry of DOCTOR_CHECK_REGISTRY){current=entry.name;const start=Date.now(),before=calls.length;
const detected=resolveSkillsDir({});
const ctx:any={engine:proxy,args:['--json'],jsonOutput:true,fastMode:false,doFix:false,dryRun:false,scope:'all',progress:createProgress({mode:'quiet'}),skillsDirResolution:detected,skillsDir:detected.dir,autoFixReport:null,schemaVersion:0,connectionFailed:false,tier:'standard',priority:'all'};
let result:any,error:any;try{result=await entry.run(ctx);}catch(e:any){error={code:e.code,reason:e.reason,message:e.message,stack:e.stack};}
appendFileSync(process.argv[2]+'.entries.jsonl',JSON.stringify({name:entry.name,tier:entry.tier??'standard',elapsed:Date.now()-start,refusals:calls.length-before,checks:typeof result==='symbol'?'STOP':result,error})+'\n');
}
}finally{await engine.disconnect();}
