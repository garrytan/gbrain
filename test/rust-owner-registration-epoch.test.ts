import { expect, test } from 'bun:test';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { registerSharedSkillOwnerProtocol } from '../src/core/rust-engine/store-members/persistence.ts';

test('owner registration sends the bigint owner epoch as its exact text', async () => {
  const calls: unknown[][] = [];
  const brain = {
    isOpen: true,
    open: async () => null,
    close: async () => {},
    registerSharedSkillOwnerProtocol: async (...args: unknown[]) => { calls.push(args); return null; },
  } as StoreBrain;
  // 2^53 + 1: Number() rounds it to 2^53, an epoch the stale caller never observed.
  await registerSharedSkillOwnerProtocol(brain, 'worktree', 'host', '9007199254740993');
  expect(calls).toEqual([['worktree', 'host', '9007199254740993']]);
});
