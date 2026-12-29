/** get_page grep reads each dated timeline entry as its own record, so a match returns that entry and not the whole list (#14736). */
import { expect, test } from 'bun:test';
import { readGrep } from '../src/core/ops/get-page-slice.ts';

async function* stream(text: string): AsyncGenerator<Buffer> { yield Buffer.from(text); }
const day = (i: number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
/** `n` entries as add_timeline_entry writes them, oldest first; only the last one names a heron, in its detail line. */
const page = (n: number) => ['# Garden log', '', '## Timeline', '', ...Array.from({ length: n }, (_, i) =>
  `- **${day(i)}** | log — Watered the beds, round ${i + 1}.${i === n - 1 ? '\n  Saw a heron at the pond.' : ''}`)].join('\n') + '\n';
const grep = async (text: string, term: string, context = 0) => await readGrep(stream(text), term, context, 100_000, t => t) as
  { truncated: boolean; grep: { total_matches: number; blocks: Array<{ line_start: number; line_end: number; text: string }> } };

test('a match in a timeline returns the matching entry with its detail lines, not the whole list', async () => {
  const out = await grep(page(40), 'heron');
  expect(out.grep.blocks).toMatchObject([{ line_start: 44, line_end: 45, text: `- **${day(39)}** | log — Watered the beds, round 40.\n  Saw a heron at the pond.` }]);
});

test('context counts entries', async () => {
  const out = await grep(page(40), 'round 20.', 1);
  expect(out.grep.blocks.map(b => b.text)).toEqual([[19, 20, 21].map(n => `- **${day(n - 1)}** | log — Watered the beds, round ${n}.`).join('\n')]);
});

test('every matching entry counts', async () => {
  expect((await grep(page(12), 'round 1')).grep.total_matches).toBe(4);
});

test('the match is in the returned text however long the timeline is', async () => {
  const out = await grep(page(2500), 'heron');
  expect(out.grep.total_matches).toBe(1);
  expect(out.grep.blocks[0]!.text).toContain('heron');
  expect(out.truncated).toBe(false);
});

test('a plain list and dated lines in a code block stay one paragraph', async () => {
  expect((await grep('- one\n- heron\n- three\n', 'heron')).grep.blocks[0]!.text).toBe('- one\n- heron\n- three');
  const code = '```\n- **2026-01-01** | a\n- **2026-01-02** | heron\n```';
  expect((await grep(`${code}\n`, 'heron')).grep.blocks[0]!.text).toBe(code);
});
