import { expect, test } from 'bun:test';
import { readStoredSlugSpellings } from '../src/core/rust-engine/store-members/sources.ts';

test('readStoredSlugSpellings forwards indexed spelling keys to the store', async () => {
  const calls: unknown[][] = [];
  const brain = {
    readStoredSlugSpellings(...args: unknown[]) {
      calls.push(args);
      return [];
    },
  };
  const keys = ['notes/café'];

  await readStoredSlugSpellings(brain as never, 'notescaf', { sourceId: 'default' }, '', keys);

  expect(calls).toEqual([['notescaf', 'default', null, '', keys]]);
});
