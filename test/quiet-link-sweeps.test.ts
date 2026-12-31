/**
 * The background sweeps that derive links and match companies ask for a small batch or a few pages at a time, so what
 * one call reads must not grow with the brain. Each is held to the answer of the statement it replaced and to the rows
 * its plan goes through.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EntityKeyRowsOpts } from '../src/core/engine-sql/entity-keys.ts';
import { listEntityKeyRows } from '../src/core/engine-sql/entity-keys.ts';
import { renderFragment, type SqlFragment } from '../src/core/engine-sql/fragment.ts';
import { listStalePagesForExtraction } from '../src/core/engine-sql/pages.ts';
import { retiredPageSql } from '../src/core/entities/resolve.ts';
import { lookupRefsForSlugs } from '../src/core/link-reconciliation.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PAGES = 12_000, VERSION = '2026-06-01T00:00:00Z';
type StaleOpts = Parameters<typeof listStalePagesForExtraction>[1];
type Statement = readonly [string, unknown[]];
interface Plan { 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: Plan[] }
const rowsOf = (plan: Plan): number => (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0) + (plan['Rows Removed by Join Filter'] ?? 0) + (plan['Rows Removed by Index Recheck'] ?? 0)) * plan['Actual Loops']
  + (plan.Plans ?? []).reduce((sum, child) => sum + rowsOf(child), 0);

for (const backend of testBackends()) describe(`link and company sweeps (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw("INSERT INTO sources (id,name) VALUES ('second','second'),('third','third')");
    // The first 5,000 pages and every tenth later one are up to date; the rest is a backlog from an older extractor.
    // The slugs repeat across the sources.
    await engine.executeRaw(`INSERT INTO pages (id,source_id,slug,type,title,compiled_truth,frontmatter,created_at,updated_at,links_extracted_at,deleted_at)
      SELECT g,(ARRAY['default','second','third'])[1+g%3],'co/'||g/3,CASE WHEN g%2=0 THEN 'company' ELSE 'note' END,'P'||g,'x',
        jsonb_strip_nulls(jsonb_build_object('website','https://w'||g/12||'.example','employees',g,'status',CASE WHEN g%41=0 THEN 'merged' END,'merged_into',CASE WHEN g%41=0 THEN 'co/1' END,'dedupe_collapse',CASE WHEN g%82=0 THEN 'x' END)),
        now(),'2026-01-01','2026-01-02'::timestamptz+CASE WHEN g<=5000 OR g%10=0 THEN interval '300 days' ELSE interval '0' END,CASE WHEN g%97=0 THEN now() END
      FROM generate_series(1,$1::int) g`, [PAGES]);
    await engine.executeRaw("UPDATE pages SET links_extracted_at='2026-01-02'::timestamptz+CASE WHEN id<=5000 OR id%10=0 THEN interval '300 days' ELSE interval '0' END,updated_at='2026-01-01'");
    // Most wanted targets do not exist; every 50th does and is newer than the check.
    await engine.executeRaw(`INSERT INTO wanted_links (origin_page_id,source_id,producer,ref_kind,target_source_id,target_ref,checked_at)
      SELECT p.id,p.source_id,CASE WHEN p.id%4=0 THEN 'frontmatter' ELSE 'body' END,k,p.source_id,CASE WHEN p.id%50=0 THEN CASE k WHEN 'name' THEN (p.id/3)::text ELSE 'co/'||p.id/3 END ELSE 'missing/'||p.id END,
        CASE WHEN p.id%100=0 THEN '2027-01-01'::timestamptz ELSE '2025-01-01' END
      FROM pages p CROSS JOIN unnest(ARRAY['slug','name']) k`);
    await engine.executeRaw(`INSERT INTO entity_identities (entity_id,source_id,page_id,established_by) SELECT 'e'||id/120,source_id,id,CASE WHEN id%5=0 THEN 'dedupe-auto' ELSE 'manual' END FROM pages WHERE id%60=0`);
    await engine.executeRaw('ANALYZE');
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const rowsRead = async (statements: readonly Statement[]) => {
    let rows = 0;
    for (const [sql, params] of statements) {
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': string | Array<{ Plan: Plan }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      rows += rowsOf((typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) as Array<{ Plan: Plan }> : row!['QUERY PLAN'])[0]!.Plan);
    }
    return rows;
  };
  /** Runs one typed read and returns its answer with the statements it sent. */
  async function recorded<T, O>(read: (exec: never, opts: O) => Promise<T>, opts: O): Promise<{ answer: T; sent: Statement[] }> {
    const sent: Statement[] = [];
    const unsafe = async (sql: string, params: unknown[]) => { sent.push([sql, params]); return { rows: await engine.executeRaw(sql, params) }; };
    const answer = await read({ unsafe, run: (fragment: SqlFragment) => { const { text, params } = renderFragment(fragment); return unsafe(text, params); } } as never, opts);
    return { answer, sent };
  }

  const staleBefore = (opts: StaleOpts) => {
    const producer = opts.wantedProducers ? `AND w.producer = ANY('{${opts.wantedProducers.join(',')}}'::text[])` : '';
    return engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE deleted_at IS NULL AND (links_extracted_at IS NULL OR links_extracted_at < $1::timestamptz OR updated_at > links_extracted_at OR id IN (
        SELECT w.origin_page_id FROM wanted_links w JOIN pages t ON t.source_id = w.target_source_id AND t.slug = w.target_ref AND t.deleted_at IS NULL WHERE t.updated_at > w.checked_at ${producer}
        UNION SELECT w.origin_page_id FROM wanted_links w JOIN pages t ON t.source_id = w.target_source_id AND regexp_replace(t.slug, '^.*/', '') = w.target_ref AND t.deleted_at IS NULL WHERE w.ref_kind = 'name' AND t.updated_at > w.checked_at ${producer}))
      AND ($2::text IS NULL OR source_id = $2) AND id > $3::int ORDER BY id LIMIT $4::int`, [opts.versionTs ?? '1970-01-01T00:00:00Z', opts.sourceId ?? null, opts.afterPageId ?? 0, opts.batchSize]);
  };

  test('the pages that owe link extraction are the same, batch after batch', async () => {
    for (const opts of [{ batchSize: 500, versionTs: VERSION, held: 'exclude' }, { batchSize: 25 }, { batchSize: 100, sourceId: 'second', versionTs: VERSION, wantedProducers: ['body'] }, { batchSize: 7, afterPageId: 11_950, versionTs: VERSION }] as StaleOpts[]) {
      let afterPageId = opts.afterPageId, batches = 0;
      for (;;) {
        const { answer } = await recorded(listStalePagesForExtraction, { ...opts, afterPageId });
        expect(answer.map(page => page.id)).toEqual((await staleBefore({ ...opts, afterPageId })).map(row => Number(row.id)));
        if (!answer.length) break;
        afterPageId = answer[answer.length - 1]!.id;
        batches++;
      }
      expect(batches).toBeGreaterThan(1);
    }
  }, 120_000);

  test('a batch of a backlog does not judge every wanted link of the brain', async () => {
    const { answer, sent } = await recorded(listStalePagesForExtraction, { batchSize: 25, afterPageId: 7_000, versionTs: VERSION, held: 'exclude' });
    expect(answer.length).toBe(25);
    const [{ wanted }] = await engine.executeRaw<{ wanted: number }>('SELECT count(*)::int AS wanted FROM wanted_links') as [{ wanted: number }];
    expect(wanted).toBe(2 * PAGES);
    expect(await rowsRead(sent)).toBeLessThan(wanted * 1.5);
  });

  const keysBefore = async (opts: EntityKeyRowsOpts) => (await engine.executeRaw<{ source_id: string; slug: string; page_id: number; entity_id: string | null; established_by: string | null; employees: number }>(`SELECT p.source_id,p.slug,p.id AS page_id,ei.entity_id,ei.established_by,(p.frontmatter->>'employees')::int AS employees
      FROM pages p JOIN sources s ON s.id=p.source_id LEFT JOIN entity_identities ei ON ei.source_id=p.source_id AND ei.page_id=p.id
      WHERE p.deleted_at IS NULL AND s.archived IS NOT TRUE AND p.type=ANY($1::text[]) AND (CASE WHEN $2::boolean THEN p.frontmatter->'dedupe_collapse' IS NOT NULL AND btrim(COALESCE(p.frontmatter->>'merged_into',''))<>'' ELSE NOT ${retiredPageSql('p')} END)
        AND ($3::text[] IS NULL OR (p.source_id,p.slug) IN (SELECT * FROM unnest($3::text[],$4::text[]))) AND ($5::text IS NULL OR p.frontmatter->>'website'='https://'||$5)
        AND (p.source_id,p.slug)>($6::text,$7::text) ORDER BY p.source_id,p.slug LIMIT $8::int`,
    [opts.types, opts.collapsed === true, opts.members?.map(m => m.source_id) ?? null, opts.members?.map(m => m.slug) ?? null, opts.tokens?.values[0] ?? null, opts.after?.source_id ?? '', opts.after?.slug ?? '', opts.limit]))
    .map(row => ({ at: [row.source_id, row.slug, Number(row.page_id)], identity: row.entity_id ? { entity_id: row.entity_id, established_by: row.established_by } : null, employees: Number(row.employees) }));
  const FORMS: Record<string, { opts: EntityKeyRowsOpts; most: number }> = {
    'every company': { opts: { types: ['company'], keys: ['employees'], limit: 5_000 }, most: 20 * PAGES },
    'a later page of companies and notes': { opts: { types: ['company', 'note'], keys: ['employees', 'website'], limit: 1_000, after: { source_id: 'second', slug: 'co/3' } }, most: 20 * PAGES },
    'the pages a sync changed': { opts: { types: ['company'], keys: ['employees'], limit: 5_000, members: [{ source_id: 'default', slug: 'co/8' }, { source_id: 'second', slug: 'co/9' }, { source_id: 'second', slug: 'nope' }, { source_id: 'default', slug: 'co/8' }] }, most: PAGES / 2 },
    'the pages that share a key value': { opts: { types: ['company'], keys: ['employees'], limit: 5_000, tokens: { values: ['w7.example'], fields: ['website'] } }, most: 60 * PAGES },
    'the collapsed pages': { opts: { types: ['company'], keys: ['employees'], limit: 2_000, collapsed: true }, most: 20 * PAGES },
  };
  for (const [name, { opts, most }] of Object.entries(FORMS)) test(`company matching reads each identity group once: ${name}`, async () => {
    const { answer, sent } = await recorded(listEntityKeyRows, opts);
    expect(answer.length).toBeGreaterThan(0);
    expect(answer.map(row => ({ at: [row.source_id, row.slug, row.page_id], identity: row.identity, employees: row.keys.employees as number }))).toEqual(await keysBefore(opts) as never);
    expect(await rowsRead(sent)).toBeLessThan(most);
  });

  test('the pages of a list of slugs are found in every source without reading all pages', async () => {
    const slugs = [...Array.from({ length: 250 }, (_, i) => `co/${i * 7}`), 'nope', 'co/7'];
    const sent: Statement[] = [];
    const watched = new Proxy(engine, { get: (target, key) => key === 'executeRaw' ? (sql: string, params: unknown[]) => { sent.push([sql, params]); return target.executeRaw(sql, params); } : Reflect.get(target, key, target) });
    const found = await lookupRefsForSlugs(watched, slugs);
    const before = await engine.executeRaw<{ slug: string; source_id: string }>('SELECT slug,source_id FROM pages WHERE deleted_at IS NULL AND slug=ANY($1::text[]) ORDER BY 1,2', [slugs]);
    expect([...found.slugToSources].flatMap(([slug, sources]) => [...new Set(sources)].map(source_id => ({ slug, source_id }))).sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : a.source_id < b.source_id ? -1 : 1)).toEqual(before);
    expect(found.allSlugs).toEqual(new Set(before.map(row => row.slug)));
    // PostgreSQL 16 rightly reads this small table whole for 200 slugs, so the test asks for the index and how it is used.
    const plan = await engine.transaction(async tx => {
      for (const way of ['seqscan', 'bitmapscan']) await tx.executeRaw(`SET LOCAL enable_${way}=off`);
      return JSON.stringify(await tx.executeRaw(`EXPLAIN (FORMAT JSON) ${sent[0]![0]}`, sent[0]![1]));
    });
    expect(plan).toMatch(/Index Cond[^}]*source_id = ANY[^}]*slug = ANY/);
  });
});
