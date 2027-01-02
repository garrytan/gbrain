/**
 * What a save leaves out of a page's Timeline (src/core/persistence/timeline-kept.ts): the examples both engines run.
 * The Rust engine reads the same file in gbrain-save/src/left_out.rs.
 */
import { describe, expect, test } from 'bun:test';
import { splitBody } from '../src/core/markdown.ts';
import { leftOut } from '../src/core/persistence/timeline-kept.ts';
import examples from './fixtures/timeline-kept/examples.json';

describe('what a new text leaves out of the Timeline', () => {
  for (const { name, page, sent, left } of examples) {
    test(name, () => {
      expect(leftOut(splitBody(page), sent).left).toEqual(left);
      const windows = (text: string) => text.replace(/\n/g, '\r\n');
      expect(leftOut(splitBody(windows(page)), windows(sent)).left).toEqual(left.map(windows));
      // What came back whole is left out of nothing.
      expect(leftOut(splitBody(page), page).left).toEqual([]);
    });
  }
});
