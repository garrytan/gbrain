/**
 * #14616 on Postgres: the walk of the vector index can stop long before its window is full, with pages enough to fill the
 * answer and the nearest ones not among them. The answer is then the exact scan's.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { VectorPoolAttempt } from '../../src/core/search/vector-pool.ts';
import type { VectorPoolMeta } from '../../src/core/types.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const DIM = 160, MODEL = 'test:short-window', LIMIT = 6;
const column = { name: 'embedding', type: 'vector' as const, dimensions: DIM, embeddingModel: MODEL };
/** A unit vector at cosine `cos` to the query (axis 0), the rest of it along `axis`. */
const at = (cos: number, axis: number): Float32Array => {
  const v = new Float32Array(DIM);
  v[0] = cos;
  v[axis] = Math.sqrt(1 - cos * cos);
  return v;
};

(hasDatabase() ? describe : describe.skip)('#14616 a short vector window on Postgres', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await engine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding');
    await engine.executeRaw(`ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(${DIM})`);
    await engine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    // Five far pages; a page of 120 near chunks, five of which lie toward a far page each; eight pages just behind it.
    const pages: Array<[string, Float32Array[]]> = [
      ...Array.from({ length: 5 }, (_, i): [string, Float32Array[]] => [`notes/far-${i}`, [at(0, 1 + i)]]),
      ['notes/dense', Array.from({ length: 120 }, (_, i) => at(0.7 - i * 0.0005, 1 + i))],
      ...Array.from({ length: 8 }, (_, i): [string, Float32Array[]] => [`notes/near-${i}`, [at(0.6 - i * 0.001, 130 + i)]]),
    ];
    for (const [slug, vectors] of pages) {
      const [page] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
        VALUES ($1, 'default', 'note', $1, 'body', '{}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4) RETURNING id`, [slug]);
      for (const [i, vector] of vectors.entries()) await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
        VALUES ($1, $2, $3, 'compiled_truth', $4, md5($3), $5::vector)`, [page!.id, i, `chunk ${slug} ${i}`, MODEL, `[${[...vector].join(',')}]`]);
    }
    await engine.executeRaw('ANALYZE');
  }, 120_000);
  afterAll(async () => { await close?.(); });

  test('a full page from it gives way to the nearest pages', async () => {
    const kinds: string[] = [], metas: VectorPoolMeta[] = [];
    const inner = engine as unknown as { runVectorAttempt: (forms: unknown, attempt: VectorPoolAttempt, ...rest: unknown[]) => Promise<Record<string, unknown>[]> };
    const original = inner.runVectorAttempt;
    inner.runVectorAttempt = function (forms, attempt, ...rest) {
      kinds.push(attempt.indexWalk ? 'walk' : attempt.exact ? 'exact' : 'pool');
      return original.call(this, forms, attempt, ...rest);
    };
    const query = at(1, 1);
    const rows = await engine.searchVector(query, { limit: LIMIT, embeddingColumn: column, onVectorPoolMeta: meta => metas.push(meta) });
    expect(rows.map(row => row.slug)).toEqual(['notes/dense', ...Array.from({ length: 5 }, (_, i) => `notes/near-${i}`)]);
    expect(kinds).toEqual(['walk', 'pool', 'exact']);
    expect(metas).toEqual([]);
  }, 60_000);
});
