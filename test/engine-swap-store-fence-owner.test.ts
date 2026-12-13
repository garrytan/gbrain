/**
 * The engine swap's store fence through the store's owner (src/core/rust-engine/swap-fence-op.ts,
 * src/commands/engine-swap.ts `defaultStoreFence`, docs/guides/engine-swap.md#write-fence).
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 * Fails on: a fence call that cannot reach a store another process owns (the swap opened the store beside its owner and
 * was refused), a fence the owner does not honour on its own writes, a remote caller that installs or accepts a fence
 * (in process or over the owner socket), a fence call that creates a missing store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { forwardWholeOperation } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { engineSwapFence } from '../src/core/rust-engine/swap-fence-op.ts';
import { defaultStoreFence, defaultStoreIdentity } from '../src/commands/engine-swap.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import type { OperationError } from '../src/core/ops/contract.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const ADDON_ENV = { GBRAIN_RUST_ENGINE_ADDON: BUILT };
const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(() => undefined, (error: OperationError) => error.code);
const page = (n: string) => ({ type: 'note' as const, title: n, compiled_truth: `Body of ${n}.`, timeline: '' });

let addon: RustAddon;
let root: string;

(HAVE_ADDON ? describe : describe.skip)('the engine swap store fence through the owner', () => {
  beforeAll(async () => {
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    root = mkdtempSync(join(tmpdir(), 'gbrain-swapfence-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('with an owner running, the fence call reaches it; the owner refuses its own writes until the run accepts', async () => {
    const dir = join(root, 'owned');
    const owner: RustEngine = openRustEngine({ addon, databasePath: dir });
    await owner.connect({ engine: 'pglite', database_path: dir } as never);
    try {
      await owner.putPage('notes/before', page('before'));
      const fence = defaultStoreFence(dir, { env: ADDON_ENV });
      expect(await fence('read', 'run-a')).toBeNull();
      expect((await fence('install', 'run-a'))?.run_id).toBe('run-a');
      expect((await fence('install', 'run-a'))?.run_id).toBe('run-a');
      expect(await codeOf(owner.putPage('notes/during', page('during')))).toBe('engine_swap_write_fenced');
      expect((await fence('read', 'run-a'))?.run_id).toBe('run-a');
      await fence('accept', 'run-a');
      expect(await fence('read', 'run-a')).toMatchObject({ run_id: 'run-a', state: 'accepted' });
      await owner.putPage('notes/after', page('after'));
      expect(await owner.getPage('notes/after')).not.toBeNull();
    } finally {
      await owner.disconnect();
    }
  }, 60_000);

  test('with no owner, the fence call opens the store itself and never creates a missing one', async () => {
    const dir = join(root, 'lone');
    const seed = openRustEngine({ addon, databasePath: dir });
    await seed.connect({ engine: 'pglite', database_path: dir } as never);
    await seed.disconnect();
    const fence = defaultStoreFence(dir, { env: ADDON_ENV });
    expect((await fence('install', 'run-b'))?.run_id).toBe('run-b');
    expect((await fence('read', 'run-b'))?.run_id).toBe('run-b');
    await fence('accept', 'run-b');
    expect(await fence('read', 'run-b')).toMatchObject({ run_id: 'run-b', state: 'accepted' });

    const missing = join(root, 'missing');
    expect(await defaultStoreFence(missing, { env: ADDON_ENV })('read', 'run-c').then(() => 'served', () => 'refused')).toBe('refused');
    expect(existsSync(join(missing, 'store'))).toBe(false);
  }, 60_000);

  test('a directory that holds no store is refused brain_missing and left as it was: nothing is created or fenced', async () => {
    const empty = join(root, 'empty-mount');
    mkdirSync(empty);
    const stray = join(root, 'stray-files');
    mkdirSync(stray);
    writeFileSync(join(stray, 'notes.txt'), 'not a store');
    for (const dir of [empty, stray]) {
      const before = readdirSync(dir).sort();
      for (const op of ['install', 'read', 'accept'] as const) {
        const error = await defaultStoreFence(dir, { env: ADDON_ENV })(op, 'run-d').then(() => null, (e: unknown) => e as OperationError & { reason?: string });
        expect({ dir, op, code: error?.code, reason: error?.reason }).toEqual({ dir, op, code: 'brain_missing', reason: 'missing_brain' });
        expect(error!.message).toBe(`There is no Rust store at ${dir}, so nothing was fenced.`);
      }
      expect(readdirSync(dir).sort()).toEqual(before);
    }
  }, 60_000);

  test('an engine opened with createStore false never creates the store in a folder that holds none, even past the pre-check', async () => {
    const dir = join(root, 'no-create');
    mkdirSync(dir);
    const engine = openRustEngine({ addon, databasePath: dir, createStore: false });
    const failure = await engine.connect({ engine: 'rust', database_path: dir } as never).then(() => null, (e: unknown) => e as { code?: string });
    await engine.disconnect().catch(() => undefined);
    expect(failure).not.toBeNull();
    expect(readdirSync(dir).filter(f => f === 'FORMAT' || f === 'records.redb')).toEqual([]);
  }, 60_000);

  test('a fence call that names a brain id writes nothing on a store holding another brain, through the owner and without one (MIG-01)', async () => {
    const dir = join(root, 'bound');
    const owner: RustEngine = openRustEngine({ addon, databasePath: dir });
    await owner.connect({ engine: 'pglite', database_path: dir } as never);
    const fence = defaultStoreFence(dir, { env: ADDON_ENV });
    const held = (await defaultStoreIdentity(dir, { env: ADDON_ENV })());
    try {
      expect(await codeOf(fence('install', 'run-b', 'another-brain'))).toBe('store_replaced');
      expect(await fence('read', 'run-b')).toBeNull();
      await owner.putPage('notes/not-fenced', page('not fenced'));
      expect((await fence('install', 'run-b', held))?.run_id).toBe('run-b');
      expect(await codeOf(fence('accept', 'run-b', 'another-brain'))).toBe('store_replaced');
      expect(await fence('read', 'run-b', held)).toMatchObject({ run_id: 'run-b', state: 'fenced' });
    } finally {
      await owner.disconnect();
    }
    // No owner: the call opens the store itself and checks it the same way.
    expect(await codeOf(fence('accept', 'run-b', 'another-brain'))).toBe('store_replaced');
    expect(await fence('read', 'run-b')).toMatchObject({ run_id: 'run-b', state: 'fenced' });
    expect(await fence('accept', 'run-b', held)).toMatchObject({ run_id: 'run-b', state: 'accepted' });
  }, 60_000);

  test('a remote caller is refused in process and over the owner socket, and no fence is put in place', async () => {
    const dir = join(root, 'remote');
    const owner: RustEngine = openRustEngine({ addon, databasePath: dir });
    await owner.connect({ engine: 'pglite', database_path: dir } as never);
    const client: RustEngine = openRustEngine({ addon, databasePath: dir });
    await client.connect({ engine: 'pglite', database_path: dir } as never);
    try {
      expect(await withRemoteCaller(true, () => codeOf(engineSwapFence(owner, 'install', 'run-r'))))
        .toBe('engine_capability_missing');
      const sent = withRemoteCaller(true, () => forwardWholeOperation(client, 'engineSwapFence', ['install', 'run-r']));
      expect(sent).toBeDefined();
      expect(await codeOf(sent!)).toBe('engine_capability_missing');
      expect(await engineSwapFence(owner, 'read', 'run-r')).toBeNull();
      await owner.putPage('notes/still-open', page('still open'));
      // The same client, as the trusted local caller, is served.
      expect((await forwardWholeOperation<{ run_id: string } | null>(client, 'engineSwapFence', ['read', 'run-r']))).toBeNull();
    } finally {
      await client.disconnect();
      await owner.disconnect();
    }
  }, 60_000);
});
