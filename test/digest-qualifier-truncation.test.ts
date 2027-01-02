import { expect, test } from 'bun:test';
import { formatMemoryDigest, MEMORY_DIGEST_TRUNCATED_NOTICE } from '../src/core/context/session-start-output.ts';

test('an oversized instruction is omitted rather than cut before its condition', () => {
  const padding = 'the packed crates and '.repeat(180);
  const heading = '## Packing\n';
  for (const rule of [
    '- Dispatch ' + padding + 'the pallet only after inspection.',
    '- Dispatch the pallet\n  only after inspecting ' + padding + 'the labels.',
    '- Dispatch the pallet\n    - only after inspecting ' + padding + 'the labels.',
  ]) {
    const digest = formatMemoryDigest(heading + rule, ['Packing'], 3072);
    expect(digest).toContain(MEMORY_DIGEST_TRUNCATED_NOTICE);
    expect(digest).not.toContain('Dispatch');
    expect(digest).not.toContain('…');
    expect(formatMemoryDigest(heading + rule, ['Packing'], 8)).toBeNull();
  }
  const short = '- Dispatch the pallet only after inspection.';
  expect(formatMemoryDigest(heading + short, ['Packing'], 3072)).toContain(short);
});
