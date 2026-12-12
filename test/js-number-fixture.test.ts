/**
 * The number table the Rust number formatter is tested against.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: rust/crates/gbrain-store/tests/fixtures/js_numbers.json equals a fresh run of
 *    rust/scripts/js-number-fixture.ts (what this runtime prints for `String(n)`), byte for byte, and
 *    every row's bits name the double its text came from.
 *  - Regression: a table left stale or edited by hand (the Rust tests would then pin a spelling this
 *    runtime does not print), or a row whose text does not parse back to its bits.
 *  - Why existing coverage misses it: the Rust tests only read the table; nothing recomputes it.
 *  - Seam: none. The runtime's own `String(n)`.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildJsNumberFixture, JS_NUMBER_FIXTURE_PATH, renderJsNumberFixture, type JsNumberRow } from '../rust/scripts/js-number-fixture.ts';

test('the committed number table equals what this runtime prints', () => {
  expect(readFileSync(JS_NUMBER_FIXTURE_PATH, 'utf8')).toBe(renderJsNumberFixture(buildJsNumberFixture()));
});

test('every row spells the double its bits name, and covers the cases the formatter must not get wrong', () => {
  const rows = JSON.parse(readFileSync(JS_NUMBER_FIXTURE_PATH, 'utf8')) as JsNumberRow[];
  const view = new DataView(new ArrayBuffer(8));
  for (const row of rows) {
    view.setBigUint64(0, BigInt(`0x${row.bits}`));
    expect(String(view.getFloat64(0))).toBe(row.text);
  }
  const texts = new Set(rows.map((row) => row.text));
  for (const must of ['0', '1e-7', '0.000001', '100000000000000000000', '1e+21', '1.5e+21', '123456789012345680000', '5e-324', '1.7976931348623157e+308', 'NaN', 'Infinity', '-Infinity', '101.5', '0.30000000000000004']) {
    expect(texts.has(must)).toBe(true);
  }
});
