import { expect, test } from 'bun:test';
import { deliveredBlockLineRange } from '../src/core/line-anchors.ts';

test('a clipped window only links hits that still intersect the delivered text', () => {
  const hit = { chunk_id: 31, mapped: true, pieces: [0], start: 4, end: 9 };
  const block = {
    unit: 'window',
    doc: {
      text: 'sky amber',
      pieces: [{ run: 0, start: 0, end: 4 }],
      runs: [{ baseOffset: 0, lineStart: 6 }],
    },
    anchors: [hit],
    selected: new Set([0]),
  };
  const range = () => deliveredBlockLineRange(block, [0], 0);
  expect(range()).toBeUndefined();
  block.anchors.push({ ...hit, chunk_id: 32, start: 0, end: 3 });
  expect(range()?.meta.primaryChunkId).toBe(32);
  block.doc.pieces[0]!.end = 5;
  expect(range()?.meta.primaryChunkId).toBe(31);
  expect(range()?.line_start).toBe(6);
});
