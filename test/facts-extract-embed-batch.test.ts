import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
} from '../src/core/ai/gateway.ts';
import { extractFactsFromTurn } from '../src/core/facts/extract.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';

const texts = Array.from({ length: 10 }, (_, i) => `Batch number ${i} is ready for inspection.`);
const turn = { turnText: texts.join(' '), source: 'test:batch' };

beforeEach(() => {
  configureGateway({
    ...LEGACY_EMBEDDING_CONFIG,
    env: { ANTHROPIC_API_KEY: 'fixture-key', OPENAI_API_KEY: 'fixture-key' },
  });
  __setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: texts.map(fact => ({ fact, kind: 'fact', notability: 'medium' })) }),
    blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
});

afterEach(() => {
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
});

test.each([null, 3])('one request keeps vectors aligned (rejected index %s)', async rejectedIndex => {
  const requests: string[][] = [];
  const signature = { model: 'openai:text-embedding-3-small', dimensions: 2 };
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    requests.push(values);
    return { embeddings: values.map(text => {
      const index = texts.indexOf(text);
      return index === rejectedIndex ? [0, 0] : [1, index];
    }) };
  }) as never);

  const facts = await extractFactsFromTurn({ ...turn, embedding: signature });
  expect(facts.map(f => f.fact)).toEqual(texts);
  expect(facts.map(f => f.embedding && Array.from(f.embedding)))
    .toEqual(texts.map((_, i) => i === rejectedIndex ? null : [1, i]));
  expect(facts.map(f => f.embedding_model)).toEqual(texts.map((_, i) => i === rejectedIndex ? null : signature.model));
  expect(requests).toEqual([texts]);
});

test('a failed request keeps every fact without retrying each text', async () => {
  const requests: string[][] = [];
  __setEmbedTransportForTests(async ({ values }) => {
    requests.push(values);
    throw new Error('embedding provider unavailable');
  });

  const facts = await extractFactsFromTurn(turn);
  expect(facts.map(f => [f.fact, f.embedding, f.embedding_model])).toEqual(texts.map(text => [text, null, null]));
  expect(requests).toEqual([texts]);
});

test('a content rejection leaves only the offending fact without a vector', async () => {
  const rejected = texts[3]!;
  const requests: string[][] = [];
  const signature = { model: 'openai:text-embedding-3-small', dimensions: 2 };
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    requests.push(values);
    if (values.includes(rejected)) {
      throw Object.assign(new Error('Input rejected'), {
        statusCode: 400,
        responseBody: JSON.stringify({ error: { code: 'content_policy_violation' } }),
      });
    }
    return { embeddings: values.map(text => [1, texts.indexOf(text)]) };
  }) as never);

  const facts = await extractFactsFromTurn({ ...turn, embedding: signature });
  expect(requests[0]).toEqual(texts);
  expect(facts.map(f => [f.fact, f.embedding && Array.from(f.embedding), f.embedding_model]))
    .toEqual(texts.map((text, i) => [text, text === rejected ? null : [1, i], text === rejected ? null : signature.model]));
});
