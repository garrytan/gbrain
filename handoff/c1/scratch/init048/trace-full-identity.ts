const root = process.argv[2]!;
const { loadConfig, toEngineConfig } = await import(`${root}/src/core/config.ts`);
const { createEngine } = await import(`${root}/src/core/engine-factory.ts`);
const { runSharedSkillsMigration } = await import(`${root}/src/core/shared-skills/migration.ts`);
const config = loadConfig()!;
const ec = toEngineConfig(config);
const engine = await createEngine(ec);
await engine.connect(ec);
const proxy = new Proxy(engine, { get(target, key) {
 const value = Reflect.get(target, key);
 if (key === 'executeRaw') return async (...args: unknown[]) => {
   console.error('RAW_CALL', JSON.stringify(args[0]), new Error().stack);
   if (args[0] === 'SELECT id,incarnation,local_path FROM sources WHERE NOT archived ORDER BY id') return Promise.all((await target.listAllSources()).map(async ({id}: any)=>({id,...await target.readSourceState(id)})));
   return value.apply(target,args);
 };
 return typeof value === 'function' ? value.bind(target) : value;
}});
try { console.log(JSON.stringify(await runSharedSkillsMigration({engine:proxy,config,sourceId:'default',remote:false,dryRun:false,logger:console}))); }
catch(e:any) {console.log(JSON.stringify({name:e.name,message:e.message,code:e.code,reason:e.reason,detail:e.detail,stack:e.stack},null,2));}
finally { await engine.disconnect(); }
