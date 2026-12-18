import { beforeAll, expect, test } from 'bun:test';
import { ENGINE_ROOT } from '../src/core/engine-root.ts';
import { isAbandonedPgliteLock, snapshotPglitePreOpenLocks } from '../src/core/pglite-lifecycle.ts';

const lockId = 'gbrain-sync:fixture';
let root: Record<PropertyKey, unknown>;

beforeAll(async () => {
  root = {
    holdsDatastoreLock: () => true,
    readCycleLocks: async () => [{ id: lockId, acquisition_token: null }],
  };
  root[ENGINE_ROOT] = root;
  await snapshotPglitePreOpenLocks(root, 'fixture-store');
});

test('a null pre-open token does not match a replacement lease token', () => {
  expect(isAbandonedPgliteLock(root, lockId, 'replacement-lease')).toBe(false);
});

test('the original null-token pre-open row stays eligible', () => {
  expect(isAbandonedPgliteLock(root, lockId, null)).toBe(true);
});
