/**
 * The embed retry ladder is entered for a rate limit or a gateway outage, not for a permanent refusal whose message
 * happens to contain the digits of one of those statuses.
 *
 * 1. Protects: `isEmbedRetriableError` (embed-retry.ts), which decides whether `embedBatchWithBackoff` waits and sends
 *    a failed embedding request again (five more times, over two to five minutes) or hands the failure to its caller.
 * 2. Fails when: the message fallback matches 429, 502, 503 or 504 inside a longer number again. Before this change a
 *    400 that quoted a token count such as 150342, or a request id or key tail holding those digits, was retried like
 *    a rate limit although it fails the same way every time.
 * 3. Existing coverage: embed.serial.test.ts pins that a status in the cause chain or a plain `429 ...` message is
 *    retried; nothing pins what the message fallback must not match.
 * 4. No production seam: the function is the retry wrapper's own export.
 */
import { expect, test } from 'bun:test';
import { isEmbedRetriableError } from '../src/core/embed-retry.ts';

/** A provider error as the gateway hands it on: the message, and the HTTP status on its cause. */
const failure = (message: string, status?: number) => Object.assign(new Error(message), status === undefined ? {} : { cause: { status } });

test('status digits inside a longer number do not make a permanent refusal retriable', () => {
  const permanent = [
    failure("[embed(voyage:voyage-3-large)] The max allowed tokens per submitted batch is 120000. Your batch has 150342 tokens after truncation.", 400),
    failure("[embed(openai:text-embedding-3-small)] Invalid 'dimensions': must be one of 256, 1024. (request id: req_a15046bd)", 400),
    failure('[embed(openai:text-embedding-3-small)] Incorrect API key provided: sk-ex...4290.', 401),
    failure('[embed(ollama:nomic-embed-text)] model requires 5020 MiB more memory than is available', 400),
  ];
  for (const error of permanent) expect([error.message, isEmbedRetriableError(error)]).toEqual([error.message, false]);
});

test('a status that stands alone in a message is still retried', () => {
  const transient = [
    '429 Too Many Requests',
    'Request failed with status code 429',
    'HTTP 503',
    'upstream answered (502)',
    'Error 504: the gateway timed out',
    'provider said: status=429, slow down',
    'error429',
    'Rate limit reached for requests',
    'Service Unavailable',
  ];
  for (const message of transient) expect([message, isEmbedRetriableError(failure(message))]).toEqual([message, true]);
});

test('the status on the cause chain decides whatever the message says', () => {
  expect(isEmbedRetriableError(failure('provider refused the request', 429))).toBe(true);
  expect(isEmbedRetriableError(failure('provider refused the request', 503))).toBe(true);
  expect(isEmbedRetriableError(failure('provider refused the request', 400))).toBe(false);
});
