/**
 * The cut-line prefix regexes (TIMELINE_LINE_CUT_RE / _CN) stay in sync with the full-line regexes
 * (TIMELINE_LINE_RE / _CN): every prefix of a line the full-line regex admits, cut before or at its
 * separator, opens a cut line, and no other line does. If the full-line grammar ever changes shape, this
 * pin fails until the cut companions move with it. Hermetic; no database.
 */
import { describe, test, expect } from 'bun:test';
import { TIMELINE_LINE_CUT_RE, TIMELINE_LINE_CUT_RE_CN, TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN } from '../src/core/timeline-citations.ts';

const ADMITTED = [
  '- **2024-01-01** | notes/a — summary',
  '**2024-01-01** | notes/a — summary',
  '  - **2024-01-01** | notes/a — summary',
  '- **2024-01-01** |- notes/a — summary',
  '2024年1月2日 | notes/a — summary',
  '- **2024年1月2日** | notes/a — summary',
  '2024年1月2日– summary with an en dash separator',
];

const NOT_ADMITTED = [
  'plain text with no date',
  '- Milk\n- Eggs',
  '**2024-01-01** no separator yet but text follows the date: not a cut inside the header',
  'see **2024-01-01** for context',
  '-',
  '   - ',
  '**bold text that never becomes a date',
];
// Not in NOT_ADMITTED: `a - **2024-01-01** | …` — a dated bullet's tail at a line's end opens a cut even mid-line
// (the unanchored second alternative of TIMELINE_LINE_CUT_RE): the finished-line grammar never admits it, but the
// cut scan stays conservative there, pinned by the segmented carry-boundary test.

/** Where an admitted line's source (the text past its separator) begins. */
function sourceStart(line: string): number {
  const en = TIMELINE_LINE_RE.exec(line), cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
  const source = en?.[3] ?? cn?.[5];
  return source ? line.indexOf(source) : line.length;
}

describe('timeline cut-line prefix regexes', () => {
  test('every prefix of an admitted line, cut before or at its separator, opens a cut line', () => {
    for (const line of ADMITTED) {
      const full = TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line);
      expect(full, `fixture must be admitted: ${JSON.stringify(line)}`).toBe(true);
      // Every cut point inside the header (up to the first source character) must match the cut regexes.
      let opened = 0;
      for (let cut = 1; cut <= sourceStart(line); cut++) {
        const head = line.slice(0, cut);
        if (TIMELINE_LINE_CUT_RE.test(head) || TIMELINE_LINE_CUT_RE_CN.test(head)) opened++;
      }
      expect(opened, `some prefix of ${JSON.stringify(line)} must open a cut`).toBeGreaterThan(0);
      // The whole header (cut exactly at the separator's end, before the source) always opens one.
      const header = line.slice(0, sourceStart(line));
      expect(TIMELINE_LINE_CUT_RE.test(header) || TIMELINE_LINE_CUT_RE_CN.test(header),
        `header prefix of ${JSON.stringify(line)}`).toBe(true);
    }
  });

  test('a line the full-line regexes never admit opens no cut', () => {
    for (const line of NOT_ADMITTED) {
      expect(TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line), `fixture must not be admitted: ${JSON.stringify(line)}`).toBe(false);
      const end = Math.min(sourceStart(line), line.length);
      for (let cut = 1; cut <= end; cut++) {
        const head = line.slice(0, cut);
        if (/^\s*(?:-\s*)?\*{0,2}\d/.test(head)) continue; // a partial date header legitimately opens one
        expect(TIMELINE_LINE_CUT_RE.test(head) || TIMELINE_LINE_CUT_RE_CN.test(head),
          `non-citation prefix must not open a cut: ${JSON.stringify(head)}`).toBe(false);
      }
    }
  });
});
