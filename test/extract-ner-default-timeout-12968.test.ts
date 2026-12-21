/**
 * #12968: extract-ner must carry a 30-minute default timeout in HANDLER_DEFAULT_TIMEOUT_MS
 * instead of inheriting the 300s null-default.
 */
import { describe, expect, test } from 'bun:test';
import { defaultTimeoutMsFor } from '../src/core/minions/handler-timeouts.ts';

describe('extract-ner default wall-clock budget (#12968)', () => {
  test('extract-ner resolves to 30 minutes while unknown short handlers remain null', () => {
    expect(defaultTimeoutMsFor('extract-ner')).toBe(30 * 60 * 1000);
    expect(defaultTimeoutMsFor('short-unknown-handler-example')).toBeNull();
  });
});
