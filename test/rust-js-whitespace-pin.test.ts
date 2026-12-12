/**
 * Pins the Rust engine's JavaScript-whitespace table to the JavaScript engine running this test.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `rust/crates/gbrain-store/src/js_text.rs` lists the characters JavaScript's `trim` strips; that
 *    list is what the Rust engine trims and calls blank, so it must equal `String.prototype.trim` for every
 *    code point.
 *  - Regression: the Rust engine used `str::trim`, which strips U+0085 and keeps U+FEFF, so a body of only a
 *    byte-order mark overwrote a page on Rust and was refused by PGLite and Postgres.
 *  - Why existing coverage misses it: the Rust unit tests check the table against itself.
 *  - Seam: none. The test reads the table's source text and runs the real `trim`.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE = join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'js_text.rs');

/** The `(low, high)` rows of the `JS_WHITESPACE` table, as inclusive code point ranges. */
function tableRanges(): Array<[number, number]> {
  // test-reads-source-ok[structural]: the Rust table is a hand-written constant, so its rows are read from the source they must equal.
  const text = readFileSync(SOURCE, 'utf8');
  const start = text.indexOf('const JS_WHITESPACE');
  const end = text.indexOf('];', start);
  expect(start).toBeGreaterThanOrEqual(0);
  const rows = [...text.slice(start, end).matchAll(/\(\s*0x([0-9A-Fa-f]+)\s*,\s*0x([0-9A-Fa-f]+)\s*\)/g)];
  return rows.map((m) => [parseInt(m[1]!, 16), parseInt(m[2]!, 16)] as [number, number]);
}

describe('js_text.rs whitespace table', () => {
  const ranges = tableRanges();
  const inTable = (code: number) => ranges.some(([low, high]) => code >= low && code <= high);

  test('parses to at least one row', () => {
    expect(ranges.length).toBeGreaterThan(0);
  });

  test('is exactly the set of code points JavaScript trim strips', () => {
    const disagreements: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      // A lone surrogate is not a Rust `char`, and JavaScript does not trim it.
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const c = String.fromCodePoint(code);
      const jsTrims = `${c}x${c}`.trim() === 'x';
      if (jsTrims !== inTable(code)) disagreements.push(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    expect(disagreements).toEqual([]);
  });

  test('keeps U+FEFF and leaves U+0085, the two places Rust str::trim differs', () => {
    expect(inTable(0xfeff)).toBe(true);
    expect(inTable(0x85)).toBe(false);
  });
});
