/**
 * The facts of one extracted turn are embedded in one provider request
 * (#13227), and one text the provider can't embed costs only its own vector.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { configureGateway, resetGateway, withBudgetTracker, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { extractFactsFromTurnWithOutcome, type ExtractInput } from '../src/core/facts/extract.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';

const DIMS = LEGACY_EMBEDDING_CONFIG.embedding_dimensions;
const FACTS = Array.from({ length: 10 }, (_, i) => `alice-example keeps notebook number ${i}`);
const EVERY_SLOT = FACTS.map((_, i) => i);
let requests: string[][] = [];

const numberIn = (text: string) => Number(text.match(/\d+$/)![0]);
const vectorFor = (text: string) => Array.from({ length: DIMS }, (_, i) => (i === numberIn(text) ? 1 : 0));
const slotOf = (vector: Float32Array | null | undefined) => (vector ? vector.indexOf(1) : null);
const httpError = (status: number) => Object.assign(new Error(`provider said ${status}`), { statusCode: status });

function provider(answer: (values: string[]) => number[][]): void {
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    requests.push(values);
    return { embeddings: answer(values), usage: { tokens: values.length } };
  }) as never);
}

async function extract(over: Partial<ExtractInput> = {}) {
  const outcome = await extractFactsFromTurnWithOutcome({ turnText: 'alice-example lists the notebooks.', source: 'test:13227', ...over });
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.facts;
}

beforeEach(() => {
  requests = [];
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: { OPENAI_API_KEY: 'fixture-key', ANTHROPIC_API_KEY: 'fixture-key' } });
  __setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: FACTS.map(fact => ({ fact, kind: 'fact', confidence: 1, notability: 'medium' })) }),
    blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test',
  }) as never);
});
afterAll(() => {
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
});

test('ten facts are one request, and each fact gets its own vector', async () => {
  provider(values => values.map(vectorFor));
  const facts = await extract();
  expect(requests).toEqual([FACTS]);
  expect(facts.map(f => slotOf(f.embedding))).toEqual(EVERY_SLOT);
  expect(new Set(facts.map(f => f.embedding_model))).toEqual(new Set([LEGACY_EMBEDDING_CONFIG.embedding_model]));
});

test('a caller that names the model gets it on every fact', async () => {
  provider(values => values.map(vectorFor));
  const facts = await extract({ embedding: { model: 'openai:text-embedding-3-small', dimensions: DIMS } });
  expect(requests).toHaveLength(1);
  expect(new Set(facts.map(f => f.embedding_model))).toEqual(new Set(['openai:text-embedding-3-small']));
});

test('a time limit that allows two embedding requests keeps all facts', async () => {
  const limit = new AbortController();
  provider(values => {
    if (requests.length > 2) limit.abort();
    return values.map(vectorFor);
  });
  const facts = await extract({ abortSignal: limit.signal });
  expect(facts.map(f => slotOf(f.embedding))).toEqual(EVERY_SLOT);
});

test('one unusable vector costs only its own fact, without a second request', async () => {
  provider(values => values.map(text => (numberIn(text) === 3 ? new Array(DIMS).fill(0) : vectorFor(text))));
  const facts = await extract();
  expect(requests).toHaveLength(1);
  expect(facts.map(f => slotOf(f.embedding))).toEqual(EVERY_SLOT.map(i => (i === 3 ? null : i)));
  expect(facts[3]!.embedding_model).toBeNull();
});

test('one text the provider refuses costs only its own fact', async () => {
  provider(values => {
    if (values.some(text => numberIn(text) === 3)) throw httpError(400);
    return values.map(vectorFor);
  });
  const facts = await extract();
  expect(facts.map(f => f.fact)).toEqual(FACTS);
  expect(facts.map(f => slotOf(f.embedding))).toEqual(EVERY_SLOT.map(i => (i === 3 ? null : i)));
  expect(facts[3]!.embedding_model).toBeNull();
});

test('a spending cap that pays for part of the facts keeps the vectors it paid for', async () => {
  provider(values => values.map(vectorFor));
  const freeChat = 'ollama:gemma3:4b';
  const facts = await withBudgetTracker(new BudgetTracker({ maxCostUsd: 0.000005, label: 'test:13227' }), () => extract({ model: freeChat }));
  const sent = requests.flat();
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThan(FACTS.length);
  expect(facts.map(f => slotOf(f.embedding))).toEqual(FACTS.map((fact, i) => (sent.includes(fact) ? i : null)));
});

for (const status of [401, 429, 503]) {
  test(`a provider that answers ${status} is asked once and every fact is kept`, async () => {
    provider(() => { throw httpError(status); });
    const facts = await extract();
    expect(requests).toHaveLength(1);
    expect(facts.map(f => f.fact)).toEqual(FACTS);
    expect(facts.every(f => f.embedding === null && f.embedding_model === null)).toBe(true);
  });
}
