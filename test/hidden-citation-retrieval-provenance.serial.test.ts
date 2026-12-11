/** Retrieval provenance gates hidden lexical membership without changing independent vector answers or public bytes. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchResult, HybridSearchMeta } from '../src/core/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import * as hybrid from '../src/core/search/hybrid.ts';
import { visibleOpHits } from '../src/core/ops/search-citation.ts';
import { withoutHiddenCitationHits } from '../src/core/search/evidence.ts';
import * as evidence from '../src/core/search/evidence.ts';
import * as expansion from '../src/core/search/expansion.ts';
import { SemanticQueryCache, cacheRowId } from '../src/core/search/query-cache.ts';
import { retrievalProvenance, markLexicalRetrieval, markVectorRetrieval, mergePageRetrieval } from '../src/core/search/retrieval-provenance.ts';
import { rrfFusionWeighted } from '../src/core/search/hybrid.ts';
import { keywordArmRows } from '../src/core/search/keyword-identifier-probe.ts';
import { cosineReScore } from '../src/core/search/cosine-rescore.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'recall-owner', READER = 'recall-reader';
const SOURCE = 'notes/recall-private-source', PARENT = 'notes/recall-public-parent';
const HIDDEN = 'hiddenrecallneedle', PUBLIC = 'publicrecallneedle', ABSENT = 'absentrecallneedle';
const CITATION = `- **2026-12-01** | ${SOURCE} — ${HIDDEN}`;
type Auth = {
  token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] };
  scopes: string[]; sourceId: string; allowedSources: string[];
};
type Recall = { results: Array<{ slug: string; title: string; chunk: string }>; search_degraded?: string };

for (const backend of testBackends()) describe(`citation retrieval provenance (${backend})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let owner: Auth, reader: Auth;
  let hiddenHit: SearchResult;

  beforeAll(async () => {
    gateway.resetGateway(); gateway.configureGateway({ embedding_model:'openai:text-embedding-3-large', embedding_dimensions:1536,env:{OPENAI_API_KEY:'sk-synthetic-never-sent'} });
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    }
    await addMember(engine, OWNER); await addMember(engine, READER); await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('embedding_disabled', 'true');
    const credential = async (member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name: member, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await credential(OWNER); reader = await credential(READER);
    await engine.putPage(SOURCE, { type: 'note', title: 'Restricted source', compiled_truth: 'Restricted origin.',
      timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    const body = `${PUBLIC} public control.\n\n${CITATION}`;
    await engine.putPage(PARENT, { type: 'note', title: 'Public parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 30 },
    ]);
    const hits = await engine.searchKeyword(HIDDEN, { sourceId: 'default' });
    expect(hits.map(row => row.slug)).toEqual([PARENT]);
    hiddenHit = hits[0]!;
  }, 180_000);
  afterAll(async () => { await flushAccessReadLog(); await close?.(); gateway.resetGateway(); });

  const recall = async (auth: Auth, query: string): Promise<Recall> => {
    const out = await dispatchToolCall(engine, 'recall', { query, limit: 10 }, {
      remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
    } as never);
    expect(out.isError).not.toBe(true);
    return JSON.parse(out.content[0]!.text) as Recall;
  };


  test('unresolved nonlexical rows keep current redactor semantics', async () => {
    // Invalid-but-integer missing page is deliberate: proves the suspected unresolved branch.
    const missing = { ...hiddenHit, page_id: 2147483600, slug: 'missing-page', chunk_id: 2147483600, keyword_hit: false };
    const real = { ...hiddenHit, keyword_hit: false };
    const rows = await withoutHiddenCitationHits({ engine, remote: true } as never, { query: ABSENT }, [missing, real]);
    expect(rows.map(r => r.slug)).toEqual(['missing-page', PARENT]);
    expect(rows[0]!.chunk_text).toBe('');
    expect(rows[1]!.chunk_text).toContain(PUBLIC);
  });

  test('an unresolved page fails closed: a keyword row is dropped, any other row loses its text and stale delivery spans', async () => {
    const missing = { ...hiddenHit, page_id: 2147483600, slug: 'missing-page', chunk_id: 2147483600 };
    const delivered = { unit: 'window', match_spans: [{ chunk_id: 2147483600, start: 0, end: 4 }], tokens: 40 } as unknown as SearchResult['delivered'];
    const keyword = await withoutHiddenCitationHits({ engine, remote: true } as never, { query: PUBLIC, match: 'keyword' }, [{ ...missing, keyword_hit: true }]);
    expect(keyword).toEqual([]);
    const [row] = await withoutHiddenCitationHits({ engine, remote: true } as never, { query: PUBLIC },
      [{ ...missing, keyword_hit: false, line_start: 3, line_end: 9, delivered }]);
    expect(row!.chunk_text).toBe('');
    expect({ line_start: row!.line_start, line_end: row!.line_end, spans: row!.delivered?.match_spans, unmapped: row!.delivered?.unmapped_chunk_ids, tokens: row!.delivered?.tokens })
      .toEqual({ line_start: undefined, line_end: undefined, spans: [], unmapped: [2147483600], tokens: 0 });
  });

  test('stable-key mapping preserves interleaving if a nonlexical filter drops a row', async () => {
    const missing = { ...hiddenHit, page_id: 2147483600, slug: 'missing-page', chunk_id: 2147483600, keyword_hit: false };
    const lexical = { ...hiddenHit, keyword_hit: true };
    const nonlexical = { ...hiddenHit, chunk_id: hiddenHit.chunk_id! + 99, keyword_hit: false };
    const original = evidence.withoutHiddenCitationHits;
    let dropped = 0;
    // Explicit future-drop injection, NOT current unresolved-page behavior.
    const drop = spyOn(evidence, 'withoutHiddenCitationHits').mockImplementation(async (ctx,p,rows) => {
      const kept=rows.filter(r=>r.slug!=='missing-page'); dropped+=rows.length-kept.length;
      return original(ctx,p,kept);
    });
    try {
      const shown=await visibleOpHits({engine,remote:true} as never,{query:PUBLIC},[missing,lexical,nonlexical],{},
        {vector_enabled:false,detail_resolved:null,expansion_applied:false});
      expect(dropped).toBe(1);
      expect(shown.map(r=>r.chunk_id)).toEqual([lexical.chunk_id,nonlexical.chunk_id]);
    } finally { drop.mockRestore(); }
  });

  test('OR witnesses retain the actual narrowed SQL match instead of the full ranking query',async()=>{
    const rows=await keywordArmRows<SearchResult>({query:`${HIDDEN} ${PUBLIC}`,strict:[],orFallback:true,limit:10,offset:0,toResult:r=>r,
      runProbe:async()=>[],runRelaxed:async(_query,onMatch)=>{onMatch?.(HIDDEN);return [{...hiddenHit}];}});
    expect(rows).toHaveLength(1);expect(rows[0]!.keyword_relaxed).toBe(true);
    expect(retrievalProvenance(rows[0]!)?.lexical.map(w=>w.query)).toEqual([HIDDEN]);
  });

  test('keyword_hit and absent cosine do not establish lexical-only retrieval', async () => {
    const vector = { ...hiddenHit, keyword_hit: false };
    const lexical = { ...hiddenHit, keyword_hit: true };
    const fused = rrfFusionWeighted([{list:[vector],k:60,arm:'vector'}, {list:[lexical],k:60,arm:'keyword'}]);
    expect(fused).toHaveLength(1);
    expect(fused[0]!.keyword_hit).toBe(true);
    expect(fused[0]!.cosine).toBeUndefined();
    const untouched = await cosineReScore({ cosinesByChunkIds: async () => new Map() } as never, fused, new Float32Array([1,0]));
    expect(untouched[0]!.cosine).toBeUndefined();
    // A successful cosine read stamps 0 on UNHYDRATED lexical rows whenever any other row hydrated.
    const unrelated = { ...hiddenHit, page_id: hiddenHit.page_id + 1, slug: 'unrelated', chunk_id: hiddenHit.chunk_id! + 1 };
    const stamped = await cosineReScore({ cosinesByChunkIds: async () => new Map([[unrelated.chunk_id!, 0.9]]) } as never,
      [lexical, unrelated], new Float32Array([1,0]));
    expect(stamped.find(r => r.slug === PARENT)!.cosine).toBe(0);
  });

  for (const operation of ['search', 'query', 'recall'] as const) test(`${operation} vector-enabled empty corpus must not reveal hidden lexical membership`, async () => {
    await engine.setConfig('embedding_disabled', 'false');
    await engine.setConfig('search.reranker.enabled', 'false');
    gateway.resetGateway();
    gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions:1536, env:{OPENAI_API_KEY:'sk-synthetic-never-sent'} });
    gateway.__clearQueryEmbedCacheForTests();
    let embeds=0, retrievals=0;
    gateway.__setEmbedTransportForTests((async (args: any) => {
      embeds++;
      return {embeddings: args.values.map(() => Array.from({length:1536}, (_,i) => i===0?1:0))};
    }) as never);
    const original = hybrid.hybridSearchCached;
    let lastMeta: HybridSearchMeta | undefined;
    let retrieved: SearchResult[] = [];
    const pass = spyOn(hybrid,'hybridSearchCached').mockImplementation(async (eng, q, opts) => {
      retrievals++;
      // Drop the arm-level visibleKeyword so raw pre-filter rows still reach the downstream provenance-witness guard under test.
      const rows=await original(eng,q,{...opts,visibleKeyword:undefined,onMeta:m=>{lastMeta=m;opts?.onMeta?.(m);}});
      retrieved=rows; return rows;
    });
    const call = async (auth:Auth, query:string) => {
      lastMeta=undefined;
      const out=await dispatchToolCall(engine,operation,{query,limit:10,expand:false},{remote:true,transport:'http',auth,sourceId:'default',takesHoldersAllowList:['world']} as never);
      expect(out.isError).not.toBe(true);
      const parsed=JSON.parse(out.content[0]!.text);return (operation==='recall'?parsed.results:parsed) as SearchResult[];
    };
    try {
      const allowed=await call(owner,HIDDEN);
      expect(allowed.map(r=>r.slug)).toEqual([PARENT]);
      const control=await call(reader,PUBLIC);
      expect(control.map(r=>r.slug)).toEqual([PARENT]);
      const denied=await call(reader,HIDDEN);
      expect(retrievals).toBe(3); expect(embeds).toBeGreaterThan(0);
      expect(lastMeta?.vector_enabled).toBe(true);
      expect(lastMeta?.expansion_applied).toBe(false);
      expect(retrieved[0]?.keyword_hit).toBe(true);
      expect(retrieved[0]?.cosine).toBeUndefined();
      expect(denied).toEqual([]);
    } finally {
      pass.mockRestore(); gateway.__setEmbedTransportForTests(null); gateway.resetGateway();
      await engine.setConfig('embedding_disabled','true');
    }
  },120_000);

  for (const relaxed of [false, true]) test(`actual expansion ${relaxed ? 'relaxed' : 'strict'} witness hides private matches and retains readable variants`, async () => {
    await engine.setConfig('embedding_disabled','false');
    await engine.setConfig('search.subquery_fusion','max_rrf');
    await engine.setConfig('search.reranker.enabled','false');
    gateway.resetGateway(); gateway.configureGateway({embedding_model:'openai:text-embedding-3-large',embedding_dimensions:1536,env:{OPENAI_API_KEY:'sk-synthetic-never-sent'}});
    gateway.__setEmbedTransportForTests((async (args:any)=>({embeddings:args.values.map(()=>Array.from({length:1536},(_,i)=>i===0?1:0))})) as never);
    const originalQuery = 'expansionoriginalneedle';
    let variant = HIDDEN;
    let calls=0;
    const expand = spyOn(expansion,'expandQuery').mockImplementation(async q=>{calls++;return [q,variant];});
    let lastMeta:HybridSearchMeta|undefined;
    let retrieved:SearchResult[]=[];
    const original=hybrid.hybridSearchCached;
    const track=spyOn(hybrid,'hybridSearchCached').mockImplementation(async(eng,q,opts)=>{
      // Drop the arm-level visibleKeyword so raw pre-filter rows still reach the downstream provenance-witness guard under test.
      const rows=await original(eng,q,{...opts,visibleKeyword:undefined,onMeta:m=>{lastMeta=m;opts?.onMeta?.(m);}});retrieved=rows;return rows;
    });
    const call=async(auth:Auth, token:string)=>{
      variant=relaxed?`${token} ${ABSENT}`:token;
      const out=await dispatchToolCall(engine,'query',{query:originalQuery,expand:true,limit:10,fields:'full',return_unit:'chunk'},
        {remote:true,transport:'http',auth,sourceId:'default',takesHoldersAllowList:['world']} as never);
      expect(out.isError).not.toBe(true); return JSON.parse(out.content[0]!.text) as SearchResult[];
    };
    try {
      const allowed=await call(owner,HIDDEN);expect(allowed.map(r=>r.slug)).toEqual([PARENT]);
      const control=await call(reader,PUBLIC);expect(control.map(r=>r.slug)).toEqual([PARENT]);
      const denied=await call(reader,HIDDEN);
      expect(lastMeta?.vector_enabled).toBe(true);expect(lastMeta?.expansion_applied).toBe(true);
      expect(calls).toBe(3);
      expect(retrieved.map(r=>r.slug)).toContain(PARENT);
      expect(denied).toEqual([]);
      const witnesses=retrievalProvenance(retrieved.find(r=>r.slug===PARENT)!);
      expect(witnesses?.vector).not.toBe(true);
      expect(witnesses?.lexical.some(w=>w.query.includes(HIDDEN))).toBe(true);
      expect(JSON.stringify(control)).not.toContain('retrieval-witness');
    } finally {
      expand.mockRestore();track.mockRestore();gateway.__setEmbedTransportForTests(null);gateway.resetGateway();
      await engine.setConfig('embedding_disabled','true');await engine.setConfig('search.subquery_fusion','legacy_sum');
    }
  },120_000);

  test('real independent vector rows survive without relying on cosine hydration', async () => {
    await engine.setConfig('embedding_disabled','false');
    await engine.setConfig('search.reranker.enabled','false');
    gateway.resetGateway();gateway.configureGateway({embedding_model:'openai:text-embedding-3-large',embedding_dimensions:1536,env:{OPENAI_API_KEY:'sk-synthetic-never-sent'}});
    gateway.__setEmbedTransportForTests((async (args:any)=>({embeddings:args.values.map(()=>Array.from({length:1536},(_,i)=>i===0?1:0))})) as never);
    const vector=new Float32Array(1536);vector[0]=1;
    let cosineReads=0;
    const noCosines=spyOn(engine,'cosinesByChunkIds').mockImplementation(async()=>{cosineReads++;return new Map();});
    try {
      await installFixtureChunks(engine,PARENT,[{chunk_index:0,chunk_text:`${PUBLIC} public control.\n\n${CITATION}`,chunk_source:'compiled_truth',token_count:30,embedding:vector}]);
      for(const operation of ['search','query'] as const){
        const out=await dispatchToolCall(engine,operation,{query:HIDDEN,expand:false,limit:10,fields:'full',return_unit:'chunk'},
          {remote:true,transport:'http',auth:reader,sourceId:'default',takesHoldersAllowList:['world']} as never);
        expect(out.isError).not.toBe(true);const rows=JSON.parse(out.content[0]!.text) as SearchResult[];
        expect(rows.map(r=>r.slug)).toEqual([PARENT]);expect(rows[0]!.chunk_text).not.toContain(HIDDEN);
        expect(rows[0]!.cosine).toBeUndefined();expect(Object.keys(rows[0]!)).not.toContain('retrieval');
      }
      expect(cosineReads).toBeGreaterThan(0);
    }finally{
      noCosines.mockRestore();await installFixtureChunks(engine,PARENT,[{chunk_index:0,chunk_text:`${PUBLIC} public control.\n\n${CITATION}`,chunk_source:'compiled_truth',token_count:30}]);
      gateway.__setEmbedTransportForTests(null);gateway.resetGateway();await engine.setConfig('embedding_disabled','true');
    }
  },120_000);

  test('provenance survives persistent cache wire but public JSON and row bytes stay unchanged',async()=>{
    const lexical={...hiddenHit};const vector={...hiddenHit,chunk_id:hiddenHit.chunk_id!+42};
    const before=JSON.stringify(lexical);
    markLexicalRetrieval([lexical],HIDDEN,'body',{language:'typescript',detail:'high'});
    expect(JSON.stringify(lexical)).toBe(before);
    markVectorRetrieval([vector]);
    mergePageRetrieval([lexical],[lexical,vector]);
    const cache=new SemanticQueryCache(engine,{enabled:true});
    const embedding=new Float32Array(1536);embedding[0]=1;
    const meta:HybridSearchMeta={vector_enabled:true,detail_resolved:'high',expansion_applied:true};
    const q='provenancecacheneedle';
    try{
      await cache.store(q,embedding,[lexical],meta);
      const hit=await cache.lookup(embedding,{queryText:q});
      expect(hit.hit).toBe(true);expect(JSON.parse(JSON.stringify(hit.results?.[0]))).toEqual(JSON.parse(before));
      expect(retrievalProvenance(hit.results![0]!)).toEqual(retrievalProvenance(lexical));
      expect(retrievalProvenance(hit.results![0]!)?.vector).toBe(true);
      // A pre-provenance row must miss instead of pretending its source arm is known.
      await engine.executeRaw('UPDATE query_cache SET results=$2::text::jsonb WHERE id=$1',[cacheRowId(q,'default',''),JSON.stringify([lexical])]);
      expect((await cache.lookup(embedding,{queryText:q})).hit).toBe(false);
    }finally{await cache.clear();}
  },120_000);



  test('lexical-only row with hydrated cosine zero still requires readable lexical witness',async()=>{
    const other='notes/provenance-unrelated-vector';
    await engine.setConfig('embedding_disabled','false');await engine.setConfig('search.reranker.enabled','false');
    gateway.resetGateway();gateway.configureGateway({embedding_model:'openai:text-embedding-3-large',embedding_dimensions:1536,env:{OPENAI_API_KEY:'sk-synthetic-never-sent'}});
    gateway.__setEmbedTransportForTests((async(args:any)=>({embeddings:args.values.map(()=>Array.from({length:1536},(_,i)=>i===0?1:0))})) as never);
    const vector=new Float32Array(1536);vector[0]=1;
    let retrieved:SearchResult[]=[];const original=hybrid.hybridSearchCached;
    const track=spyOn(hybrid,'hybridSearchCached').mockImplementation(async(eng,q,opts)=>{
      // Drop the arm-level visibleKeyword so raw pre-filter rows still reach the downstream provenance-witness guard under test.
      retrieved=await original(eng,q,{...opts,visibleKeyword:undefined});return retrieved;
    });
    try{
      await engine.putPage(other,{type:'note',title:'Independent semantic result',compiled_truth:'Unrelated semantic text.',timeline:'',frontmatter:{}});
      await installFixtureChunks(engine,other,[{chunk_index:0,chunk_text:'Unrelated semantic text.',chunk_source:'compiled_truth',token_count:10,embedding:vector}]);
      const out=await dispatchToolCall(engine,'query',{query:HIDDEN,expand:false,fields:'full',limit:10,return_unit:'chunk'},
        {remote:true,transport:'http',auth:reader,sourceId:'default',takesHoldersAllowList:['world']} as never);
      expect(out.isError).not.toBe(true);const rows=JSON.parse(out.content[0]!.text) as SearchResult[];
      const lexical=retrieved.find(r=>r.slug===PARENT);expect(lexical).toBeDefined();expect(lexical?.cosine).toBe(0);
      expect(retrievalProvenance(lexical!)?.vector).not.toBe(true);
      expect(rows.map(r=>r.slug)).toEqual([other]);
    }finally{
      track.mockRestore();await engine.deletePage(other);gateway.__setEmbedTransportForTests(null);gateway.resetGateway();await engine.setConfig('embedding_disabled','true');
    }
  },120_000);

});
