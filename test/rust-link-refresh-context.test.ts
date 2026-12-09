/** Pack selection belongs to each brain; write-side world policy never inherits owner access. */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { relationshipRefreshContext } from '../src/core/rust-engine/relationship-refresh.ts';
import { sweepStaleRelationships } from '../src/core/link-relationships.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests } from '../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import type { BrainEngine } from '../src/core/engine.ts';
const root = mkdtempSync('/var/tmp/link-refresh-packs-');
const base = { api_version:'gbrain-schema-pack-v1',version:'1.0.0',extends:null,page_types:[],frontmatter_links:[] };
for (const [name, temporal] of [['refresh-state','state'],['refresh-event','event']] as const) {
  writeFileSync(join(root,`${name}.json`),JSON.stringify({...base,name,link_types:[{name:'reports_to',temporal},{name:'works_at',temporal}]}));
}
__setPackLocatorForTests(name => name.startsWith('refresh-') ? join(root,`${name}.json`) : bundledPackPath(name));
_resetPackCacheForTests();
afterAll(() => { _resetPackLocatorForTests(); _resetPackCacheForTests(); rmSync(root,{recursive:true,force:true}); });
function brain(pack:string, sourcePack?:string) {
  return {getConfig:async (key:string) => key === 'schema_pack' ? pack : key === 'schema_pack.source.other' ? sourcePack : null,
    listConfigKeys:async () => sourcePack ? ['schema_pack.source.other'] : []} as unknown as StoreBrain;
}
test('per-brain pack isolation, built-in overrides and state-wins source merging',async () => {
  const a=brain('refresh-state'),b=brain('refresh-event'),c=brain('refresh-event','refresh-state');
  expect((await relationshipRefreshContext(a)).semantics).toEqual({reports_to:'state',works_at:'state'});
  expect((await relationshipRefreshContext(b)).semantics).toEqual({reports_to:'event',works_at:'event'});
  expect((await relationshipRefreshContext(a)).semantics.reports_to).toBe('state');
  expect((await relationshipRefreshContext(c)).semantics).toEqual({reports_to:'state',works_at:'state'});
});
test('owner privileges cannot enter world policy',async () => {
  const b=brain('refresh-event');
  const plain=await relationshipRefreshContext(b);
  const owner=await withCallerAccess({owner:true,hidePrivate:false,identity:['member:owner-example'],privateReadableSources:['private-source']},()=>relationshipRefreshContext(b));
  expect(owner.originPolicy).toEqual(plain.originPolicy);
  expect(owner.originPolicy.entityPrivacy).toBe(true);
  expect(owner.originPolicy.ownerOnly).not.toBe('off');
  expect(Object.keys(owner.originPolicy).sort()).toEqual(['entityPrivacy','honorAliases','ownerOnly']);
});
test('stale sweep retains typed refusal before config and raw SQL through the real entry point',async () => {
  let raw=0, config=0;
  const e={kind:'rust',executeRaw:async ()=>{raw++;throw new Error('must not run');},getConfig:async ()=>{config++;return null;}} as unknown as BrainEngine;
  await expect(sweepStaleRelationships(e)).rejects.toMatchObject({code:'engine_capability_missing'});
  expect(raw).toBe(0); expect(config).toBe(0);
});
