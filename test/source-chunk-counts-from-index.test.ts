/**
 * The chunk counts of `gbrain sources status` and the routing check cover every chunk of the brain. They come from
 * indexes: the chunk table holds the text and is the largest one, so reading it pushes everything else out of memory.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { embeddablePageFilter } from '../src/core/page-size-policy.ts';
import { computeAllSourceMetrics } from '../src/core/source-health.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

interface Plan { 'Node Type': string; 'Relation Name'?: string; Plans?: Plan[] }
const chunkScans = (plan: Plan): string[] => [...(plan['Relation Name'] === 'content_chunks' ? [plan['Node Type']] : []), ...(plan.Plans ?? []).flatMap(chunkScans)];

for (const backend of testBackends()) describe(`chunk counts per source (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const sources = ['default', 'second', 'third', 'empty'].map(id => ({ id, name: id, local_path: null, last_sync_at: null, last_commit: null, created_at: new Date(0), config: {} }));

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw("INSERT INTO sources (id,name) VALUES ('second','second'),('third','third'),('empty','empty')");
    // Page g has g%5 chunks. Of the pages some are deleted, some are never embedded and some wait for approval.
    await engine.executeRaw(`INSERT INTO pages (id,source_id,slug,type,title,compiled_truth,frontmatter,deleted_at)
      SELECT g,(ARRAY['default','second','third'])[1+g%3],'p/'||g,'note','P'||g,'x',CASE WHEN g%11=0 THEN '{"embed_skip":true}' ELSE '{}' END::jsonb,CASE WHEN g%13=0 THEN now() END FROM generate_series(1,600) g`);
    await engine.executeRaw("INSERT INTO page_embedding_budget (page_id,state) SELECT id,'held' FROM pages WHERE id%17=0");
    for (const column of ['embedding', 'embedding_multimodal']) {
      const [type] = await engine.executeRaw<{ type: string }>("SELECT format_type(atttypid,atttypmod) AS type FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname=$1", [column]);
      const dimensions = Number(/\((\d+)\)/.exec(type!.type)![1]);
      // Whole pages, single chunks and (for the third source) nearly everything lack a vector.
      if (column === 'embedding') await engine.executeRaw(`INSERT INTO content_chunks (page_id,chunk_index,chunk_text,embedding)
        SELECT p.id,n,repeat('text ',200),CASE WHEN p.id%7=0 OR (p.id+n)%9=0 OR (p.source_id='third' AND p.id%10>0) THEN NULL ELSE array_fill(0.1::real,ARRAY[$1::int])::vector END FROM pages p CROSS JOIN LATERAL generate_series(1,p.id%5) n`, [dimensions]);
      else await engine.executeRaw(`UPDATE content_chunks SET ${column}=array_fill(0.1::real,ARRAY[$1::int])::vector WHERE id%4=0`, [dimensions]);
    }
    await engine.setConfig('embedding_columns', JSON.stringify({ embedding_multimodal: { provider: 'voyage:voyage-multimodal-3', dimensions: 1024, type: 'vector' } }));
    await engine.executeRaw('VACUUM ANALYZE content_chunks');
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  for (const column of ['embedding', 'embedding_multimodal']) test(`counts every chunk and the ones with a vector in ${column}`, async () => {
    await engine.setConfig('search_embedding_column', column);
    const sent: string[] = [];
    const metrics = await computeAllSourceMetrics(new Proxy(engine, { get: (target, key) => key === 'executeRaw' ? (sql: string, params?: unknown[]) => { if (sql.includes('content_chunks')) sent.push(sql); return target.executeRaw(sql, params); } : Reflect.get(target, key, target) }), sources);
    const counted = await engine.executeRaw<Record<'source_id' | 'chunks' | 'embedded' | 'coverage', unknown>>(`SELECT s.id AS source_id,count(c.id)::int AS chunks,count(c.${column})::int AS embedded,
        COALESCE(round(1000.0*count(c.${column}) FILTER (WHERE c.embeddable)/NULLIF(count(c.id) FILTER (WHERE c.embeddable),0))/10,100)::float8 AS coverage
      FROM sources s LEFT JOIN (SELECT cc.id,cc.${column},p.source_id,${embeddablePageFilter('p')} AS embeddable FROM content_chunks cc JOIN pages p ON p.id=cc.page_id AND p.deleted_at IS NULL) c ON c.source_id=s.id GROUP BY s.id`);
    const shown = metrics.map(m => ({ source_id: m.source_id, chunks: m.total_chunks, embedded: m.embedded_chunks, coverage: m.embed_coverage_pct }));
    const byId = (a: { source_id?: unknown }, b: { source_id?: unknown }) => String(a.source_id) < String(b.source_id) ? -1 : 1;
    expect(shown.sort(byId) as unknown[]).toEqual(counted.sort(byId));
    expect(shown.find(row => row.source_id === 'third')!.chunks).toBeGreaterThan(shown.find(row => row.source_id === 'third')!.embedded);
    expect(sent).toHaveLength(1);
    if (column !== 'embedding') return;
    const plan = await engine.transaction(async tx => {
      for (const way of ['seqscan', 'bitmapscan']) await tx.executeRaw(`SET LOCAL enable_${way}=off`);
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': string | Array<{ Plan: Plan }> }>(`EXPLAIN (FORMAT JSON) ${sent[0]}`);
      return (typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) as Array<{ Plan: Plan }> : row!['QUERY PLAN'])[0]!.Plan;
    });
    expect(new Set(chunkScans(plan))).toEqual(new Set(['Index Only Scan']));
  });
});
