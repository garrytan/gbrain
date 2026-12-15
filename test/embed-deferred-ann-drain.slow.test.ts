/**
 * #11762, end to end: the first `gbrain embed --stale` after an import on PGLite
 * (1,050 pages, nothing embedded, idx_chunks_embedding live) writes its vectors
 * without the HNSW index, then builds the index once. Slow: a real import and a
 * real drain through runEmbedCore with a stub embedding transport, which also
 * records whether the index exists while vectors are being written.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { annIndexValidity } from '../src/core/embedding-ann-build.ts';

const DIMS = 256;
const PAGES = 1050;
const INDEX = 'idx_chunks_embedding';
let engine: PGLiteEngine;
let indexDuringDrain: boolean | null | undefined;

beforeAll(async () => {
  resetGateway();
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    if (indexDuringDrain === undefined) indexDuringDrain = await annIndexValidity(engine, INDEX);
    return {
      embeddings: values.map((v, i) => Array.from({ length: DIMS }, (_, j) => Math.sin((v.length + i + 1) * (j + 1)))),
      usage: { tokens: values.length },
    };
  }) as never);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (let i = 0; i < PAGES; i++) {
    await importFromContent(engine, `notes/drain-${i}`, `---\ntitle: Drain ${i}\ntype: note\n---\nNote ${i} about the harbor ledger and topic ${i % 41}.\n`, { sourceId: 'default', noEmbed: true } as never);
  }
}, 600_000);

afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); resetGateway(); });

describe('first bulk embed on PGLite', () => {
  test('writes every vector without idx_chunks_embedding, then the index is valid again', async () => {
    expect(await annIndexValidity(engine, INDEX)).toBe(true);
    const error = console.error;
    console.error = () => {};
    let result;
    try { result = await runEmbedCore(engine, { stale: true, quiet: true }); }
    finally { console.error = error; }
    const [{ chunks, embedded }] = await engine.executeRaw<{ chunks: number; embedded: number }>(
      'SELECT count(*)::int AS chunks, count(embedding)::int AS embedded FROM content_chunks');
    expect(chunks).toBeGreaterThanOrEqual(PAGES);
    expect(result.embedded).toBe(chunks);
    expect(embedded).toBe(chunks);
    expect(indexDuringDrain).toBeNull();
    expect(await annIndexValidity(engine, INDEX)).toBe(true);
    expect(await engine.getConfig('embed.deferred_ann_indexes')).toBeNull();
  }, 600_000);
});
