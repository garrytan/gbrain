/**
 * An embedding request the provider refuses because the account is out of credit comes back at once: it is not sent
 * again down the rate-limit ladder, and not once more per chunk.
 *
 * 1. Protects: `embedBatchWithBackoff` (embed-retry.ts), the retry wrapper every import, sync and stale embed drain
 *    calls, and `embedPageTexts` (embed-page-texts.ts), the per-page call of `gbrain embed`: a credit refusal (HTTP 402,
 *    or HTTP 429 whose body says `insufficient_quota`) reaches the caller after one provider request.
 * 2. Fails when: the refusal goes back into the rate-limit ladder (before this change a page waited about five minutes
 *    over six requests), when a 402 is sent again once per chunk (before: 13 requests for a 12-chunk page), or when the
 *    decision starts reading the message, so that a rate limit worded as an exceeded quota stops being retried.
 * 3. Existing coverage: embed.serial.test.ts and embed-retry-after.test.ts own the ladder's waits for a rate limit, and
 *    test/dtu/serve-http-twin-e2e.test.ts sends a permanent quota 429 through the gateway only, never through the retry
 *    wrapper.
 * 4. No production seam: the provider is the gateway's existing test transport, and the ladder's floors its existing
 *    test seam.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { APICallError } from 'ai';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { embedPageTexts } from '../src/core/embed-page-texts.ts';
import { _setRateLimitFloorsForTests, embedBatchWithBackoff } from '../src/core/embed-retry.ts';

const DIMS = 1536;
const URL = 'https://embeddings.example.invalid/v1/embeddings';

/** What the AI SDK throws for an error status: the status, the raw body and the response headers. */
const refusal = (statusCode: number, message: string, body: unknown, responseHeaders: Record<string, string> = {}) => new APICallError({
  message, url: URL, requestBodyValues: {}, statusCode, responseHeaders, responseBody: JSON.stringify(body),
  isRetryable: statusCode === 429 || statusCode >= 500,
});

/** OpenAI's answer to a key whose account has no credit left: a 429, told apart from a rate limit by its error type. */
const quotaExhausted = () => refusal(429, 'You exceeded your current quota, please check your plan and billing details.',
  { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } },
  { 'retry-after': '0' });

/** A per-minute limit a provider words the same way: no billing type or code, and a delay after which it clears. */
const rateLimitedQuotaWording = () => refusal(429, 'You exceeded your current quota, please check your plan and billing details. Please retry in 0.01s.',
  { error: { code: 429, message: 'Quota exceeded for metric embed_content_requests per minute.', status: 'RESOURCE_EXHAUSTED' } },
  { 'retry-after': '0' });

const paymentRequired = () => refusal(402, 'Insufficient credits. Add more to continue.', { error: { message: 'Insufficient credits. Add more to continue.', code: 402 } });

/** Installs a provider that runs `answer` for each request and counts the requests it receives. */
function provider(answer: (request: number) => void): { requests: () => number } {
  let requests = 0;
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    requests++;
    answer(requests);
    return { values, warnings: [], embeddings: values.map(() => new Array(DIMS).fill(0.01)), usage: { tokens: values.length } };
  }) as never);
  return { requests: () => requests };
}

beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'synthetic-only' } });
  // The ladder's floors span a rolling rate-limit minute; one millisecond keeps a retried request's wait to the
  // provider's own `retry-after: 0`, so a test that meets the ladder ends in seconds either way.
  _setRateLimitFloorsForTests([1]);
});
afterEach(() => { __setEmbedTransportForTests(null); });
afterAll(() => {
  _setRateLimitFloorsForTests(null);
  resetGateway();
});

test('a 429 that says the account is out of credit is not retried', async () => {
  const sent = provider(() => { throw quotaExhausted(); });
  await expect(embedBatchWithBackoff(['first chunk', 'second chunk'])).rejects.toThrow(/exceeded your current quota/);
  expect(sent.requests()).toBe(1);
}, 60_000);

test('a rate limit that only words itself as an exceeded quota is still retried', async () => {
  const sent = provider(request => { if (request === 1) throw rateLimitedQuotaWording(); });
  const vectors = await embedBatchWithBackoff(['first chunk', 'second chunk']);
  expect(vectors.map(vector => vector.length)).toEqual([DIMS, DIMS]);
  expect(sent.requests()).toBe(2);
}, 60_000);

test('a page refused with HTTP 402 is not sent again one chunk at a time', async () => {
  const sent = provider(() => { throw paymentRequired(); });
  const chunks = Array.from({ length: 12 }, (_, i) => `chunk ${i} of the page`);
  await expect(embedPageTexts(chunks)).rejects.toThrow(/Insufficient credits/);
  expect(sent.requests()).toBe(1);
}, 60_000);
