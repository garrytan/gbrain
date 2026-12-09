/** Each served writer must refresh state; unexpected Rust refusals are failures. */
import { expect } from 'bun:test';
import type { Page } from '../../src/core/types.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { readLinkRelationshipEvidence, writeLinkRelationshipState } from '../../src/core/engine-sql/link-temporal.ts';
import { buildRelationshipStateWrite } from '../../src/core/link-relationships.ts';
const { parityTest } = parityArms(testBackends());
async function fixture(engine: BrainEngine, backend: string) {
  const pages: Page[] = [];
  for (const slug of ['notes/one','notes/two','notes/three']) pages.push(await engine.putPage(slug,{type:'note',title:slug,compiled_truth:'body',timeline:''}));
  const key = {from_page_id:pages[0]!.id,to_page_id:pages[1]!.id,link_type:'advises'};
  const native = backend === 'rust' ? (await (engine as unknown as RustEngine).storeFor('addLink')).brain : null;
  const read = async (keys = [key]) => native ? native.readLinkRelationshipEvidence({keys,originPolicy:{honorAliases:true,entityPrivacy:true,ownerOnly:'fn'}}) : readLinkRelationshipEvidence(engine,keys);
  const write = async (rows: ReturnType<typeof buildRelationshipStateWrite>) => native ? native.writeLinkRelationshipState(rows) : writeLinkRelationshipState(engine,rows);
  const seed = async () => {
    await engine.addLink('notes/one','notes/two','','advises','markdown');
    const evidence = await read();
    await write(buildRelationshipStateWrite([key], evidence));
    expect((await read()).existing.length).toBe(2);
  };
  const snapshots = await Promise.all(pages.map(p => engine.readPageSnapshot(p.slug,{sourceId:'default'})));
  const item = (i: number, j: number, link_type: string) => ({origin:{slug:pages[i]!.slug,sourceId:'default',expectedRevision:snapshots[i]!.revision,sourceIncarnation:snapshots[i]!.sourceIncarnation},links:[{from_slug:pages[i]!.slug,to_slug:pages[j]!.slug,link_type,link_source:'markdown'}]});
  return {key,read,seed,item};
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
