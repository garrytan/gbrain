import { expect, test } from 'bun:test';
import fixture from './fixtures/rule409-historical-surface.json';
import { interfaceMethods } from './engine-parity/coverage.ts';

const historicalNames = fixture.names;

test('Rule409 historical surface fixture is complete, unique, and sorted', () => {
  expect(historicalNames).toHaveLength(409);
  expect(new Set(historicalNames).size).toBe(409);
  expect(historicalNames).toEqual([...historicalNames].sort());
});

test('Rule409 historical names remain absent from the current BrainEngine closure', () => {
  const currentMethods = new Set(interfaceMethods());
  const newlyExposed = historicalNames.filter((name) => currentMethods.has(name));

  expect(newlyExposed).toEqual([]);
});
