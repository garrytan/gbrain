/**
 * The segmented-page test fixtures (test/helpers/page-body-fixtures.ts) record byte offsets, as the store does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a fixture chunk's raw_byte_end is the UTF-8 byte length of its text, the same count the fixture's
 *    manifest row records for that segment (byteLen), for ASCII, accented, CJK and emoji text.
 *  - Regression: chunk() recorded the UTF-16 length, so a cited segment with '😀' ended its chunk at byte 2 of 4.
 *  - Why existing coverage misses it: every fixture caller used ASCII text.
 *  - Seam: none; the fixture builders themselves.
 */
import { describe, expect, test } from 'bun:test';
import { chunk, manifestRow, segmentText } from './helpers/page-body-fixtures.ts';

describe('page-body fixtures', () => {
  for (const [label, text] of [['ASCII', 'plain words\n'], ['accented', 'café résumé\n'], ['CJK', '東京の会議\n'], ['emoji', 'met 😀 today\n']] as const) {
    test(`a ${label} chunk ends at the segment's UTF-8 byte length`, () => {
      const seg = segmentText(text);
      const row = manifestRow({ pageId: 1, occurrenceId: 1, genFrom: 1, seq: 0, text: seg, byteStart: 0, stagingId: null });
      const c = chunk(1, 0, text);
      expect({ start: c.raw_byte_start, end: c.raw_byte_end }).toEqual({ start: 0, end: row.byteLen });
      expect(c.raw_byte_end).toBe(new TextEncoder().encode(text).byteLength);
    });
  }
});
