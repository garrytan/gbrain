/**
 * What the in-process optimistic engine runs again after a doomed call (round 24, B5: the reference the served client's rerun
 * follows, served/engine.ts `runTransaction`).
 *
 * 1. Protects: a transaction one of whose calls the store refused `write_conflict` (a wait-die refusal: the doomed run kept
 *    nothing) is run again whatever the callback threw afterwards: an Error object, the same Error object thrown in every
 *    run, or a value that is not an object (`throw 'stop'`). The decision is the store's doomed probe, never the thrown value.
 * 2. Fails on: a rerun decided from the shape or identity of the thrown value (a string cannot be marked; a reused object stays
 *    marked), which the served client did (rust-served-txn-retry.test.ts holds the same cases against a fake server).
 * 3. Existing coverage: rust-engine-multiuser-transactions.serial.test.ts throws `write_conflict` itself; it never doomed a run
 *    through a call and threw something else.
 * 4. Seam: the real Rust addon, multi-user mode; two transactions locking two pages in opposite orders (wait-die); the doomed
 *    one runs in process (`embedded`) and as a served client of a real owner server (`served`).
 *
 * PGLite and Postgres have no lost-commit reruns (a transaction there waits on a lock, never loses a commit), so there is no
 * case for them; the addon file is required (GBRAIN_TEST_RUST_ADDON_REQUIRED=1) or the tests skip.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed } from '../src/core/rust-engine/served/listener.ts';
import { connectServedEngine } from '../src/core/rust-engine/served/engine.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist`);
const withAddon = test.skipIf(!HAVE_ADDON);

let addon: RustAddon | undefined;
const dirs: string[] = [];
const engines: RustEngine[] = [];
const savedMultiuser = process.env.GBRAIN_RUST_MULTIUSER;

async function open(): Promise<RustEngine> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  process.env.GBRAIN_RUST_MULTIUSER = '1';
  const path = mkdtempSync(join(tmpdir(), 'gbrain-rust-doomed-'));
  dirs.push(path);
  const engine = openRustEngine({ addon, databasePath: path });
  engines.push(engine);
  await engine.connect({ engine: 'rust', database_path: path } as never);
  return engine;
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];

/** A served client of `engine`'s brain, over a real owner server and loopback listener. */
async function servedClient(engine: RustEngine): Promise<BrainEngine> {
  const token = 'gbrain_doomed_rerun_owner_token';
  await engine.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify(['tok-1']));
  const owner = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false,
    member: null, mayActFor: null, attest: null };
  const server = (await serveOwnerEngine(engine, join(dirs[dirs.length - 1]!, 'owner.sock'), { served: {
    verify: { verify: async (_engine, t) => { if (t === token) return { ...owner }; throw new Error('Invalid token'); } },
    transactions: () => true, log: () => {},
  } }))!;
  cleanups.push(() => server.close());
  const listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
  cleanups.push(() => listener.close());
  const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  cleanups.push(await connectServedEngine(client, { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token }));
  return client;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const engine of engines.splice(0)) await engine.disconnect().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedMultiuser === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = savedMultiuser;
});

const K1 = { sourceId: 'default', slug: 'notes/doomed-k1' };
const K2 = { sourceId: 'default', slug: 'notes/doomed-k2' };

/**
 * The younger transaction (the one under test) holds K2 while the older one, which holds K1, waits for K2; the younger one then
 * asks for K1 and is refused `write_conflict` (wait-die), which dooms its run. `thrown(run)` is what its callback throws then.
 */
async function doomedThenThrow(thrown: (run: number) => unknown, via: 'embedded' | 'served', throwAgain = false): Promise<{ runs: number; outcome: string }> {
  const owner = await open();
  const engine: BrainEngine = via === 'served' ? await servedClient(owner) : owner;
  const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };
  const olderHasK1 = gate();
  const youngerHasK2 = gate();
  const olderWaits = gate();
  const older = owner.transaction(async (tx) => {
    await tx.lockPageKeys([K1]);
    olderHasK1.open();
    await youngerHasK2.wait;
    setTimeout(olderWaits.open, 100);
    await tx.lockPageKeys([K2]);
  });
  await olderHasK1.wait;
  let runs = 0;
  const outcome = await engine.transaction(async (tx) => {
    runs++;
    await tx.lockPageKeys([K2]);
    if (runs === 1) { youngerHasK2.open(); await olderWaits.wait; }
    try { await tx.lockPageKeys([K1]); } catch { throw thrown(runs); }
    if (throwAgain) throw thrown(runs); // the second run is not doomed
    return 'done';
  }).then((value) => String(value), (error: unknown) => `threw ${String((error as Error)?.message ?? error)}`);
  await older;
  return { runs, outcome };
}

describe.each(['embedded', 'served'] as const)('%s: a run a doomed call ended is run again, whatever its callback threw', (via) => {
  withAddon('an Error', async () => {
    expect(await doomedThenThrow(() => new Error('save failed'), via)).toEqual({ runs: 2, outcome: 'done' });
  });

  withAddon('a string', async () => {
    expect(await doomedThenThrow(() => 'stop', via)).toEqual({ runs: 2, outcome: 'done' });
  });

  withAddon('the same Error object in every run', async () => {
    const reused = new Error('save failed');
    expect(await doomedThenThrow(() => reused, via)).toEqual({ runs: 2, outcome: 'done' });
  });

  // The run before it was doomed, this one is not: the same object thrown again is its own answer, not a lost run.
  withAddon('the same Error object thrown again by a run that was not doomed ends the call there', async () => {
    const reused = new Error('save failed');
    expect(await doomedThenThrow(() => reused, via, true)).toEqual({ runs: 2, outcome: 'threw save failed' });
  });
});
