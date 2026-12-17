/**
 * #12106: Embedding responses carrying data[].index must be reordered into input
 * order per provider request before dimension checks and storage, across native
 * OpenAI, OpenAI-compatible (including base64 Voyage/Perplexity shims), Voyage
 * multimodal, and OpenAI-compatible multimodal paths. Malformed, out-of-range,
 * non-integer, missing-slot, or duplicate numeric index values must fail loudly.
 * Positional fallback applies ONLY when index is genuinely omitted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  configureGateway,
  embed,
  embedMultimodal,
  resetGateway,
  withBudgetTracker,
  __setEmbedTransportForTests,
} from '../src/core/ai/gateway.ts';
import { wrapEmbeddingResponseOrderFetch } from '../src/core/ai/embedding-response-order.ts';
import { BudgetExhausted, BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { AIConfigError, AITransientError } from '../src/core/ai/errors.ts';

type Responder = (req: Request, body: any) => Response | Promise<Response>;

function vecFor(tag: number, dims: number): number[] {
  const out = new Array<number>(dims).fill(0);
  out[0] = 1;
  out[1] = tag;
  return out;
}

function encodeFloat32Base64(nums: number[]): string {
  const arr = new Float32Array(nums);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function encodeInt8Base64(nums: number[]): string {
  const arr = new Int8Array(nums);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

describe('embedding response data[].index ordering (#12106)', () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let responder: Responder | null = null;
  let requestCount = 0;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        requestCount++;
        const body = await req.json().catch(() => null);
        if (!responder) return new Response('no responder', { status: 500 });
        return responder(req, body);
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}/v1`;
  });

  afterAll(() => {
    server.stop(true);
    resetGateway();
    __setEmbedTransportForTests(null);
  });

  beforeEach(() => {
    responder = null;
    requestCount = 0;
    resetGateway();
    __setEmbedTransportForTests(null);
  });

  afterEach(() => {
    resetGateway();
  });

  test('native OpenAI: out-of-order data[].index is reordered into input order', async () => {
    const dims = 4;
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: dims,
      env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
      base_urls: { openai: baseUrl },
    });

    const inputs = ['alpha-chunk', 'beta-chunk', 'gamma-chunk', 'delta-chunk'];
    responder = (_req, body) => {
      expect(body.input).toEqual(inputs);
      // Return rows in shuffled order: 2, 0, 3, 1
      const order = [2, 0, 3, 1];
      return new Response(JSON.stringify({
        object: 'list',
        model: body.model,
        data: order.map(idx => ({ object: 'embedding', index: idx, embedding: vecFor(idx + 1, dims) })),
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embed(inputs, { maxRetries: 0 });
    expect(vectors).toHaveLength(inputs.length);
    for (let i = 0; i < inputs.length; i++) {
      expect(vectors[i]![1]).toBeCloseTo(i + 1, 5);
    }
  });

  test('OpenAI-compatible (litellm): reverse-order data[].index is reordered accurately', async () => {
    const dims = 4;
    configureGateway({
      embedding_model: 'litellm:text-embedding-3-small',
      embedding_dimensions: dims,
      env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
      base_urls: { litellm: baseUrl },
    });

    const inputs = ['chunk-0', 'chunk-1', 'chunk-2'];
    responder = (_req, body) => {
      const order = [2, 1, 0];
      return new Response(JSON.stringify({
        object: 'list',
        model: body.model,
        data: order.map(idx => ({ object: 'embedding', index: idx, embedding: vecFor((idx + 1) * 10, dims) })),
        usage: { prompt_tokens: 9, total_tokens: 9 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embed(inputs, { maxRetries: 0 });
    expect(vectors.map(v => Math.round(v[1]!))).toEqual([10, 20, 30]);
  });

  test('OpenAI-compatible (voyage base64 float32): decodes AND reorders out-of-order data[].index', async () => {
    const dims = 1024;
    configureGateway({
      embedding_model: 'voyage:voyage-4',
      embedding_dimensions: dims,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    const inputs = ['doc-a', 'doc-b', 'doc-c'];
    responder = (_req, body) => {
      expect(body.encoding_format).toBe('base64');
      const order = [1, 2, 0];
      return new Response(JSON.stringify({
        object: 'list',
        model: body.model,
        data: order.map(idx => ({
          object: 'embedding',
          index: idx,
          embedding: encodeFloat32Base64(vecFor((idx + 1) * 7, dims)),
        })),
        usage: { total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embed(inputs, { maxRetries: 0 });
    expect(vectors.map(v => Math.round(v[1]!))).toEqual([7, 14, 21]);
  });

  test('OpenAI-compatible (perplexity base64 int8): decodes AND reorders out-of-order data[].index', async () => {
    const dims = 1024;
    configureGateway({
      embedding_model: 'perplexity:pplx-embed-v1-0.6b',
      embedding_dimensions: dims,
      env: { PERPLEXITY_API_KEY: 'test-pplx-key' },
      base_urls: { perplexity: baseUrl },
    });

    const inputs = ['p-0', 'p-1', 'p-2'];
    responder = (_req, body) => {
      expect(body.encoding_format).toBe('base64_int8');
      const order = [2, 0, 1];
      return new Response(JSON.stringify({
        object: 'list',
        model: body.model,
        data: order.map(idx => ({
          object: 'embedding',
          index: idx,
          embedding: encodeInt8Base64(vecFor((idx + 1) * 5, dims)),
        })),
        usage: { total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embed(inputs, { maxRetries: 0 });
    expect(vectors.map(v => Math.round(v[1]!))).toEqual([5, 10, 15]);
  });

  test('omitted data[].index preserves positional fallback on OpenAI and OpenAI-compatible', async () => {
    const dims = 4;
    const configs: Array<{ embedding_model: string; embedding_dimensions: number; env: Record<string, string>; base_urls: Record<string, string> }> = [
      {
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
        base_urls: { openai: baseUrl },
      },
      {
        embedding_model: 'litellm:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
        base_urls: { litellm: baseUrl },
      },
    ];
    for (const cfg of configs) {
      resetGateway();
      configureGateway(cfg);
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: [
            { object: 'embedding', embedding: vecFor(11, dims) },
            { object: 'embedding', embedding: vecFor(22, dims) },
          ],
          usage: { prompt_tokens: 6, total_tokens: 6 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const vectors = await embed(['first', 'second'], { maxRetries: 0 });
      expect(vectors.map(v => Math.round(v[1]!))).toEqual([11, 22]);
    }
  });

  test('all-zero data[].index compat proxy quirk preserves positional order on OpenAI, OpenAI-compatible, and Voyage multimodal (#12118)', async () => {
    const dims = 4;
    const configs: Array<{ embedding_model: string; embedding_dimensions: number; env: Record<string, string>; base_urls: Record<string, string> }> = [
      {
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
        base_urls: { openai: baseUrl },
      },
      {
        embedding_model: 'litellm:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
        base_urls: { litellm: baseUrl },
      },
    ];
    for (const cfg of configs) {
      resetGateway();
      configureGateway(cfg);
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: [
            { object: 'embedding', index: 0, embedding: vecFor(11, dims) },
            { object: 'embedding', index: 0, embedding: vecFor(22, dims) },
            { object: 'embedding', index: 0, embedding: vecFor(33, dims) },
          ],
          usage: { prompt_tokens: 9, total_tokens: 9 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const vectors = await embed(['first', 'second', 'third'], { maxRetries: 0 });
      expect(vectors.map(v => Math.round(v[1]!))).toEqual([11, 22, 33]);
    }

    resetGateway();
    configureGateway({
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });
    responder = () =>
      new Response(JSON.stringify({
        model: 'voyage-multimodal-3',
        data: [
          { index: 0, embedding: vecFor(4, 1024) },
          { index: 0, embedding: vecFor(8, 1024) },
          { index: 0, embedding: vecFor(12, 1024) },
        ],
        usage: { total_tokens: 30 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const mmVectors = await embedMultimodal([
      { kind: 'text', text: 'first' },
      { kind: 'text', text: 'second' },
      { kind: 'text', text: 'third' },
    ]);
    expect(mmVectors.map(v => Math.round(v[1]!))).toEqual([4, 8, 12]);
  });

  const MALFORMED_CASES: Array<[string, (dims: number) => unknown[]]> = [
    ['duplicate non-zero numeric index [1, 1]', dims => [
      { index: 1, embedding: vecFor(1, dims) },
      { index: 1, embedding: vecFor(2, dims) },
    ]],
    ['out-of-range positive index', dims => [
      { index: 0, embedding: vecFor(1, dims) },
      { index: 2, embedding: vecFor(2, dims) },
    ]],
    ['out-of-range negative index', dims => [
      { index: -1, embedding: vecFor(1, dims) },
      { index: 0, embedding: vecFor(2, dims) },
    ]],
    ['non-integer float index', dims => [
      { index: 0.5, embedding: vecFor(1, dims) },
      { index: 1, embedding: vecFor(2, dims) },
    ]],
    ['string index', dims => [
      { index: '0', embedding: vecFor(1, dims) },
      { index: '1', embedding: vecFor(2, dims) },
    ]],
    ['null index (malformed, not omitted)', dims => [
      { index: null, embedding: vecFor(1, dims) },
      { index: null, embedding: vecFor(2, dims) },
    ]],
    ['partial/missing index slot', dims => [
      { index: 1, embedding: vecFor(2, dims) },
      { embedding: vecFor(1, dims) },
    ]],
  ];

  for (const [label, makeData] of MALFORMED_CASES) {
    test(`native OpenAI fails loudly on ${label}`, async () => {
      const dims = 4;
      configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
        base_urls: { openai: baseUrl },
      });
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: makeData(dims),
          usage: { prompt_tokens: 6, total_tokens: 6 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      let caught: unknown;
      try {
        await embed(['a', 'b'], { maxRetries: 2 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AIConfigError);
      // Must fail immediately without burning retries on malformed index.
      expect(requestCount).toBe(1);
    });

    test(`OpenAI-compatible fails loudly on ${label}`, async () => {
      const dims = 4;
      configureGateway({
        embedding_model: 'litellm:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
        base_urls: { litellm: baseUrl },
      });
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: makeData(dims),
          usage: { prompt_tokens: 6, total_tokens: 6 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      let caught: unknown;
      try {
        await embed(['a', 'b'], { maxRetries: 2 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AIConfigError);
      expect(requestCount).toBe(1);
    });
  }

  test('Voyage multimodal: out-of-order data[].index is reordered per batch', async () => {
    configureGateway({
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    const inputs = [
      { kind: 'text' as const, text: 'item-0' },
      { kind: 'text' as const, text: 'item-1' },
      { kind: 'text' as const, text: 'item-2' },
    ];
    responder = (req, body) => {
      expect(req.url).toContain('/multimodalembeddings');
      expect(body.inputs).toHaveLength(3);
      const order = [2, 0, 1];
      return new Response(JSON.stringify({
        model: 'voyage-multimodal-3',
        data: order.map(idx => ({ index: idx, embedding: vecFor((idx + 1) * 3, 1024) })),
        usage: { total_tokens: 30 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embedMultimodal(inputs);
    expect(vectors.map(v => Math.round(v[1]!))).toEqual([3, 6, 9]);
  });

  test('Voyage multimodal: omitted data[].index preserves positional fallback', async () => {
    configureGateway({
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    responder = () =>
      new Response(JSON.stringify({
        model: 'voyage-multimodal-3',
        data: [
          { embedding: vecFor(4, 1024) },
          { embedding: vecFor(8, 1024) },
        ],
        usage: { total_tokens: 20 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const vectors = await embedMultimodal([
      { kind: 'text', text: 'first' },
      { kind: 'text', text: 'second' },
    ]);
    expect(vectors.map(v => Math.round(v[1]!))).toEqual([4, 8]);
  });

  for (const [label, makeData] of MALFORMED_CASES) {
    test(`Voyage multimodal fails loudly on ${label}`, async () => {
      configureGateway({
        embedding_model: 'voyage:voyage-multimodal-3',
        embedding_dimensions: 1024,
        env: { VOYAGE_API_KEY: 'test-voyage-key' },
        base_urls: { voyage: baseUrl },
      });

      responder = () =>
        new Response(JSON.stringify({
          model: 'voyage-multimodal-3',
          data: makeData(1024),
          usage: { total_tokens: 20 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      let caught: unknown;
      try {
        await embedMultimodal([
          { kind: 'text', text: 'a' },
          { kind: 'text', text: 'b' },
        ]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AIConfigError);
    });
  }

  test('Voyage multimodal across multiple batches (>32 inputs): reorders each batch independently by data[].index', async () => {
    configureGateway({
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    const inputs = Array.from({ length: 35 }, (_, i) => ({ kind: 'text' as const, text: `item-${i}` }));
    let offset = 0;
    responder = (_req, body) => {
      const batchLen = body.inputs.length;
      const batchBase = offset;
      offset += batchLen;
      // Return every batch in reverse order with local 0..batchLen-1 indices.
      const data = Array.from({ length: batchLen }, (_, pos) => {
        const idx = batchLen - 1 - pos;
        return { index: idx, embedding: vecFor(batchBase + idx + 1, 1024) };
      });
      return new Response(JSON.stringify({
        model: 'voyage-multimodal-3',
        data,
        usage: { total_tokens: batchLen * 5 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vectors = await embedMultimodal(inputs);
    expect(requestCount).toBe(2);
    expect(vectors).toHaveLength(35);
    for (let i = 0; i < 35; i++) {
      expect(Math.round(vectors[i]![1]!)).toBe(i + 1);
    }
  });

  test('duplicate partial-zero indexes [0, 1, 1] and [0, 0, 1] fail loudly with AIConfigError', async () => {
    const dims = 4;
    for (const indexes of [[0, 1, 1], [0, 0, 1]]) {
      resetGateway();
      requestCount = 0;
      configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
        base_urls: { openai: baseUrl },
      });
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: indexes.map((idx, i) => ({ index: idx, embedding: vecFor(i + 1, dims) })),
          usage: { prompt_tokens: 9, total_tokens: 9 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      let caught: unknown;
      try {
        await embed(['a', 'b', 'c'], { maxRetries: 2 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AIConfigError);
      expect(requestCount).toBe(1);
    }
  });

  test('text embed rejects partial and extra data[] row counts with AIConfigError without retries', async () => {
    const dims = 4;
    for (const returnedCount of [1, 3]) {
      resetGateway();
      requestCount = 0;
      configureGateway({
        embedding_model: 'litellm:text-embedding-3-small',
        embedding_dimensions: dims,
        env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
        base_urls: { litellm: baseUrl },
      });
      responder = (_req, body) =>
        new Response(JSON.stringify({
          object: 'list',
          model: body.model,
          data: Array.from({ length: returnedCount }, (_, i) => ({ index: i, embedding: vecFor(i + 1, dims) })),
          usage: { prompt_tokens: 6, total_tokens: 6 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      let caught: unknown;
      try {
        await embed(['a', 'b'], { maxRetries: 2 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AIConfigError);
      expect(requestCount).toBe(1);
    }
  });

  test('OpenAI-compatible multimodal rejects >1 returned embeddings with AITransientError', async () => {
    configureGateway({
      embedding_model: 'litellm:gpt-4o-multimodal',
      embedding_dimensions: 1024,
      env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
      base_urls: { litellm: baseUrl },
    });

    responder = () =>
      new Response(JSON.stringify({
        data: [
          { index: 0, embedding: vecFor(1, 1024) },
          { index: 1, embedding: vecFor(2, 1024) },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    let caught: unknown;
    try {
      await embedMultimodal([{ kind: 'text', text: 'only-one' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AITransientError);
    expect((caught as Error).message).toContain('returned 2 embeddings (expected 1)');
  });

  test('OpenAI-compatible multimodal fails loudly on out-of-range index', async () => {
    configureGateway({
      embedding_model: 'litellm:gpt-4o-multimodal',
      embedding_dimensions: 1024,
      env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
      base_urls: { litellm: baseUrl },
    });

    responder = () =>
      new Response(JSON.stringify({
        data: [{ index: 1, embedding: vecFor(1, 1024) }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    let caught: unknown;
    try {
      await embedMultimodal([{ kind: 'text', text: 'only-one' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AIConfigError);
  });

  test('embedMultimodal charges BudgetTracker when post-HTTP orderEmbeddingRowsByIndex throws AIConfigError', async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test-openai-key', VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    responder = () =>
      new Response(JSON.stringify({
        data: [{ index: 5, embedding: vecFor(1, 1024) }],
        usage: { total_tokens: 1_000_000 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const tracker = new BudgetTracker({ label: 'test-multimodal-budget', maxCostUsd: 10 });
    await expect(
      withBudgetTracker(tracker, () => embedMultimodal([{ kind: 'text', text: 'bad-index' }])),
    ).rejects.toBeInstanceOf(AIConfigError);

    const snap = tracker.snapshot();
    expect(snap.callsRecorded).toBe(1);
    expect(snap.models[0]?.cost_basis).toBe('estimated');
    // 1_000_000 reported tokens on voyage-multimodal-3 ($0.12 / 1M tokens) — proves reported usage beats the 3-token estimate.
    expect(tracker.totalSpent).toBeGreaterThan(0.05);
  });

  test('embedMultimodal releases BudgetTracker reservation when invocation guard blocks before fetch', async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test-openai-key', VOYAGE_API_KEY: 'test-voyage-key' },
      base_urls: { voyage: baseUrl },
    });

    // Tight cap fits only one image reservation (~$0.00343 at 28,572 token ceiling), proving release() frees capacity.
    const tracker = new BudgetTracker({ label: 'test-multimodal-guard', maxCostUsd: 0.004 });
    const img = { kind: 'image_base64' as const, data: 'AAAA', mime: 'image/png' };
    const guardRefusal = Object.assign(new Error('blocked by guard'), { code: 'ai_invocation_denied' });
    await expect(
      withBudgetTracker(tracker, () =>
        withAIInvocationGuard(async () => { throw guardRefusal; }, () => embedMultimodal([img])),
      ),
    ).rejects.toBe(guardRefusal);

    expect(tracker.snapshot().callsRecorded).toBe(0);
    expect(tracker.totalSpent).toBe(0);

    // Subsequent unguarded image call must succeed under the same tight cap (proves outstanding reservation was released).
    responder = () =>
      new Response(JSON.stringify({
        data: [{ index: 0, embedding: vecFor(7, 1024) }],
        usage: { total_tokens: 100 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const vecs = await withBudgetTracker(tracker, () => embedMultimodal([img]));
    expect(vecs).toHaveLength(1);
    expect(tracker.snapshot().callsRecorded).toBe(1);
  });

  test('embedMultimodal (OpenAI-compat) charges BudgetTracker from prompt_tokens and handles partial usage across inputs', async () => {
    configureGateway({
      embedding_model: 'litellm:gpt-4o-multimodal',
      embedding_dimensions: 1024,
      env: { LITELLM_API_KEY: 'test-litellm-key', LITELLM_BASE_URL: baseUrl },
      base_urls: { litellm: baseUrl },
    });

    let call = 0;
    responder = () => {
      call++;
      return new Response(JSON.stringify(call === 1
        ? { data: [{ index: 0, embedding: vecFor(1, 1024) }], usage: { prompt_tokens: 1_000_000 } }
        : { data: [{ index: 5, embedding: vecFor(2, 1024) }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const tracker = new BudgetTracker({
      label: 'test-multimodal-compat-budget',
      pricingOverrides: { 'litellm:gpt-4o-multimodal': { input: 0.1, output: 0 } },
    });
    await expect(
      withBudgetTracker(tracker, () => embedMultimodal([
        { kind: 'text', text: 'first-ok' },
        { kind: 'text', text: 'second-bad-index' },
      ])),
    ).rejects.toBeInstanceOf(AIConfigError);

    const snap = tracker.snapshot();
    expect(snap.callsRecorded).toBe(1);
    expect(snap.models[0]?.cost_basis).toBe('estimated');
    expect(tracker.totalSpent).toBeGreaterThan(0.05);
  });

  test('embedMultimodal releases BudgetTracker reservation when pre-flight AIConfigError occurs before fetch', async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test-openai-key' },
      base_urls: { voyage: baseUrl },
    });

    const tracker = new BudgetTracker({ label: 'test-multimodal-budget', maxCostUsd: 10 });
    await expect(
      withBudgetTracker(tracker, () => embedMultimodal([{ kind: 'text', text: 'missing-key' }])),
    ).rejects.toBeInstanceOf(AIConfigError);

    expect(tracker.snapshot().callsRecorded).toBe(0);
    expect(tracker.totalSpent).toBe(0);
  });

  test('wrapEmbeddingResponseOrderFetch cancels unused original body stream on reorder and error', async () => {
    for (const payload of [
      { data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] },
      { data: [{ index: 9, embedding: [1] }] },
    ]) {
      let cancelCalls = 0;
      const wrapped = wrapEmbeddingResponseOrderFetch((async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: {
          cancel: () => {
            cancelCalls++;
            return Promise.resolve();
          },
        },
        clone: () => new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      })) as unknown as typeof fetch);

      if (payload.data.length === 2) {
        const res = await wrapped('http://example.test/embeddings', {
          method: 'POST',
          body: JSON.stringify({ input: ['a', 'b'] }),
        });
        const body = await res.json() as { data: Array<{ index: number }> };
        expect(body.data.map(r => r.index)).toEqual([0, 1]);
      } else {
        await expect(wrapped('http://example.test/embeddings', {
          method: 'POST',
          body: JSON.stringify({ input: ['a'] }),
        })).rejects.toBeInstanceOf(AIConfigError);
      }
      expect(cancelCalls).toBe(1);
    }
  });

  test('embed() preserves provider-reported usage on BudgetTracker and invocation guard when post-HTTP index/row validation rejects', async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
      base_urls: { openai: baseUrl },
    });

    let calls = 0;
    responder = () => {
      calls++;
      // Provider returns HTTP 200 with 1 row for 2 inputs while billing 1,000,000 prompt tokens.
      return new Response(JSON.stringify({
        data: [{ index: 0, embedding: vecFor(1, 1536) }],
        usage: { prompt_tokens: 1_000_000, total_tokens: 1_000_000 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const settled: Array<{ inputTokens: number; outputTokens: number } | null> = [];
    const tracker = new BudgetTracker({
      label: 'test-text-embed-partial-usage',
      maxCostUsd: 0.10,
      pricingOverrides: { 'openai:text-embedding-3-small': { input: 20.0, output: 0 } },
    });

    await expect(
      withAIInvocationGuard(async () => ({
        settle: async (u) => { settled.push(u ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens } : null); },
      }), () => withBudgetTracker(tracker, () => embed(['first', 'second']))),
    ).rejects.toBeInstanceOf(AIConfigError);

    expect(calls).toBe(1);
    expect(settled).toEqual([{ inputTokens: 1_000_000, outputTokens: 0 }]);
    expect(tracker.totalSpent).toBeCloseTo(20.0, 6);

    // Subsequent embed() under the same BudgetTracker must fail pre-dispatch with BudgetExhausted (0 additional provider calls).
    await expect(
      withBudgetTracker(tracker, () => embed(['third'])),
    ).rejects.toBeInstanceOf(BudgetExhausted);
    expect(calls).toBe(1);
  });

  test('embed() does not retry or double-bill when wrapEmbeddingResponseOrderFetch rejects malformed data[].index under maxRetries > 0', async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test-openai-key', OPENAI_BASE_URL: baseUrl },
      base_urls: { openai: baseUrl },
    });

    let calls = 0;
    responder = () => {
      calls++;
      return new Response(JSON.stringify({
        data: [
          { index: 1, embedding: vecFor(1, 1536) },
          { index: 1, embedding: vecFor(2, 1536) },
        ],
        usage: { prompt_tokens: 500, total_tokens: 500 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    await expect(embed(['first', 'second'], { maxRetries: 2 })).rejects.toBeInstanceOf(AIConfigError);
    expect(calls).toBe(1);
  });
});
