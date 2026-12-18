/**
 * A remote vector search with a type filter joins pages by key.
 *
 * Protects: an untrusted (`excludePrivate`) search narrowed by `type` / `types` runs its joined attempt with
 * materialization off, and returns the same pages.
 * Fails when: the attempt keeps the planner's default. The private-page rule prices each page lookup high, so the
 * planner materializes every page of the type and rescans them for each ordered chunk instead of probing pages by
 * key: 3.2-3.8 s p50 per search on 600k synthetic chunks, against 20-281 ms with the probes.
 * Seams: on Postgres the statement the engine sends is EXPLAINed inside the engine's own attempt transaction, so the
 * plan reflects the settings that attempt set; hash and merge joins are ruled out there so a small fixture plans the
 * nested loop a large brain plans.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import { vectorAttemptFlags } from '../../src/core/search/vector-settings.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';

const column = { name: 'embedding', type: 'vector' as const, dimensions: 1536, embeddingModel: 'openai:text-embedding-3-large' };
const build = (opts: Partial<SearchOpts>, scope?: { share: number; chunks?: number }) =>
  buildVectorSearchStatement({ dialect: 'postgres', embedding: new Float32Array([1, 0, 0]), limit: 20, offset: 0, opts: { embeddingColumn: column, ...opts }, scope });
const materialOff = (opts: Partial<SearchOpts>, scope?: { share: number; chunks?: number }) => vectorAttemptFlags(build(opts, scope), { exact: false }).materialOff;

describe('which joined attempts turn materialization off', () => {
  const remote = { excludePrivate: true };
  test.each<[string, Partial<SearchOpts>, boolean]>([
    ['remote + type', { ...remote, type: 'company' }, true],
    ['remote + types', { ...remote, types: ['company', 'person'] }, true],
    ['local + type', { type: 'company' }, false],
    ['local + types', { types: ['company'] }, false],
    ['remote + type + date', { ...remote, type: 'company', afterDate: '2026-01-01' }, false],
    ['remote + type + frontmatter', { ...remote, type: 'company', where: { status: ['open'] } }, false],
    ['remote + type + excluded slugs', { ...remote, type: 'company', exclude_slugs: ['companies/a'] }, false],
    ['remote + type + language', { ...remote, type: 'code', language: 'typescript' }, false],
    ['remote + type + symbol kind', { ...remote, type: 'code', symbolKind: 'function' }, false],
    ['remote + type + compiled truth only', { ...remote, type: 'company', detail: 'low' }, false],
    ['remote + type + legacy guard', { ...remote, type: 'company', vectorLegacyGuard: true }, false],
  ])('%s -> %p', (_name, opts, expected) => {
    expect(materialOff(opts)).toBe(expected);
  });

  test('a source scope keeps the rule only once its share is known and is not narrow', () => {
    expect(materialOff({ ...remote, type: 'company', sourceId: 'a' }, { share: 0.9 })).toBe(true);
    expect(materialOff({ ...remote, type: 'company', sourceId: 'a' }, { share: 0.01 })).toBe(false);
    expect(materialOff({ ...remote, type: 'company', sourceId: 'a' })).toBe(false);
  });

  test('the exact fallback and the scope scan keep the planner\'s plan', () => {
    const stmt = build({ ...remote, type: 'company', sourceId: 'a' }, { share: 0.2, chunks: 5_000 });
    expect(vectorAttemptFlags(stmt, { exact: true }).materialOff).toBe(false);
    expect(vectorAttemptFlags(stmt, { exact: false, scopeScan: true }).materialOff).toBe(false);
  });
});

interface PlanNode { 'Node Type': string; Plans?: PlanNode[] }
const nodeTypes = (node: PlanNode): string[] => [node['Node Type'], ...(node.Plans ?? []).flatMap(nodeTypes)];

for (const backend of testBackends()) describe(`remote type-filtered vector search (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 0;
  let model = '';
  const embedding = (i: number) => {
    const v = new Float32Array(dims);
    v[0] = 1; v[1] = i / PAGES;
    return v;
  };
  const PAGES = 1800;
  const opts = (): SearchOpts => ({ limit: 5, types: ['company'], excludePrivate: true });

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('../e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    const [col] = await engine.executeRaw<{ t: string }>(
      `SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`);
    dims = Number(/\((\d+)\)/.exec(col!.t)![1]);
    model = 'synthetic:test';
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
      SELECT CASE WHEN i % 3 = 0 THEN 'companies' ELSE 'people' END || '/example-' || lpad(i::text, 4, '0'), 'default',
             CASE WHEN i % 3 = 0 THEN 'company' ELSE 'person' END, 'Example ' || i, 'Synthetic body ' || i, '{}'::jsonb,
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(0, ${PAGES - 1}) i`);
    const pages = await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages ORDER BY slug');
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
      SELECT u.id, 0, u.slug, 'compiled_truth', $3, md5(u.slug), u.v::vector FROM unnest($1::int[], $2::text[], $4::text[]) AS u(id, v, slug)`,
      [pages.map(p => p.id), pages.map(p => `[${Array.from(embedding(Number(p.slug.slice(-4)))).join(',')}]`), model, pages.map(p => p.slug)]);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('../e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('returns the nearest pages of the type', async () => {
    const rows = await engine.searchVector(embedding(0), { ...opts(), embeddingColumn: { ...column, dimensions: dims, embeddingModel: model } });
    expect(rows.map(r => r.slug)).toEqual([0, 3, 6, 9, 12].map(i => `companies/example-${String(i).padStart(4, '0')}`));
  }, 60_000);

  if (backend === 'postgres') test('the joined attempt probes pages by key instead of materializing them', async () => {
    const plans: string[][] = [];
    const target = engine as unknown as { runVectorAttempt: (...args: unknown[]) => Promise<Record<string, unknown>[]> };
    const real = target.runVectorAttempt;
    type Run = (tx: { unsafe: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> }, sql: string, bound: unknown[]) => Promise<Record<string, unknown>[]>;
    target.runVectorAttempt = function (this: unknown, form, attempt, iterative, attemptOpts, run) {
      return real.call(this, form, attempt, iterative, attemptOpts, (async (tx, sql, bound) => {
        if (!(attempt as { exact: boolean }).exact) {
          await tx.unsafe(`SELECT set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true)`);
          const [row] = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${sql}`, bound);
          const plan = row!['QUERY PLAN'] as Array<{ Plan: PlanNode }> | string;
          plans.push(nodeTypes((typeof plan === 'string' ? JSON.parse(plan) as Array<{ Plan: PlanNode }> : plan)[0]!.Plan));
        }
        return (run as Run)(tx, sql, bound);
      }) as Run);
    };
    try {
      await engine.searchVector(embedding(0), { ...opts(), embeddingColumn: { ...column, dimensions: dims, embeddingModel: model } });
    } finally {
      target.runVectorAttempt = real;
    }
    expect(plans.length).toBeGreaterThan(0);
    expect(plans[0]).not.toContain('Materialize');
  }, 60_000);
});
