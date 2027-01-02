import { expect, test } from 'bun:test';
import { BUILTIN_PATTERNS } from '../../src/core/conversation-parser/builtins.ts';
import { parseConversation } from '../../src/core/conversation-parser/parse.ts';

const signal = BUILTIN_PATTERNS.find(pattern => pattern.id === 'signal-export')!;
// The same grammar and pre-check without the bound on backtracking.
const PLAIN = /^(.+?)\s+\((\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+UTC\):\s+(.*)$/;
const PLAIN_QUICK_REJECT = /\s+\(\d{4}-\d{2}-\d{2}/;
const ANCHOR = '(2024-03-15 18:37:00 UTC): hi';

test('signal-export captures the same groups as the plain grammar', () => {
  const alphabet = ['A', ' ', '\t', '\r', '\u2028', '\u00a0', '(', '😀'];
  let prefixes = [''];
  let matched = 0;
  for (let length = 0; length <= 4; length++) {
    for (const prefix of prefixes) for (const tail of [ANCHOR, `${ANCHOR} ${ANCHOR}`, '(2024-03-15)', 'x']) {
      const line = prefix + tail;
      const expected = PLAIN.exec(line)?.slice() ?? null;
      if (expected) matched++;
      expect(signal.regex.exec(line)?.slice() ?? null).toEqual(expected);
      expect(signal.quick_reject!.test(line)).toBe(PLAIN_QUICK_REJECT.test(line));
    }
    prefixes = prefixes.flatMap(prefix => alphabet.map(char => prefix + char));
  }
  expect(matched).toBeGreaterThan(1000);
});

test('a message beside a padded table keeps its speaker, time and text', () => {
  const pad = ' '.repeat(500);
  const body = [`Alice Example${pad}${ANCHOR}`, `| cell${pad}| x |`, `| never closed${pad}`, `Bob Example ${ANCHOR}`].join('\n');
  const { messages } = parseConversation(body, { fallbackDate: '2024-03-15' });
  expect(messages.map(message => message.speaker)).toEqual(['Alice Example', 'Bob Example']);
  expect(messages[0]!.text).toBe(`hi\n| cell${pad}| x |\n| never closed`);
});

for (const [name, end, quick] of [['without a date', 'b', false], ['with a date', 'b (2024-03-15)', true]] as const) {
  test(`signal-export reads a long whitespace run ${name} without quadratic backtracking`, () => {
    const line = 'A' + ' '.repeat(200_000) + end;
    const start = performance.now();
    expect(signal.quick_reject!.test(line)).toBe(quick);
    expect(signal.regex.test(line)).toBe(false);
    // The plain grammar needs over ten seconds here.
    expect(performance.now() - start).toBeLessThan(2_000);
  });
}
