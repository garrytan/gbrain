import { describe, expect, test } from 'bun:test';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';

const head = '## Alice Example <alice@example.com> · 2026-09-07 12:21';
const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `Body line ${i + 1} of a plain mail.`).join('\n');

describe('single email page with a title line above the heading', () => {
  test('long body still parses as one message', () => {
    const r = parseConversation('# Subject of the mail\n\n' + head + '\n\n' + lines(25), {});
    expect(r.phase).toBe('regex_match');
    expect(r.messages.length).toBe(1);
  });

  test('title plus three-line preamble stays unmatched', () => {
    const body = ['# T', 'a', 'b', 'c', head, lines(30)].join('\n');
    expect(parseConversation(body, {}).messages.length).toBe(0);
  });
});
