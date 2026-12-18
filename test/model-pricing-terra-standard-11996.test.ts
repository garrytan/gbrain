import { describe, expect, test } from 'bun:test';
import { canonicalLookup } from '../src/core/model-pricing.ts';

describe('gpt-5.6-terra Standard short-context rate (#11996)', () => {
  test('terra is $2 in / $12 out per million; sol unchanged', () => {
    const terra = canonicalLookup('openai:gpt-5.6-terra');
    expect(terra?.input).toBe(2);
    expect(terra?.output).toBe(12);
    const sol = canonicalLookup('openai:gpt-5.6-sol');
    expect(sol?.input).toBe(5);
    expect(sol?.output).toBe(30);
  });
});
