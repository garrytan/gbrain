import { describe, expect, test } from 'bun:test';
import { deliveredBlockLineRange } from '../src/core/line-anchors.ts';

describe('#12909: deliveredBlockLineRange clips piece end by trailingTrimmed', () => {
  test('omits line range when trailing budget trim dropped the match span', () => {
    const block = {
      unit: 'window' as const,
      doc: {
        text: 'sky amber glow',
        pieces: [{ run: 0, start: 0, end: 14 }],
        runs: [{ baseOffset: 0, lineStart: 6 }],
      },
      anchors: [{ chunk_id: 31, mapped: true, pieces: [0], start: 10, end: 14 }],
      selected: new Set([0]),
    };

    // Full piece delivers offset 0..14 -> intersects anchor 10..14
    expect(deliveredBlockLineRange(block, [0], 0)?.meta.primaryChunkId).toBe(31);
    // Trimming 4 trailing chars delivers offset 0..10 -> anchor 10..14 is completely dropped
    expect(deliveredBlockLineRange(block, [0], 4)).toBeUndefined();
    // Trimming 3 trailing chars delivers offset 0..11 -> still intersects anchor 10..14
    expect(deliveredBlockLineRange(block, [0], 3)?.meta.primaryChunkId).toBe(31);
  });
});
