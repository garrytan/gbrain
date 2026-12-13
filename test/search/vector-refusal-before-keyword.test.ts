/**
 * Hybrid search starts its vector search before the keyword search and waits for it afterwards. A refused engine
 * capability that rejects the vector side while the keyword search is still running has no awaiting handler yet. It
 * must reach the caller at the later await and never be reported as an unhandled rejection: `gbrain serve` exits on
 * one. The engine double refuses searchVector at once and holds searchKeyword for a moment, so the order is fixed.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { basisEmbedding } from '../../src/eval/deterministic-embed.ts';

const DIM = 1536;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'The amberline fee is 10.' });
});
afterAll(async () => { if (engine) await engine.disconnect(); });

test('a vector refusal that lands before the keyword search ends reaches the caller and is never an unhandled rejection', async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: {} });
  const err = capabilityMissing('vector_search', 'searchVector');
  const realKeyword = engine.searchKeyword.bind(engine);
  let vectorCalls = 0;
  let keywordDone = false;
  engine.searchVector = async () => { vectorCalls++; throw err; };
  engine.searchKeyword = (async (...args: Parameters<typeof realKeyword>) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    const rows = await realKeyword(...args);
    keywordDone = true;
    return rows;
  }) as typeof engine.searchKeyword;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await expect(hybridSearch(engine, 'amberline fee', { limit: 5, useCache: false, queryEmbedFn: () => basisEmbedding(3, DIM) }))
      .rejects.toBe(err);
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    resetGateway();
  }
  // The refusal landed while the keyword search was still held.
  expect({ vectorCalls, keywordDone }).toEqual({ vectorCalls: 1, keywordDone: true });
  expect(unhandled).toEqual([]);
});
