#!/usr/bin/env bun
/**
 * Writes (or checks) rust/crates/gbrain-store/tests/fixtures/js_numbers.json, the table the Rust
 * number formatter (`js_number` in rust/crates/gbrain-store/src/text_rules.rs) is tested against.
 *
 * Every `text` in the file is what this JavaScript runtime prints for `String(n)`, never what the
 * Rust code prints. Each row names the double by its 64 bits (`bits`, 16 hex digits) so that
 * nothing in the table passes through a decimal parser on the Rust side. The rows are:
 *  - the named cases (negative zero, both exponent edges, the largest and smallest doubles, NaN,
 *    both infinities, 0.1 + 0.2, whole numbers that need 17 digits, and doubles that have two
 *    shortest decimal spellings);
 *  - a fixed pseudo-random sample (a seeded generator, so a rerun writes the same file): random
 *    bit patterns, short decimals across the exponent range, and whole numbers near 2^53 to 1e21.
 *
 * test/js-number-fixture.test.ts recomputes the same file in every test run and fails when it
 * differs, so a stale table cannot pass.
 *
 * Usage (from the repository root):
 *   bun rust/scripts/js-number-fixture.ts           # check: exit 1 on any difference
 *   bun rust/scripts/js-number-fixture.ts --write   # rewrite the fixture
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const JS_NUMBER_FIXTURE_PATH = resolve(here, '../crates/gbrain-store/tests/fixtures/js_numbers.json');

export interface JsNumberRow {
  name: string;
  /** The 64 bits of the double, 16 lowercase hex digits. */
  bits: string;
  /** `String(n)` in this runtime. */
  text: string;
}

const buf = new DataView(new ArrayBuffer(8));
function bitsOf(n: number): string {
  buf.setFloat64(0, n);
  return buf.getBigUint64(0).toString(16).padStart(16, '0');
}
function fromBits(bits: bigint): number {
  buf.setBigUint64(0, bits);
  return buf.getFloat64(0);
}

/** A seeded generator (mulberry32) so the sample is the same on every run. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMED: Array<[string, number]> = [
  ['negative zero', -0],
  ['zero', 0],
  ['one', 1],
  ['minus one', -1],
  ['101.5', 101.5],
  ['1e-7 (smallest exponent form)', 1e-7],
  ['1e-6 (largest plain small number)', 1e-6],
  ['-1e-7', -1e-7],
  ['1.5e-7', 1.5e-7],
  ['0.000001234', 0.000001234],
  ['1e20 (largest plain whole number)', 1e20],
  ['1e21 (smallest exponent form)', 1e21],
  ['-1e21', -1e21],
  ['1.5e21', 1.5e21],
  ['123456789012345680000', 123456789012345680000],
  ['2^53', 2 ** 53],
  ['2^53 + 2', 2 ** 53 + 2],
  ['9007199254740993 (rounds to 2^53)', 9007199254740993],
  ['2^60', 2 ** 60],
  ['2^63 (the first double past the bigint maximum)', 2 ** 63],
  ['2^64', 2 ** 64],
  ['smallest subnormal (5e-324)', 5e-324],
  ['largest double', 1.7976931348623157e308],
  ['-largest double', -1.7976931348623157e308],
  ['smallest normal double', 2.2250738585072014e-308],
  ['Number.EPSILON', Number.EPSILON],
  ['0.1 + 0.2', 0.1 + 0.2],
  ['1/3', 1 / 3],
  ['100000000000000.12 (17 digits)', 100000000000000.12],
  ['123456789.12345679', 123456789.12345679],
  ['whole number with a 17-digit tail', 1234567890123456800],
  ['offset 2813227656015.5312 (two shortest spellings)', 2813227656015.5312],
  ['offset 2813227656115.5312 (two shortest spellings)', 2813227656115.5312],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
];

export function buildJsNumberFixture(): JsNumberRow[] {
  const rows: JsNumberRow[] = NAMED.map(([name, n]) => ({ name, bits: bitsOf(n), text: String(n) }));
  const rand = generator(20261211);
  const push = (name: string, n: number) => rows.push({ name, bits: bitsOf(n), text: String(n) });
  // Random bit patterns, every finite double equally likely: mostly exponent forms.
  for (let i = 0; i < 120; ) {
    const hi = BigInt(Math.floor(rand() * 2 ** 32));
    const lo = BigInt(Math.floor(rand() * 2 ** 32));
    const n = fromBits((hi << 32n) | lo);
    if (Number.isFinite(n)) push(`random bits ${i++}`, n);
  }
  // Short decimals across the range the formatter changes form in.
  for (let i = 0; i < 160; i++) {
    const digits = 1 + Math.floor(rand() * 17);
    let mantissa = '';
    for (let d = 0; d < digits; d++) mantissa += String(Math.floor(rand() * 10));
    const exp = Math.floor(rand() * 40) - 12;
    const sign = rand() < 0.2 ? '-' : '';
    const text = `${sign}${mantissa}e${exp}`;
    push(`decimal ${text}`, Number(text));
  }
  // Whole numbers from 2^53 up to the exponent edge, where the digits run out before the zeros.
  for (let i = 0; i < 80; i++) {
    const n = Math.floor(2 ** 53 + rand() * (1e21 - 2 ** 53));
    push(`whole number ${i}`, n);
  }
  // Seventeen-digit decimals near 1e12..1e15, where two spellings of the shortest length can exist.
  for (let i = 0; i < 80; i++) {
    const n = Math.floor(rand() * 1e15) + rand();
    push(`fraction ${i}`, n);
  }
  return rows;
}

export function renderJsNumberFixture(rows: JsNumberRow[]): string {
  return `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`;
}

if (import.meta.main) {
  const fresh = renderJsNumberFixture(buildJsNumberFixture());
  if (process.argv.includes('--write')) {
    writeFileSync(JS_NUMBER_FIXTURE_PATH, fresh);
    console.log(`wrote ${JS_NUMBER_FIXTURE_PATH} (${fresh.length} bytes)`);
  } else if (readFileSync(JS_NUMBER_FIXTURE_PATH, 'utf8') !== fresh) {
    console.error('rust/crates/gbrain-store/tests/fixtures/js_numbers.json differs from this runtime; rerun with --write and review the diff');
    process.exit(1);
  } else {
    console.log('js_numbers.json matches this runtime');
  }
}
