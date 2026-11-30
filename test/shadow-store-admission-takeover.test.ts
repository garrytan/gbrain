/**
 * Owner takeover under store admission (src/core/rust-engine.ts `admit` option, src/shadow/store-admission.ts `storeGuard`).
 *
 * Protects: a shadow child that is a CLIENT of another process's owner, and whose owner then exits, runs the election again on its
 * next call and would open (and create) the store with no check. Every open that can take ownership, the takeover too, goes through
 * the admission hook: while a reseed holds the lock, after the store moved, and after the seed changed, the call fails closed
 * (`store_admission_busy`, `store_absent`, `seed_changed`), the engine opens nothing and no store directory is made at the vacated path.
 * Regression it catches: a promotion that runs `electOwner` (which makes the store directory) and opens the store between the two
 * renames of a reseed, under the old seed id.
 * Uses a PGLite owner process (test/helpers/owner-ipc-child.ts) and a counting fake addon; no Rust build.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { ownerConnectionFor } from '../src/core/rust-engine/owner-ipc/client.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { storeAdmissionPath, storeGuard, takeStoreAdmission } from '../src/shadow/store-admission.ts';

const CHILD = join(import.meta.dir, 'helpers', 'owner-ipc-child.ts');
const dirs: string[] = [];
const kids: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const seedRecord = (id: string): SeedRecord => ({
  version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
  relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
});

async function ownerChild(db: string): Promise<ReturnType<typeof spawn>> {
  const child = spawn(process.execPath, [CHILD, 'owner', db, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  kids.push(child);
  await new Promise<void>((resolve, reject) => {
    let buf = '';
    child.stdout!.on('data', chunk => { buf += chunk; if (buf.includes('\n')) resolve(); });
    child.on('close', code => reject(new Error(`owner exited ${code}`)));
  });
  return child;
}

class ConfigBrain { async open() {} async close() {} async getConfig(key: string): Promise<string | null> { return key === 'who' ? 'this-process' : null; } }
/** `held`: the seed id the fake store reports (null: a store no seed wrote to). `closed` counts the stores the engine closed again. */
const countedAddon = (opened: { n: number; closed?: number }, held: string | null = null) => ({
  target: 'linux-x64-glibc', engine_abi: 1, Pool: class { async shutdown() {} },
  Brain: class extends ConfigBrain {
    async open() { opened.n++; }
    async close() { opened.closed = (opened.closed ?? 0) + 1; }
    async storedSeedId() { return held; }
  },
}) as never;

/** A shadow directory with a seed and a store directory, an owner process on the store, and this engine as its client. */
async function client(held: string | null = 'old') {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-admission-takeover-'));
  dirs.push(root);
  const shadow = join(root, 'shadow');
  const store = join(shadow, 'store');
  mkdirSync(store, { recursive: true });
  writeSeedRecord(shadow, seedRecord('old'));
  const owner = await ownerChild(store);
  const opened: { n: number; closed?: number } = { n: 0 };
  const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
  const rust: RustEngine = openRustEngine({ addon: countedAddon(opened, held), databasePath: store, ownerWaitMs: 5_000, admit: guard.admit, verifyStore: guard.verifyStore });
  await rust.connect({});
  expect(rust.ownerRole).toBe('client');
  const old = ownerConnectionFor(rust)!;
  owner.kill('SIGKILL');
  await once(owner, 'close');
  for (let i = 0; i < 300 && !old.closed; i++) await Bun.sleep(10);
  expect(old.closed).toBe(true);
  return { root, shadow, store, rust, brain: rust as unknown as BrainEngine, opened, aside: join(root, 'retired-store') };
}
const settle = (call: Promise<unknown>) => call.then(value => `ok:${String(value)}`, (error: { code?: string }) => `${error.code}`);

describe('a client that takes over after its owner exits is admitted like the first open', () => {
  test('while a reseed holds the admission lock (between the renames) the call fails closed and nothing is created at the vacated path', async () => {
    const c = await client();
    try {
      const reseed = takeStoreAdmission(c.shadow)!;
      renameSync(c.store, c.aside); // store_moved: the path is vacant, seed.json still names the old seed
      expect(await settle(c.brain.getConfig('who'))).toBe('store_admission_busy');
      expect(c.opened.n).toBe(0);
      expect(existsSync(c.store)).toBe(false);
      reseed();
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('after the store moved and the lock is let go: store_absent, and still nothing is created', async () => {
    const c = await client();
    try {
      renameSync(c.store, c.aside);
      expect(await settle(c.brain.getConfig('who'))).toBe('store_absent');
      expect(c.opened.n).toBe(0);
      expect(existsSync(c.store)).toBe(false);
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false); // refused without keeping the lock
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('under a seed that is not the one this child started with: seed_changed, nothing opened', async () => {
    const c = await client();
    try {
      writeSeedRecord(c.shadow, seedRecord('new'));
      expect(await settle(c.brain.getConfig('who'))).toBe('seed_changed');
      expect(c.opened.n).toBe(0);
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false);
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('with the store and the same seed in place it still becomes the owner, and lets the lock go once the store is open', async () => {
    const c = await client();
    try {
      expect(await settle(c.brain.getConfig('who'))).toBe('ok:this-process');
      expect(c.rust.ownerRole).toBe('owner');
      expect(c.opened.n).toBe(1);
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false);
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('a store with no seed record is refused after it opened: store_unseeded, the store is closed and the engine is no owner', async () => {
    const c = await client(null);
    try {
      expect(await settle(c.brain.getConfig('who'))).toBe('store_unseeded');
      expect(c.opened.n).toBe(1);
      expect(c.opened.closed).toBe(1);
      expect(c.rust.ownerRole).not.toBe('owner');
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false); // the refusal let the lock go
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('the store of another seed is refused after it opened: store_seed_mismatch, the store is closed', async () => {
    const c = await client('other');
    try {
      expect(await settle(c.brain.getConfig('who'))).toBe('store_seed_mismatch');
      expect(c.opened.n).toBe(1);
      expect(c.opened.closed).toBe(1);
      expect(c.rust.ownerRole).not.toBe('owner');
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false);
    } finally { await c.rust.disconnect(); }
  }, 60_000);
});
