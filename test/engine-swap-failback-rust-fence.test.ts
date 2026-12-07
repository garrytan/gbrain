/**
 * Failback fences the Rust store while it switches back (src/core/engine-swap/failback.ts, docs/guides/engine-swap.md#failback).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a write that another process sends to the Rust store while failback
 * is finishing: failback opens the store as its owner, other processes forward their writes to it, and a write acked
 * after the last read of both engines would be lost (the config already names the old engine). (2) Fails when a second
 * client's putPage between the last read and the end of failback is acked instead of refused with
 * `engine_swap_write_fenced`; when the fence is left on the store after a failed switch (the brain would stay read-only
 * on Rust) or after a finished failback (a later swap to Rust could not fence the store); when the CLI does not fence
 * the store it opened. (3) test/engine-swap-failback.test.ts covers the copy on every engine with a stand-in for the
 * Rust engine; this file runs the real one. (4) Seam: the route probe is injected and the "other active writer" check
 * is stubbed to report none (a client that connects after that check is the case under test); the Rust store and its
 * owner socket are real, and so is the second client. Needs the addon `bun run rust:build` writes; skips without it
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { engineSwapFence } from '../src/core/rust-engine/swap-fence-op.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { fencePrimary, markPrimaryCutover, primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord, writeSwapRecord, type SwapRecord } from '../src/core/engine-swap/record.ts';
import { failbackFenceRun, planFailback, runFailback, type FailbackDeps } from '../src/core/engine-swap/failback.ts';
import { readGraduationRow } from '../src/core/persistence/graduation-schema.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openPglite } from './helpers/failback-world.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const RUN = '00000000-0000-4000-8000-00000000fd01';
const page = (n: string, body = `Body of ${n}.`) => ({ type: 'note' as const, title: n, compiled_truth: body, timeline: '' });
const codeOf = (promise: Promise<unknown>): Promise<string | undefined> => promise.then(() => undefined, (e: OperationError) => e.code);

interface World {
  home: string; store: string; primary: PGLiteEngine; owner: RustEngine; client: RustEngine;
  record: SwapRecord; deps: FailbackDeps; configEngine: () => string;
}
const worlds: World[] = [];

/** A swapped brain on the real Rust engine: the old PGLite primary is fenced at cutover, and a second process is a client of the Rust owner. */
async function openWorld(): Promise<World> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const home = mkdtempSync(join(tmpdir(), 'gbrain-failback-fence-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const store = join(home, 'shadow', 'store');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: store }));
  const owner: RustEngine = openRustEngine({ addon, databasePath: store });
  await owner.connect({ engine: 'pglite', database_path: store } as never);
  const client: RustEngine = openRustEngine({ addon, databasePath: store });
  await client.connect({ engine: 'pglite', database_path: store } as never);
  expect(owner.ownerRole).toBe('owner');
  expect(client.ownerRole).toBe('client');
  await owner.putPage('notes/example', page('Example', 'Written on the Rust engine.'));
  const primary = (await openPglite()).engine as PGLiteEngine;
  await fencePrimary(primary, RUN, { hostId: '00000000-0000-4000-8000-00000000fd02', config: { engine: 'pglite' } as unknown as GBrainConfig });
  await markPrimaryCutover(primary, RUN);
  const at = '2026-11-24T20:00:00.000Z';
  const dbPath = join(home, 'old.pglite');
  const record: SwapRecord = {
    version: 1, run_id: RUN, plan_hash: 'swapplan', policy_hash: 'policy', brain: { key: 'pglite-fence', engine: 'pglite', database_path: dbPath },
    rust_store: store, shadow_dir: join(home, 'shadow'), state: 'succeeded', started_at: at, updated_at: at,
    switch: { previous: { engine: 'pglite', database_path: dbPath }, at }, error: null,
  };
  const recordPath = join(home, '.gbrain', 'engine-swap', 'pglite-fence', 'run.json');
  writeSwapRecord(recordPath, record);
  const deps: FailbackDeps = {
    primary, rust: owner, recordPath, brainKey: 'pglite-fence', runDir: join(home, '.gbrain', 'engine-swap', 'pglite-fence'),
    writers: async () => null,
    prober: async () => ({ effective_engine: 'pglite', database_path: dbPath, ok: true }),
    rustFence: (op, runId) => engineSwapFence(owner, op, runId),
  };
  const w: World = { home, store, primary, owner, client, record, deps, configEngine: () => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')).engine };
  worlds.push(w);
  return w;
}

const inHome = <T>(w: World, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: w.home }, fn);

(HAVE_ADDON ? describe : describe.skip)('failback on the real Rust engine fences the store', () => {
  afterEach(async () => {
    for (const w of worlds.splice(0)) {
      await w.client.disconnect().catch(() => undefined);
      await w.owner.disconnect().catch(() => undefined);
      await w.primary.disconnect().catch(() => undefined);
      rmSync(w.home, { recursive: true, force: true });
    }
  });

  test('a second client\'s putPage between the last read and the end of failback is refused, not acked', async () => {
    const w = await openWorld();
    const plan = await inHome(w, () => planFailback(w.deps));
    let refused: string | undefined = 'hook did not run';
    let primaryFencedAtHook = null as boolean | null;
    w.deps.afterLastRead = async () => {
      refused = await codeOf(w.client.putPage('notes/late-write', page('Late write', 'Sent by a client after the last read.')));
      primaryFencedAtHook = await primaryFenced(w.primary, RUN);
    };
    const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
    expect(done.failback!.state).toBe('succeeded');
    // The write was sent while the old primary was still fenced (before the switch finished) and was refused with a typed code.
    expect(primaryFencedAtHook).toBe(true);
    expect(refused).toBe('engine_swap_write_fenced');
    expect(await w.owner.getPage('notes/late-write')).toBeNull();
    expect(await w.primary.getPage('notes/late-write')).toBeNull();
    expect((await w.primary.getPage('notes/example'))!.compiled_truth).toBe('Written on the Rust engine.');
    expect(w.configEngine()).toBe('pglite');
    expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
  }, 180_000);

  test('a write between the switch and the drop of the old primary\'s fence is refused too', async () => {
    const w = await openWorld();
    const plan = await inHome(w, () => planFailback(w.deps));
    let refused: string | undefined = 'hook did not run';
    let stillFenced = null as boolean | null;
    w.deps.afterSwitch = async () => {
      // The config names the old engine and the old primary's fence is still up: the window before the graduation row closes.
      stillFenced = await primaryFenced(w.primary, RUN);
      refused = await codeOf(w.client.putPage('notes/in-the-gap', page('In the gap', 'Sent after the switch was recorded.')));
    };
    const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
    expect(done.failback!.state).toBe('succeeded');
    expect(stillFenced).toBe(true);
    expect(refused).toBe('engine_swap_write_fenced');
    expect(await w.owner.getPage('notes/in-the-gap')).toBeNull();
    expect(await w.primary.getPage('notes/in-the-gap')).toBeNull();
  }, 180_000);

  test('a write that reaches the Rust store before the fence undoes the switch and leaves the store writable', async () => {
    const w = await openWorld();
    const plan = await inHome(w, () => planFailback(w.deps));
    // The "other writer" check runs twice (before the copy and before the switch); a write lands right after the second.
    let calls = 0;
    w.deps.writers = async () => {
      if (++calls === 2) await w.owner.putPage('notes/slipped-in', page('Slipped in', 'Written between the verification and the fence.'));
      return null;
    };
    const error = await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
    expect((error as OperationError).reason).toBe('failback_mismatch');
    expect(w.configEngine()).toBe('rust');
    expect(await primaryFenced(w.primary, RUN)).toBe(true);
    const fence = failbackFenceRun(readSwapRecord(w.deps.recordPath)!);
    expect(fence).toMatch(/^[0-9a-f-]{36}-fb-\d+$/);
    expect(await engineSwapFence(w.owner, 'read', fence)).toMatchObject({ run_id: fence, state: 'accepted' });
    // The Rust engine keeps authority and takes writes again.
    await w.client.putPage('notes/after-undo', page('After undo'));
    expect(await w.owner.getPage('notes/after-undo')).not.toBeNull();
  }, 180_000);

  test('a fence an earlier attempt left on the store is lifted by the next attempt, which then fences and lifts its own', async () => {
    const w = await openWorld();
    // An earlier attempt stopped (a kill) with its fence on the store: the brain is read-only on Rust until failback runs again.
    const earlier = `${RUN}-fb-20261124200000000`;
    await engineSwapFence(w.owner, 'install', earlier);
    expect(await codeOf(w.client.putPage('notes/blocked', page('Blocked')))).toBe('engine_swap_write_fenced');
    const plan = await inHome(w, () => planFailback(w.deps));
    const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
    expect(done.failback!.state).toBe('succeeded');
    const fence = failbackFenceRun(readSwapRecord(w.deps.recordPath)!);
    expect(fence).not.toBe(earlier);
    expect(await engineSwapFence(w.owner, 'read', fence)).toMatchObject({ run_id: fence, state: 'accepted' });
    await w.client.putPage('notes/unblocked', page('Unblocked'));
  }, 180_000);

  test('the CLI fences the Rust store it opened and lifts the fence when failback is done', async () => {
    const w = await openWorld();
    // The CLI refuses while a client is connected (brain_in_use), so this run has none.
    await w.client.disconnect();
    const out: string[] = [];
    const errors: unknown[] = [];
    const run = (args: string[]): Promise<number> => withEnv({ GBRAIN_HOME: w.home }, () => runEngineSwap(['swap', ...args], {
      cliBrain: null, resolveBrain: () => 'host', env: {}, home: w.home,
      out: t => { out.push(t); }, err: () => undefined,
      writeError: e => { errors.push(e); return 1; },
      failback: {
        openPrimary: async () => w.primary, openRust: async () => w.owner, keepOpen: true,
        prober: w.deps.prober, primaryInUse: async () => null,
      },
    }));
    expect(await run(['--to', 'pglite', '--plan', '--json'])).toBe(0);
    const hash = JSON.parse(out[out.length - 1]!).plan_hash as string;
    expect(await engineSwapFence(w.owner, 'read', 'any')).toBeNull();
    expect(await run(['--to', 'pglite', '--yes', '--expect', hash])).toBe(0);
    expect(errors).toEqual([]);
    expect(readSwapRecord(w.deps.recordPath)!.failback!.state).toBe('succeeded');
    // The marker proves the CLI installed the fence; it is lifted, so a later swap to Rust can fence the store again.
    const fence = failbackFenceRun(readSwapRecord(w.deps.recordPath)!);
    expect(await engineSwapFence(w.owner, 'read', fence)).toMatchObject({ run_id: fence, state: 'accepted' });
    expect(await engineSwapFence(w.owner, 'install', 'next-swap-run')).toMatchObject({ run_id: 'next-swap-run', state: 'fenced' });
  }, 180_000);
});
