/**
 * Three callers pass a nullable source parameter ($1, NULL for the whole brain) to the embedding withdrawal check as
 * notWithdrawnEmbeddingFactSql('fp', { sourceParam: '$1' }): doctor's fact_take_vectors census
 * (commands/doctor/checks/vector-coverage.ts), readOversizedStaleFacts (core/facts/embedding-identity.ts) and the
 * migration worst case's fact batches (core/embedding-migration-worst-case.ts eachStaleFactBatch). Two wrong wirings
 * stayed green before these tests:
 * - `{ sourceIdExpr: '$1' }` instead: with $1 = NULL every withdrawal test compares a source with NULL, so a whole-brain
 *   run counts, lists and prices withdrawn facts. The whole-brain cases below catch it.
 * - no option at all: the result is the same, but a source-scoped run hashes, or under low work_mem replays per fact,
 *   every source's withdrawals. The scoped low-work_mem cases below catch it for the two callers that take a source.
 *   The worst-case batches always pass $1 = NULL, so there only the rendered-SQL check sees it.
 * Each caller's SQL is also checked to carry the shared helper's scoped form. Both backends (Postgres through the e2e twin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { factTakeVectorsEntry } from '../src/commands/doctor/checks/vector-coverage.ts';
import { notWithdrawnEmbeddingFactSql, readOversizedStaleFacts } from '../src/core/facts/embedding-identity.ts';
import { listOversizedStaleFacts } from '../src/core/engine-sql/part7b-71b.ts';
import { planMigrationWorstCase } from '../src/core/embedding-migration-worst-case.ts';
import { planEmbeddingMigration } from '../src/core/embedding-migration.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { testBackends } from './helpers/test-backends.ts';

const MODEL = 'openai:text-embedding-3-small';
const OTHER = 'srcparam-other';
const SCOPED_FIX = notWithdrawnEmbeddingFactSql('fp', { sourceParam: '$1' });

/** Which caller each captured statement belongs to. */
const CALLERS = {
  doctor: (sql: string) => sql.includes('count(*) FILTER (WHERE f.embedding IS NULL)'),
  // Not 'octet_length(f.fact) >' alone: doctor's census carries that too, in its partially-embedded count.
  // The oversized member numbers its binds at render (sqlFragment), so no placeholder number is matched here.
  oversized: (sql: string) => sql.includes('SELECT f.id::text, f.source_id, f.source_markdown_slug AS slug, f.fact FROM facts f'),
  worstCase: (sql: string) => sql.includes('ORDER BY f.source_id, f.id'),
};

interface Call { sql: string; params: unknown[]; rows: Record<string, unknown>[] }

/** `engine` with executeRaw recorded; every other member is the engine's own. */
function recording(engine: BrainEngine, calls: Call[]): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'executeRaw') {
        return async (sql: string, params?: unknown[]) => {
          const rows = await target.executeRaw<Record<string, unknown>>(sql, params as never);
          calls.push({ sql, params: params ?? [], rows });
          return rows;
        };
      }
      // The oversized read is a typed member now; run its statement through the same recorded executeRaw.
      if (key === 'listOversizedStaleFacts') {
        return (opts: Parameters<typeof listOversizedStaleFacts>[1]) => listOversizedStaleFacts(async <R>(sql: string, params?: unknown[]) => {
          const rows = await target.executeRaw<Record<string, unknown>>(sql, params as never);
          calls.push({ sql, params: params ?? [], rows });
          return rows as R[];
        }, opts);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function only(calls: Call[], caller: keyof typeof CALLERS): Call {
  const matched = calls.filter(c => CALLERS[caller](c.sql));
  expect(matched.length).toBeGreaterThan(0);
  for (const other of Object.keys(CALLERS) as Array<keyof typeof CALLERS>) {
    if (other !== caller) expect(CALLERS[other](matched[0]!.sql)).toBe(false);
  }
  return matched[0]!;
}

for (const backend of testBackends()) describe(`callers of the scoped embedding withdrawal check (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 0;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    dims = (await readFactsEmbeddingDim(engine)).dims!;
    await engine.setConfig('embedding_model', MODEL);
    await engine.setConfig('embedding_dimensions', String(dims));
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [OTHER]);
    // In a source the whole-brain runs do not name: one eligible fact, one withdrawn for every subject ('*', the keyed
    // arm) and one on a name with no page withdrawn under another subject (the unbacked arm). Saved first and
    // withdrawn after, so no insert guard expires them.
    const claims: Array<[string, string | null, string | null]> = [
      ['an eligible whole brain claim in the other source', 'notes/carol-example', null],
      ['a whole brain claim withdrawn for every subject', 'notes/dave-example', null],
      ['a whole brain claim on a name with no page', null, 'ghost-whole-brain-example'],
    ];
    for (const [claim, slug, entity] of claims) {
      await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, visibility, source_markdown_slug, entity_slug)
        VALUES ($1, $2, 'fact', 'notes', 'world', $3, $4)`, [OTHER, claim, slug, entity]);
    }
    for (const [subject, claim] of [['*', claims[1]![0]], ['people/someone-else-example', claims[2]![0]]]) {
      await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
        VALUES ($1, 'world', $2, gbrain_fact_fingerprint($3))`, [OTHER, subject, claim]);
    }
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') {
      const { teardownDB } = await import('./e2e/helpers.ts');
      await teardownDB();
    } else await engine?.disconnect();
  });

  const doctor = async (target: BrainEngine, sourceId?: string) => (await factTakeVectorsEntry.run(
    { engine: target, orphanRatioSourceId: sourceId, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[])[0]!;
  const worstCasePlan = () => planEmbeddingMigration(engine, { to: MODEL, dim: dims, fromModel: MODEL, fromDims: dims });

  test('doctor fact_take_vectors on the whole brain leaves out the withdrawn facts of another source', async () => {
    const calls: Call[] = [];
    const check = await doctor(recording(engine, calls));
    expect(only(calls, 'doctor').params[0]).toBeNull();
    const other = (check.details as { by_source: Array<{ source_id: string; facts_stale: number }> }).by_source.find(r => r.source_id === OTHER);
    expect(other?.facts_stale).toBe(1);
  });

  test('readOversizedStaleFacts on the whole brain leaves out the withdrawn facts of another source', async () => {
    const calls: Call[] = [];
    const listed = await readOversizedStaleFacts(recording(engine, calls), { model: MODEL, dims, maxTokens: 3 });
    expect(only(calls, 'oversized').params[0]).toBeNull();
    const facts = only(calls, 'oversized').rows.filter(r => r.source_id === OTHER).map(r => r.fact);
    expect(facts).toEqual(['an eligible whole brain claim in the other source']);
    expect(listed.filter(r => r.source_id === OTHER)).toHaveLength(1);
  });

  test('the migration worst case prices no withdrawn fact of another source', async () => {
    const calls: Call[] = [];
    await planMigrationWorstCase(recording(engine, calls), await worstCasePlan());
    const batches = calls.filter(c => CALLERS.worstCase(c.sql));
    expect(batches.length).toBeGreaterThan(0);
    for (const batch of batches) expect(batch.params[0]).toBeNull();
    const facts = batches.flatMap(c => c.rows).filter(r => r.source_id === OTHER).map(r => r.fact);
    expect(facts).toEqual(['an eligible whole brain claim in the other source']);
  });

  test('each caller sends the shared check in its nullable-source form, tied to the same $1 as its source filter', async () => {
    const calls: Call[] = [];
    const target = recording(engine, calls);
    await doctor(target, OTHER);
    await readOversizedStaleFacts(target, { sourceId: OTHER, model: MODEL, dims, maxTokens: 3 });
    await planMigrationWorstCase(target, await worstCasePlan());
    for (const caller of Object.keys(CALLERS) as Array<keyof typeof CALLERS>) {
      const call = only(calls, caller);
      // The oversized member renders one bind per use, so its `$1` is compared with the bound value inlined: the check
      // and the source filter must carry the same value. The other callers still send the shared `$1` text.
      const sql = caller === 'oversized' ? call.sql.replace(/\$(\d+)/g, (_m, n: string) => JSON.stringify(call.params[Number(n) - 1])) : call.sql;
      const scopedFix = caller === 'oversized' ? SCOPED_FIX.replace(/\$1/g, JSON.stringify(OTHER)) : SCOPED_FIX;
      const source = caller === 'oversized' ? JSON.stringify(OTHER).replace(/[\\"]/g, '\\$&') : '\\$1';
      expect({ caller, scoped: sql.includes(scopedFix) }).toEqual({ caller, scoped: true });
      expect({ caller, outer: new RegExp(`\\(${source}::text IS NULL OR f\\.source_id ?= ?${source}\\)`).test(sql) }).toEqual({ caller, outer: true });
    }
  });

  /**
   * 150 stale facts on names with no page in `local`, 2500 withdrawals in another source, statistics fresh. Runs the
   * caller scoped to `local`, then re-runs its exact statement under EXPLAIN ANALYZE with work_mem too small to hash
   * the ledger, and returns the row counts of every repeated ledger read (Materialize replays and fact_withdrawals
   * rescans with loops > 1).
   */
  async function scopedReplays(local: string, run: (target: BrainEngine) => Promise<unknown>, caller: keyof typeof CALLERS): Promise<number[]> {
    const far = `${local}-far`;
    for (const s of [local, far]) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
    await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, visibility, entity_slug)
      SELECT $1, 'scoped claim number ' || n, 'fact', 'notes', 'world', 'ghost-scoped-' || n FROM generate_series(1, 150) n`, [local]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT $1, 'world', 'people/sample-' || n, gbrain_fact_fingerprint('far source claim ' || n) FROM generate_series(1, 2500) n`, [far]);
    await engine.executeRaw('ANALYZE facts');
    await engine.executeRaw('ANALYZE fact_withdrawals');
    const calls: Call[] = [];
    await run(recording(engine, calls));
    const { sql, params } = only(calls, caller);
    expect(params[0]).toBe(local);
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL work_mem = '64kB'`);
      return tx.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`, params as never);
    });
    return plan.map(r => String(Object.values(r)[0])).filter(l => /Materialize|\bon fact_withdrawals\b/.test(l))
      .map(l => l.match(/rows=(\d+) loops=(\d+)/)).filter(m => m && Number(m[2]) > 1).map(m => Number(m![1]))
      .filter(rows => rows > 0);
  }

  test('a source-scoped doctor census under low work_mem replays no withdrawal of another source per fact', async () => {
    expect(await scopedReplays('srcparam-doctor', target => doctor(target, 'srcparam-doctor'), 'doctor')).toEqual([]);
  });

  test('a source-scoped oversized-fact read under low work_mem replays no withdrawal of another source per fact', async () => {
    const local = 'srcparam-oversized';
    expect(await scopedReplays(local, target => readOversizedStaleFacts(target, { sourceId: local, model: MODEL, dims, maxTokens: 3 }), 'oversized')).toEqual([]);
  });
});
