import { describe, expect, test } from 'bun:test';
import { readGrep, SLICE_MAX_CHARS } from '../src/core/ops/get-page-slice.ts';

describe('#11816: readGrep preserves truncated=true when cap backs up over UTF-16 surrogate pair', () => {
  test('surrogate pair straddling budget sets truncated=true while staying within budget', async () => {
    const prefix = 'needle ';
    const filler = 'a'.repeat(SLICE_MAX_CHARS - prefix.length);
    const emojiLine = `${prefix}${filler}😀`;
    const asciiLine = `${prefix}${filler}z`;

    const run = async (line: string) => {
      const stream = (async function* () {
        yield Buffer.from(line, 'utf8');
      })();
      return readGrep(stream, 'needle', 0, SLICE_MAX_CHARS, text => text);
    };

    const asciiRes = (await run(asciiLine)) as { truncated: boolean; chars: number };
    const emojiRes = (await run(emojiLine)) as { truncated: boolean; chars: number };
    expect(asciiRes.truncated).toBe(true);
    expect(emojiRes.truncated).toBe(true);
    expect(emojiRes.chars).toBeLessThanOrEqual(SLICE_MAX_CHARS);
  });
});
