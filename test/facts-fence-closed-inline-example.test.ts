import { expect, test } from 'bun:test';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, timelineHasGenuineFactsFenceMarker } from '../src/core/facts-fence.ts';

const table = '| Kind | Claim |\n| --- | --- |\n| fact | Brass |';

test('a table after a closed inline example is not captured', () => {
  const text = `Notation: ${FACTS_FENCE_BEGIN} through ${FACTS_FENCE_END}.\n${table}`;
  expect(timelineHasGenuineFactsFenceMarker(text)).toBe(false);
});

test('an unclosed inline opener followed by a table still counts', () => {
  expect(timelineHasGenuineFactsFenceMarker(`Ledger: ${FACTS_FENCE_BEGIN}\n${table}\n${FACTS_FENCE_END}`)).toBe(true);
  expect(timelineHasGenuineFactsFenceMarker(`Ledger: ${FACTS_FENCE_BEGIN} ${table.split('\n')[0]}`)).toBe(true);
});
