/**
 * The Rust store counts statement bytes with the text JavaScript gives a number (`js_number.rs`). Its fixture holds each
 * number's bits and the text it expects; JavaScript re-derives that text here, so the expectations never come from Rust.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const FIXTURE = new URL('../rust/crates/gbrain-store/src/js_number_cases.tsv', import.meta.url);

test('js_number_cases.tsv holds the text String(n) and JSON.stringify give each number', () => {
  const view = new DataView(new ArrayBuffer(8));
  const lines = readFileSync(FIXTURE, 'utf8').split('\n').filter(line => line !== '' && !line.startsWith('#'));
  expect(lines.length).toBeGreaterThan(350);
  const seen = new Set<string>();
  for (const line of lines) {
    const [bits, text] = line.split('\t');
    expect(bits).toMatch(/^[0-9a-f]{16}$/);
    expect(seen.has(bits!)).toBe(false);
    seen.add(bits!);
    view.setBigUint64(0, BigInt(`0x${bits}`));
    const n = view.getFloat64(0);
    expect({ bits, text }).toEqual({ bits, text: String(n) });
    expect(JSON.stringify(n)).toBe(text!);
  }
  // The named edge cases are all in it.
  const texts = new Set(lines.map(line => line.split('\t')[1]));
  for (const text of ['0', '10000000000', '-2147483649', '1e+21', '1e-7', '5e-324', '0.000001', '9007199254740991', '123456789012345680000']) {
    expect(texts.has(text)).toBe(true);
  }
});
