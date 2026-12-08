/**
 * The end of a managed carry refuses a shared skill publication flag the Rust store could not adopt
 * (src/core/engine-swap/managed-carry-publication.ts), and an addon built before the carry has no carry members.
 */
import { describe, expect, test } from 'bun:test';
import { CarryError } from '../src/core/engine-swap/managed-carry.ts';
import { refuseUnadoptedPublication } from '../src/core/engine-swap/managed-carry-publication.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';

describe('refuseUnadoptedPublication', () => {
  test('refuses not_adopted with a named carry reason, and lets adopted, off and an answer with no floors go', () => {
    let thrown: unknown;
    try { refuseUnadoptedPublication({ floors: { shared_publication: 'not_adopted' } }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(CarryError);
    expect((thrown as CarryError).code).toBe('carry_shared_publication_not_adopted');
    expect((thrown as CarryError).message).toContain('writer protocol 2');
    expect(() => refuseUnadoptedPublication({ floors: { shared_publication: 'adopted' } })).not.toThrow();
    expect(() => refuseUnadoptedPublication({ floors: { shared_publication: 'off' } })).not.toThrow();
    expect(() => refuseUnadoptedPublication({})).not.toThrow();
  });
});

/** A fake addon: `open` and `close` only, plus the named members on the brain. */
function fakeAddon(members: string[]) {
  class Pool { async shutdown() { return undefined; } }
  class Brain {
    constructor() { for (const m of members) (this as Record<string, unknown>)[m] = async () => ({ called: m }); }
    async open() { return undefined; }
    async close() { return undefined; }
  }
  return { Pool, Brain };
}

const CARRY = ['managedCarryPlan', 'carryManagedRows', 'carryManagedDelete', 'carryManagedClear', 'carryManagedEntries', 'carryManagedDigest', 'carryManagedFinish'] as const;

describe('openRustStore on an addon without the managed carry', () => {
  test('the carry members are absent, so a caller can tell the addon is too old', async () => {
    const store = await openRustStore(fakeAddon([]), '/nowhere');
    for (const name of CARRY) expect(typeof (store as unknown as Record<string, unknown>)[name]).toBe('undefined');
    await store.close();
  });

  test('an addon that has them gets working members, and one that has only some gets only those', async () => {
    const full = await openRustStore(fakeAddon([...CARRY]), '/nowhere');
    for (const name of CARRY) expect(typeof (full as unknown as Record<string, unknown>)[name]).toBe('function');
    expect(await full.managedCarryPlan()).toMatchObject({ called: 'managedCarryPlan' } as never);
    await full.close();
    const some = await openRustStore(fakeAddon(['managedCarryPlan']), '/nowhere');
    expect(typeof some.managedCarryPlan).toBe('function');
    expect(typeof (some as unknown as Record<string, unknown>).carryManagedFinish).toBe('undefined');
    await some.close();
  });
});
