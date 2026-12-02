/**
 * Unit tests for RFC 7231 Retry-After header parsing and precedence in
 * src/core/embed-retry.ts (delta-seconds, HTTP-date, clamping, malformed/negative
 * handling, cause-chain extraction, and header-vs-prose precedence).
 */

import { describe, expect, test } from 'bun:test';

import { AITransientError } from '../src/core/ai/errors.ts';
import {
  RATE_LIMIT_ATTEMPT_FLOOR_MS,
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_MAX_BACKOFF_MS,
  RATE_LIMIT_PAD_MS,
  extractRetryAfterHeader,
  parseRetryAfterHeaderMs,
  parseRetryDelayMs,
  rateLimitDelayMs,
} from '../src/core/embed-retry.ts';

const MIN_JITTER_RNG = () => 0.0;
const NEUTRAL_RNG = () => 0.5;
const MAX_JITTER_RNG = () => 1.0;

describe('parseRetryAfterHeaderMs (RFC 7231)', () => {
  test('parses numeric delta-seconds including 0 and decimals', () => {
    expect(parseRetryAfterHeaderMs('0')).toBe(0);
    expect(parseRetryAfterHeaderMs(' 0 ')).toBe(0);
    expect(parseRetryAfterHeaderMs('3')).toBe(3_000);
    expect(parseRetryAfterHeaderMs('1.5')).toBe(1_500);
  });

  test('parses future and past RFC 7231 HTTP-dates', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2026 07:28:05 GMT', nowMs)).toBe(5_000);
    // Past HTTP-date clamps cleanly to 0ms
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2026 07:27:00 GMT', nowMs)).toBe(0);
    // Exact current instant clamps to 0ms
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2026 07:28:00 GMT', nowMs)).toBe(0);
    // RFC 850 and asctime formats (RFC 7231 §7.1.1.1: asctime is always GMT)
    expect(parseRetryAfterHeaderMs('Wednesday, 21-Oct-26 07:28:03 GMT', nowMs)).toBe(3_000);
    // RFC 7231 §7.1.1.1 50-year sliding window: in 2010, 01-Jan-69 (>50y ahead) means 1969 (past -> 0ms)
    expect(parseRetryAfterHeaderMs('Wednesday, 01-Jan-69 00:00:00 GMT', Date.UTC(2010, 0, 1, 0, 0, 0))).toBe(0);
    expect(parseRetryAfterHeaderMs('Wed Oct 21 07:28:04 2026', nowMs)).toBe(4_000);
    expect(parseRetryAfterHeaderMs('Sun Nov  6 08:49:37 1994', Date.UTC(1994, 10, 6, 8, 49, 27))).toBe(10_000);
    // Reject impossible calendar rollover dates across all three RFC 7231 formats
    expect(parseRetryAfterHeaderMs('Sun Feb 31 08:49:37 1994', Date.UTC(1994, 1, 28, 8, 49, 27))).toBeNull();
    expect(parseRetryAfterHeaderMs('Sat, 31 Feb 2026 07:28:00 GMT', nowMs)).toBeNull();
    expect(parseRetryAfterHeaderMs('Tue, 31 Apr 2026 07:28:00 GMT', nowMs)).toBeNull();
    expect(parseRetryAfterHeaderMs('Saturday, 31-Feb-26 07:28:00 GMT', nowMs)).toBeNull();
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2026 25:00:00 GMT', nowMs)).toBeNull();
    // Rollover zoned date must fall through to prose/fallback rather than overriding it
    expect(
      parseRetryDelayMs('Please try again in 200ms', NEUTRAL_RNG, {
        retryAfterHeader: 'Sat, 31 Feb 2026 07:28:00 GMT',
        nowMs,
      }),
    ).toBe(200 + RATE_LIMIT_PAD_MS);
  });

  test('ignores malformed, negative, and garbage values cleanly', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    const invalid = [
      null,
      undefined,
      '',
      '   ',
      '-5',
      '-1',
      '-0',
      '+5',
      'NaN',
      'Infinity',
      '-Infinity',
      '0x10',
      '1e5',
      '10s',
      '2026-10-21',
      'foo 1',
      'not-a-date',
      'Wed, 99 Xyz 2026 99:99:99 GMT',
    ];
    for (const raw of invalid) {
      expect(parseRetryAfterHeaderMs(raw, nowMs)).toBeNull();
    }
  });

  test('clamps oversized delta-seconds and far-future HTTP-dates to maxBackoffMs', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfterHeaderMs('999999', nowMs)).toBe(RATE_LIMIT_MAX_BACKOFF_MS);
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2099 07:28:00 GMT', nowMs)).toBe(RATE_LIMIT_MAX_BACKOFF_MS);
    expect(parseRetryAfterHeaderMs('120', nowMs, 10_000)).toBe(10_000);
    expect(parseRetryAfterHeaderMs('Wed, 21 Oct 2026 07:30:00 GMT', nowMs, 10_000)).toBe(10_000);
  });
});

describe('extractRetryAfterHeader', () => {
  test('extracts Retry-After from AI SDK APICallError and RetryError.lastError through AITransientError chain', () => {
    const apiErr = Object.assign(new Error('Rate limit exceeded'), {
      statusCode: 429,
      responseHeaders: { 'content-type': 'application/json', 'retry-after': '2' },
    });
    const wrapped = new AITransientError('[embed(openai:text-embedding-3-small)] Rate limit exceeded', apiErr);
    expect(extractRetryAfterHeader(wrapped)).toBe('2');

    // AI SDK RetryError stores the last attempt on lastError (no cause)
    const retryErr = Object.assign(new Error('Failed after 3 attempts'), {
      name: 'AI_RetryError',
      lastError: Object.assign(new Error('Rate limit exceeded'), {
        statusCode: 429,
        responseHeaders: { 'retry-after': '7' },
      }),
    });
    const wrappedRetry = new AITransientError('[embed(openai:text-embedding-3-small)] Failed after 3 attempts', retryErr);
    expect(extractRetryAfterHeader(wrappedRetry)).toBe('7');
    expect(parseRetryDelayMs(wrappedRetry.message, NEUTRAL_RNG, { error: wrappedRetry })).toBe(7_000 + RATE_LIMIT_PAD_MS);

    // Both a headerless cause and a header-bearing lastError on the same wrapper
    const mixedErr = Object.assign(new Error('Failed after retries'), {
      cause: new Error('inner network note'),
      lastError: Object.assign(new Error('429'), { responseHeaders: { 'retry-after': '9' } }),
    });
    expect(extractRetryAfterHeader(mixedErr)).toBe('9');

    // RetryError.errors with Retry-After on an earlier attempt and a headerless final attempt
    const multiAttempt = Object.assign(new Error('Failed after 2 attempts'), {
      errors: [
        Object.assign(new Error('429'), { responseHeaders: { 'retry-after': '7' } }),
        new Error('socket closed'),
      ],
    });
    expect(extractRetryAfterHeader(multiAttempt)).toBe('7');

    // Bounded inspection: a 32-element errors array stops reading once the 16-node budget is reached
    let gettersHit = 0;
    const largeErrors = new Array<unknown>(32);
    for (let i = 0; i < 32; i++) {
      Object.defineProperty(largeErrors, i, {
        enumerable: true,
        get() {
          gettersHit++;
          return { message: `attempt-${i}` };
        },
      });
    }
    expect(extractRetryAfterHeader({ errors: largeErrors })).toBeNull();
    expect(gettersHit).toBeLessThanOrEqual(16);

    // Null slots and depth-boundary errors arrays must also respect the work/depth caps
    let nullGettersHit = 0;
    const nullErrors = new Array<unknown>(32);
    for (let i = 0; i < 32; i++) {
      Object.defineProperty(nullErrors, i, {
        enumerable: true,
        get() {
          nullGettersHit++;
          return null;
        },
      });
    }
    expect(extractRetryAfterHeader({ errors: nullErrors })).toBeNull();
    expect(nullGettersHit).toBeLessThanOrEqual(16);

    let deepGettersHit = 0;
    const deepErrors = new Array<unknown>(32);
    for (let i = 0; i < 32; i++) {
      Object.defineProperty(deepErrors, i, {
        enumerable: true,
        get() {
          deepGettersHit++;
          return { message: `deep-${i}` };
        },
      });
    }
    expect(
      extractRetryAfterHeader({ cause: { cause: { cause: { cause: { errors: deepErrors } } } } }),
    ).toBeNull();
    expect(deepGettersHit).toBe(0);
  });

  test('handles case-insensitive plain objects, Headers instances, nested response.headers, arrays, and cycles', () => {
    expect(extractRetryAfterHeader({ responseHeaders: { 'Retry-After': '3' } })).toBe('3');
    expect(extractRetryAfterHeader({ headers: new Headers({ 'Retry-After': '4' }) })).toBe('4');
    expect(extractRetryAfterHeader({ response: { headers: new Headers({ 'retry-after': '5' }) } })).toBe('5');
    expect(extractRetryAfterHeader({ responseHeaders: { 'retry-after': ['6', '9'] } })).toBe('6');
    expect(extractRetryAfterHeader(null)).toBeNull();
    expect(extractRetryAfterHeader('bare string')).toBeNull();

    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(extractRetryAfterHeader(cyclic)).toBeNull();
  });
});

describe('parseRetryDelayMs & rateLimitDelayMs header integration', () => {
  test('honors Retry-After header (numeric 0, numeric seconds, HTTP-date) without OpenAI prose', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryDelayMs('429 Rate limit exceeded', NEUTRAL_RNG, { retryAfterHeader: '0', nowMs }))
      .toBe(RATE_LIMIT_PAD_MS);
    expect(parseRetryDelayMs('429 Rate limit exceeded', NEUTRAL_RNG, { retryAfterHeader: '3', nowMs }))
      .toBe(3_000 + RATE_LIMIT_PAD_MS);
    expect(
      parseRetryDelayMs('429 Rate limit exceeded', NEUTRAL_RNG, {
        retryAfterHeader: 'Wed, 21 Oct 2026 07:28:02 GMT',
        nowMs,
      }),
    ).toBe(2_000 + RATE_LIMIT_PAD_MS);
    // Past HTTP-date clamps to 0 + pad
    expect(
      parseRetryDelayMs('429 Rate limit exceeded', NEUTRAL_RNG, {
        retryAfterHeader: 'Wed, 21 Oct 2026 07:27:00 GMT',
        nowMs,
      }),
    ).toBe(RATE_LIMIT_PAD_MS);
  });

  test('clamps capped header delays under max jitter and never jitters below provider Retry-After minimum', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryDelayMs('429', MAX_JITTER_RNG, { retryAfterHeader: '999999', nowMs }))
      .toBe(RATE_LIMIT_MAX_BACKOFF_MS);
    expect(parseRetryDelayMs('429', MAX_JITTER_RNG, { retryAfterHeader: '999999', nowMs, maxBackoffMs: 12_000 }))
      .toBe(12_000);
    // Negative jitter must never shorten a valid Retry-After below the provider's stated minimum
    expect(parseRetryDelayMs('429', MIN_JITTER_RNG, { retryAfterHeader: '240', nowMs })).toBe(240_000);
    expect(parseRetryDelayMs('429', MIN_JITTER_RNG, { retryAfterHeader: '3', nowMs })).toBe(3_000);
    expect(rateLimitDelayMs('429', 0, MIN_JITTER_RNG, { retryAfterHeader: '240', nowMs })).toBe(240_000);
    // Prose and fallback still preserve full ±30% jitter
    expect(parseRetryDelayMs('Please try again in 10s', MIN_JITTER_RNG)).toBe(Math.floor(10_500 * 0.7));
  });

  test('precedence: valid header wins over prose; invalid header falls through to prose; neither uses fallback', () => {
    const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    // Valid header wins over shorter prose
    expect(
      parseRetryDelayMs('Please try again in 10ms', NEUTRAL_RNG, { retryAfterHeader: '5', nowMs }),
    ).toBe(5_000 + RATE_LIMIT_PAD_MS);
    // Invalid/negative header falls through cleanly to prose
    expect(
      parseRetryDelayMs('Please try again in 200ms', NEUTRAL_RNG, { retryAfterHeader: '-5', nowMs }),
    ).toBe(200 + RATE_LIMIT_PAD_MS);
    expect(
      parseRetryDelayMs('Please try again in 200ms', NEUTRAL_RNG, { retryAfterHeader: 'garbage', nowMs }),
    ).toBe(200 + RATE_LIMIT_PAD_MS);
    // Invalid header + no prose falls back to 60s
    expect(
      parseRetryDelayMs('429 Too Many Requests', NEUTRAL_RNG, { retryAfterHeader: '-5', nowMs }),
    ).toBe(RATE_LIMIT_FALLBACK_MS);
  });

  test('rateLimitDelayMs reads Retry-After from wrapped error cause and avoids 60s fallback', () => {
    const wrappedZero = new AITransientError('Rate limit exceeded', {
      statusCode: 429,
      responseHeaders: { 'retry-after': '0' },
    });
    // Attempt 0: hinted is 500ms, attempt floor is 1000ms -> 1000ms (NOT 60,000ms fallback!)
    expect(rateLimitDelayMs(wrappedZero.message, 0, NEUTRAL_RNG, { error: wrappedZero }))
      .toBe(RATE_LIMIT_ATTEMPT_FLOOR_MS[0]);

    const wrappedLarge = new AITransientError('Rate limit exceeded', {
      statusCode: 429,
      responseHeaders: { 'retry-after': '120' },
    });
    expect(rateLimitDelayMs(wrappedLarge.message, 0, NEUTRAL_RNG, { error: wrappedLarge }))
      .toBe(120_000 + RATE_LIMIT_PAD_MS);
  });
});
