/**
 * v0.31.12 — THE regression test for the bug class that motivated this release.
 *
 * gbrain v0.31.6 shipped `claude-sonnet-4-6-20250929` as the chat default.
 * That ID 404s on the Anthropic API, which made `isAvailable("chat")` return
 * false in every code path that loaded the recipe's model list. The headline
 * v0.31.6 feature (real-time facts extraction during sync) was a no-op on the
 * happy path: `extractFactsFromTurn` silently returned `[]` with no
 * user-visible signal.
 *
 * Codex F7+F8+F15 in plan review (the boil-the-lake decision): the existing
 * gateway E2Es did not cover the `isAvailable('chat') === false → silent []`
 * path. This test exists so the bug class is impossible to ship again.
 *
 * No API key required — uses the gateway's chat-transport test seam
 * (`__setChatTransportForTests`) to simulate a "model 404" without actually
 * hitting Anthropic. The full real-provider E2E lives elsewhere (it requires
 * `ANTHROPIC_API_KEY`); this test is the structural regression guard that
 * runs in every parallel-test shard.
 */
import { afterAll, describe, test, expect, beforeEach } from 'bun:test';
import {
  configureGateway,
  isAvailable,
  resetGateway,
  __setChatTransportForTests,
  getChatModel,
} from '../src/core/ai/gateway.ts';
import { extractFactsFromTurn } from '../src/core/facts/extract.ts';

beforeEach(() => {
  resetGateway();
  __setChatTransportForTests(null);
});

// Shard hygiene: this file's tests each configureGateway WITHOUT
// embedding_dimensions, and the file used to END in that state. The
// legacy-embedding-preload only re-pins 1536 when the gateway is RESET
// (it checks by calling getEmbeddingDimensions, which doesn't throw on a
// configured-but-dimensionless gateway), and the NEXT file's beforeAll
// (often engine.initSchema, which sizes vector columns from ambient
// gateway state) runs before any beforeEach — so this file poisoned every
// later fresh-schema file in its shard down to 1280-d columns under
// 1536-d fixtures (bit engine-find-trajectory in CI shard 5). Restore the
// legacy pin on exit.
afterAll(() => {
  __setChatTransportForTests(null);
  configureGateway({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    env: { ...process.env },
  });
});

describe('facts extract — silent-no-op regression (v0.31.6 bug class)', () => {
  test('a dated or undeclared chat model still reaches the provider: extraction returns its facts', async () => {
    for (const chat_model of ['anthropic:claude-sonnet-4-6', 'anthropic:claude-sonnet-4-6-20250929', 'anthropic:claude-nonexistent-model-xyz']) {
      configureGateway({ chat_model, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
      __setChatTransportForTests(null);
      expect({ chat_model, model: getChatModel(), available: isAvailable('chat') }).toEqual({ chat_model, model: chat_model, available: true });
      __setChatTransportForTests(async () => ({
        text: JSON.stringify({ facts: [{ fact: 'alice-example founded acme-example', kind: 'event', notability: 'high' }] }),
        blocks: [], stopReason: 'end' as const, model: chat_model, providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      }));
      const facts = await extractFactsFromTurn({ turnText: 'alice-example founded acme-example.', source: 'test:models', embedding: null });
      expect(facts.map(f => f.fact)).toEqual(['alice-example founded acme-example']);
    }
  });

  test('extractFactsFromTurn returns [] gracefully when chat is unavailable (no API key)', async () => {
    // Make chat unavailable by omitting ANTHROPIC_API_KEY.
    // This is the legitimate "graceful degradation" path — not a silent bug,
    // because the user knows they didn't configure a key.
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: {},  // no API key
    });
    expect(isAvailable('chat')).toBe(false);
    const facts = await extractFactsFromTurn({
      turnText: 'alice-example founded acme-example in 2010 with charlie-example.',
      source: 'test:no-op-regression',
    });
    expect(facts).toEqual([]);
  });
});

describe('gate-vs-model split (the wrong-model gate bug class)', () => {
  test('global chat unservable but extraction override servable → override gate passes', () => {
    // Global chat_model is Anthropic with no Anthropic key; the only live key
    // is OpenAI. The bare probe must say NO while the model-override probe
    // says YES — extraction gates on the model it will actually call.
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { OPENAI_API_KEY: 'sk-test' },
    });
    expect(isAvailable('chat')).toBe(false);
    expect(isAvailable('chat', 'openai:gpt-4o-mini')).toBe(true);
  });

  test('reverse split: global servable but extraction model unservable → chat_unavailable carries the model', async () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    expect(isAvailable('chat')).toBe(true);
    expect(isAvailable('chat', 'openai:gpt-4o-mini')).toBe(false);
    const { extractFactsFromTurnWithOutcome } = await import('../src/core/facts/extract.ts');
    const outcome = await extractFactsFromTurnWithOutcome({
      turnText: 'Some turn text worth extracting.',
      source: 'test:gate-split',
      model: 'openai:gpt-4o-mini',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('chat_unavailable');
      expect(outcome.model).toBe('openai:gpt-4o-mini'); // outcome names the ACTUAL model
    }
  });
});
