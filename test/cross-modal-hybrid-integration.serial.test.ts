// Phase 1 integration test — hybridSearch cross-modal routing.
//
// Uses real PGLite + stubbed gateway fetch. Verifies the routing decisions
// from query-intent through hybrid.ts to engine.searchVector with the
// correct embeddingColumn.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { forgetImageVectorPresence } from '../src/core/search/image-vector-presence.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { seedImageChunk } from './helpers/image-chunk.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import {
  configureGateway,
  resetGateway,
} from '../src/core/ai/gateway.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';

let engine: PGLiteEngine;

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;
let fetchHandler: FetchHandler | null = null;
const origFetch = globalThis.fetch;
let fetchUrlsSeen: string[] = [];
let fetchBodiesSeen: any[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  forgetImageVectorPresence(engine);
  fetchHandler = null;
  fetchUrlsSeen = [];
  fetchBodiesSeen = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === 'string' ? url : url.toString();
    fetchUrlsSeen.push(u);
    if (init?.body) {
      try { fetchBodiesSeen.push(JSON.parse(init.body as string)); } catch { /* ignore */ }
    }
    if (!fetchHandler) {
      // Return a generic 1024-dim Voyage-shape response by default
      return new Response(JSON.stringify({
        data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }],
        model: 'voyage-multimodal-3',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return fetchHandler(u, init ?? {});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  resetGateway();
});

function configureBoth() {
  // Gateway needs BOTH text and multimodal models configured. Use a single
  // openai recipe stub for text — we won't hit it for image-only queries.
  configureGateway({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    env: {
      OPENAI_API_KEY: 'test-key',
      VOYAGE_API_KEY: 'voyage-test-key',
    },
  });
}

describe('hybridSearch cross-modal routing (Phase 1 integration)', () => {
  test("explicit crossModal: 'image' calls Voyage multimodal endpoint, NOT OpenAI", async () => {
    configureBoth();
    // Stub the Voyage multimodal endpoint with a deterministic 1024d vector.
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) {
        return new Response(JSON.stringify({
          data: [{ embedding: Array.from({ length: 1024 }, () => 0.5), index: 0 }],
          model: 'voyage-multimodal-3',
        }), { status: 200 });
      }
      // Fail OpenAI requests loudly so we catch wrong routing.
      throw new Error(`Unexpected fetch to OpenAI: ${url}`);
    };

    await seedImageChunk(engine);
    const results = await hybridSearch(engine, 'hackathon stuff', { crossModal: 'image', limit: 5 });
    expect(Array.isArray(results)).toBe(true);
    // Must have called the multimodal endpoint at least once.
    expect(fetchUrlsSeen.some(u => u.includes('multimodalembeddings'))).toBe(true);
    // Must NOT have called OpenAI embeddings.
    expect(fetchUrlsSeen.some(u => u.includes('api.openai.com') && u.includes('embeddings'))).toBe(false);
  });

  test('explicit crossModal: "image" threads inputType=query in Voyage body (D22-2)', async () => {
    configureBoth();
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) {
        return new Response(JSON.stringify({
          data: [{ embedding: Array.from({ length: 1024 }, () => 0.5), index: 0 }],
          model: 'voyage-multimodal-3',
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await seedImageChunk(engine);
    await hybridSearch(engine, 'any text', { crossModal: 'image', limit: 5 });
    const voyageBody = fetchBodiesSeen.find(b => b?.inputs?.[0]?.content?.[0]?.type === 'text');
    expect(voyageBody).toBeDefined();
    expect(voyageBody.input_type).toBe('query');
  });

  test('default crossModal=text query does NOT call Voyage multimodal', async () => {
    configureBoth();
    // Allow text embed to succeed via the default OpenAI fetch handler.
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) {
        throw new Error('Unexpected multimodal call for text-modality query');
      }
      // OpenAI text-embedding response shape: {data: [{embedding: [...]}]}
      return new Response(JSON.stringify({
        data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }],
        model: 'text-embedding-3-large',
      }), { status: 200 });
    };

    await hybridSearch(engine, 'what is founder mode', { limit: 5 });
    expect(fetchUrlsSeen.some(u => u.includes('multimodalembeddings'))).toBe(false);
  });

  test("'auto' is still accepted and means text", async () => {
    configureBoth();
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) {
        throw new Error('Unexpected multimodal call for auto-text-intent query');
      }
      return new Response(JSON.stringify({
        data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }],
        model: 'text-embedding-3-large',
      }), { status: 200 });
    };

    await hybridSearch(engine, 'what is founder mode', { crossModal: 'auto', limit: 5 });
    // Text route — multimodal never called.
    expect(fetchUrlsSeen.some(u => u.includes('multimodalembeddings'))).toBe(false);
  });

  test('words like photo, slide or "look like" never send a question to image search', async () => {
    configureBoth();
    await seedImageChunk(engine);
    await engine.putPage('notes/project-success', { type: 'note', title: 'Project success', compiled_truth: 'Success for this project is three teams using it weekly.' });
    await installFixtureChunks(engine, 'notes/project-success', [{ chunk_index: 0, chunk_text: 'Success for this project is three teams using it weekly.', chunk_source: 'compiled_truth' }]);
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) throw new Error('the caller asked for no image search');
      return new Response(JSON.stringify({ data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }], model: 'text-embedding-3-large' }), { status: 200 });
    };
    for (const q of ['What does success look like for this project?', 'show me photos from the hackathon', 'slide about project success']) {
      const rows = await hybridSearch(engine, q, { limit: 5 });
      if (q !== 'show me photos from the hackathon') expect(rows.map(r => r.slug)).toContain('notes/project-success');
    }
    expect(fetchUrlsSeen.some(u => u.includes('multimodalembeddings'))).toBe(false);
  });

  for (const crossModal of ['image', 'both'] as const) {
    test(`crossModal '${crossModal}' on a brain with no image embeddings searches text and says so`, async () => {
      configureBoth();
      await engine.putPage('notes/hackathon', { type: 'note', title: 'Hackathon', compiled_truth: 'Notes from the hackathon demo.' });
      await installFixtureChunks(engine, 'notes/hackathon', [{ chunk_index: 0, chunk_text: 'Notes from the hackathon demo.', chunk_source: 'compiled_truth' }]);
      fetchHandler = async (url) => {
        if (url.includes('multimodalembeddings')) throw new Error('nothing to search');
        return new Response(JSON.stringify({ data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }], model: 'text-embedding-3-large' }), { status: 200 });
      };
      let meta: { degraded?: Array<{ stage: string }> } | undefined;
      const rows = await hybridSearch(engine, 'hackathon demo', { crossModal, limit: 5, onMeta: m => { meta = m as typeof meta; } });
      expect(rows.map(r => r.slug)).toContain('notes/hackathon');
      expect((meta?.degraded ?? []).map(d => d.stage)).toContain('image_search_unavailable');
    });
  }

  test("crossModal 'image' keeps the order of the picture vectors and never asks the text reranker", async () => {
    configureBoth();
    await seedImageChunk(engine);
    await engine.putPage('media/lake', { type: 'note', title: 'Lake', compiled_truth: 'Lake.', timeline: '' });
    const [lake] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'media/lake'");
    const near = Array.from({ length: 1024 }, (_, i) => (i < 512 ? 0.5 : -0.4));
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, embedding_image)
      VALUES ($1, 1, 'lake', 'image_asset', 'image', $2::vector)`, [lake!.id, `[${near.join(',')}]`]);
    fetchHandler = async () => new Response(JSON.stringify({ data: [{ embedding: near, index: 0 }], model: 'voyage-multimodal-3' }), { status: 200 });
    let asked = 0;
    const rows = await hybridSearch(engine, 'team at the lake', {
      crossModal: 'image', limit: 5,
      reranker: { enabled: true, topNIn: 10, topNOut: null, rerankerFn: async ({ documents }) => { asked++; return documents.map((d, index) => ({ index, relevanceScore: d.includes('hackathon') ? 0.9 : 0.1 })); } },
    });
    expect(rows.map(r => r.slug)).toEqual(['media/lake', 'media/hackathon-photo']);
    expect(asked).toBe(0);
  });

  test("'both' mode hits BOTH endpoints in parallel", async () => {
    configureBoth();
    let textCalled = 0;
    let voyageCalled = 0;
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) {
        voyageCalled++;
        return new Response(JSON.stringify({
          data: [{ embedding: Array.from({ length: 1024 }, () => 0.3), index: 0 }],
          model: 'voyage-multimodal-3',
        }), { status: 200 });
      }
      textCalled++;
      return new Response(JSON.stringify({
        data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }],
        model: 'text-embedding-3-large',
      }), { status: 200 });
    };

    await seedImageChunk(engine);
    await hybridSearch(engine, 'anything', { crossModal: 'both', limit: 5 });
    expect(textCalled).toBeGreaterThanOrEqual(1);
    expect(voyageCalled).toBeGreaterThanOrEqual(1);
  });

  test("crossModal 'image' with no multimodal model searches text and says so", async () => {
    configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024, env: { VOYAGE_API_KEY: 'voyage-test-key' } });
    fetchHandler = async (url) => {
      if (url.includes('multimodalembeddings')) throw new Error('the multimodal endpoint must not be called on a text-only install');
      return new Response(JSON.stringify({ data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }], model: 'voyage-4' }), { status: 200 });
    };
    await engine.putPage('trips/half-dome', { type: 'note', title: 'Yosemite trip', compiled_truth: 'A photo of Half Dome during sunset for the contest.' });
    await installFixtureChunks(engine, 'trips/half-dome', [{ chunk_index: 0, chunk_text: 'A photo of Half Dome during sunset for the contest.', chunk_source: 'compiled_truth' }]);
    for (const crossModal of [undefined, 'image'] as const) {
      let meta: { degraded?: Array<{ stage: string }> } | undefined;
      const results = await hybridSearch(engine, 'A photo of Half Dome during sunset', { limit: 5, crossModal, onMeta: m => { meta = m as typeof meta; } });
      expect(results.map(r => r.slug)).toContain('trips/half-dome');
      expect((meta?.degraded ?? []).map(d => d.stage)).toEqual(crossModal ? ['image_search_unavailable'] : []);
    }
    expect(fetchUrlsSeen.some(u => u.includes('multimodalembeddings'))).toBe(false);
  });

  test('GST-7032: unified_multimodal_only=true routes empty deadline vector timeout to searchVectorFallback (vector_enabled=false)', async () => {
    configureBoth();
    await engine.setConfig('search.unified_multimodal', 'true');
    await engine.setConfig('search.unified_multimodal_only', 'true');
    await engine.putPage('notes/unified-timeout', { type: 'note', title: 'Unified Timeout', compiled_truth: 'Unified multimodal timeout telemetry fixture.' });
    await installFixtureChunks(engine, 'notes/unified-timeout', [{ chunk_index: 0, chunk_text: 'Unified multimodal timeout telemetry fixture.', chunk_source: 'compiled_truth' }]);

    const origSearchVector = engine.searchVector.bind(engine);
    engine.searchVector = (async (_emb: Float32Array, opts?: any) => {
      opts?.onVectorPoolMeta?.({ underfilled: true, incomplete: true, reason: 'deadline', escalations: 0, innerLimit: 250, candidatePool: 0, exactFallback: false });
      return [];
    }) as typeof engine.searchVector;
    try {
      let meta: any;
      const rows = await hybridSearch(engine, 'Unified multimodal timeout telemetry', { limit: 5, expansion: false, useCache: false, onMeta: m => { meta = m; } });
      expect(rows.map(r => r.slug)).toContain('notes/unified-timeout');
      expect(meta?.vector_enabled).toBe(false);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
    } finally {
      engine.searchVector = origSearchVector;
    }
  });

  test('GST-7032: unified_multimodal (non-strict) fails open to text arm when unified vector times out empty', async () => {
    configureBoth();
    fetchHandler = async (url) => new Response(JSON.stringify({
      data: [{ embedding: Array.from({ length: url.includes('multimodalembeddings') ? 1024 : 1536 }, () => 0.1), index: 0 }],
      model: url.includes('multimodalembeddings') ? 'voyage-multimodal-3' : 'text-embedding-3-large',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    await engine.setConfig('search.unified_multimodal', 'true');
    await engine.setConfig('search.unified_multimodal_only', 'false');
    await engine.putPage('notes/unified-failopen', { type: 'note', title: 'Unified Fail Open', compiled_truth: 'Unified multimodal fail open telemetry fixture.' });
    await installFixtureChunks(engine, 'notes/unified-failopen', [{ chunk_index: 0, chunk_text: 'Unified multimodal fail open telemetry fixture.', chunk_source: 'compiled_truth' }]);

    const colsSeen: string[] = [];
    const origSearchVector = engine.searchVector.bind(engine);
    engine.searchVector = (async (emb: Float32Array, opts?: any) => {
      const colName = typeof opts?.embeddingColumn === 'string' ? opts.embeddingColumn : opts?.embeddingColumn?.name ?? 'embedding';
      colsSeen.push(colName);
      if (colName === 'embedding_multimodal') {
        opts?.onVectorPoolMeta?.({ underfilled: true, incomplete: true, reason: 'deadline', escalations: 0, innerLimit: 250, candidatePool: 0, exactFallback: false });
        return [];
      }
      return origSearchVector(emb, opts);
    }) as typeof engine.searchVector;
    try {
      let meta: any;
      await hybridSearch(engine, 'Unified multimodal fail open telemetry', { limit: 5, expansion: false, useCache: false, onMeta: m => { meta = m; } });
      expect(colsSeen).toContain('embedding_multimodal');
      expect(colsSeen.some(c => c !== 'embedding_multimodal')).toBe(true);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
    } finally {
      engine.searchVector = origSearchVector;
    }
  });

  test('GST-7032: image-side vector empty deadline timeout fails open to text for image and both modalities', async () => {
    configureBoth();
    fetchHandler = async (url) => new Response(JSON.stringify({
      data: [{ embedding: Array.from({ length: url.includes('multimodalembeddings') ? 1024 : 1536 }, () => 0.1), index: 0 }],
      model: url.includes('multimodalembeddings') ? 'voyage-multimodal-3' : 'text-embedding-3-large',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    await seedImageChunk(engine);
    await engine.putPage('notes/image-failopen', { type: 'note', title: 'Image Fail Open', compiled_truth: 'Whiteboard diagram fallback text note.' });
    await installFixtureChunks(engine, 'notes/image-failopen', [{ chunk_index: 0, chunk_text: 'Whiteboard diagram fallback text note.', chunk_source: 'compiled_truth' }]);

    const origSearchVector = engine.searchVector.bind(engine);
    for (const crossModal of ['image', 'both'] as const) {
      const colsSeen: string[] = [];
      engine.searchVector = (async (emb: Float32Array, opts?: any) => {
        const colName = typeof opts?.embeddingColumn === 'string' ? opts.embeddingColumn : opts?.embeddingColumn?.name ?? 'embedding';
        colsSeen.push(colName);
        if (colName === 'embedding_image') {
          opts?.onVectorPoolMeta?.({ underfilled: true, incomplete: true, reason: 'deadline', escalations: 0, innerLimit: 250, candidatePool: 0, exactFallback: false });
          return [];
        }
        return origSearchVector(emb, opts);
      }) as typeof engine.searchVector;
      try {
        let meta: any;
        await hybridSearch(engine, 'Whiteboard diagram fallback', { crossModal, limit: 5, expansion: false, useCache: false, onMeta: m => { meta = m; } });
        expect(colsSeen).toContain('embedding_image');
        expect(colsSeen.some(c => c !== 'embedding_image')).toBe(true);
        expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      } finally {
        engine.searchVector = origSearchVector;
      }
    }
  });
});
