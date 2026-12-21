import { describe, expect, test } from 'bun:test';
import { defaultTimeoutMsFor } from '../src/core/minions/handler-timeouts.ts';

describe('extract-ner default wall-clock budget (#12968)', () => {
  test('brain-wide extract-ner gets a long-job budget, not the 300s null-default', () => {
    const ms = defaultTimeoutMsFor('extract-ner');
    expect(ms).not.toBeNull();
    expect(ms ?? 0).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });
});
