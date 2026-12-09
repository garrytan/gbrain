import { expect, test } from 'bun:test';
import fixture from './fixtures/rule409-historical-surface.json';
import { interfaceMethods } from './engine-parity/coverage.ts';

const historicalNames = fixture.names;
/** Public SQL members that stay in the historical inventory until a native consumer registry is built. */
const C1A_CONSUMER_REGISTRY_GAPS = ['deleteConsumerRow', 'probeLiveConsumerRows', 'renewConsumerRow'];

test('Rule409 historical surface fixture is complete, unique, and sorted', () => {
  expect(historicalNames).toHaveLength(380);
  expect(new Set(historicalNames).size).toBe(380);
  expect(historicalNames).toEqual([...historicalNames].sort());
});

test('Rule409 historical names remain absent except the named C1a consumer-registry gaps', () => {
  const currentMethods = new Set(interfaceMethods());
  const newlyExposed = historicalNames.filter((name) => currentMethods.has(name));

  expect(newlyExposed).toEqual(C1A_CONSUMER_REGISTRY_GAPS);
});
