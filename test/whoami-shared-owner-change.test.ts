/**
 * whoami's `shared` when the owner setting changes during the check (brainShared, src/core/access/serves.ts).
 *
 * 1. Protects: the owner is read again after the holder read, and an answer counts only when the owner did not change
 *    around it. A brain shared in every committed state is never reported unshared because the holder read used an
 *    owner that was already replaced; an owner that keeps changing makes the answer unknown (whoami reports null).
 * 2. Fails when: brainShared answers from a holder read whose owner changed before it returned, or retries without
 *    bound.
 * 3. Existing coverage: rust-cli-parity.serial.test.ts (whoami's shared on PGLite and Rust brains at rest).
 * 4. No production seam: brainShared against a scripted two-member engine.
 */
import { describe, expect, test } from 'bun:test';
import { BRAIN_SHARED_ATTEMPTS, brainShared } from '../src/core/access/serves.ts';

/** Two enabled members, alice-example and bob-example; `owners` is what each owner read returns, in order. */
function scripted(owners: string[], onHolderRead?: (call: number) => void) {
  const enabled = new Set(['alice-example', 'bob-example']);
  let ownerReads = 0;
  let holderReads = 0;
  const engine = {
    async getConfig(key: string) {
      expect(key).toBe('access.owner_member');
      return owners[Math.min(ownerReads++, owners.length - 1)] ?? null;
    },
    async hasNonOwnerAccessHolder(owner: string) {
      const call = holderReads++;
      onHolderRead?.(call);
      return [...enabled].some(id => id !== owner);
    },
  };
  return { engine, enabled, reads: () => ({ ownerReads, holderReads }) };
}

describe('whoami shared while the owner changes', () => {
  test('an owner cleared during the holder read is read again, so a shared brain stays shared', async () => {
    // alice-example owns the brain; while the holder read runs, the owner is cleared and bob-example is disabled. Every
    // committed state is shared (an ownerless brain counts every enabled member), so the answer must be true.
    const s = scripted(['alice-example', '', ''], call => { if (call === 0) s.enabled.delete('bob-example'); });
    expect(await brainShared(s.engine)).toBe(true);
    expect(s.reads()).toEqual({ ownerReads: 3, holderReads: 2 });
  });

  test('an owner that stays put answers from one holder read', async () => {
    const s = scripted(['alice-example', 'alice-example']);
    expect(await brainShared(s.engine)).toBe(true);
    expect(s.reads()).toEqual({ ownerReads: 2, holderReads: 1 });
  });

  test('an owner that changes on every read makes the answer unknown after a bounded number of reads', async () => {
    const s = scripted(Array.from({ length: 10 }, (_, i) => (i % 2 ? 'alice-example' : 'bob-example')));
    await expect(brainShared(s.engine)).rejects.toThrow('owner member changed during every shared check');
    expect(s.reads().holderReads).toBe(BRAIN_SHARED_ATTEMPTS);
  });
});
