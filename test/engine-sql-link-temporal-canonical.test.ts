import { expect, test } from 'bun:test';
import { writeLinkRelationshipState as canonicalWriteLinkRelationshipState } from '../src/core/engine-sql/link-temporal-producers6a.ts';
import { writeLinkRelationshipState } from '../src/core/engine-sql/link-temporal.ts';

test('link temporal exports the canonical relationship-state writer', () => {
  expect(writeLinkRelationshipState).toBe(canonicalWriteLinkRelationshipState);
});
