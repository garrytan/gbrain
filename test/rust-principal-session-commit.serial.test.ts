/**
 * Multi-user write transactions of a principal session on a real Rust store. The session's gate runs once, before the
 * call; a change to the brain owner or to the key that lands after the gate and before the transaction commits must
 * not let the write through: the transaction refuses `permission_denied` and keeps nothing. Two points in time are
 * covered: after the gate and before the transaction opens, and while the transaction's callback runs.
 *
 * Needs the addon `bun run rust:build` writes (or GBRAIN_TEST_RUST_ENGINE_ADDON).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { OPTIMISTIC_TRANSACTION_RETRIES } from '../src/core/rust-engine/optimistic-transaction.ts';
import { hashToken } from '../src/core/utils.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);

let saved: string | undefined;
let engine: RustEngine;
let dir: string;
const ids: Record<string, string> = {};

const store = () => engine.openStore('principal-commit-test');
const page = { type: 'note', title: 'Mid call', compiled_truth: 'written by a session call', frontmatter: {} } as never;
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
/** Revokes a key natively, so a transaction's callback can run it. */
const revokeToken = (id: string) => (store().brain as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(id);
/** A config write that does not go through the engine's re-entry guard, so a transaction's callback can run it. */
const nativeSetConfig = (key: string, value: string) => (store().brain as unknown as { setConfig(k: string, v: string): Promise<unknown> }).setConfig(key, value);

async function token(name: string, secret: string, member: string): Promise<string> {
  const row = { name, token_hash: hashToken(secret), scopes: ['read', 'write'], permissions: {}, member_id: member };
  return (await (engine as unknown as { insertAccessToken(r: unknown): Promise<{ id: string }> }).insertAccessToken(row)).id;
}

// Without the addon (and not required) the suite skips: setup and teardown stay out of it too.
beforeAll(async () => {
  if (!HAVE_ADDON) return;
  saved = process.env.GBRAIN_RUST_MULTIUSER;
  delete process.env.GBRAIN_RUST_MULTIUSER;
  dir = mkdtempSync(join(tmpdir(), 'gbrain-principal-commit-'));
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } });
  engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
  await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
  await engine.initSchema();
  for (const id of ['owner-example', 'alice-example']) {
    await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
  }
  await engine.setConfig('access.owner_member', 'owner-example');
  ids.owner = await token('owner-key', 'secret-owner', 'owner-example');
  ids.alice = await token('alice-key', 'secret-alice', 'alice-example');
  // The mode is the store's own answer at open: reopen with the switch set.
  await engine.disconnect();
  process.env.GBRAIN_RUST_MULTIUSER = '1';
  await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
  expect(store().multiuser).toBe(true);
});

afterAll(async () => {
  if (!HAVE_ADDON) return;
  await engine?.disconnect();
  rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
});

describe.skipIf(!HAVE_ADDON)('a write transaction of a principal session', () => {
  test('commits while nothing about the session changed', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    try {
      await session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => { await tx.putPage('notes/calm', page); }));
    } finally { session.release(); }
    expect((await engine.getPage('notes/calm'))?.slug).toBe('notes/calm');
  });

  test('an addon that ignores the session handle refuses a session write and writes nothing', async () => {
    type Begin = (this: unknown, outer: unknown, readOnly?: boolean, opts?: { scopeHandle?: string }) => unknown;
    const proto = (engine.addon as unknown as { Brain: { prototype: { beginTransaction: Begin } } }).Brain.prototype;
    const begin = proto.beginTransaction;
    // An addon built before session-checked transactions takes the option and ignores it.
    proto.beginTransaction = function (outer, readOnly, opts) {
      const { scopeHandle: _ignored, ...rest } = opts ?? {};
      return begin.call(this, outer, readOnly, opts === undefined ? undefined : rest);
    };
    const session = await openPrincipalSession(store(), 'secret-owner');
    try {
      const outcome = await code(session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => { await tx.putPage('notes/old-addon', page); })));
      expect(outcome).toBe('engine_capability_missing');
      // A write outside any session carries no handle, so it still commits on such an addon.
      await engine.transaction(async (tx) => { await tx.putPage('notes/old-addon-local', page); });
    } finally { session.release(); proto.beginTransaction = begin; }
    expect(await engine.getPage('notes/old-addon')).toBeNull();
    expect((await engine.getPage('notes/old-addon-local'))?.slug).toBe('notes/old-addon-local');
  });

  test('an owner change after the gate and before the transaction opens refuses it and writes nothing', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    try {
      const outcome = await code(session.run('put_page', { readOnly: false }, async () => {
        await engine.setConfig('access.owner_member', 'alice-example');
        return engine.transaction(async (tx) => { await tx.putPage('notes/before-open', page); });
      }));
      expect(outcome).toBe('permission_denied');
    } finally { session.release(); await engine.setConfig('access.owner_member', 'owner-example'); }
    expect(await engine.getPage('notes/before-open')).toBeNull();
  });

  test('an owner change while the transaction runs refuses its commit and writes nothing', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    try {
      let runs = 0;
      const outcome = await code(session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => {
        runs++;
        await tx.putPage('notes/mid-call', page);
        if (runs === 1) await nativeSetConfig('access.owner_member', 'alice-example');
      })));
      expect(outcome).toBe('permission_denied');
    } finally { session.release(); await engine.setConfig('access.owner_member', 'owner-example'); }
    expect(await engine.getPage('notes/mid-call')).toBeNull();
  });

  test('a key revoked while the transaction runs refuses its commit and writes nothing', async () => {
    const session = await openPrincipalSession(store(), 'secret-alice');
    try {
      let runs = 0;
      const outcome = await code(session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => {
        runs++;
        await tx.putPage('notes/revoked-mid-call', page);
        if (runs === 1) await (store().brain as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(ids.alice);
      })));
      expect(outcome).toBe('permission_denied');
    } finally { session.release(); }
    expect(await engine.getPage('notes/revoked-mid-call')).toBeNull();
  });

  test('a session opened before the store was reopened cannot borrow the session another key got on the reopened store', async () => {
    type Native = { mintScope(bearer: string): Promise<{ handle: string }>; releaseScope(handle: string): void };
    await token('alice-key-reopen', 'secret-alice-reopen', 'alice-example');
    const session = await openPrincipalSession(store(), 'secret-alice-reopen');
    const minted: string[] = [];
    // The store numbers its sessions one after the other: the next raw mint is one past the session's own number.
    const oldBrain = store().brain as unknown as Native;
    const probe = (await oldBrain.mintScope('secret-owner')).handle;
    oldBrain.releaseScope(probe);
    const wanted = Number(probe.split('.').pop()) - 1;
    let newBrain: Native | undefined;
    try {
      const outcome = await code(session.run('put_page', { readOnly: false }, async () => {
        // The brain is reopened (a reconnect): the new store numbers its sessions from the start, so the owner can
        // hold a session there with the very number alice's session had on the old store.
        await engine.disconnect();
        await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
        newBrain = store().brain as unknown as Native;
        for (let n = 0; n < wanted; n++) minted.push((await newBrain.mintScope('secret-owner')).handle);
        // On a store that numbers its sessions from the start the last of these has alice's number.
        return engine.transaction(async (tx) => { await tx.putPage('notes/old-session-after-reopen', page); });
      }));
      expect(outcome).toBe('permission_denied');
    } finally { session.release(); for (const h of minted) newBrain?.releaseScope(h); }
    expect(await engine.getPage('notes/old-session-after-reopen')).toBeNull();
  });

  test('a refused begin is the session\'s own permission_denied error, as every other session refusal is', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    let caught: unknown;
    try {
      await session.run('put_page', { readOnly: false }, async () => {
        await engine.setConfig('access.owner_member', 'alice-example');
        return engine.transaction(async (tx) => { await tx.putPage('notes/refused-error-type', page); });
      });
    } catch (e) { caught = e; } finally { session.release(); await engine.setConfig('access.owner_member', 'owner-example'); }
    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).code).toBe('permission_denied');
    expect(await engine.getPage('notes/refused-error-type')).toBeNull();
  });

  test('a key revoked while the last allowed run of a contended transaction runs is refused permission_denied, not reported as contention', async () => {
    const aliceId = await token('alice-key-last-run', 'secret-alice-last-run', 'alice-example');
    const session = await openPrincipalSession(store(), 'secret-alice-last-run');
    let runs = 0;
    try {
      const outcome = await code(session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => {
        runs++;
        await tx.getConfig('zz.contended');
        await tx.putPage('notes/last-run', page);
        // Every run loses to another writer of the setting it read; the last allowed run also sees its key revoked.
        await nativeSetConfig('zz.contended', `run-${runs}`);
        if (runs === OPTIMISTIC_TRANSACTION_RETRIES + 1) await revokeToken(aliceId);
      })));
      expect(outcome).toBe('permission_denied');
    } finally { session.release(); }
    expect(runs).toBe(OPTIMISTIC_TRANSACTION_RETRIES + 1);
    expect(await engine.getPage('notes/last-run')).toBeNull();
  });

  test('a begin that meets another run\'s key lock queues for it and runs again instead of failing with write_conflict', async () => {
    let release!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    let reachedSecondRun!: () => void;
    const inSecondRun = new Promise<void>((resolve) => { reachedSecondRun = resolve; });
    let aRuns = 0;
    // A reads the owner setting and loses to a write of it, so its second run holds that key's lock while it waits.
    const a = engine.transaction(async (tx) => {
      aRuns++;
      await tx.getConfig('access.owner_member');
      await tx.putPage('notes/lock-holder', page);
      if (aRuns === 1) { await nativeSetConfig('access.owner_member', 'alice-example'); await nativeSetConfig('access.owner_member', 'owner-example'); return; }
      reachedSecondRun();
      await open;
    });
    await inSecondRun;
    const session = await openPrincipalSession(store(), 'secret-owner');
    try {
      const timer = setTimeout(release, 300);
      const b = code(session.run('put_page', { readOnly: false }, () => engine.transaction(async (tx) => { await tx.putPage('notes/queued-begin', page); })));
      const [, outcome] = await Promise.all([a, b]);
      clearTimeout(timer);
      expect(outcome).toBe('ok');
    } finally { release(); session.release(); }
    expect((await engine.getPage('notes/queued-begin'))?.slug).toBe('notes/queued-begin');
  });
});
