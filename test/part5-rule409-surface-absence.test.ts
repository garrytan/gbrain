// Test-only future-addition gate: exact set equality permits only these implemented Part 6 additions;
// every other historical name stays absent. A later part extends the exact list in its own master merge.
// Each name has a three-engine implementation and a parity test:
// readChatUsage: test/engine-parity/part6-telemetry-proof.test.ts (priced/unpriced calls and window exclusion).
// renameSource: test/engine-parity/part6-sources-proof.test.ts (display name changes, identity/pages preserved).
import { expect, test } from 'bun:test';
import fixture from './fixtures/rule409-historical-surface.json';
import { interfaceMethods } from './engine-parity/coverage.ts';

const historicalNames = fixture.names;
const PART6_ALLOWED = ['readChatUsage', 'renameSource'];

test('Rule409 historical surface fixture is complete, unique, and sorted', () => {
  expect(historicalNames).toHaveLength(409);
  expect(new Set(historicalNames).size).toBe(409);
  expect(historicalNames).toEqual([...historicalNames].sort());
});

test('Rule409 historical additions exactly match the implemented Part 6 allow-list', () => {
  const currentMethods = new Set(interfaceMethods());
  const newlyExposed = historicalNames.filter((name) => currentMethods.has(name));

  expect(newlyExposed).toEqual(PART6_ALLOWED);
});
