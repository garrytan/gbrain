/**
 * The facts keyword document is built once per row, with each `to_tsvector` parsed once.
 *
 * Protects: `factsFtsDocumentRow` equals `factsFtsDocument` on every row (a one-word slug leaf, a leaf of no word or of
 * two, no slug) and parses the fact text and the slug leaf once each. The question-recall keyword arm orders its candidates by that per-row document, so no sort key of its plan
 * calls `to_tsvector`, and it pools the same facts.
 * Fails when: a ranking statement recomputes the document in its ORDER BY. On 420,000 synthetic facts, a question
 * whose one word 72,000 facts hold took 1,728 ms in that statement (the document twice per candidate, each parsing
 * the fact text twice), against 569 ms with one document parsed once.
 * Seams: the statement `collectFactCandidates` sends is recorded through the engine's transaction and EXPLAINed
 * (VERBOSE) on the same engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
// A namespace import: before this change the module has no factsFtsDocumentRow, and its tests fail rather than the file.
import * as fts from '../src/core/fts-language.ts';
import { collectFactCandidates } from '../src/core/search/fact-relevance.ts';
import { testBackends } from './helpers/test-backends.ts';

interface Captured { sql: string; params: unknown[] }
interface PlanNode { 'Node Type': string; 'Sort Key'?: string[]; Plans?: PlanNode[] }

const FACTS: Array<[string | null, string]> = [
  ['people/alice-example', 'Alice Example leads the roadmap review.'],
  ['people/alice-example', 'Alice prefers written roadmap notes.'],
  ['companies/acme-example', 'Acme Example ships the roadmap in March.'],
  ['companies/acme', 'Acme roadmap and budget were approved.'],
  [null, 'The roadmap meeting moved to Tuesday.'],
  ['people/bob', 'Bob owns the budget.'],
  ['notes/q3-plan', 'The Q3 plan lists the roadmap items.'],
  // A slug leaf of no word (a stopword) and of two words take the document's other branch.
  ['people/the-example', 'The band plays the roadmap song.'],
  ['people/o_brien-example', 'O Brien drafts the roadmap.'],
];

/** An engine whose transactions record every facts statement they run. */
function recording(engine: BrainEngine, into: Captured[]): BrainEngine {
  const begin = engine.transaction.bind(engine);
  return Object.assign(Object.create(engine), {
    transaction: <T>(fn: (tx: BrainEngine) => Promise<T>) => begin(async (tx: BrainEngine) => {
      const exec = tx.executeRaw.bind(tx) as (sql: string, params?: unknown[], opts?: unknown) => Promise<unknown>;
      return fn(Object.assign(Object.create(tx), {
        executeRaw: (sql: string, params?: unknown[], opts?: unknown) => {
          if (/FROM facts f\b/.test(sql)) into.push({ sql, params: params ?? [] });
          return exec(sql, params, opts);
        },
      }) as BrainEngine);
    }),
  }) as BrainEngine;
}

for (const backend of testBackends()) describe(`facts keyword document per row (${backend})`, () => {
  let engine: BrainEngine;
  const scope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
  const opts = { depth: { keyword: 50, cosine: 50, entity: 3 } };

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
    for (const [slug, fact] of FACTS) {
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence) VALUES ('default', $1, $2, 'fact', 'test', 'private', 1)",
        [slug, fact],
      );
    }
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('the per-row document equals the index document on every row, parsing each vector once', async () => {
    expect(typeof fts.factsFtsDocumentRow).toBe('function');
    expect((fts.factsFtsDocumentRow('f', 'x').match(/to_tsvector\(/g) ?? []).length).toBe(2);
    expect((fts.factsFtsDocument('f').match(/to_tsvector\(/g) ?? []).length).toBe(4);
    const rows = await engine.executeRaw<{ id: number; a: string; b: string }>(
      `SELECT f.id, (${fts.factsFtsDocument('f')})::text AS a, fd.d::text AS b FROM facts f CROSS JOIN LATERAL ${fts.factsFtsDocumentRow('f', 'fd')} ORDER BY f.id`,
    );
    expect(rows.length).toBe(FACTS.length);
    for (const r of rows) expect(r.b).toBe(r.a);
  });

  test('the question-recall keyword arm orders by the per-row document and pools the same facts', async () => {
    const captured: Captured[] = [];
    const plain = await collectFactCandidates(engine, 'What is on the roadmap?', scope, null, opts as never);
    const recorded = await collectFactCandidates(recording(engine, captured), 'What is on the roadmap?', scope, null, opts as never);
    expect(plain.candidates.length).toBeGreaterThan(0);
    expect(recorded.candidates.map(c => c.id)).toEqual(plain.candidates.map(c => c.id));
    const keyword = captured.find(c => /ts_rank_cd\(/.test(c.sql));
    expect(keyword, 'no keyword statement was recorded').toBeDefined();
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (VERBOSE, FORMAT JSON) ${keyword!.sql}`, keyword!.params);
    const raw = row!['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
    const keys: string[] = [];
    const walk = (n: PlanNode) => { if (n['Sort Key']) keys.push(...n['Sort Key']); for (const c of n.Plans ?? []) walk(c); };
    walk(plan[0]!.Plan);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter(k => k.includes('to_tsvector')), 'sort keys that parse the fact text again').toEqual([]);
  }, 60_000);
});
