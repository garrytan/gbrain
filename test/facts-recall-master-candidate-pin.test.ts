/**
 * Master candidate-pool SQL pin for RULE1 F22/23, G26/27 and H30–34.
 *
 * The recall readers moved these raw callers into engine-sql. This pin holds
 * the bounded candidate CTEs, source filtering, projection order and binds
 * that exact master uses while deliberately leaving the current ANN wrapper
 * and shared pool policy outside this correction.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements() };
}

const scope = { sourceIds: ['s1', 's2'], worldOnly: false, excludePrivate: false } as never;
const slots = [
  { source_id: 's1', entity_slug: 'people/alice', dimension: 'location' },
  { source_id: 'out-of-scope', entity_slug: 'people/bob', dimension: 'employer' },
];
const pairs = [
  { source_id: 's1', entity_slug: 'people/alice' },
  { source_id: 'out-of-scope', entity_slug: 'people/bob' },
];

function candidateSql(sql: string): string {
  const at = sql.indexOf('WITH cand AS MATERIALIZED (');
  expect(at).toBeGreaterThanOrEqual(0);
  return sql.slice(at, sql.indexOf('\n     SELECT ', at));
}

describe('facts recall master candidate SQL pin', () => {
  test('slot reader keeps master-bounded candidates, scoped binds, and value projection', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listSlotRows(scope, slots);
    const [slot] = statements();
    expect(slot).toBeDefined();

    expect(candidateSql(slot!.text)).toBe(`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($6::text[]) AND f.entity_slug = ANY($7::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND COALESCE(source, '') LIKE 'cli:extract-conversation-facts%' AND f.source != ALL($2::text[])
         AND f.dimension = ANY($8::text[])
         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($3::text[], $4::text[], $5::text[]))
     )`);
    expect(slot!.text).toContain('SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash FROM cand f');
    expect(slot!.params.slice(2)).toEqual([
      ['s1'], ['people/alice'], ['location'], ['s1'], ['people/alice'], ['location'],
    ]);
  });

  test('cue reader keeps master-bounded candidates, scoped binds, and value projection', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listCallOffCueFacts(scope, pairs);
    const [cue] = statements();
    expect(cue).toBeDefined();

    expect(candidateSql(cue!.text)).toBe(`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($6::text[]) AND f.entity_slug = ANY($7::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($4::text[], $5::text[]))
         AND f.fact ~* $3
     )`);
    expect(cue!.text).toContain('SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash FROM (SELECT f.*');
    expect(cue!.params.slice(2)).toEqual([
      '\\m(retract(s|ed|ing|ion)?|disregard|scratch that|i misspoke|i was wrong|not what (i|we) (posted|said|wrote)|ignore (the|my|that|what)|rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned)\\M',
      ['s1'], ['people/alice'], ['s1'], ['people/alice'], 50,
    ]);
  });

  test('nearest preserves the ANN wrapper and master value projection', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listNearestFacts({
      scope,
      vector: { literal: '[0,0.1]', type: 'halfvec', model: 'model', dims: 2 },
      declared: false,
      limit: 4,
    });
    const [nearest] = statements();
    expect(nearest).toBeDefined();
    expect(nearest!.text).toContain('f.dimension, f.value, f.value_hash, f.similarity FROM (');
    expect(nearest!.text).toContain('f.dimension, f.value, f.value_hash, CASE WHEN');
    expect(nearest!.text).toContain('f.embedding <=> $4::halfvec AS distance FROM facts f');
    expect(nearest!.text).toContain('ORDER BY f.embedding <=> $9::halfvec LIMIT $10) f\n       ORDER BY f.distance, f.id');
    expect(nearest!.params).toEqual(['model', 2, '[0,0.1]', '[0,0.1]', ['s1', 's2'], expect.any(Array), 'model', 2, '[0,0.1]', 4]);
  });
});
