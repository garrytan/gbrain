/**
 * `streamCitationSources` must name every citation source a body's bytes hold:
 * the dated-bullet grammar it already read, and the inline `[Source: …, date]`
 * grammar (`inlineCitationSourceEntries`), over the same streamed lines with the
 * same protected-region and multibyte-split behavior.
 */
import { expect, test } from 'bun:test';
import { streamCitationSources } from '../src/core/timeline-source-blocks.ts';

const oneShot = (body: string) => {
  let sent = false;
  return async () => {
    if (sent) return null;
    sent = true;
    return Buffer.from(body, 'utf8');
  };
};

/** Byte-by-byte so multibyte characters and line splits cross read boundaries. */
async function byteByByte(body: string): Promise<string[]> {
  const bytes = Buffer.from(body, 'utf8');
  let at = 0;
  return streamCitationSources(async () => (at >= bytes.length ? null : bytes.subarray(at, (at += 1))));
}

test('names an inline citation source in a plain paragraph', async () => {
  expect(await streamCitationSources(oneShot('Public.\n\nSecret. [Source: notes/a, 2026-10-06]\n'))).toEqual(['notes/a']);
});

test('names every source of a multi-source inline citation', async () => {
  const sources = await streamCitationSources(oneShot('Note. [Source: notes/a, 2026-10-06; notes/b, 2026-09-28]\n'));
  expect(sources.sort()).toEqual(['notes/a', 'notes/b']);
});

test('names an inline citation that continues over one line of its paragraph', async () => {
  const body = 'The call happened\nover two lines [Source: notes/a, 2026-10-06]\n';
  expect(await streamCitationSources(oneShot(body))).toEqual(['notes/a']);
  expect(await byteByByte(body)).toEqual(['notes/a']);
});

test('does not name a citation quoted inside inline code or a fenced block', async () => {
  expect(await streamCitationSources(oneShot('Write `[Source: notes/a, 2026-10-06]` like this.\n'))).toEqual([]);
  expect(await streamCitationSources(oneShot('```\n[Source: notes/a, 2026-10-06]\n```\n'))).toEqual([]);
});

test('names citations in separate paragraphs on both sides of a blank line', async () => {
  const sources = await streamCitationSources(oneShot('[Source: notes/a, 2026-10-06]\n\n[Source: notes/b, 2026-10-07]\n'));
  expect(sources.sort()).toEqual(['notes/a', 'notes/b']);
});

test('still names the dated-bullet grammar it always read', async () => {
  const body = '- **2026-12-01** | notes/x — summary\n  detail\nplain after blank\n';
  const sources = await streamCitationSources(oneShot(body));
  expect(sources).toContain('notes/x');
});

test('names an inline citation inside a heading paragraph', async () => {
  expect(await streamCitationSources(oneShot('## Meeting [Source: notes/a, 2026-10-06]\n'))).toEqual(['notes/a']);
});

test('survives a multibyte citation split across reads', async () => {
  const body = '公開メモ。秘密の内容 [Source: notes/a, 2026-10-06]\n';
  expect(await byteByByte(body)).toEqual(['notes/a']);
});

test('names nothing when no citation is present', async () => {
  expect(await streamCitationSources(oneShot('Plain prose with a pipe | but no citation.\n'))).toEqual([]);
});
