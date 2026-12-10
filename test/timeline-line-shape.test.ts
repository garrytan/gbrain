/**
 * The cut-line prefix regexes (TIMELINE_LINE_CUT_RE / _CN) stay in sync with the full-line regexes
 * (TIMELINE_LINE_RE / _CN): EVERY prefix of a line the full-line regex admits, cut at any point before its
 * source, opens a cut line — including a cut before the year's first digit and inside a date hyphen (NOTE 3,
 * carbon r2) — and a line the full-line regexes never admit opens none at any such prefix. If the full-line
 * grammar ever changes shape, this pin fails until the cut companions move with it. Hermetic; no database.
 *
 * The separator oracle (TIMELINE_LINE_SEP_RE / _CN) agrees with the same grammar (MUST 3, carbon r3): it fires
 * on exactly the prefixes whose header is PROVEN complete — from the header's closing mark or first separator
 * to the source's first byte — so the cut walk seeds the source from the remainder's start there and nowhere
 * else. A fire before completion would seed summary bytes as the source (a `日` a closing bold still follows);
 * a gap inside the range would drop a real citation into the next pipe's wrong source.
 *
 * Carbon r4: the separator oracle's whitespace is the line grammar's own `\s*` (an NBSP or an ideographic space
 * after the pipe still completes the header), and the cut and separator oracles answer on the head's collapsed
 * text (`oracleText`) — every whitespace token of those oracles is a `\s*`-style run, so the collapsed text
 * answers exactly the heads the full text does, while a refusing head indented before or after the dash can no
 * longer make the engine split the runs (superlinear in the indent). Both pins live here: the language is
 * unchanged on every earlier cut-offset case, and the collapsed oracles answer the pathological heads fast.
 */
import { describe, test, expect } from 'bun:test';
import { cutOracle, oracleText, TIMELINE_LINE_CUT_RE, TIMELINE_LINE_CUT_RE_CN, TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN, TIMELINE_LINE_SEP_RE, TIMELINE_LINE_SEP_RE_CN } from '../src/core/timeline-citations.ts';

const ADMITTED = [
  '- **2024-01-01** | notes/a — summary',
  '**2024-01-01** | notes/a — summary',
  '  - **2024-01-01** | notes/a — summary',
  '- **2024-01-01** |- notes/a — summary',
  '2024年1月2日 | notes/a — summary',
  '- **2024年1月2日** | notes/a — summary',
  '2024年1月2日– summary with an en dash separator',
  // MUST 3 (carbon r3): the CN grammar makes the day unit and the closing bold optional, so a date through the
  // day digits with no `日` is admitted — bold or bare — and a `日` may itself precede a closing bold.
  '- **2024年1月2** | notes/a — summary',
  '2024年1月2 | notes/a — summary',
  '2024年1月2日** | notes/a — summary',
  // MUST 3 (carbon r4): the line grammar's whitespace is `\s*`, so a Unicode space after the pipe completes the
  // header as an ASCII space does — an NBSP or an ideographic space cut otherwise jumps to the summary's pipe.
  '- **2024-01-01** |\u00a0notes/a — summary',
  '- **2024年1月2** |\u3000notes/a — summary',
];

const NOT_ADMITTED = [
  'plain text with no date',
  '- Milk\n- Eggs',
  '**2024-01-01** no separator yet but text follows the date: not a cut inside the header',
  'see **2024-01-01** for context',
  '**bold text that never becomes a date',
];
// A bare '-' or '- ' head opens a cut by design now (the pre-digit admission MUST 3 demands), so no fixture here
// may reduce to one.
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
  test('every prefix of an admitted line, cut before its source, opens a cut line (NOTE 3)', () => {
    for (const line of ADMITTED) {
      const full = TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line);
      expect(full, `fixture must be admitted: ${JSON.stringify(line)}`).toBe(true);
      for (let cut = 1; cut <= sourceStart(line); cut++) {
        const head = line.slice(0, cut);
        expect(TIMELINE_LINE_CUT_RE.test(head) || TIMELINE_LINE_CUT_RE_CN.test(head),
          `prefix ${cut} of ${JSON.stringify(line)} must open a cut`).toBe(true);
      }
    }
  });

  test('a line the full-line regexes never admit opens no cut', () => {
    for (const line of NOT_ADMITTED) {
      expect(TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line), `fixture must not be admitted: ${JSON.stringify(line)}`).toBe(false);
      for (let cut = 1; cut <= sourceStart(line); cut++) {
        const head = line.slice(0, cut);
        // A head that is itself a (partial) bullet-header skeleton legitimately opens one (MUST 3).
        if (/^\s*(?:-\s*)?\*{0,2}\d{0,4}(?:-\d{0,2}){0,2}\*{0,2}\s*[|\-–—]*\s*$/.test(head)
          || /[ \t]-[ \t]*\*{0,2}\d{0,4}(?:-\d{0,2}){0,2}\*{0,2}[ \t]*[|\-–—]*[ \t]*$/.test(head)) continue;
        expect(TIMELINE_LINE_CUT_RE.test(head) || TIMELINE_LINE_CUT_RE_CN.test(head),
          `non-citation prefix must not open a cut: ${JSON.stringify(head)}`).toBe(false);
      }
    }
  });

  test('the separator oracle fires exactly from the header\'s proven completion to the source (MUST 3, carbon r3)', () => {
    for (const line of ADMITTED) {
      const end = sourceStart(line);
      const fires = (cut: number) => TIMELINE_LINE_SEP_RE.test(line.slice(0, cut)) || TIMELINE_LINE_SEP_RE_CN.test(line.slice(0, cut));
      let complete = 0;
      for (let cut = 1; cut <= end; cut++) if (fires(cut)) { complete = cut; break; }
      expect(complete, `an admitted line's header must complete before its source: ${JSON.stringify(line)}`).toBeGreaterThan(0);
      for (let cut = 1; cut <= end; cut++) {
        expect([cut, fires(cut)], `prefix ${cut} of ${JSON.stringify(line)}`).toEqual([cut, cut >= complete]);
      }
    }
  });

  test('collapsing the head changes no oracle answer (carbon r4)', () => {
    // The oracles answer on oracleText(line) in production; every earlier cut-offset case must answer the same
    // on the full text. Bounded corpus (the unbounded pathological indents are the timing test's, below).
    const heads: string[] = [];
    for (const line of ADMITTED) for (let cut = 1; cut <= sourceStart(line); cut++) heads.push(line.slice(0, cut));
    heads.push(
      '-  - **2024-01-01** |', '- \u00a0\u00a0 **2024年1月2** |', '- **2024-01-01** |\u00a0\u3000',
      '- **2024-01-01** |\u00a0notes/a — summary', '-   **2024年1月2日** | notes/a', '-\t**2024-01-01** |\t',
      '2024年1月2日\t|\t notes/a', `- ${' '.repeat(120)}x`, `${' '.repeat(120)}- **2024年1月2** |`,
      `x **2024-01-01** | notes/a — summary`, '- **2024**', '- **2024年', '- 2024年1月2日** |', '');
    for (const head of heads) {
      const collapsed = oracleText(head);
      const answers = (text: string) => [
        TIMELINE_LINE_CUT_RE.test(text), TIMELINE_LINE_CUT_RE_CN.test(text),
        TIMELINE_LINE_SEP_RE.test(text), TIMELINE_LINE_SEP_RE_CN.test(text),
      ];
      expect([head, answers(collapsed)] as const).toEqual([head, answers(head)]);
    }
  });

  test('the oracles answer the pathological indents in one pass, through the scan\'s own wiring (carbon r4)', () => {
    // Pre-collapse these heads made the engine split the indent runs: 19.3 s on the post-dash junk head, 9.6 s
    // on the post-dash CN head, seconds on the leading-indent head — past the synchronous prepare budget. The
    // pin runs cutOracle, the same function the scan calls, so it times exactly what production runs.
    const heads: [string, boolean, boolean][] = [
      ['-' + ' '.repeat(4090) + 'x', false, false],
      ['-' + ' '.repeat(4080) + '**2024年1月2** |', true, true],
      [' '.repeat(4080) + '- **2024年1月2** | ', true, true],
      [' '.repeat(4077) + '- **2024-01-01** | \u00a0', true, true],
      ['x'.repeat(4096), false, false],
    ];
    for (const [head, wantCut, wantSep] of heads) {
      const t0 = Date.now();
      const answers = cutOracle(head);
      const ms = Date.now() - t0;
      expect([answers.cutOpen, answers.atSeparator, JSON.stringify(head.slice(0, 24))]).toEqual([wantCut, wantSep, JSON.stringify(head.slice(0, 24))]);
      expect(ms, `the oracles must answer ${JSON.stringify(head.slice(0, 24))}… in one pass, not ${ms} ms`).toBeLessThan(100);
    }
  });
});
