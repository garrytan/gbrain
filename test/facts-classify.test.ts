/**
 * cosineSimilarity unit tests (classify.ts).
 */

import { describe, test, expect } from 'bun:test';
import { cosineSimilarity } from '../src/core/facts/classify.ts';

function vec(...xs: number[]): Float32Array {
  return new Float32Array(xs);
}

describe('cosineSimilarity', () => {
  test('identity is 1.0', () => {
    const a = vec(1, 2, 3);
    expect(cosineSimilarity(a, a)).toBeCloseTo(1.0, 6);
  });

  test('orthogonal vectors are 0', () => {
    expect(cosineSimilarity(vec(1, 0, 0), vec(0, 1, 0))).toBeCloseTo(0, 6);
  });

  test('proportional vectors (different magnitudes) are 1.0', () => {
    expect(cosineSimilarity(vec(2, 0, 0), vec(7, 0, 0))).toBeCloseTo(1.0, 6);
  });

  test('length mismatch returns 0', () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toBe(0);
  });

  test('zero vector returns 0 (no NaN)', () => {
    expect(cosineSimilarity(new Float32Array([0, 0, 0]), vec(1, 0, 0))).toBe(0);
  });

  test('empty vectors return 0', () => {
    expect(cosineSimilarity(new Float32Array([]), new Float32Array([]))).toBe(0);
  });
});
