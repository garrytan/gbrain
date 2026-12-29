/**
 * #14686, with @helsinglight's reproduction: a remote `search` or `query`
 * keeps the page ranked first when the only pages that hold any of the
 * question's words hold one word each.
 *
 * A row the any-word retry found (`keyword_relaxed`) also carries
 * `keyword_hit`, so under `search.remote_page_cap` three such pages took the
 * three places and the page the reranker put first was left out. The cap is
 * off by default now and is set here, so both halves are covered: without it
 * and with it.
 *
 * Production serve-http app and a real token. The embedding and rerank
 * providers are deterministic in-process transports. Made-up text only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests, __setRerankTransportForTests } from '../src/core/ai/gateway.ts';
import { REMOTE_PAGE_CAP_KEY } from '../src/core/search/remote-page-cap.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { callTool, legacyToken, startServeHttp, type LiveServeHttp, type ToolResultWire } from './helpers/live-mcp-servers.ts';

const DIM = 1536;
const vec = (a: number, b: number) => Array.from({ length: DIM }, (_, i) => (i === 0 ? a : i === 1 ? b : 0));
const NEAR = vec(1, 0);
const MID = vec(0.5, 0.866);
const FAR = vec(0.05, 0.9987);

// No page holds all of the question's words. The answering page holds none of them.
const QUESTION = 'which person can wire cash from the business to shareholders';
const ANSWER = 'notes/answer';
const ONE_WORD = ['notes/one-word-1', 'notes/one-word-2', 'notes/one-word-3'];

const slugsOf = (out: ToolResultWire) => [...new Set((JSON.parse(out.content[0]!.text) as Array<{ slug: string }>).map(r => r.slug))];
const pageCap = (out: ToolResultWire) => ((out._meta as { retrieval?: { page_cap?: unknown } } | undefined)?.retrieval?.page_cap);

describe('a question whose words are spread one per page, over MCP', () => {
  let engine: BrainEngine;
  let serve: LiveServeHttp;
  let token: string;
  let oneWordScore = 0.2;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    const pages: Array<[string, string, number[]]> = [
      [ANSWER, 'Decision. Only the finance lead transfers funds from the firm to private accounts.', NEAR],
      [ONE_WORD[0]!, 'Shareholders agenda for the spring meeting.', FAR],
      [ONE_WORD[1]!, 'Wire fraud awareness training.', FAR],
      [ONE_WORD[2]!, 'Petty cash box rules for the kitchen.', FAR],
    ];
    // Enough other pages that the one-word pages are outside the vector arm's pool, as on a real brain.
    for (let i = 0; i < 150; i++) pages.push([`notes/filler-${i}`, `Filler page number ${i} about gardening and weather.`, MID]);
    for (const [slug, text, v] of pages) {
      await engine.putPage(slug, { type: 'note', title: slug.split('/')[1]!, compiled_truth: text, timeline: '' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', embedding: new Float32Array(v), modality: 'text' }]);
    }
    resetGateway();
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'vk-test' } } as never);
    __setEmbedTransportForTests(async (args: { values: unknown[] }) => ({ embeddings: args.values.map(() => NEAR) }) as never);
    __setRerankTransportForTests(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      const score = (d: string) => d.includes('finance lead') ? 0.95 : /Shareholders agenda|Wire fraud|Petty cash/.test(d) ? oneWordScore : 0.1;
      const scored = body.documents.map((d, index) => ({ index, relevance_score: score(d) })).sort((a, b) => b.relevance_score - a.relevance_score);
      return new Response(JSON.stringify({ data: scored }), { status: 200 });
    });
    serve = await startServeHttp(engine, { surface: 'full' });
    token = await legacyToken(engine, ['read']);
  }, 600_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    __setRerankTransportForTests(null);
    resetGateway();
    await serve?.close();
    await engine?.disconnect();
  }, 60_000);

  for (const tool of ['search', 'query'] as const) {
    const base = tool === 'query' ? { expand: false } : {};
    const ask = (extra: Record<string, unknown> = {}) => callTool(serve.base, token, tool, { query: QUESTION, ...base, ...extra });

    test(`${tool}: the answering page is first with a limit, without one, and under a cap of 3`, async () => {
      oneWordScore = 0.2;
      expect(slugsOf(await ask({ limit: 25 }))[0]).toBe(ANSWER);
      const open = await ask();
      expect({ first: slugsOf(open)[0], page_cap: pageCap(open) }).toEqual({ first: ANSWER, page_cap: undefined });
      await engine.setConfig(REMOTE_PAGE_CAP_KEY, '3');
      try {
        const capped = await ask();
        expect({ first: slugsOf(capped)[0], pages: slugsOf(capped).length }).toEqual({ first: ANSWER, pages: 3 });
      } finally { await engine.unsetConfig(REMOTE_PAGE_CAP_KEY); }
    }, 180_000);

    test(`${tool}: the same when the reranker scores the one-word pages below every other page`, async () => {
      oneWordScore = 0.01;
      await engine.setConfig(REMOTE_PAGE_CAP_KEY, '3');
      try { expect(slugsOf(await ask())[0]).toBe(ANSWER); } finally { await engine.unsetConfig(REMOTE_PAGE_CAP_KEY); }
    }, 180_000);
  }
});
