import { expect, test } from 'bun:test';
import { exactNumbers } from '../src/core/brain-copy/exact-numbers.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';

test('a number that JavaScript would round becomes the text of its digits, and every other stays a number', () => {
  const same = ['0', '-1', '7', '9007199254740991', '-9007199254740991', '0.1', '0.30000000000000004', '1e+30', '1e+21', '1e-7', '-2.5'];
  for (const n of same) expect(exactNumbers(n)).toBe(n);
  for (const [n, said] of [['1.50', '1.5'], ['100.00', '100'], ['1E3', '1000'], ['1000000000000000000000000000000', '1e+30'], ['0.0', '0'], ['-0', '0'], ['0.00000010', '1e-7']] as const) expect(exactNumbers(n)).toBe(said);
  const long = ['9007199254740992', '9007199254740993', '-9007199254740993', '1234567890123456789', '12345678901234567890', '100000000000000000', '1000000000000000000000000000001', '0.12345678901234567891', '1234567890123.45678901', `1${'0'.repeat(400)}`];
  for (const n of long) expect(exactNumbers(n)).toBe(`"${n}"`);
});

test('text is left as it is, and names, lists and maps keep their places', () => {
  const json = '{"12345678901234567890": "12345678901234567890", "a \\"1234567890123456789\\\\": [1234567890123456789, {"b": 12345678901234567891, "c": "\\\\"}], "d": null, "e": true}';
  expect(JSON.parse(exactNumbers(json))).toEqual({ '12345678901234567890': '12345678901234567890', 'a "1234567890123456789\\': ['1234567890123456789', { b: '12345678901234567891', c: '\\' }], d: null, e: true });
  const long = `{"t": "${'x\\n'.repeat(500_000)}", "n": 1}`;
  expect(exactNumbers(long)).toBe(long);
});

test('a file says the same', () => {
  const json = '{"id": 1234567890123456789, "of": [-9223372036854775807, 1e30, 0.12345678901234567891], "small": 1e-7, "n": 1.50}';
  const fields = JSON.parse(exactNumbers(json)) as Record<string, unknown>;
  const file = serializePageToMarkdown({ slug: 'notes/a', type: 'note', title: 'A', compiled_truth: 'A.', timeline: '', frontmatter: fields } as Page, []);
  expect(parseMarkdown(file).frontmatter).toEqual({ id: '1234567890123456789', of: ['-9223372036854775807', 1e30, '0.12345678901234567891'], small: 1e-7, n: 1.5 });
});
