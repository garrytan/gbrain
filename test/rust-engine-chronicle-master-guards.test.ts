/** Populated master f792 guard preservation on actual engines; no accepted capability stop or empty-only proof. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectChronicle } from '../src/core/advisor/collect-chronicle.ts';
import { readHonorAliases, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { createSource, archiveSource, type ParityBackend } from './engine-parity/harness.ts';
import { loadRustArmAddon, openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';
import { testBackends } from './helpers/test-backends.ts';
const arms: ParityBackend[] = [...testBackends(), ...(rustArmRequested() ? ['rust' as const] : [])];
async function withArm(backend: ParityBackend, run: (engine: BrainEngine) => Promise<void>) {
  if (backend === 'rust') {
    await loadRustArmAddon(); const b = await openRustBrain();
    try { await run(b.engine); } finally { try { await b.engine.disconnect(); } finally { removeBrainDir(b.dir); } }
  } else if (backend === 'postgres') {
    const b = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
    try { await run(b.engine); } finally { await b.close(); }
  } else {
    const e = new PGLiteEngine(); try { await e.connect({engine:'pglite'}); await e.initSchema(); await run(e); } finally { await e.disconnect(); }
  }
}
const put = (e: BrainEngine, slug: string, sourceId='default', frontmatter: Record<string,unknown>={}) =>
  e.putPage(slug,{type:'meeting',title:slug,compiled_truth:'A substantive meeting discussion and next steps. '.repeat(5),timeline:'',frontmatter:{date:'2099-01-02',...frontmatter}},{sourceId});
const now = new Date('2099-01-05T00:00:00Z');
for(const backend of arms){
  for(const excludePrivate of [false,true]) {
    test(`advisor caller readers remain enforced with privacy ${excludePrivate ? 'hidden' : 'relaxed'} (${backend})`,()=>withArm(backend,async e=>{
      await put(e,'meetings/private','default',{start:'private',visibility:'private'});
      await put(e,'meetings/readers','default',{start:'readers',readable_by:['alice-example']});
      await readHonorAliases(e);
      const rows=await withCallerAccess({identity:[],hidePrivate:true},()=>e.listChronicleCoverageGapRows({remote:true,excludePrivate}));
      expect(rows.map(r=>r.fm_start)).toEqual(excludePrivate ? [] : ['private']);
    }),120000);
  }
  for(const guard of ['archive','rederive','quarantine','private','source'] as const) {
    test(`advisor individual ${guard} guard (${backend})`,()=>withArm(backend,async e=>{
      await createSource(e,backend,'hidden');
      await put(e,'meetings/allowed','default',{start:'allowed'});
      const hidden=await put(e,'meetings/hidden',guard==='archive'||guard==='source'?'hidden':'default',{
        start:'hidden',...(guard==='quarantine'?{quarantine:false}:{}),...(guard==='private'?{visibility:'private'}:{}),
      });
      if(guard==='archive') await archiveSource(e,backend,'hidden');
      if(guard==='rederive') await e.markNeedsRederive('pages',[String(hidden.id)],'default',null,'input_purged',[]);
      await readHonorAliases(e);
      const opts=guard==='source'?{sourceIds:['default']}:guard==='private'?{sourceIds:['default'],remote:true,excludePrivate:true}:{};
      expect((await e.listChronicleCoverageGapRows(opts)).map(r=>r.fm_start)).toEqual(['allowed']);
    }),120000);
  }
  for(const guard of ['archive','rederive','quarantine'] as const) {
    test(`backfill individual ${guard} guard (${backend})`,()=>withArm(backend,async e=>{
      await createSource(e,backend,'hidden');
      await put(e,'meetings/allowed');
      const hidden=await put(e,'meetings/hidden',guard==='archive'?'hidden':'default',guard==='quarantine'?{quarantine:null}:{});
      if(guard==='archive') await archiveSource(e,backend,'hidden');
      if(guard==='rederive') await e.markNeedsRederive('pages',[String(hidden.id)],'default',null,'input_purged',[]);
      expect((await e.readChronicleBackfillBatch({types:['meeting'],slugPatterns:[],extractorVersion:2,afterId:0})).map(r=>r.slug)).toEqual(['meetings/allowed']);
    }),120000);
  }
  test(`advisor guarded source/privacy rows (${backend})`,()=>withArm(backend,async e=>{
    await createSource(e,backend,'team'); await createSource(e,backend,'archived');
    await put(e,'meetings/default'); await put(e,'meetings/team','team');
    await put(e,'meetings/private','team',{visibility:'private'});
    await put(e,'meetings/quarantine','team',{quarantine:null});
    const marked=await put(e,'meetings/rederive','team');
    await e.markNeedsRederive('pages',[String(marked.id)],'team',null,'input_purged',[]);
    await put(e,'meetings/archived','archived'); await archiveSource(e,backend,'archived');
    const local=await e.listChronicleCoverageGapRows();
    expect(local.map(r=>[r.source_id,r.type])).toEqual([['default','meeting'],['team','meeting'],['team','meeting']]);
    await readHonorAliases(e);
    const remote=await e.listChronicleCoverageGapRows({sourceIds:['team'],remote:true,excludePrivate:true});
    expect(remote.map(r=>r.source_id)).toEqual(['team']);
    expect(await e.listChronicleCoverageGapRows({sourceIds:[],remote:true,excludePrivate:true})).toEqual([]);
  }),120000);
  test(`advisor explicit source hints and remote no-grant gate (${backend})`,()=>withArm(backend,async e=>{
    await createSource(e,backend,'team'); await put(e,'meetings/default'); await put(e,'meetings/team','team');
    const context={engine:e,config:{} as never,version:'test',workspace:null,skillsDir:null,now};
    const local=(await collectChronicle.collect({...context,remote:false})).filter(f=>f.id.startsWith('chronicle_coverage_gap'));
    expect(local.map(f=>f.id)).toEqual(['chronicle_coverage_gap','chronicle_coverage_gap:team']);
    for(const [i,source] of ['default','team'].entries()) expect(local[i]!.fix.command_argv).toEqual(['gbrain','chronicle-backfill','--source',source,'--since','2098-12-06','--limit','50','--dry-run']);
    const remote=(await collectChronicle.collect({...context,remote:true,allowedSources:['default']})).filter(f=>f.id.startsWith('chronicle_coverage_gap'));
    expect(remote).toHaveLength(1); expect(remote[0]!.fix.command_argv).toContain('default');
    for(const allowedSources of [undefined,[]]) expect((await collectChronicle.collect({...context,remote:true,allowedSources})).filter(f=>f.id.startsWith('chronicle_coverage_gap'))).toEqual([]);
  }),120000);
  test(`backfill six existing variants exclude archive/rederive/quarantine (${backend})`,()=>withArm(backend,async e=>{
    await createSource(e,backend,'team'); await createSource(e,backend,'archived');
    await put(e,'meetings/quarantine','team',{quarantine:false});
    const held=await put(e,'meetings/held','team'); await e.markNeedsRederive('pages',[String(held.id)],'team',null,'input_purged',[]);
    await put(e,'meetings/archived','archived'); await archiveSource(e,backend,'archived');
    await put(e,'meetings/allowed','team');
    const q={types:['meeting'],slugPatterns:[],extractorVersion:2,afterId:0};
    for(const scope of [{},{sourceId:'team'},{sourceIds:['team','archived']}]) for(const since of [undefined,'2000-01-01']) {
      const rows=await e.readChronicleBackfillBatch({...q,...scope,since});
      expect(rows.map(r=>r.slug)).toEqual(['meetings/allowed']); expect(rows[0]!.source_id).toBe('team');
    }
  }),120000);
  test(`backfill eligibility precedes existing 500-row LIMIT (${backend})`,()=>withArm(backend,async e=>{
    for(let i=0;i<501;i++) await put(e,`meetings/hidden-${i}`, 'default',{quarantine:null});
    await put(e,'meetings/after-hidden');
    const rows=await e.readChronicleBackfillBatch({types:['meeting'],slugPatterns:[],extractorVersion:2,afterId:0});
    expect(rows.map(r=>r.slug)).toEqual(['meetings/after-hidden']);
  }),120000);
}
