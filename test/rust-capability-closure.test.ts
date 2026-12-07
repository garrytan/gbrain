/**
 * A Rust brain does not report a capability whose requirements it does not serve (store-capabilities.ts
 * CAPABILITY_REQUIRES): `managed_persistence` needs `persistence_journal` and `transactions`, and `persistence_journal`
 * needs `transactions`. The Rust engine serves none of the transactions members yet, so none of the three is reported, and
 * the managed-checkout steps that call `requireManagedPersistence` refuse with `engine_capability_missing` before any work.
 * The PGLite arm checks the reporting rule and that PGLite is not affected; the Rust arm (GBRAIN_TEST_RUST_ARM=1) runs the
 * refusal on a real Rust engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { capabilityMissing, requireManagedPersistence, requireTransactions } from '../src/core/rust-engine/errors.ts';
import { servedCapabilities } from '../src/core/rust-engine/store-capabilities.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const STEP = 'admitWrite';
const WHY = 'a write to a managed worktree checks its refresh fence, owner and binding';

function refusalOf(fn: () => void): OperationError {
  try { fn(); } catch (error) { return error as OperationError; }
  throw new Error('expected a refusal');
}

describe('served capabilities follow what each one needs', () => {
  test('the members of transactions are not all served at this cut', () => {
    const members = Object.entries(RUST_ENGINE_MEMBERS).filter(([, cls]) => cls === 'transactions').map(([member]) => member);
    expect(members.some((member) => !Object.hasOwn(STORE_MEMBERS, member))).toBe(true);
    expect(servedCapabilities().has('transactions')).toBe(false);
  });

  test('managed_persistence and persistence_journal are not reported while transactions is not', () => {
    const served = servedCapabilities();
    expect(served.has('persistence_journal')).toBe(false);
    expect(served.has('managed_persistence')).toBe(false);
  });

  test('every reported capability has each capability it needs reported too', () => {
    const served = servedCapabilities();
    const requires: Record<string, string[]> = { managed_persistence: ['persistence_journal', 'transactions'], persistence_journal: ['transactions'] };
    for (const capability of served) for (const needed of requires[capability] ?? []) expect(served.has(needed as never)).toBe(true);
  });
});

describe('requireManagedPersistence', () => {
  let pglite: PGLiteEngine;
  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
  }, 60_000);
  afterAll(async () => { await pglite.disconnect(); });

  test('PGLite reports the capability and passes', () => {
    expect(pglite.capabilities.has('managed_persistence')).toBe(true);
    expect(() => requireManagedPersistence(pglite, STEP, WHY)).not.toThrow();
  });

  const rust = rustArmRequested() ? describe : describe.skip;
  rust('Rust arm', () => {
    let brain: RustBrainDir;
    beforeAll(async () => {
      await loadRustArmAddon();
      brain = newRustBrain();
    });
    afterAll(() => { if (brain) removeBrainDir(brain.dir); });

    test('the engine does not report managed_persistence, persistence_journal or transactions', () => {
      expect(brain.engine.capabilities.has('managed_persistence')).toBe(false);
      expect(brain.engine.capabilities.has('persistence_journal')).toBe(false);
      expect(brain.engine.capabilities.has('transactions')).toBe(false);
    });

    test('it refuses with engine_capability_missing, in the same shape as another capability refusal', () => {
      const error = refusalOf(() => requireManagedPersistence(brain.engine, STEP, WHY));
      expect(error.code).toBe('engine_capability_missing');
      const expected = capabilityMissing('managed_persistence', `${STEP} (${WHY})`);
      const shape = (e: OperationError) => JSON.stringify({ code: e.code, message: e.message, detail: e.detail, reason: e.reason, why: e.why, fix: e.fix });
      expect(shape(error)).toBe(shape(expected));
      expect(error.detail).toBe(`member=${STEP} (${WHY}) capability=managed_persistence outcome=none written=nothing`);
      // The same fields a transactions refusal carries.
      const other = refusalOf(() => requireTransactions(brain.engine, STEP, WHY));
      expect(other.code).toBe(error.code);
      expect(Object.keys(other).sort()).toEqual(Object.keys(error).sort());
    });
  });
});
