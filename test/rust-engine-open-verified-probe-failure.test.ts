/**
 * A failed read-only seed probe never turns a healthy older-format store into a permanent refusal
 * (src/core/rust-engine.ts `_openVerified`, src/core/rust-engine/store.ts `storedSeedIdAt`, src/shadow/child.ts).
 *
 * Protects: when the addon HAS `Pool.storedSeedIdAt` and the probe fails (a short transient `store_io`, not only
 * `store_locked`), the open that keeps the format number may then see an older-format store and throw
 * `format_upgrade_refused`. The shadow child treats that code as a permanent wrong-store refusal, so the refusal must be
 * the retryable `rust_store_locked` instead: the child asks again on its heartbeat. Only an addon with no
 * `storedSeedIdAt` leaves `format_upgrade_refused` a real refusal, since nothing could ask the seed read-only.
 * Regression it catches: `storedSeedIdAt` reporting only `locked`, so every non-lock probe failure looks like "no probe ran".
 * Uses a fake addon (no Rust build needed), so it runs everywhere.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { storedSeedIdAt } from '../src/core/rust-engine/store.ts';

let temporary: string;
beforeAll(() => { temporary = mkdtempSync(join(tmpdir(), 'gbrain-open-verified-probe-')); });
afterAll(() => rmSync(temporary, { recursive: true, force: true }));

const coded = (code: string): Error => Object.assign(new Error(`fake addon: ${code}`), { code });

/** A fake addon: `probe` is the pool's read-only ask (absent for an addon built before it), and a writable open that keeps the format refuses. */
function fakeAddon(probe: (() => Promise<unknown>) | null, opened: string[] = []): object {
  class Pool {
    constructor(_threads: number) {
      if (probe) (this as unknown as Record<string, unknown>).storedSeedIdAt = probe;
    }
    async shutdown(): Promise<void> {}
  }
  class Brain {
    constructor(_pool: Pool) {}
    async open(_path: string, options: { keepSeedFormat?: boolean }): Promise<void> {
      opened.push(options.keepSeedFormat ? 'kept' : 'usual');
      throw coded('format_upgrade_refused');
    }
  }
  return { Pool, Brain };
}

const connectCode = async (addon: object, dir: string): Promise<string> => {
  const rust = openRustEngine({ addon: addon as never, databasePath: dir, verifyStore: async () => undefined });
  try {
    return await rust.connect({}).then(() => 'connected', (error: { code?: string }) => `${error.code}`);
  } finally { await rust.disconnect(); }
};

describe('a failed read-only seed probe and a later format_upgrade_refused', () => {
  test('storedSeedIdAt reports a probe that ran and failed, and one that could not run', async () => {
    expect(await storedSeedIdAt(fakeAddon(() => Promise.reject(coded('store_io'))), temporary)).toMatchObject({ read: false, locked: false, transient: true });
    expect(await storedSeedIdAt(fakeAddon(() => Promise.reject(coded('store_locked'))), temporary)).toMatchObject({ read: false, locked: true, transient: true });
    expect(await storedSeedIdAt(fakeAddon(() => Promise.reject(coded('store_corrupt'))), temporary)).toMatchObject({ read: false, locked: false, transient: false });
    expect(await storedSeedIdAt(fakeAddon(null), temporary)).toMatchObject({ read: false, locked: false, transient: false });
    expect(await storedSeedIdAt(fakeAddon(() => Promise.resolve('seed-1')), temporary)).toEqual({ read: true, seedId: 'seed-1' });
  });

  test('a probe that failed with store_io makes the refusal retryable (rust_store_locked), not format_upgrade_refused', async () => {
    const opened: string[] = [];
    const code = await connectCode(fakeAddon(() => Promise.reject(coded('store_io')), opened), join(temporary, 'io'));
    expect(opened).toEqual(['kept']);
    expect(code).toBe('rust_store_locked');
  });

  test('a probe that found the store held still makes the refusal rust_store_locked', async () => {
    expect(await connectCode(fakeAddon(() => Promise.reject(coded('store_locked'))), join(temporary, 'locked'))).toBe('rust_store_locked');
  });

  test('a probe that failed on the store itself (store_corrupt) keeps format_upgrade_refused, so it is not retried forever', async () => {
    const opened: string[] = [];
    const code = await connectCode(fakeAddon(() => Promise.reject(coded('store_corrupt')), opened), join(temporary, 'corrupt'));
    expect(opened).toEqual(['kept']);
    expect(code).toBe('format_upgrade_refused');
  });

  test('an addon with no storedSeedIdAt keeps format_upgrade_refused as a refusal', async () => {
    const opened: string[] = [];
    const code = await connectCode(fakeAddon(null, opened), join(temporary, 'old'));
    expect(opened).toEqual(['kept']);
    expect(code).toBe('format_upgrade_refused');
  });
});
