import { describe, expect, test } from 'bun:test';
import { DEFAULT_WEIGHT, assignParts, parsePart, parseWeights } from '../../scripts/rust-engine-pool-split.ts';

describe('scripts/rust-engine-pool-split.ts', () => {
  const lane = (name: string, i: number) => ({ id: String(i + 1).padStart(3, '0'), name });
  test('puts every lane in exactly one part, longest first onto the lighter part, and is deterministic', () => {
    const lanes = ['a', 'b', 'c', 'd', 'e'].map(lane);
    const weights = parseWeights('a\t100\nb\t60\nc\t50\nd\t40\ne\t10\n');
    const parts = assignParts(lanes, weights, 2);
    expect(parts).toEqual([0, 1, 1, 0, 1]);
    expect(assignParts(lanes, weights, 2)).toEqual(parts);
    expect(assignParts(lanes, weights, 1)).toEqual([0, 0, 0, 0, 0]);
  });

  test('a lane with no weight gets the default weight and is still assigned', () => {
    const lanes = ['heavy', 'new-1', 'new-2'].map(lane);
    const parts = assignParts(lanes, parseWeights('heavy\t' + (DEFAULT_WEIGHT * 2) + '\n'), 2);
    expect(parts).toEqual([0, 1, 1]);
    expect(parts.every(p => p === 0 || p === 1)).toBe(true);
  });

  test('refuses a malformed part, weight table, empty lane name or repeated lane name', () => {
    for (const part of ['', '0/2', '3/2', '1/0', '1', '1/2/3', 'a/b']) expect(() => parsePart(part)).toThrow();
    expect(parsePart('2/2')).toEqual({ k: 2, n: 2 });
    expect(() => parseWeights('a 10\n')).toThrow();
    expect(() => parseWeights('a\t10\na\t20\n')).toThrow();
    expect(() => assignParts([lane('x', 0), lane('x', 1)], new Map(), 2)).toThrow();
    expect(() => assignParts([lane('', 0)], new Map(), 2)).toThrow();
  });
});
