import { expect, test } from 'bun:test';
import { readGrep } from '../src/core/ops/get-page-slice.ts';

test('a grep term can cross a storage piece but never a line break', async () => {
  const prefix = Buffer.from('z'.repeat(1024 * 1024) + 'och');
  const matches = async (tail: string) => {
    const chunks = (async function* () { yield prefix; yield Buffer.from(tail); })();
    const out = await readGrep(chunks, 'ochre', 0, 256, text => text);
    return (out.grep as { total_matches: number }).total_matches;
  };
  expect(await matches('\nre\n')).toBe(0);
  expect(await matches('re\n')).toBe(1);
});
