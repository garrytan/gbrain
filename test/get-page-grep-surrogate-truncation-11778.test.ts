import { describe, expect, test } from 'bun:test';
import { readGrep, SLICE_MAX_CHARS } from '../src/core/ops/get-page-slice.ts';

describe('#11778 readGrep preserves truncated=true when character cap backs up over a surrogate pair', () => {
  test('emoji at the 100,000-character budget sets truncated=true while staying within the cap', async () => {
    const prefix = 'needle ';
    const filler = 'a'.repeat(SLICE_MAX_CHARS - prefix.length);
    const emojiLine = `${prefix}${filler}😀`;
    const asciiLine = `${prefix}${filler}z`;

    const run = async (line: string) => {
      const stream = (async function* () {
        yield Buffer.from(line, 'utf8');
      })();
      return await readGrep(stream, 'needle', 0, SLICE_MAX_CHARS, text => text);
    };

    const emojiResult = await run(emojiLine);
    expect(emojiResult.chars as number).toBeLessThanOrEqual(SLICE_MAX_CHARS);
    expect((emojiResult.grep as { total_matches: number; returned_matches: number })).toMatchObject({
      total_matches: 1,
      returned_matches: 1,
    });
    expect((emojiResult.grep as { blocks: Array<{ text: string }> }).blocks[0]?.text).not.toContain('😀');
    expect(emojiResult.truncated).toBe(true);

    const asciiResult = await run(asciiLine);
    expect(asciiResult.chars as number).toBe(SLICE_MAX_CHARS);
    expect(asciiResult.truncated).toBe(true);
  });

  test('a clipped before-context paragraph that is shifted out does not trigger false truncation', async () => {
    const bigUnmatched = 'x'.repeat(SLICE_MAX_CHARS + 50);
    const doc = `${bigUnmatched}\n\nmiddle unmatched\n\nfinal needle line`;
    const stream = (async function* () {
      yield Buffer.from(doc, 'utf8');
    })();
    const result = await readGrep(stream, 'needle', 1, SLICE_MAX_CHARS, text => text);
    expect(result.truncated).toBe(false);
    expect((result.grep as { blocks: Array<{ text: string }> }).blocks[0]?.text).toBe(
      'middle unmatched\n\nfinal needle line',
    );
  });
});
