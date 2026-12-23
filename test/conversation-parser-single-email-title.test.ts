import { describe, expect, test } from 'bun:test';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';

const head = '## Alice Example <alice@example.com> · 2026-09-07 12:21';
const bodyLines = (n: number) => Array.from({ length: n }, (_, i) => `Body line ${i + 1} of a plain mail.`).join('\n');

describe('#11987: single email page with a title line above header parses via score_continuations_max_preamble_lines', () => {
  test('parses single-anchor email with a title line above the heading while rejecting 3-line preamble', () => {
    const withTitle = parseConversation('# Subject of the mail\n\n' + head + '\n\n' + bodyLines(25), {});
    expect(withTitle.phase).toBe('regex_match');
    expect(withTitle.messages.length).toBe(1);

    const longPreamble = parseConversation(['# Title', 'p1', 'p2', 'p3', head, bodyLines(30)].join('\n'), {});
    expect(longPreamble.messages.length).toBe(0);
  });
});
