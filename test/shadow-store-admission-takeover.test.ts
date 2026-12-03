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
import { PassThrough } from 'node:stream';
import { runShadowChild } from '../src/shadow/child.ts';
import { epochPath, readEpochRaw } from '../src/shadow/evidence-epoch.ts';
import { encodeValue } from '../src/shadow/codec.ts';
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
/**
 * `held`: the seed id the fake store reports (null: a store no seed wrote to). `closed` counts the stores the engine closed again,
 * `kept` says for each open whether it kept the store's format number (an admitted store is opened twice: the check, then the real open).
 */
const countedAddon = (opened: { n: number; closed?: number; kept?: boolean[] }, held: string | null = null) => ({
  target: 'linux-x64-glibc', engine_abi: 1, Pool: class { async shutdown() {} },
  Brain: class extends ConfigBrain {
    async open(_path?: string, options?: { keepSeedFormat?: boolean }) { opened.n++; (opened.kept ??= []).push(options?.keepSeedFormat === true); }
    async close() { opened.closed = (opened.closed ?? 0) + 1; }
    async storedSeedId() { return held; }
  },
}) as never;

/** A shadow directory with a seed and a store directory, and an owner process on the store. */
async function shadowWithOwner() {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-admission-takeover-'));
  dirs.push(root);
  const shadow = join(root, 'shadow');
  const store = join(shadow, 'store');
  mkdirSync(store, { recursive: true });
  writeSeedRecord(shadow, seedRecord('old'));
  return { root, shadow, store, owner: await ownerChild(store) };
}

/**
 * A shadow directory with a seed and a store directory, an owner process on the store, and this engine as its client. The store
 * hook lets the join through (it is handed `null` then), as an engine that joined before the hook existed would have: the takeover
 * after the owner exits is what these tests exercise, and it runs the hook on the store it opens.
 */
async function client(held: string | null = 'old') {
  const { root, shadow, store, owner } = await shadowWithOwner();
  const opened: { n: number; closed?: number; kept?: boolean[] } = { n: 0 };
  const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
  const verifyStore = (s: Parameters<typeof guard.verifyStore>[0]): Promise<void> => (s === null ? Promise.resolve() : guard.verifyStore(s));
  const rust: RustEngine = openRustEngine({ addon: countedAddon(opened, held), databasePath: store, ownerWaitMs: 5_000, admit: guard.admit, verifyStore });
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
      expect(c.opened.kept).toEqual([true, false]); // asked which seed it holds with its number kept, then opened the usual way
      expect(c.opened.n).toBe(2);
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false);
    } finally { await c.rust.disconnect(); }
  }, 60_000);

  test('a store with no seed record is refused after it opened: store_unseeded, the store is closed and the engine is no owner', async () => {
    const c = await client(null);
    try {
      expect(await settle(c.brain.getConfig('who'))).toBe('store_unseeded');
      expect(c.opened.n).toBe(1);
      expect(c.opened.kept).toEqual([true]);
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
      expect(c.opened.kept).toEqual([true]); // refused before any open that could move its format number
      expect(c.opened.closed).toBe(1);
      expect(c.rust.ownerRole).not.toBe('owner');
      expect(existsSync(storeAdmissionPath(c.shadow))).toBe(false);
    } finally { await c.rust.disconnect(); }
  }, 60_000);
});

describe('a child never compares through an owner whose store it could not verify', () => {
  const settleConnect = (call: Promise<unknown>) => call.then(() => 'connected', (error: { code?: string }) => `${error.code}`);

  test('an engine with the store hook that finds another process owning the store is refused: owner_unverified, nothing opened, not connected', async () => {
    const { shadow, store } = await shadowWithOwner();
    const opened: { n: number; closed?: number; kept?: boolean[] } = { n: 0 };
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon: countedAddon(opened, 'old'), databasePath: store, ownerWaitMs: 5_000, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await settleConnect(rust.connect({}))).toBe('owner_unverified');
      expect(rust.connected).toBe(false);
      expect(rust.ownerRole).toBeNull();
      expect(opened.n).toBe(0);
      expect(existsSync(storeAdmissionPath(shadow))).toBe(false); // the refusal let the lock go
    } finally { await rust.disconnect(); }
  }, 60_000);

  test('the child behind such an engine answers unavailable and names no evidence epoch; once the owner is gone its next heartbeat opens the store, verifies it and names the epoch', async () => {
    const { shadow, owner } = await shadowWithOwner();
    const opened: { n: number; closed?: number; kept?: boolean[] } = { n: 0 };
    const rows: Array<{ outcome: string; reason?: string }> = [];
    const loadAddon = async () => ({ ok: true as const, addon: countedAddon(opened, 'old') });
    const input = new PassThrough();
    const done = runShadowChild(shadow, {
      input, writeControl: () => {}, heartbeatMs: 20, childId: 'c1', loadAddon, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'],
      readinessPolicyHash: () => 'p1', onRow: row => rows.push(row),
    });
    const read = (id: number) => `${JSON.stringify({ t: 'read', id, at: Date.parse('2026-11-23T00:00:00Z'), op: 'listPages', primary_ms: 1, args: encodeValue([{}]), result: encodeValue([]) })}\n`;
    try {
      input.write(read(1));
      for (let i = 0; i < 300 && rows.length < 1; i++) await Bun.sleep(10);
      expect(rows.map(r => [r.outcome, r.reason])).toEqual([['error', 'open_failed:owner_unverified']]);
      expect(existsSync(epochPath(shadow))).toBe(false);
      expect(opened.n).toBe(0);
      owner.kill('SIGKILL');
      await once(owner, 'close');
      for (let i = 0; i < 500 && opened.n < 1; i++) await Bun.sleep(10);
      expect(opened.n).toBe(2); // a heartbeat asked again and took the store over (the check open, then the real one)
      for (let i = 0; i < 100 && !readEpochRaw(shadow); i++) await Bun.sleep(10);
      expect(readEpochRaw(shadow)?.inputs.seed_id).toBe('old');
    } finally { input.end(); await done; }
  }, 60_000);
});
