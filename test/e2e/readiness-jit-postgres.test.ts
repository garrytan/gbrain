/**
 * The counts search adds while projections are pending (pending pages by class, and the upgrade rebuild's progress)
 * run with JIT off (`executeRaw({ jitOff: true })`): the class's subplans and a remote caller's visibility subplans
 * lift their estimates past `jit_above_cost`, and on a large brain the compilation cost more than a second on every
 * search. The embedding-held count, which runs on every search and prices low, stays a plain statement, so a search
 * on a ready brain pays no extra statements. The plan assertions run on a one-connection engine whose session sets
 * `jit_above_cost = 0`, so every statement that keeps JIT on compiles and shows a `JIT` block: the control proves
 * the assertion can fail.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { countEmbeddingHeld, countPendingProjections, countProjectionRebuild, type CoverageRelevance } from '../../src/core/search/retrieval-coverage.ts';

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
        expect(statement.opts).toEqual({ jitOff: true });
        expect(await hasJit(reader, statement, statement.opts)).toBe(false);
        expect(await hasJit(reader, statement)).toBe(true);
      }
      expect(await reader.executeRaw(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('the embedding-held count on every search stays one plain statement', async () => {
    const reader = await oneConnection(['SET jit = on']);
    try {
      const statements = await capture(reader, async spy => expect(await countEmbeddingHeld(spy, scope, relevance)).not.toBeNull());
      expect(statements.length).toBe(1);
      expect(statements[0]!.opts).toBeUndefined();
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('countPendingProjections matches partial index idx_pages_projection_waiting and computes projection class once per row', async () => {
    const reader = await oneConnection(['SET jit = off', 'SET enable_seqscan = off']);
    try {
      const statements = await capture(reader, async spy => expect(await countPendingProjections(spy, scope, relevance)).not.toBeNull());
      expect(statements.length).toBe(1);
      const sql = statements[0]!.sql;
      expect(sql).toContain('CROSS JOIN LATERAL (SELECT');
      expect(sql).toContain("cls.class NOT IN ('protected','archived')");
      const { projectionClassSql } = await import('../../src/core/page-state/projection-class.ts');
      const classExpr = projectionClassSql('p', 's');
      expect(sql.split(classExpr).length - 1).toBe(1);
      const plan = (await reader.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, statements[0]!.params))
        .map(r => r['QUERY PLAN'])
        .join('\n');
      expect(plan).toContain('idx_pages_projection_waiting');
    } finally { await reader.disconnect(); }
  }, 60_000);
});
