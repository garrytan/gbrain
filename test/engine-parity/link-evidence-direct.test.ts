/** Contract: relationship evidence uses exact edge keys and live endpoint pages. */
import {expect,test} from 'bun:test';
import {refreshRelationships} from '../../src/core/link-relationships.ts';
import {rustArmRequested} from './rust-arm.ts';
import {withCallerAccess} from '../../src/core/search/private-visibility.ts';
import {createSource,parityArms,resetArm} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const suite=parityArms(testBackends());
const {parityTest}=suite;
parityTest('relationship evidence reads the exact asserted edge and public origin',{methods:['readLinkRelationshipEvidence']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');const key={from_page_id:a.id,to_page_id:b.id,link_type:'related'};
 const rows=await withCallerAccess({identity:['member:fixture']},()=>engine.readLinkRelationshipEvidence([key]));expect(rows.assertions).toHaveLength(1);expect(rows.assertions[0]).toMatchObject({...key,origin_public:true,source_id:'default'});
 const missing=await engine.readLinkRelationshipEvidence([{...key,link_type:'other'}]);expect(missing.assertions).toEqual([]);
 return {assertions:rows.assertions.map(r=>({type:r.link_type,public:r.origin_public,tense:r.tense})),transitions:rows.transitions.length};
});
parityTest('relationship evidence excludes deleted endpoints and handles no keys',{methods:['readLinkRelationshipEvidence']},async engine=>{
 expect(await engine.readLinkRelationshipEvidence([])).toEqual({assertions:[],transitions:[],existing:[]});
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addLink('notes/a','notes/b','fixture','related');await engine.softDeletePage('notes/b');const rows=await engine.readLinkRelationshipEvidence([{from_page_id:a.id,to_page_id:b.id,link_type:'related'}]);expect(rows.assertions).toEqual([]);return {assertions:rows.assertions};
});
parityTest('relationship evidence renders an owner-only origin without the caller policy',{methods:['readLinkRelationshipEvidence']},async(engine,backend)=>{
 await createSource(engine,backend,'vault',{owner_only:true});
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'vault'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'vault'});
 await engine.addLink('notes/a','notes/b','fixture','related',undefined,undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});const key={from_page_id:a.id,to_page_id:b.id,link_type:'related'};
 // Fixture only: seed an origin-bearing transition through each engine's real storage path.
 if(backend==='rust'){
  const {brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readLinkRelationshipEvidence');
  await brain.applyLinkTemporalRows({pageId:a.id,sourceId:'vault',tenseRows:[],transitions:[{from_slug:'notes/a',to_slug:'notes/b',link_type:'related',kind:'start',occurred_on:'2026-01-01',date_precision:'day',producer:'timeline',line_hash:'owner-origin'}],explicitTargets:[],producers:['timeline'],linkTypes:['related']});
 }else{
  await engine.executeRaw("INSERT INTO link_transitions(source_id,from_page_id,to_page_id,link_type,kind,occurred_on,date_precision,producer,origin_page_id,line_hash) VALUES ('vault',$1,$2,'related','start','2026-01-01','day','timeline',$1,'owner-origin')",[a.id,b.id]);
 }
 const result=await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},()=>engine.readLinkRelationshipEvidence([key])).then(rows=>({rows,error:null}),error=>({rows:null,error}));
 expect(result.error).toBeNull();
 const rows=result.rows!;
 expect(rows.assertions).toMatchObject([{...key,origin_public:false,source_id:'vault'}]);
 expect(rows.transitions).toMatchObject([{...key,origin_id:a.id,kind:'start',origin_public:false,source_id:'vault'}]);
 // Compare real evidence fields; normalize only generated IDs and wall-clock creation times.
 const page=(id:number|null)=>id===a.id?'notes/a':id===b.id?'notes/b':id;
 return {...rows,assertions:rows.assertions.map(({created_at,...row})=>({...row,from_page_id:page(row.from_page_id),to_page_id:page(row.to_page_id),origin_id:page(row.origin_id)})),transitions:rows.transitions.map(({created_at,...row})=>({...row,from_page_id:page(row.from_page_id),to_page_id:page(row.to_page_id),origin_id:page(row.origin_id)}))};
});

parityTest('owner refresh never publishes owner-only evidence into world relationship state',{methods:['executeRaw'],requires:'raw_sql'},async(engine,backend)=>{
 await createSource(engine,backend,'vault',{owner_only:true});
 const a=await engine.putPage('people/a',{type:'person',title:'A',compiled_truth:'body'},{sourceId:'vault'});
 const b=await engine.putPage('companies/b',{type:'company',title:'B',compiled_truth:'body'},{sourceId:'vault'});
 await engine.addLink('people/a','companies/b','fixture','works_at',undefined,undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});
 await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},()=>refreshRelationships(engine,[{from_page_id:a.id,to_page_id:b.id,link_type:'works_at'}]));
 const rows=await engine.executeRaw<{scope:string}>("SELECT scope FROM link_relationships WHERE from_page_id=$1 AND to_page_id=$2 AND link_type='works_at' ORDER BY scope",[a.id,b.id]);
 expect(rows).toEqual([{scope:'all'}]);
 return rows;
});
test('owner batch and single-link writers keep identical world state and evidence hash',async()=>{
 const sqlArms=suite.arms().filter(arm=>arm.backend!=='rust');
 expect(sqlArms.length).toBeGreaterThan(0);
 for(const arm of sqlArms){
 await resetArm(arm);
 const {engine,backend}=arm;
 await createSource(engine,backend,'vault',{owner_only:true});
 const a=await engine.putPage('people/a',{type:'person',title:'A',compiled_truth:'body'},{sourceId:'vault'});
 const b=await engine.putPage('companies/b',{type:'company',title:'B',compiled_truth:'body'},{sourceId:'vault'});
 const key={from_page_id:a.id,to_page_id:b.id,link_type:'works_at'};
 await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},async()=>{
  await engine.addLinksBatch([{from_slug:'people/a',to_slug:'companies/b',link_type:'works_at',link_source:'fixture',from_source_id:'vault',to_source_id:'vault'}]);
  const before=await engine.readLinkRelationshipEvidence([key]);
  expect(before.existing.filter(row=>row.scope==='world')).toEqual([]);
  expect(before.existing.filter(row=>row.scope==='all')).toHaveLength(1);
  await engine.addLink('people/a','companies/b','fixture','works_at','fixture',undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});
  const after=await engine.readLinkRelationshipEvidence([key]);
  const state=(rows:typeof before.existing)=>rows.map(row=>({scope:row.scope,evidence_hash:row.evidence_hash}));
  expect(state(after.existing)).toEqual(state(before.existing));
  expect(after.assertions.every(row=>row.origin_public===false)).toBe(true);
  return {before:state(before.existing),after:state(after.existing)};
 });
 }
});

test.skipIf(!rustArmRequested())('Rust link writers maintain strict owner-only relationship state',async()=>{
 const arm=suite.arms().find(arm=>arm.backend==='rust')!;
 await resetArm(arm);
 const {engine}=arm;
 await createSource(engine,'rust','vault',{owner_only:true});
 const a=await engine.putPage('people/a',{type:'person',title:'A',compiled_truth:'body'},{sourceId:'vault'});
 const b=await engine.putPage('companies/b',{type:'company',title:'B',compiled_truth:'body'},{sourceId:'vault'});
 const key={from_page_id:a.id,to_page_id:b.id,link_type:'works_at'};
 await withCallerAccess({owner:true,identity:['member:owner'],lineage:true},async()=>{
  await engine.addLinksBatch([{from_slug:'people/a',to_slug:'companies/b',link_type:'works_at',link_source:'fixture',from_source_id:'vault',to_source_id:'vault'}]);
  const before=await engine.readLinkRelationshipEvidence([key]);
  expect(before.existing).toMatchObject([{...key,scope:'all'}]);
  expect(before.existing).toHaveLength(1);
  expect(before.assertions).toMatchObject([{...key,origin_public:false,source_id:'vault'}]);
  expect(before.assertions).toHaveLength(1);
  await engine.addLink('people/a','companies/b','fixture','works_at','fixture',undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});
  const after=await engine.readLinkRelationshipEvidence([key]);
  expect(after.existing).toMatchObject([{...key,scope:'all'}]);
  expect(after.existing).toHaveLength(1);
  expect(after.existing.map(row=>({scope:row.scope,hash:row.evidence_hash}))).toEqual(before.existing.map(row=>({scope:row.scope,hash:row.evidence_hash})));
  expect(after.assertions).toMatchObject([{...key,origin_public:false,source_id:'vault'}]);
  expect(after.assertions).toHaveLength(1);
 });
});

{
 for (const reversed of [false, true]) {
  for (const retirement of [{ canonical: false }, { superseded_by: 'meetings/newer' }]) {
   parityTest(`derived links refuse retired attended origins ${reversed ? 'reversed' : 'forward'} ${JSON.stringify(retirement)}`,
    { methods: ['replaceDerivedLinks', 'replaceDerivedLinksBatch'] }, async engine => {
     const slug = 'meetings/retired';
     await engine.putPage('people/alice-example', { type: 'person', title: 'Example person', compiled_truth: 'body' });
     await engine.putPage(slug, { type: 'meeting', title: 'Retired meeting', compiled_truth: 'body', frontmatter: retirement });
     const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
     const origin = { slug, sourceId: 'default', expectedRevision: snapshot!.revision, sourceIncarnation: snapshot!.sourceIncarnation };
     const links = [{ from_slug: reversed ? 'people/alice-example' : slug, to_slug: reversed ? slug : 'people/alice-example',
      link_type: 'attended', link_source: 'frontmatter', origin_slug: slug, origin_source_id: 'default' }];
     for (const member of ['replaceDerivedLinks', 'replaceDerivedLinksBatch'] as const) {
      let caught: unknown;
      try {
       if (member === 'replaceDerivedLinks') await engine.replaceDerivedLinks(origin, links);
       else await engine.replaceDerivedLinksBatch([{ origin, links }]);
      } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe('Canonical attendance requires a live non-retired origin');
      expect(await engine.getLinks(slug)).toEqual([]);
      expect(await engine.getLinks('people/alice-example')).toEqual([]);
     }
     return { error: 'Canonical attendance requires a live non-retired origin', links: [] };
    });
  }
 }
}

for (const reversed of [false, true]) {
 for (const status of ['\u0130alias', '\u212Aalias', 'al\u0130as', 'al\u212Aas']) {
  parityTest(`attendance status uses JS folding ${JSON.stringify(status)} ${reversed ? 'reversed' : 'forward'}`,
   { methods: ['replaceDerivedLinks', 'replaceDerivedLinksBatch'] }, async engine => {
    const retired = status.endsWith('alias');
    await engine.putPage('people/status-person', { type: 'person', title: 'Person', compiled_truth: 'body' });
    const results: unknown[] = [];
    for (const member of ['replaceDerivedLinks', 'replaceDerivedLinksBatch'] as const) {
     const slug = `meetings/status-${member.toLowerCase()}`;
     await engine.putPage(slug, { type: 'meeting', title: 'Meeting', compiled_truth: 'body', frontmatter: { status } });
     const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
     const origin = { slug, sourceId: 'default', expectedRevision: snapshot!.revision, sourceIncarnation: snapshot!.sourceIncarnation };
     const links = [{ from_slug: reversed ? 'people/status-person' : slug, to_slug: reversed ? slug : 'people/status-person',
      link_type: 'attended', link_source: 'frontmatter', origin_slug: slug, origin_source_id: 'default' }];
     let caught: unknown, result: unknown;
     try { result = member === 'replaceDerivedLinks' ? await engine.replaceDerivedLinks(origin, links)
      : await engine.replaceDerivedLinksBatch([{ origin, links }]); } catch (error) { caught = error; }
     const stored = await engine.getLinks(reversed ? 'people/status-person' : slug);
     const matching = stored.filter(link => link.to_slug === (reversed ? slug : 'people/status-person') && link.link_type === 'attended');
     if (retired) {
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe('Canonical attendance requires a live non-retired origin');
      expect(matching).toHaveLength(0);
      results.push({ error: (caught as Error).message });
     } else {
      expect(caught).toBeUndefined();
      expect(result).toEqual(member === 'replaceDerivedLinks' ? { created: 1, removed: 0 } : [{ created: 1, removed: 0 }]);
      expect(matching).toHaveLength(1);
      results.push(result);
     }
    }
    return results;
   });
 }
}

parityTest('retired attended origin refusal leaves existing relationship state unchanged', {methods:['replaceDerivedLinks','replaceDerivedLinksBatch']},async engine=>{
 const originSlug='meetings/retired-state';const person='people/state-person';
 const originPage=await engine.putPage(originSlug,{type:'meeting',title:'Meeting',compiled_truth:'body',frontmatter:{canonical:false}});
 const personPage=await engine.putPage(person,{type:'person',title:'Person',compiled_truth:'body'});
 await engine.addLink(originSlug,person,'existing attendance','attended','frontmatter',originSlug);
 const key={from_page_id:originPage.id,to_page_id:personPage.id,link_type:'attended'};
 const before=await engine.readLinkRelationshipEvidence([key]);expect(before.assertions).toHaveLength(1);
 expect(before.existing.map(row=>row.scope).sort()).toEqual(['all','world']);
 const snapshot=await engine.readPageSnapshot(originSlug,{sourceId:'default'});
 const origin={slug:originSlug,sourceId:'default',expectedRevision:snapshot!.revision,sourceIncarnation:snapshot!.sourceIncarnation};
 const links=[{from_slug:originSlug,to_slug:person,link_type:'attended',link_source:'frontmatter',origin_slug:originSlug,origin_source_id:'default'}];
 for(const batch of [false,true]){
  const result=batch?engine.replaceDerivedLinksBatch([{origin,links}]):engine.replaceDerivedLinks(origin,links);
  await expect(result).rejects.toThrow('Canonical attendance requires a live non-retired origin');
  expect(await engine.readLinkRelationshipEvidence([key])).toEqual(before);
 }
 return {unchanged:true};
});
