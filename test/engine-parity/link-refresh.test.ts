/** Each served writer must refresh state; unexpected Rust refusals are failures. */
import { expect } from 'bun:test';
import type { Page } from '../../src/core/types.ts';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { readLinkRelationshipEvidence, writeLinkRelationshipState } from '../../src/core/engine-sql/link-temporal.ts';
import { buildRelationshipStateWrite, type RelationshipEvidence } from '../../src/core/link-relationships.ts';
const { parityTest } = parityArms(testBackends());
async function fixture(engine: BrainEngine, backend: string) {
  const pages: Page[] = [];
  for (const slug of ['notes/one','notes/two','notes/three']) pages.push(await engine.putPage(slug,{type:'note',title:slug,compiled_truth:'body',timeline:''}));
  const key = {from_page_id:pages[0]!.id,to_page_id:pages[1]!.id,link_type:'advises'};
  const native = backend === 'rust' ? (await (engine as unknown as RustEngine).storeFor('addLink')).brain : null;
  const read = async (keys = [key]): Promise<RelationshipEvidence> => native ? native.readLinkRelationshipEvidence({keys,originPolicy:{honorAliases:true,entityPrivacy:true,ownerOnly:'fn'}}) : readLinkRelationshipEvidence(engine,keys);
  const write = async (rows: ReturnType<typeof buildRelationshipStateWrite>) => native ? native.writeLinkRelationshipState(rows) : writeLinkRelationshipState(engine,rows);
  const seed = async () => {
    await engine.addLink('notes/one','notes/two','','advises','markdown');
    const evidence = await read();
    await write(buildRelationshipStateWrite([key], evidence));
    expect((await read()).existing.length).toBe(2);
  };
  const snapshots = await Promise.all(pages.map(p => engine.readPageSnapshot(p.slug,{sourceId:'default'})));
  const item = (i: number, j: number, link_type: string): {origin:{slug:string;sourceId:string;expectedRevision:string;sourceIncarnation:string};links:LinkBatchInput[]} => ({origin:{slug:pages[i]!.slug,sourceId:'default',expectedRevision:snapshots[i]!.revision,sourceIncarnation:snapshots[i]!.sourceIncarnation},links:[{from_slug:pages[i]!.slug,to_slug:pages[j]!.slug,link_type,link_source:'markdown'}]});
  return {key,read,seed,item,native,pages};
}
parityTest('refresh: addLink', {methods:['addLink']}, async (engine, backend) => {
  try {
    const f=await fixture(engine,backend);
    await engine.addLink('notes/one','notes/two','','advises');
    const rows=(await f.read()).existing;
    expect(rows.map((r:any)=>r.scope).sort()).toEqual(['all','world']);
    const expected=buildRelationshipStateWrite([f.key],await f.read());
    expect(rows.map((r:any)=>r.evidence_hash)).toEqual(expected.upserts.map(r=>r.evidence_hash));
    return rows.map((r:any)=>({scope:r.scope})).sort((a:any,b:any)=>a.scope.localeCompare(b.scope));
  } catch(e) { throw new Error(`addLink refresh assertion failed: ${String(e)}`); }
});
parityTest('refresh: addLinksBatch', {methods:['addLinksBatch']}, async (engine, backend) => {
  try {
    const f=await fixture(engine,backend);
    await engine.addLinksBatch([{from_slug:'notes/one',to_slug:'notes/two',link_type:'advises'},{from_slug:'notes/one',to_slug:'notes/two',link_type:'founded'}]);
    const evidence=await f.read([f.key,{...f.key,link_type:'founded'}]);
    expect(evidence.existing.length).toBe(4);
    const expected=buildRelationshipStateWrite([f.key,{...f.key,link_type:'founded'}],evidence);
    for(const row of evidence.existing) expect(row.evidence_hash).toBe(expected.upserts.find(r=>r.link_type===row.link_type && r.scope===row.scope)!.evidence_hash);
    return evidence.existing.map((r:any)=>({type:r.link_type,scope:r.scope})).sort((a:any,b:any)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  } catch(e) { throw new Error(`addLinksBatch refresh assertion failed: ${String(e)}`); }
});
parityTest('refresh: removeLink', {methods:['removeLink']}, async (engine, backend) => {
  try { const f=await fixture(engine,backend); await f.seed(); await engine.removeLink('notes/one','notes/two'); expect((await f.read()).existing).toEqual([]); return []; }
  catch(e) { throw new Error(`removeLink refresh assertion failed: ${String(e)}`); }
});
parityTest('refresh: replaceDerivedLinks', {methods:['replaceDerivedLinks']}, async (engine, backend) => {
  try { const f=await fixture(engine,backend); await f.seed(); const item=f.item(0,1,'founded'); await engine.replaceDerivedLinks(item.origin,item.links); expect((await f.read()).existing).toEqual([]); expect((await f.read([{...f.key,link_type:'founded'}])).existing.length).toBe(2); return {checked:true}; }
  catch(e) { throw new Error(`replaceDerivedLinks refresh assertion failed: ${String(e)}`); }
});
parityTest('refresh: replaceDerivedLinksBatch', {methods:['replaceDerivedLinksBatch']}, async (engine, backend) => {
  try { const f=await fixture(engine,backend); await f.seed(); const before=await f.read();
    const bad=f.item(1,0,'advises'); bad.origin.expectedRevision='00000000-0000-4000-8000-000000000000';
    await expect(engine.replaceDerivedLinksBatch([f.item(0,1,'founded'),bad])).rejects.toBeDefined();
    expect(await f.read()).toEqual(before);
    await engine.replaceDerivedLinksBatch([f.item(0,1,'founded'),f.item(1,0,'advises')]); expect((await f.read()).existing).toEqual([]); expect((await f.read([{...f.key,link_type:'founded'},{...f.key,from_page_id:f.key.to_page_id,to_page_id:f.key.from_page_id}])).existing.length).toBe(4); return {checked:true}; }
  catch(e) { throw new Error(`replaceDerivedLinksBatch refresh assertion failed: ${String(e)}`); }
});
parityTest('refresh: removeLinksByPagesAndSource', {methods:['removeLinksByPagesAndSource']}, async (engine, backend) => {
  try { const f=await fixture(engine,backend); await f.seed(); await engine.removeLinksByPagesAndSource([{slug:'notes/one',source_id:'default'}],{linkSource:'markdown'}); expect((await f.read()).existing).toEqual([]); return []; }
  catch(e) { throw new Error(`removeLinksByPagesAndSource refresh assertion failed: ${String(e)}`); }
});

async function mixedCasePast(engine:BrainEngine,backend:string,batch:boolean) {
  try {
    const f=await fixture(engine,backend);await f.seed();
    await engine.addLink('notes/one','notes/two',undefined,'advises','frontmatter','notes/three');
    if(backend==='rust') await f.native!.applyLinkTemporalRows({pageId:f.pages[2]!.id,sourceId:'default',tenseRows:[{from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'frontmatter',from_source_id:'default',to_source_id:'default',tense:'past'}],transitions:[],explicitTargets:[],producers:[],linkTypes:['advises']});
    else await engine.executeRaw("UPDATE links SET assertion_tense='past' WHERE from_page_id=$1 AND to_page_id=$2 AND link_source='frontmatter'",[f.key.from_page_id,f.key.to_page_id]);
    const item=f.item(0,1,'advises');// SQL requires exact snapshot keys; compare Rust normalization with canonical SQL input.
    item.origin.slug=backend==='rust'?'Notes/One':'notes/one';item.links=[];
    if(batch) await engine.replaceDerivedLinksBatch([{...item,opts:{includeFrontmatter:false}}]);
    else await engine.replaceDerivedLinks(item.origin,[],{includeFrontmatter:false});
    const rows=(await f.read()).existing;
    expect(rows).toHaveLength(2);
    for(const row of rows) expect(row.retired_at).not.toBeNull();
    const remaining=(await f.read()).assertions;expect(remaining).toHaveLength(1);expect(remaining[0]!.tense).toBe('past');
    return rows.map(row=>({scope:row.scope,retired:row.retired_at!==null})).sort((a,b)=>a.scope.localeCompare(b.scope));
  }catch(e){throw new Error(`mixed-case refresh assertion failed: ${String(e)}`);}
}
parityTest('refresh: mixed-case single empty replacement retains only past evidence',{methods:['replaceDerivedLinks']},(engine,backend)=>mixedCasePast(engine,backend,false));
parityTest('refresh: mixed-case batch empty replacement retains only past evidence',{methods:['replaceDerivedLinksBatch']},(engine,backend)=>mixedCasePast(engine,backend,true));

parityTest('refresh: scoped removal retains typed keep pairs, other producers and sources',{methods:['removeLinksByPagesAndSource']},async(engine,backend)=>{
  const f=await fixture(engine,backend);
  await createSource(engine,backend,'refresh-alt');
  const alternate:Page[]=[];
  for(const slug of ['notes/one','notes/two']) alternate.push(await engine.putPage(slug,{type:'note',title:slug,compiled_truth:'body'},{sourceId:'refresh-alt'}));
  await engine.addLinksBatch([
    {from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'markdown'},
    {from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'frontmatter',origin_slug:'notes/three'},
    {from_slug:'notes/one',to_slug:'notes/three',link_type:'works_at',link_source:'markdown',link_kind:'typed_ner'},
    {from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'markdown',from_source_id:'refresh-alt',to_source_id:'refresh-alt'},
  ]);
  const kept={...f.key,to_page_id:f.pages[2]!.id,link_type:'works_at'};
  const alt={...f.key,from_page_id:alternate[0]!.id,to_page_id:alternate[1]!.id};
  const stable=await f.read([kept,alt]);
  expect(await engine.removeLinksByPagesAndSource([{slug:'notes/one',source_id:'default'}],{linkSource:'markdown',keepTypedNerPairs:[{from_slug:'notes/one',to_slug:'notes/three',from_source_id:'default',to_source_id:'default'}]})).toBe(1);
  const remaining=await f.read();expect(remaining.assertions).toHaveLength(1);expect(remaining.existing).toHaveLength(2);
  expect(await f.read([kept,alt])).toEqual(stable);
  return {retained:remaining.existing.map(r=>r.scope).sort(),keep:stable.existing.length};
});

parityTest('refresh: derived batch remove and recreate matches ordered history',{methods:['replaceDerivedLinksBatch']},async(engine,backend)=>{
  const f=await fixture(engine,backend);await f.seed();
  const remove=f.item(0,1,'advises');remove.links=[];
  const recreate=f.item(1,0,'advises');
  recreate.links=[{from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'frontmatter',from_source_id:'default',to_source_id:'default'}];
  await engine.replaceDerivedLinksBatch([remove,recreate]);
  const rows=(await f.read()).existing;expect(rows).toHaveLength(2);
  for(const row of rows) expect(new Date(String(row.recorded_at)).getUTCFullYear()).toBeGreaterThan(2020);
  return rows.map(row=>({scope:row.scope,reset:new Date(String(row.recorded_at)).getUTCFullYear()>2020})).sort((a,b)=>a.scope.localeCompare(b.scope));
});

parityTest('refresh: duplicate batch does not rebuild untouched state',{methods:['addLinksBatch']},async(engine,backend)=>{
 const f=await fixture(engine,backend);await f.seed();const evidence=await f.read();const state=buildRelationshipStateWrite([f.key],evidence);for(const row of state.upserts)row.evidence_hash='seed';
 if(f.native)await f.native.writeLinkRelationshipState(state);else await writeLinkRelationshipState(engine,state);
 const before=await f.read();expect(await engine.addLinksBatch([{from_slug:'notes/one',to_slug:'notes/two',link_type:'advises',link_source:'markdown'}])).toBe(0);
 expect(await f.read()).toEqual(before);return {unchanged:true};
});
parityTest('refresh: derived origin clears orphan state and rebuilds transition-only state',{methods:['replaceDerivedLinks']},async(engine,backend)=>{
 const f=await fixture(engine,backend);await f.seed();await engine.removeLink('notes/one','notes/two');
 const orphan={...f.key,link_type:'works_at'};const transition={...f.key,from_page_id:f.pages[2]!.id};
 const evidence:RelationshipEvidence={assertions:[{...orphan,source_id:'default',tense:'present',created_at:'2020-01-01T00:00:00.000Z',origin_id:f.key.from_page_id,origin_public:true}],transitions:[],existing:[]};
 const state=buildRelationshipStateWrite([orphan],evidence);
 if(f.native){await f.native.writeLinkRelationshipState(state);await f.native.applyLinkTemporalRows({pageId:f.key.from_page_id,sourceId:'default',tenseRows:[],transitions:[{from_slug:'notes/three',to_slug:'notes/two',link_type:'advises',kind:'start',occurred_on:'2020-01-01',date_precision:'day',producer:'manual',line_hash:'transition-fixture'}],explicitTargets:[],producers:[],linkTypes:['advises']});}
 else {await writeLinkRelationshipState(engine,state);await engine.executeRaw("INSERT INTO link_transitions (source_id,from_page_id,to_page_id,link_type,kind,occurred_on,date_precision,producer,origin_page_id,line_hash) VALUES ('default',$1,$2,'advises','start','2020-01-01','day','manual',$3,'transition-fixture')",[transition.from_page_id,transition.to_page_id,f.key.from_page_id]);}
 const item=f.item(0,1,'advises');await engine.replaceDerivedLinks(item.origin,[]);
 expect((await f.read([orphan])).existing).toHaveLength(0);
 const rows=(await f.read([transition])).existing;expect(rows).toHaveLength(2);
 return rows.map(row=>({scope:row.scope})).sort((a,b)=>a.scope.localeCompare(b.scope));
});
