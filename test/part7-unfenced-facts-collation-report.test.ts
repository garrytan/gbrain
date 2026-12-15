import { expect, test } from 'bun:test';
import { KNOWN_COLLATION_ORDER_REPORT } from '../src/shadow/evidence.ts';

test('scanUnfencedFactRows named fixture documents the finite non-C byte-order contract', () => {
  expect(KNOWN_COLLATION_ORDER_REPORT).toContain('scanUnfencedFactRows (entity_slug NULLS FIRST, id)');
  expect(KNOWN_COLLATION_ORDER_REPORT).toContain('NULLS FIRST, id');
  expect(KNOWN_COLLATION_ORDER_REPORT).not.toContain('observed');
});

test('resolveAliases names its Rust byte order on non-C sources, which differs from the SQL engines', () => {
  expect(KNOWN_COLLATION_ORDER_REPORT).toContain('resolveAliases (alias_norm, source_id, rank, slug)');
});
