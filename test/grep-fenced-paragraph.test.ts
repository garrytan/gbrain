import { expect, test } from 'bun:test';
import { readGrep } from '../src/core/ops/get-page-slice.ts';

test('table-like lines inside a longer code fence remain a single paragraph', async () => {
  const census = async (lines: string[]) => {
    const chunks = (async function* () { yield Buffer.from(lines.join('\n')); })();
    const out = await readGrep(chunks, 'ochre', 0, 256, text => text);
    return out.grep as { total_matches: number; blocks: { match_starts: number[] }[] };
  };
  const rows = ['| ochre clay', '| ochre stone'];
  expect((await census(rows)).total_matches).toBe(2);
  for (const markers of [['~~~~', '~~~', '~~~~'], ['~~~~', '```', '~~~~']]) {
    const result = await census([markers[0], markers[1], ...rows, markers[2]]);
    expect(result.total_matches).toBe(1);
    expect(result.blocks[0]?.match_starts).toEqual([1]);
  }
});
