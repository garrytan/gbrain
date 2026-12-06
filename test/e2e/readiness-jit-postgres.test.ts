/**
 * The counts search adds while projections are pending (pending pages by class, and the upgrade rebuild's progress)
 * run with JIT off (`executeRaw({ jitOff: true })`): the class's subplans and a remote caller's visibility subplans
 * lift their estimates past `jit_above_cost`, and on a large brain the compilation cost more than a second on every
 * search. The embedding-held count, which runs on every search and prices low, stays a plain statement, so a search
 * on a ready brain pays no extra statements. The plan assertions run on a one-connection engine whose session sets
 * `jit_above_cost = 0`, so every statement that keeps JIT on compiles and shows a `JIT` block: the control proves
 * the assertion can fail.
 *
 * On the Rust engine trunk the counts are typed engine members. The pending, held and rebuild members take the engine's
 * own `executeRaw`, so the spy on it sees their statements through the member. The capped counts also pass a statement
 * timeout and an unnamed-statement option, so the held count is checked for the absence of `jitOff`, not for no options.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { countPendingProjections, countProjectionRebuild, type CoverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import { countEmbeddingHeldPages } from '../../src/core/engine-sql/retrieval-coverage.ts';

const url = process.env.DATABASE_URL!;
type Raw = { sql: string; params: unknown[]; opts?: { jitOff?: boolean } };

async function oneConnection(settings: string[]): Promise<PostgresEngine> {
  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: url, poolSize: 1 });
  for (const setting of settings) await engine.executeRaw(setting);
  return engine;
}

async function hasJit(engine: PostgresEngine, raw: Raw, opts?: { jitOff?: boolean }): Promise<boolean> {
  const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${raw.sql}`, raw.params, opts);
  return JSON.stringify(row!['QUERY PLAN']).includes('"JIT"');
}

async function capture(engine: PostgresEngine, count: (spy: PostgresEngine) => Promise<unknown>): Promise<Raw[]> {
  const statements: Raw[] = [];
  const execute = engine.executeRaw.bind(engine);
  const spy = Object.assign(Object.create(engine), {
    executeRaw: (sql: string, params?: unknown[], opts?: Raw['opts']) => {
      statements.push({ sql, params: params ?? [], opts });
      return execute(sql, params, opts);
    },
  }) as PostgresEngine;
  await count(spy);
  return statements;
}

const scope = { sourceId: 'default', excludePrivate: true };
const relevance: CoverageRelevance = { all: false, types: ['note'], patterns: ['jit'], pageIds: [], exactTopPageId: null, imageArm: false };

(hasDatabase() ? describe : describe.skip)('search readiness counts without JIT (Postgres)', () => {
  beforeAll(async () => {
    const engine = await setupDB();
    for (const slug of ['notes/jit-alpha', 'notes/jit-beta']) {
      await importFromContent(engine, slug, serializeMarkdown({}, `${slug} body`, '', { type: 'note', title: slug, tags: [] }), { noEmbed: true, forceRechunk: true });
    }
  }, 120_000);
  afterAll(async () => { await teardownDB(); });

  test('the pending and rebuild counts show no JIT block; with JIT on they do', async () => {
    const reader = await oneConnection(['SET jit = on', 'SET jit_above_cost = 0']);
    try {
      const statements = [
        ...await capture(reader, async spy => expect(await countPendingProjections(spy, scope, relevance)).not.toBeNull()),
        ...await capture(reader, spy => countProjectionRebuild(spy, scope)),
      ];
      expect(statements.length).toBe(2);
      for (const statement of statements) {
        // The pending count also carries its statement timeout and unnamed-statement option (capped counts); the rebuild read only jitOff.
        expect(statement.opts?.jitOff).toBe(true);
        expect(await hasJit(reader, statement, statement.opts)).toBe(false);
        expect(await hasJit(reader, statement)).toBe(true);
      }
      expect(await reader.executeRaw(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('the embedding-held count on every search stays one plain statement', async () => {
    const reader = await oneConnection(['SET jit = on']);
    try {
      const statements = await capture(reader, async spy => expect(await countEmbeddingHeldPages(spy.executeRaw.bind(spy), scope, relevance)).not.toBeNull());
      expect(statements.length).toBe(1);
      expect(statements[0]!.opts?.jitOff).toBeUndefined();
      expect(await reader.countEmbeddingHeldPages(scope, relevance)).not.toBeNull();
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('countPendingProjections matches partial index idx_pages_projection_waiting and computes projection class once per row', async () => {
    const reader = await oneConnection(['SET jit = off', 'SET enable_seqscan = off']);
    try {
      const statements = await capture(reader, async spy => expect(await countPendingProjections(spy, scope, relevance)).not.toBeNull());
      expect(statements.length).toBe(1);
      const sql = statements[0]!.sql;
      expect(sql).toContain('OFFSET 0) cls');
      expect(sql).toContain("cls.class NOT IN ('protected','archived')");
      const { projectionClassSql } = await import('../../src/core/page-state/projection-class.ts');
      const classExpr = projectionClassSql('p', 's');
      expect(sql.split(classExpr).length - 1).toBe(1);
      // Seed pending image pages inside a rolled-back transaction so EXPLAIN ANALYZE executes the
      // correlated image-chunk subplan and verifies OFFSET 0 fences cls.class to one evaluation per row.
      const rollbackSentinel = Symbol('rollback');
      type PlanNode = { 'Node Type': string; 'Alias'?: string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] };
      const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];
      let analyzed: { 'QUERY PLAN': Array<{ Plan: PlanNode }> } | undefined;
      let seededImages = 0;
      await reader.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL jit = off`);
        await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
        const updated = await tx.executeRaw<{ id: number }>(`UPDATE pages SET page_kind = 'image', text_projection_revision = NULL WHERE id IN (SELECT id FROM pages WHERE deleted_at IS NULL LIMIT 5) RETURNING id`);
        seededImages = updated.length;
        [analyzed] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, statements[0]!.params);
        throw rollbackSentinel;
      }).catch(e => { if (e !== rollbackSentinel) throw e; });
      expect(seededImages).toBeGreaterThan(0);
      const allNodes = flatten(analyzed!['QUERY PLAN'][0]!.Plan);
      expect(allNodes.some(n => n['Index Name'] === 'idx_pages_projection_waiting')).toBe(true);
      expect(allNodes.some(n => n['Node Type'] === 'Subquery Scan' && n['Alias'] === 'cls')).toBe(true);
      const chunkScans = allNodes.filter(n => n['Relation Name'] === 'content_chunks');
      expect(chunkScans.length).toBe(1);
      expect(chunkScans[0]!['Actual Loops'] ?? 0).toBeGreaterThan(0);
      expect(chunkScans[0]!['Actual Loops'] ?? 0).toBeLessThanOrEqual(seededImages);
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('countPendingProjections keeps idx_pages_projection_waiting after stale pg_statistic survives TRUNCATE', async () => {
    const reader = await oneConnection(['SET jit = off', 'SET enable_seqscan = off']);
    type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: PlanNode[] };
    const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];
    const poisonCases: Array<{ name: string; poison: () => Promise<void> }> = [
      {
        name: 'non-default source MCVs',
        poison: async () => {
          await reader.executeRaw("INSERT INTO sources(id, name) VALUES ('source-other', 'source-other') ON CONFLICT DO NOTHING");
          await reader.executeRaw(
            "INSERT INTO pages(source_id, slug, title, type, page_kind, compiled_truth, chunker_version, frontmatter) VALUES ('source-other', 'other-a', 'Other A', 'note', 'markdown', 'body', 999, '{}'::jsonb), ('source-other', 'other-b', 'Other B', 'note', 'markdown', 'body', 999, '{}'::jsonb)",
          );
          await reader.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision');
          await reader.executeRaw('ANALYZE pages; ANALYZE sources;');
        },
      },
      {
        name: 'all-pending default pages',
        poison: async () => {
          await reader.executeRaw(
            "INSERT INTO pages(source_id, slug, title, type, page_kind, compiled_truth, chunker_version, frontmatter, text_projection_revision) SELECT 'default', 'pending-' || i, 'Pending ' || i, 'note', 'markdown', 'body', 999, '{}'::jsonb, NULL FROM generate_series(1, 50) AS i",
          );
          await reader.executeRaw('ANALYZE pages; ANALYZE sources;');
        },
      },
    ];
    try {
      for (const { name, poison } of poisonCases) {
        await teardownDB();
        await setupDB();
        await poison();
        await teardownDB();
        const engine = await setupDB();
        for (const slug of ['notes/jit-alpha', 'notes/jit-beta']) {
          await importFromContent(engine, slug, serializeMarkdown({}, `${slug} body`, '', { type: 'note', title: slug, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
        const statements = await capture(reader, async spy => expect(await countPendingProjections(spy, scope, relevance)).not.toBeNull());
        expect(statements.length).toBe(1);
        const rollbackSentinel = Symbol('rollback');
        let analyzed: { 'QUERY PLAN': Array<{ Plan: PlanNode }> } | undefined;
        await reader.transaction(async tx => {
          await tx.executeRaw('SET LOCAL jit = off');
          await tx.executeRaw('SET LOCAL enable_seqscan = off');
          await tx.executeRaw("UPDATE pages SET page_kind = 'image', text_projection_revision = NULL WHERE id IN (SELECT id FROM pages WHERE deleted_at IS NULL LIMIT 5)");
          [analyzed] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.sql}`, statements[0]!.params);
          throw rollbackSentinel;
        }).catch(e => { if (e !== rollbackSentinel) throw e; });
        const allNodes = flatten(analyzed!['QUERY PLAN'][0]!.Plan);
        expect(allNodes.some(n => n['Index Name'] === 'idx_pages_projection_waiting'), name).toBe(true);
      }
    } finally {
      await reader.executeRaw("DELETE FROM sources WHERE id <> 'default'").catch(() => {});
      await reader.executeRaw('ANALYZE pages; ANALYZE sources;').catch(() => {});
      await reader.disconnect();
    }
  }, 60_000);
});
