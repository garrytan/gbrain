import { expect, test } from 'bun:test';
import { normalizeSlot } from '../src/core/facts/slots.ts';

test('separator-only scope is rejected instead of becoming an entity-wide slot', () => {
  const slot = (dimension: string, scope?: string) =>
    normalizeSlot(dimension, 'Example', 'projects/demo', scope);
  expect(slot('vendor')?.dimension).toBe('vendor');
  expect(slot('vendor:cloud')?.dimension).toBe('vendor:cloud');
  expect(slot('vendor:---')).toBeNull();
  expect(slot('vendor', '_-_')).toBeNull();
  expect(slot('lead', ' _- ')).toBeNull();
});
