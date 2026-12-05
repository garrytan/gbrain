/**
 * A transaction left rollback-only refuses the transaction settings, as the SQL engines refuse every command in an
 * aborted transaction.
 *
 *  - PGLite and Postgres: after a failed statement, `readTransactionSettings` and `applyTransactionSettings` reject with
 *    SQLSTATE 25P02 ("current transaction is aborted"). The Postgres arm runs only when DATABASE_URL is set.
 *  - Rust: a panic, a merge that fails part way, or counters that cannot be written back leave the transaction
 *    rollback-only (rust/docs/store/transactions.md). Both settings members then reject with the store's aborted error
 *    (`invalid_state`, "the transaction is aborted: ...") and keep nothing. Before the fix they kept answering from the
 *    transaction's own map. A production addon has no way to reach an aborted state from JavaScript, so this arm stubs
 *    the store's `checkTransaction` refusal; the store side is pinned by the cargo tests in
 *    rust/crates/gbrain-napi/src/statement_panic_tests.rs. With the addon built, the real `checkTransaction` resolves on
 *    a healthy transaction.
 *  - `createVersion` and `updateSlug` pass the aborted error through. Before the fix they reported it as a missing
 *    engine capability ("a segmented page").
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { RustEngine } from '../src/core/rust-engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { updateSlug } from '../src/core/rust-engine/store-members/aliases.ts';
import { applyTransactionSettings, readTransactionSettings } from '../src/core/rust-engine/store-members/transactions.ts';
import { createVersion } from '../src/core/rust-engine/store-members/versions.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

const ABORTED = 'the transaction is aborted: a statement panicked or could not be undone; only a rollback can end it';
const aborted = () => Object.assign(new Error(ABORTED), { code: 'invalid_state' });

/** How a call ends: `ok`, or the error's code. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
}

/** Runs a failing statement inside a transaction, then both settings members; returns how each ended. */
async function abortedSettings(engine: BrainEngine): Promise<{ read: string; apply: string }> {
  const seen = { read: '', apply: '' };
  await engine.transaction(async (tx) => {
    await tx.executeRaw('SELECT 1/0').catch(() => undefined);
    seen.read = await outcome(() => tx.readTransactionSettings(['gbrain.aborted_probe']));
    seen.apply = await outcome(() => tx.applyTransactionSettings(['gbrain.aborted_probe'], ['1']));
  }).catch(() => undefined);
  return seen;
}

describe('an aborted transaction refuses the transaction settings', () => {
  test('PGLite refuses both with 25P02', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    try {
      await engine.initSchema();
      expect(await abortedSettings(engine)).toEqual({ read: '25P02', apply: '25P02' });
    } finally {
      await engine.disconnect();
    }
  }, 60_000);

  test.skipIf(!process.env.DATABASE_URL)('Postgres refuses both with 25P02', async () => {
    const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    try {
      expect(await abortedSettings(engine)).toEqual({ read: '25P02', apply: '25P02' });
    } finally {
      await close();
    }
  }, 60_000);

  test('Rust refuses both with the store aborted error and keeps nothing', async () => {
    const calls: string[] = [];
    const brain = {
      checkTransaction: async () => { calls.push('checkTransaction'); throw aborted(); },
      readWriteTrust: async () => { calls.push('readWriteTrust'); return [null]; },
      applyWriteTrust: async () => { calls.push('applyWriteTrust'); return null; },
    } as unknown as StoreBrain;
    const settings = new Map([['gbrain.aborted_probe', 'before']]);
    const root = { _seenSettings: new Set<string>() };
    const engine = { _txScope: { root, brain, live: true, ended: false, pendingChildren: 0, settings } } as unknown as RustEngine;
    const read = await outcome(() => readTransactionSettings.call(engine, brain, ['gbrain.aborted_probe']));
    const apply = await outcome(() => applyTransactionSettings.call(engine, brain, ['gbrain.aborted_probe', 'gbrain.write_trust_tier'], ['after', 'standard']));
    expect({ read, apply }).toEqual({ read: 'invalid_state', apply: 'invalid_state' });
    expect(calls).toEqual(['checkTransaction', 'checkTransaction']);
    expect(settings.get('gbrain.aborted_probe')).toBe('before');
  });

  test.skipIf(!HAVE_ADDON)('Rust: the addon checkTransaction resolves on a healthy transaction', async () => {
    const brain = await openRustBrain();
    try {
      await brain.engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.aborted_probe'], ['1']);
        expect(await tx.readTransactionSettings(['gbrain.aborted_probe'])).toEqual(['1']);
      });
    } finally {
      await brain.engine.disconnect();
      removeBrainDir(brain.dir);
    }
  }, 60_000);
});

describe('createVersion and updateSlug pass the aborted error through', () => {
  const brain = {
    createVersion: async () => { throw aborted(); },
    updateSlug: async () => { throw aborted(); },
  } as unknown as StoreBrain;

  test('createVersion', async () => {
    await expect(createVersion(brain, 'notes/a')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });

  test('updateSlug', async () => {
    await expect(updateSlug(brain, 'notes/a', 'notes/b')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });
});
