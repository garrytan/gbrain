/**
 * The embed backfill estimate adds the context wrapper (`buildContextualPrefix`) each wrappable chunk is embedded
 * with, per page, for pages that carry a contextual-retrieval mode (the master 0dd1ac29 behaviour, now read through
 * the typed `sumEmbedBackfillChars` member so a Rust brain gives the same sums).
 * Protects: `wrapper_pages` lists only live pages with a mode and at least one counted non-`fenced_code` chunk; a
 * `none` mode adds no wrapper; the estimate is the plain characters plus prefix length times wrappable chunks.
 * Seams: PGLite; the pricing override in the config table.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { estimateEmbedBackfillUsd } from '../src/core/embed-consent.ts';
import { buildContextualPrefix } from '../src/core/embedding-context.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { resetGateway(); await engine.disconnect(); });

const put = async (slug: string, title: string, chunks: Array<{ text: string; source: 'compiled_truth' | 'fenced_code' }>, mode: string | null) => {
  await engine.putPage(slug, { type: 'note', title, compiled_truth: 'body', timeline: '' });
  await installFixtureChunks(engine, slug, chunks.map((c, i) => ({ chunk_index: i, chunk_text: c.text, chunk_source: c.source, token_count: 1 })));
  if (mode) await engine.executeRaw('UPDATE pages SET contextual_retrieval_mode = $2 WHERE slug = $1', [slug, mode]);
};

test('wrapper_pages lists only pages with a wrapping mode and wrappable chunks, and the estimate adds their prefix', async () => {
  await put('a/titled', 'Titled', [{ text: 'abc', source: 'compiled_truth' }, { text: 'def', source: 'fenced_code' }, { text: 'gh', source: 'compiled_truth' }], 'title');
  await put('a/none', 'None', [{ text: 'abc', source: 'compiled_truth' }], 'none');
  await put('a/unset', 'Unset', [{ text: 'abc', source: 'compiled_truth' }], null);
  await put('a/fence', 'Fence', [{ text: 'xyz', source: 'fenced_code' }], 'title');
  const sums = await engine.sumEmbedBackfillChars(null, false);
  expect(sums.chunk_chars).toBe(8 + 3 + 3 + 3);
  expect(sums.wrapper_pages).toEqual([
    { title: 'Titled', mode: 'title', wrappable: 2 },
    { title: 'None', mode: 'none', wrappable: 1 },
  ]);
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });
  const usd = await estimateEmbedBackfillUsd(engine, {});
  const prefix = buildContextualPrefix('Titled', null)?.length ?? 0;
  const chars = sums.chunk_chars + prefix * 2 + sums.chunkless_chars;
  const { estimateCostFromChars, lookupEmbeddingPrice } = await import('../src/core/embedding-pricing.ts');
  const price = lookupEmbeddingPrice('openai:text-embedding-3-small');
  expect(price.kind).toBe('known');
  expect(usd).toBe(estimateCostFromChars(chars, price.kind === 'known' ? price.pricePerMTok : 0));
});
