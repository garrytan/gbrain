/**
 * The engine swap run (PR S5b, src/core/engine-swap/run.ts) on a real PGLite primary and a real seeded Rust store.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain moving to the Rust engine: every acknowledged write reaches
 * the Rust store, the old engine is fenced, and authority never points at an engine that was not verified. (2) Fails
 * when a state is skipped or reordered, when a kill, a full disk, a failed digest or a failed route probe leaves
 * authority on Rust or loses a write, when `--resume` cannot finish a stopped run, or when the fence lets a write
 * through. (3) Nothing else runs a swap. (4) Seams: the shadow child's RPC runs in process (test/helpers/follow-rig.ts),
 * the route probe is injected (a fresh process cannot open a store this process holds), and the record's filesystem
 * calls are replaced to inject a full disk; the primary, the store, the reconcile and the digests are real.
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { readSwapRecord, REAL_FS, swapRecordPath, swapRunDir, writeSwapRecord, type SwapFs, type SwapState } from '../src/core/engine-swap/record.ts';
import { switchAuthority } from '../src/core/engine-swap/route.ts';
import { DrainBlockedError, fencePrimary, primaryFenced } from '../src/core/engine-swap/fence.ts';
import { MANAGED_MODE_RELATIONS, managedRunGate, type ManagedRunGate } from '../src/core/engine-swap/plan.ts';
import { planFailback, runFailback, verifyFailback } from '../src/core/engine-swap/failback.ts';
import { dropGraduationFence, readGraduationRow, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { resolveSyncPersistenceMode } from '../src/core/persistence/sync-authority.ts';
import { defaultStoreFence, runEngineSwap } from '../src/commands/engine-swap.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { freshGapEvidence, seedPlanDigest } from '../src/core/engine-swap/seed-gap-recheck.ts';
import { readSeedPlanWithoutStore, type SeedPlan } from '../src/core/rust-engine/store.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { withEnv } from './helpers/with-env.ts';
import { PROBE_TOKEN_TTL_MS, probeTokenName, storeProbeCredential } from '../src/core/engine-swap/probe-token.ts';
import { defaultProbeTokenCall } from '../src/commands/engine-swap.ts';
import { authenticateToken, OWNER_TOKEN_EXPIRES_CONFIG_KEY, OWNER_TOKEN_IDS_CONFIG_KEY, PROBE_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';

/**
 * CI runs this file's cases in parts, one lane each (rust-engine.yml: GBRAIN_TEST_PART=k/n). Part k runs every n-th
 * case in declaration order, starting at case k, and skips the rest, so the n parts together run each case once.
 * Unset, every case runs. A malformed value fails the file, so a lane typo never runs zero cases.
 */
const PART = ((raw: string | undefined) => {
  if (!raw) return null;
  const m = /^(\d+)\/(\d+)$/.exec(raw);
  const k = m ? Number(m[1]) : 0, n = m ? Number(m[2]) : 0;
  if (!m || n < 1 || k < 1 || k > n) throw new Error(`GBRAIN_TEST_PART must be k/n with 1 <= k <= n, got ${JSON.stringify(raw)}`);
  return { k, n };
})(process.env.GBRAIN_TEST_PART);
let caseIndex = 0;
const test = ((name: string, fn: () => unknown, timeout?: number) => {
  const mine = !PART || caseIndex % PART.n === PART.k - 1;
  caseIndex++;
  return (mine ? bunTest : bunTest.skip)(name, fn as never, timeout);
}) as typeof bunTest;

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

interface World { home: string; primary: PGLiteEngine; rig: FollowRig; addon: RustAddon; dbPath: string; deps: SwapRunDeps }
const dirs: string[] = [];
let world: World | null = null;

async function open(over: Partial<SwapRunDeps> = {}, beforeSeed?: (primary: PGLiteEngine) => Promise<void>): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-run-'));
  dirs.push(home);
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  const primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: dbPath });
  await primary.initSchema();
  await fillSeedFixture(primary);
  await beforeSeed?.(primary);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const shadowDir = join(home, 'shadow');
  const rig = await openFollowRig(primary, addon, shadowDir, 'pglite');
  const reads = openReadSource(primary, { pauseMs: 0 });
  const deps: SwapRunDeps = {
    primary, config: { engine: 'pglite', database_path: dbPath } as never, brainKey: 'pglite-test', shadowDir,
    rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000001',
    openRust: async () => ({ rpc: rig.rpc, reads, close: async () => undefined }),
    prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
    routeCheck: () => null,
    recordPath: join(home, '.gbrain', 'engine-swap', 'pglite-test', 'run.json'),
    intervalRows: 2,
    ...over,
  };
  world = { home, primary, rig, addon, dbPath, deps };
  return world;
}

/** Runs with GBRAIN_HOME pointing at the world, so the authority switch rewrites its config file. */
function inHome<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: w.home }, fn);
}

const configEngine = (w: World): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;

async function expectRefused(p: Promise<unknown>, reason: string): Promise<void> {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OperationError);
  expect((error as OperationError).code).toBe('engine_swap_refused');
  expect((error as OperationError).reason).toBe(reason);
}

(HAVE_ADDON ? describe : describe.skip)('engine swap run on PGLite', () => {
  beforeEach(() => { world = null; });
  afterEach(async () => {
    if (world) { await world.rig.close().catch(() => undefined); await world.primary.disconnect().catch(() => undefined); }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a run checkpoints, fences, verifies, switches and probes; a write after the seed reaches the store', async () => {
    const w = await open();
    // Written after the seed and never followed: only the final reconcile behind the fence can carry it.
    await w.primary.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Written after the seed.', timeline: '' });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.error).toBeNull();
    expect(done.checkpoint!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(done.fence!.tables).toBeGreaterThan(10);
    expect(done.verify!.passes[1]!.repaired_rows).toBe(0);
    expect(done.verify!.digests.find(d => d.relation === 'pages')!.rows).toBe(3);
    expect(done.verify!.allocators.every(a => a.ok)).toBe(true);
    expect(configEngine(w)).toBe('rust');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    // The late page is in the Rust store, and the old engine refuses writes: only the run can pass its fence.
    expect((await w.rig.rust.getPage('notes/late-example'))?.title).toBe('Late');
    expect(await primaryFenced(w.primary, done.run_id)).toBe(true);
    const write = await w.primary.putPage('notes/after-example', { type: 'note', title: 'After', compiled_truth: 'x', timeline: '' }).then(() => null, e => e);
    expect(String((write as Error)?.message)).toContain('graduation_in_progress');
  }, 120_000);

  for (const at of ['checkpointed', 'fenced', 'verified', 'switched'] as SwapState[]) {
    test(`a kill before ${at} leaves authority on the old engine, and --resume finishes the run`, async () => {
      let armed = true;
      const w = await open({ beforeState: (s) => { if (armed && s === at) { armed = false; throw new Error('killed'); } } });
      const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
      expect(String((first as Error).message)).toBe('killed');
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect(stopped.state).toBe(at);
      // Before the switch is recorded, the config still names the old engine.
      if (at !== 'switched') expect(configEngine(w)).toBe('pglite');
      // Before the fence, the old primary still takes writes.
      if (at === 'checkpointed') await w.primary.putPage('notes/before-fence', { type: 'note', title: 'Before', compiled_truth: 'ok', timeline: '' });
      const done = await inHome(w, async () => runSwapStates(stopped, w.deps));
      expect(done.state).toBe('succeeded');
      expect(configEngine(w)).toBe('rust');
      if (at === 'checkpointed') expect((await w.rig.rust.getPage('notes/before-fence'))?.title).toBe('Before');
    }, 120_000);
  }

  test('a full disk while recording the checkpoint stops the run before the fence, and --resume finishes it', async () => {
    let fail = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => { if (fail && to.endsWith('run.json')) { const r = readFileSync(from, 'utf8'); if (r.includes('"checkpointed"')) { fail = false; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } } REAL_FS.rename(from, to); } };
    const w = await open({ fs });
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect((first as { code?: string }).code).toBe('ENOSPC');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('planned');
    expect(await primaryFenced(w.primary, readSwapRecord(w.deps.recordPath)!.run_id)).toBe(false);
    // The unrecorded checkpoint file is replaced, never trusted; the resume finishes the run.
    expect(configEngine(w)).toBe('pglite');
    const done = await inHome(w, async () => runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps));
    expect(done.state).toBe('succeeded');
  }, 120_000);

  test('a failed final digest keeps the old authority and the fence, and is resumable', async () => {
    let lie = true;
    const w = await open();
    const honest = w.deps.openRust;
    w.deps.openRust = async () => {
      const side = await honest();
      return { ...side, rpc: async <T>(method: string, args?: Record<string, unknown>, ms?: number): Promise<T> => {
        const value = await side.rpc<T>(method, args, ms);
        if (lie && method === 'relationDigest' && args?.lo === null && args?.hi === null && args?.relation === 'pages') return { ...(value as object), digest: '00' } as T;
        return value;
      } };
    };
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'digest_mismatch'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(stopped.error).toMatchObject({ code: 'digest_mismatch', reason: 'digest_mismatch', state: 'fenced' });
    expect(configEngine(w)).toBe('pglite');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    lie = false;
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
  }, 120_000);

  test('a failed route probe undoes the switch at once, so authority never points at an unverified engine', async () => {
    let ok = false;
    const w = await open({ prober: async () => ({ effective_engine: ok ? 'rust' : 'pglite', database_path: ok ? join(world!.deps.shadowDir, 'store') : world!.dbPath, ok: true }) });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'verification_incomplete'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(stopped.error?.code).toBe('route_probe_failed');
    expect(configEngine(w)).toBe('pglite');
    ok = true;
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('a brain server that fails the served check after the switch gives authority back, with the typed reason', async () => {
    // The route probe passes (a fresh process opens Rust at the store); the brain server check the plan bound does not.
    let served: { ok: boolean; url: string; reason: 'unreachable' | null; detail: string | null } =
      { ok: false, url: 'gbrain+tls://10.0.0.9:4141', reason: 'unreachable', detail: 'the server did not answer (code=unavailable)' };
    const w = await open({ prober: async () => ({ effective_engine: 'rust', database_path: join(world!.deps.shadowDir, 'store'), ok: true, served }) });
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect((error as OperationError).reason).toBe('verification_incomplete');
    expect((error as OperationError).message).toContain('the brain server at gbrain+tls://10.0.0.9:4141 failed the swap check: unreachable');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(stopped.error?.code).toBe('served_probe_failed');
    expect(stopped.probe?.served).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(configEngine(w)).toBe('pglite');
    served = { ok: true, url: 'gbrain+tls://10.0.0.9:4141', reason: null, detail: null };
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('withServedCheck on a port nothing listens on: the real probe is unreachable and the switch is undone', async () => {
    const { withServedCheck } = await import('../src/core/engine-swap/route.ts');
    const { probeServedUntil } = await import('../src/core/engine-swap/served-probe.ts');
    const { createServer } = await import('node:net');
    const port = await new Promise<number>(r => { const srv = createServer(); srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as { port: number }).port; srv.close(() => r(p)); }); });
    let calls = 0;
    let waited = 0;
    const w = await open();
    w.deps.prober = withServedCheck(async () => ({ effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true }),
      async () => {
        const t0 = Date.now();
        try {
          return await probeServedUntil({ listen: `127.0.0.1:${port}`, expectedBrainId: '00000000-0000-4000-8000-0000000000aa', timeoutMs: 500 },
            { windowMs: 2_000, intervalMs: 200, onRetry: () => { calls++; } });
        } finally { waited = Date.now() - t0; }
      });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'verification_incomplete'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.error?.code).toBe('served_probe_failed');
    expect(stopped.probe?.served?.reason).toBe('unreachable');
    expect(calls).toBeGreaterThan(0);
    // It waited out the window, and no longer than the window plus one attempt's 1 s floor.
    expect(waited).toBeGreaterThanOrEqual(1_700);
    expect(waited).toBeLessThan(3_500);
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a brain server that comes up inside the wait window passes, and the run succeeds on Rust', async () => {
    const { withServedCheck } = await import('../src/core/engine-swap/route.ts');
    const { probeServedUntil } = await import('../src/core/engine-swap/served-probe.ts');
    const ID = '00000000-0000-4000-8000-0000000000aa';
    let tries = 0;
    let upAt = 0;
    // The server answers from its third try on: until then the connection is refused, as on a host still starting it.
    const connect = async () => {
      if (++tries < 3) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'unavailable' });
      upAt = tries;
      return { hello: { v: 3, server_id: 'srv-1', capabilities: ['multi_writer'] }, request: async () => ID, close: () => undefined } as never;
    };
    const w = await open();
    w.deps.prober = withServedCheck(async () => ({ effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true }),
      () => probeServedUntil({ listen: '127.0.0.1:1', expectedBrainId: ID, connect }, { windowMs: 5_000, intervalMs: 100 }));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(upAt).toBe(3);
    expect(readSwapRecord(w.deps.recordPath)!.probe?.served).toMatchObject({ ok: true, url: 'gbrain+tls://127.0.0.1:1' });
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  /** The probe credential on the rig's store engine; the rig owns that engine, so the credential never disconnects it. */
  const rigCredential = (w: World) => storeProbeCredential(async () => new Proxy(w.rig.rust, {
    get: (target, key) => (key === 'disconnect' ? async () => undefined : Reflect.get(target, key, target)),
  }), defaultProbeTokenCall);
  const probeRows = async (w: World, runId: string) =>
    (await w.rig.rust.listAccessTokens()).filter(r => r.name === probeTokenName(runId));

  test('a served run mints its probe token after the final digest, presents it, and removes it before the run ends', async () => {
    const w = await open();
    let seen: { token: string } | undefined;
    let liveAtProbe: unknown = null;
    const lines: string[] = [];
    w.deps.progress = line => { lines.push(line); };
    w.deps.probeCredential = rigCredential(w);
    w.deps.prober = async (credential) => {
      seen = credential;
      // While the probe runs the token is a read-only probe token of the Rust store, with its expiry backstop.
      const principal = await authenticateToken(w.rig.rust, credential!.token);
      liveAtProbe = principal;
      return { effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true, served: { ok: true, url: 'gbrain+tls://127.0.0.1:1', reason: null, detail: null } };
    };
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(seen?.token).toMatch(/^gbrain_/);
    expect(liveAtProbe).toMatchObject({ kind: 'probe_token' });
    const expiresAt = (liveAtProbe as { expiresAt?: number }).expiresAt!;
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + PROBE_TOKEN_TTL_MS);
    // Removed on the success path: the row is revoked, the probe key is gone, no owner key was written, and the token
    // no longer opens a session.
    const rows = await probeRows(w, done.run_id);
    expect(rows.length).toBe(1);
    expect(rows[0]!.revoked_at).not.toBeNull();
    expect(await w.rig.rust.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
    expect(await authenticateToken(w.rig.rust, seen!.token).then(() => 'accepted', (e: { reason?: string }) => e.reason)).toBe('token_invalid');
    // The token write came after the final digest and is undone: every relation still digests as the run verified it.
    for (const d of done.verify!.digests) {
      const now = await w.rig.rpc<{ rows: number; digest: string }>('relationDigest', { relation: d.relation, lo: null, hi: null });
      expect({ relation: d.relation, digest: now.digest }).toEqual({ relation: d.relation, digest: d.rust });
    }
    // Never in the record, the progress lines or the printed status.
    expect(readFileSync(w.deps.recordPath, 'utf8')).not.toContain(seen!.token);
    expect(lines.join('\n')).not.toContain(seen!.token);
  }, 120_000);

  test('a served run killed after its store fence went up mints its probe token as the run on --resume, and finishes', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'switched') { armed = false; throw new Error('killed'); } } });
    w.deps.probeCredential = rigCredential(w);
    let liveAtProbe: unknown = null;
    let seen: { token: string } | undefined;
    w.deps.prober = async (credential) => {
      seen = credential;
      liveAtProbe = await authenticateToken(w.rig.rust, credential!.token);
      return { effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true, served: { ok: true, url: 'gbrain+tls://127.0.0.1:1', reason: null, detail: null } };
    };
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect(String((first as Error).message)).toBe('killed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('switched');
    // The store is fenced for this run when the resumed run mints: the fence lets the run's own mint through.
    const done = await inHome(w, async () => runSwapStates(stopped, w.deps));
    expect(done.state).toBe('succeeded');
    expect(liveAtProbe).toMatchObject({ kind: 'probe_token' });
    // The killed attempt's token and the resumed run's token are both revoked.
    const rows = await probeRows(w, done.run_id);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every(r => r.revoked_at !== null)).toBe(true);
    expect(await authenticateToken(w.rig.rust, seen!.token).then(() => 'accepted', (e: { reason?: string }) => e.reason)).toBe('token_invalid');
  }, 120_000);

  test('a served check that fails removes the probe token on the restore path, and its detail never carries the token', async () => {
    const w = await open();
    let presented = '';
    w.deps.probeCredential = rigCredential(w);
    // A server that refuses the token and echoes it back in its refusal: the run must cut it out everywhere.
    w.deps.prober = async (credential) => {
      presented = credential!.token;
      return { effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true,
        served: { ok: false, url: 'gbrain+tls://127.0.0.1:1', reason: 'refused', detail: `the server refused the credential ${presented} (code=permission_denied)` } };
    };
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect((error as OperationError).reason).toBe('verification_incomplete');
    expect(presented).toMatch(/^gbrain_/);
    const message = JSON.stringify({ message: (error as Error).message, ...(error as object) });
    expect(message).toContain('refused');
    expect(message).not.toContain(presented);
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.error?.code).toBe('served_probe_failed');
    expect(stopped.probe?.served?.detail).toContain('[token]');
    expect(readFileSync(w.deps.recordPath, 'utf8')).not.toContain(presented);
    expect(configEngine(w)).toBe('pglite');
    const rows = await probeRows(w, stopped.run_id);
    expect(rows.map(r => r.revoked_at !== null)).toEqual([true]);
    expect(await w.rig.rust.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
    // The restore never wrote the old engine: no token row and no owner key reached it.
    expect((await w.primary.listAccessTokens()).filter(r => r.name.startsWith('engine-swap-probe-'))).toEqual([]);
    expect(await w.primary.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.primary.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
  }, 120_000);

  test('N1: a probe answer that echoes the token in its url, ids or note never puts it in the record or a message', async () => {
    const w = await open();
    let presented = '';
    const lines: string[] = [];
    w.deps.progress = line => { lines.push(line); };
    w.deps.probeCredential = rigCredential(w);
    w.deps.prober = async (credential) => {
      presented = credential!.token;
      return { effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true, note: `seen ${presented}`,
        served: { ok: false, url: `gbrain+tls://${presented}@127.0.0.1:1`, reason: 'refused', detail: 'no', server_id: `srv-${presented}` } } as never;
    };
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect((error as OperationError).reason).toBe('verification_incomplete');
    expect(presented).toMatch(/^gbrain_/);
    expect(JSON.stringify({ message: (error as Error).message, ...(error as object) })).not.toContain(presented);
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.probe?.served?.url).toBe('gbrain+tls://[token]@127.0.0.1:1');
    expect(readFileSync(w.deps.recordPath, 'utf8')).not.toContain(presented);
    expect(lines.join('\n')).not.toContain(presented);
  }, 180_000);

  test('N1: a prober that throws with the token in its message: the run throws [token] instead and removes the token', async () => {
    const v = await open();
    let thrownWith = '';
    v.deps.probeCredential = rigCredential(v);
    v.deps.prober = async (credential) => { thrownWith = credential!.token; throw Object.assign(new Error(`probe broke near ${thrownWith}`), { code: 'probe_broke' }); };
    const thrown = await inHome(v, async () => runSwapStates(startRecord(v.deps, 'planhash', 'policyhash'), v.deps).then(() => null, (e: unknown) => e));
    expect(thrownWith).toMatch(/^gbrain_/);
    expect((thrown as Error).message).toBe('probe broke near [token]');
    expect((thrown as { code?: string }).code).toBe('probe_broke');
    expect(readFileSync(v.deps.recordPath, 'utf8')).not.toContain(thrownWith);
    expect((await probeRows(v, readSwapRecord(v.deps.recordPath)!.run_id)).map(r => r.revoked_at !== null)).toEqual([true]);
  }, 180_000);

  test('A2: a record write that fails as the run records its switch removes the probe token it just minted', async () => {
    let fail = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => { if (fail && to.endsWith('run.json') && readFileSync(from, 'utf8').includes('"state": "switched"')) { fail = false; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } REAL_FS.rename(from, to); } };
    const w = await open({ fs });
    w.deps.probeCredential = rigCredential(w);
    let probed = false;
    w.deps.prober = async () => { probed = true; return { effective_engine: 'rust', database_path: w.deps.rustStore, ok: true }; };
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect((error as { code?: string }).code).toBe('ENOSPC');
    expect(probed).toBe(false);
    const runId = readSwapRecord(w.deps.recordPath)!.run_id;
    // The token was minted, then removed: its row is revoked and the probe key is gone.
    const rows = await probeRows(w, runId);
    expect(rows.length).toBe(1);
    expect(rows[0]!.revoked_at).not.toBeNull();
    expect(await w.rig.rust.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.rig.rust.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
  }, 120_000);

  test('failback never carries a probe token row, the probe key or the owner token keys back to the old engine', async () => {
    const w = await open();
    w.deps.probeCredential = rigCredential(w);
    w.deps.prober = async () => ({ effective_engine: 'rust', database_path: join(w.deps.shadowDir, 'store'), ok: true, served: { ok: true, url: 'gbrain+tls://127.0.0.1:1', reason: null, detail: null } });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    const rust = w.rig.rust;
    // The worst case: a probe token the run could not remove (a kill between mint and removal) is still listed, and so
    // is an owner-token probe an older release left behind.
    const { mintOwnerServerToken } = await import('../src/core/rust-engine/served/owner-token.ts');
    const { mintProbeToken } = await import('../src/core/engine-swap/probe-token.ts');
    await mintProbeToken(rust, probeTokenName(done.run_id), Date.now() + PROBE_TOKEN_TTL_MS);
    await mintOwnerServerToken(rust, probeTokenName('older-run'), { expiresAt: Date.now() + PROBE_TOKEN_TTL_MS });
    expect(await rust.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).not.toBeNull();
    await rust.putPage('notes/after-swap-example', { type: 'note', title: 'After', compiled_truth: 'Written on Rust.', timeline: '' });
    const failback = {
      primary: w.primary, rust, recordPath: w.deps.recordPath, brainKey: 'pglite-test', runDir: join(w.home, '.gbrain', 'engine-swap', 'pglite-test'),
      writers: async () => null,
      prober: async () => ({ effective_engine: 'pglite', database_path: w.dbPath, ok: true }),
    };
    const plan = await inHome(w, () => planFailback(failback));
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await w.primary.getPage('notes/after-swap-example'))!.title).toBe('After');
    expect(await w.primary.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect(await w.primary.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
    expect(await w.primary.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
    expect((await w.primary.listAccessTokens()).filter(r => r.name.startsWith('engine-swap-probe-'))).toEqual([]);
  }, 180_000);

  test('C3: a write to the Rust store while the probe waits is refused, so a failed probe and restore lose nothing', async () => {
    let write: unknown = 'not attempted';
    const w = await open({
      prober: async () => {
        // Another writer reaches the store after the switch, before the probe answers.
        write = await world!.rig.rust.putPage('notes/during-probe', { type: 'note', title: 'During', compiled_truth: 'x', timeline: '' }).then(() => null, (e: unknown) => e);
        return { effective_engine: 'pglite', database_path: world!.dbPath, ok: true };
      },
    });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'verification_incomplete'));
    expect(configEngine(w)).toBe('pglite');
    expect((write as { code?: string } | null)?.code).toBe('engine_swap_write_fenced');
    expect(await w.rig.rust.getPage('notes/during-probe')).toBeNull();
    expect(await w.primary.getPage('notes/during-probe')).toBeNull();
    // The fence outlives the failed probe (the primary is fenced too), and the resumed run lifts it only after a pass.
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: stopped.run_id, state: 'fenced' });
    w.deps.prober = async () => ({ effective_engine: 'rust', database_path: w.deps.rustStore, ok: true });
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: stopped.run_id, state: 'accepted' });
    await w.rig.rust.putPage('notes/after-accept', { type: 'note', title: 'After', compiled_truth: 'x', timeline: '' });
    expect((await w.rig.rust.getPage('notes/after-accept'))?.title).toBe('After');
  }, 120_000);

  test('a run recorded switched before the store fence existed fences the store before it probes, and a failed probe keeps the switch so earlier writes are not stranded', async () => {
    let armed = true;
    let write: unknown = 'not attempted';
    let ok = false;
    const w = await open({
      beforeState: (s) => { if (armed && s === 'verified') { armed = false; throw new Error('killed'); } },
      prober: async () => {
        write = await world!.rig.rust.putPage('notes/legacy-wait', { type: 'note', title: 'Wait', compiled_truth: 'x', timeline: '' }).then(() => null, (e: unknown) => e);
        return ok ? { effective_engine: 'rust', database_path: world!.deps.rustStore, ok: true } : { effective_engine: 'pglite', database_path: world!.dbPath, ok: true };
      },
    });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    // What a build without the store fence recorded: the config switched and the record at `switched`, no marker.
    const legacy = readSwapRecord(w.deps.recordPath)!;
    await inHome(w, async () => {
      legacy.switch = { previous: switchAuthority(w.deps.rustStore, { runDir: swapRunDir(w.deps.brainKey), runId: legacy.run_id }), at: new Date().toISOString() };
      legacy.state = 'switched';
      writeSwapRecord(w.deps.recordPath, legacy);
    });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    // That build acknowledged a write on the Rust store after its switch, before this build resumes the run.
    await w.rig.rust.putPage('notes/legacy-acknowledged', { type: 'note', title: 'Acknowledged', compiled_truth: 'x', timeline: '' });
    for (let attempt = 0; attempt < 2; attempt++) {
      // Twice: the second resume finds this run's own fence and must still not undo the switch.
      await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect({ state: stopped.state, code: stopped.error?.code, unfenced: Boolean(stopped.unfenced_switch) })
        .toEqual({ state: 'switched', code: 'unfenced_switch_probe_failed', unfenced: true });
      expect((write as { code?: string } | null)?.code).toBe('engine_swap_write_fenced');
      expect(configEngine(w)).toBe('rust');
      expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
      expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: legacy.run_id, state: 'fenced' });
    }
    ok = true;
    expect((await inHome(w, async () => runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
    expect(await w.rig.rust.getPage('notes/legacy-wait')).toBeNull();
  }, 120_000);

  test('another run\'s live store fence refuses the switch: nothing switches and the store stays fenced for that run', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'verified') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    await w.rig.rpc('swapFence', { op: 'install', runId: 'other-run' });
    await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect({ state: stopped.state, code: stopped.error?.code }).toEqual({ state: 'verified', code: 'store_fence_failed' });
    expect(configEngine(w)).toBe('pglite');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: 'other-run', state: 'fenced' });
  }, 120_000);

  test('a checkpoint changed after it was written is never trusted', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'checkpointed') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    writeFileSync(stopped.checkpoint!.path, 'tampered');
    await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'verification_incomplete'));
    expect(readSwapRecord(w.deps.recordPath)!.error?.code).toBe('checkpoint_changed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
  }, 120_000);

  test('a route override found before the switch refuses it and changes nothing', async () => {
    const w = await open();
    const { routeOverrideRefusal } = await import('../src/core/engine-swap/route.ts');
    w.deps.routeCheck = () => routeOverrideRefusal(['DATABASE_URL'], []);
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'route_override'));
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('verified');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);
  test('swap, write on the Rust engine, failback: the writes reach the old primary and both engines read the same', async () => {
    const w = await open();
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    // Writes served by the real Rust engine after the swap: an edit, a new page with a tag and a timeline entry, a key.
    const rust = w.rig.rust;
    await rust.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Edited on the Rust engine.', timeline: '' });
    await rust.putPage('notes/rust-only-example', { type: 'note', title: 'Rust only', compiled_truth: 'Made on the Rust engine.', timeline: '' });
    await rust.setConfig('example.failback', 'from-rust');
    const failback = {
      primary: w.primary, rust, recordPath: w.deps.recordPath, brainKey: 'pglite-test', runDir: join(w.home, '.gbrain', 'engine-swap', 'pglite-test'),
      writers: async () => null,
      prober: async () => ({ effective_engine: 'pglite', database_path: w.dbPath, ok: true }),
    };
    const plan = await inHome(w, () => planFailback(failback));
    expect(plan.pages.changed + plan.pages.added).toBeGreaterThanOrEqual(1);
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(rust, w.primary)).mismatches).toEqual([]);
    expect((await w.primary.getPage('notes/late-example'))!.compiled_truth).toBe('Edited on the Rust engine.');
    expect(await w.primary.getConfig('example.failback')).toBe('from-rust');
    expect(configEngine(w)).toBe('pglite');
    expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
  }, 180_000);

  // A managed brain can reach the run although the plan refused it: the plan check runs before the approval, and the brain
  // can turn managed since. The fence step checks again, before the drain, so nothing is drained, fenced or switched.
  // `approved` is the managed mode the approved plan read (the run record's `managed`); `says` is the refusal's cause.
  for (const [label, over, config, approved, says] of [
    ['the switch off', {}, null, true, 'The managed-swap switch is off'],
    ['the switch on but a seed plan that does not copy the managed-mode tables', { managedSwapEnv: '1' }, null, true, 'seed plan does not copy the managed-mode tables'],
    ['the switch on in config but a seed plan that does not copy the managed-mode tables', {}, 'true', true, 'seed plan does not copy the managed-mode tables'],
    ['the switch on but a plan approved while the brain was unmanaged', { managedSwapEnv: '1' }, null, false, 'The approved plan read this brain as unmanaged'],
  ] as const) {
    test(`a brain that is managed when the run reaches the fence, with ${label}, is refused managed_storage before the drain`, async () => {
      const w = await open(over);
      await w.primary.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      if (config !== null) await w.primary.setConfig('engine.swap.managed', config);
      const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', approved), w.deps).then(() => null, (e: unknown) => e));
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).reason).toBe('managed_storage');
      expect(String((error as OperationError).why)).toContain(says);
      expect(String((error as OperationError).why)).toContain('The run stopped before the write fence');
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect(stopped.state).toBe('checkpointed');
      expect(stopped.error!.reason).toBe('managed_storage');
      expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
      expect(await readGraduationRow(w.primary)).toBeNull();
      expect(configEngine(w)).toBe('pglite');
      // A managed brain sends canonical writes through the persistence coordinator, so turn
      // managed mode off before the direct write that proves no fence trigger was left.
      await w.primary.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      expect(await w.primary.putPage('notes/after-refusal-example', { type: 'note', title: 'After', compiled_truth: 'Still writable.', timeline: '' })).toBeTruthy();
    }, 120_000);
  }

  // A run recorded at fenced or verified by a build that had no fence check can hold a managed brain. Its resume checks again
  // before it copies or switches: this build's seed plan does not copy the managed-mode tables, so the switch alone is not enough.
  for (const at of ['fenced', 'verified'] as SwapState[]) {
    test(`a managed brain resumed at ${at} with the switch on is refused managed_storage, and the fence stays up`, async () => {
      let armed = true;
      const w = await open({ managedSwapEnv: '1', beforeState: (s) => { if (armed && s === at) { armed = false; throw new Error('killed'); } } });
      const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
      expect(String((first as Error).message)).toBe('killed');
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect(stopped.state).toBe(at);
      const verifiedBefore = JSON.stringify(stopped.verify ?? null);
      await withGraduationRun(w.primary, stopped.run_id, tx => tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
      // Approved as managed (a re-approval with --resume --expect), so the refusal is the seed plan's, not the approval's.
      stopped.managed = true;
      const error = await inHome(w, async () => runSwapStates(stopped, w.deps).then(() => null, (e: unknown) => e));
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).reason).toBe('managed_storage');
      expect(String((error as OperationError).why)).toContain('The run stopped with the write fence up');
      expect(String((error as OperationError).why)).toContain('seed plan does not copy the managed-mode tables');
      const fix = (error as OperationError).fix as { user_message?: string; requires_exclusive?: boolean };
      expect(fix.user_message).toContain('on a build whose swap copies the managed-mode tables');
      expect(fix.user_message).toContain('the fence also refuses the write that would turn managed storage off');
      expect(fix.user_message).not.toContain('Do you want to keep this brain');
      expect(fix.requires_exclusive).toBe(true);
      const after = readSwapRecord(w.deps.recordPath)!;
      expect(after.state).toBe(at);
      expect(after.error!.reason).toBe('managed_storage');
      expect(JSON.stringify(after.verify ?? null)).toBe(verifiedBefore);
      expect(after.switch ?? null).toBeNull();
      expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
      expect(configEngine(w)).toBe('pglite');
    }, 120_000);
  }

  test('managed mode committed after the check before the drain is refused inside the fence, and the committed mode stays', async () => {
    const w = await open();
    const runId = '00000000-0000-4000-8000-0000000000ab';
    const real = managedRunGate(undefined, async () => true);
    // The mode is committed outside the fence transaction, after the check before the drain passed.
    const gate: ManagedRunGate = async (engine, phase) => {
      await real(engine, phase);
      if (phase === 'before_drain') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    const error = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
    expect((await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]!.enabled).toBe(true);
  }, 120_000);

  test('a brain that turns managed inside the fence transaction is refused there, and the fence and the change roll back', async () => {
    const w = await open();
    const runId = '00000000-0000-4000-8000-0000000000aa';
    const real = managedRunGate(undefined, async () => true);
    // The mode flips after the gate's check before the drain and after the triggers are in place, inside the same transaction.
    const gate: ManagedRunGate = async (engine, phase) => {
      if (phase === 'in_fence') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await real(engine, phase);
    };
    const error = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
    expect((await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]!.enabled).toBe(false);
    expect(await w.primary.putPage('notes/after-fence-refusal-example', { type: 'note', title: 'After', compiled_truth: 'Still writable.', timeline: '' })).toBeTruthy();
    // The custody row commits with the fence or not at all: the refusal leaves no run owning the primary, so a later
    // graduation under another run ID is not blocked by the abandoned one.
    expect(await readGraduationRow(w.primary)).toBeNull();
    const other = '00000000-0000-4000-8000-0000000000ac';
    expect((await fencePrimary(w.primary, other, { hostId: w.deps.hostId, config: w.deps.config })).tables).toBeGreaterThan(10);
    expect(await primaryFenced(w.primary, other)).toBe(true);
    await dropGraduationFence(w.primary);
    await w.primary.executeRaw('DELETE FROM persistence_graduation');
    // A primary that still takes writes is drained on every fence attempt: a blocker that appeared since stops it.
    await w.primary.executeRaw(`INSERT INTO config (key, value) VALUES ('persistence.writer_admin_lock', '{"locked": true, "set_at": "2026-11-29T00:00:00Z"}')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const again = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config }).then(() => null, (e: unknown) => e);
    expect(again).toBeInstanceOf(DrainBlockedError);
    expect((again as DrainBlockedError).blockers.map(b => b.kind)).toContain('writer_admin_lock');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
  }, 120_000);

  test('a persistence state that goes missing before the fence keeps its storage_error, not a fence failure', async () => {
    const w = await open();
    await w.primary.executeRaw('DELETE FROM persistence_brain');
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('storage_error');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(stopped.error!.code).toBe('storage_error');
    expect(stopped.error!.reason).toBeNull();
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
  }, 120_000);
  test('a source a writer claims while managed storage is off refuses the run before the drain, so the claim stays and classic sync still refuses the source', async () => {
    const w = await open();
    await w.primary.executeRaw(`INSERT INTO sources (id, name) VALUES ('work-example', 'work-example')`);
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('00000000-0000-4000-8000-0000000c1a11')`);
    await w.primary.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
      SELECT id, incarnation, '00000000-0000-4000-8000-0000000c1a11' FROM sources WHERE id='work-example'`);
    expect(await w.primary.isSourceClaimed('work-example')).toBe(true);
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false), w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(String((error as OperationError).why)).toContain('a writer claims source(s) work-example');
    expect(String((error as OperationError).why)).toContain('The run stopped before the write fence');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
    expect(configEngine(w)).toBe('pglite');
    expect(await w.primary.isSourceClaimed('work-example')).toBe(true);
    const sync = await resolveSyncPersistenceMode(w.primary, { sourceId: 'work-example' } as never).then(() => null, (e: unknown) => e);
    expect((sync as OperationError).code).toBe('writer_coordinator_required');
  }, 120_000);

  test('a run stopped after its fence committed but before the record said fenced is refused as fenced on resume, never as before the fence', async () => {
    let fail = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => { if (fail && to.endsWith('run.json') && readFileSync(from, 'utf8').includes('"fenced"')) { fail = false; throw new Error('killed'); } REAL_FS.rename(from, to); } };
    const w = await open({ fs, managedSwapEnv: '1' });
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect(String((first as Error).message)).toBe('killed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    await withGraduationRun(w.primary, stopped.run_id, tx => tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    stopped.managed = true;
    const error = await inHome(w, async () => runSwapStates(stopped, w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(String((error as OperationError).why)).toContain('The run stopped with the write fence up');
    expect(String((error as OperationError).why)).not.toContain('before the write fence');
    expect(((error as OperationError).fix as { requires_exclusive?: boolean }).requires_exclusive).toBe(true);
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a fenced run recorded before records said managed has a way out: --resume asks to approve the managed plan, and --resume --expect <hash> finishes it', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'fenced') { armed = false; throw new Error('killed'); } } });
    const config = { engine: 'pglite' as const, database_path: w.dbPath };
    const brainKey = shadowBrainKey(config as never)!;
    w.deps.brainKey = brainKey;
    w.deps.recordPath = await inHome(w, async () => swapRecordPath(brainKey));
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const legacy = JSON.parse(readFileSync(w.deps.recordPath, 'utf8'));
    expect(legacy.state).toBe('fenced');
    delete legacy.managed;
    writeFileSync(w.deps.recordPath, JSON.stringify(legacy));
    await withGraduationRun(w.primary, legacy.run_id, tx => tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    // The seed plan of a build whose swap copies the managed-mode tables; every later call is the real store.
    let asked = false;
    const openRust = async () => {
      const side = await w.deps.openRust();
      if (asked) return side;
      asked = true;
      return { ...side, rpc: async <T>(method: string, args?: Record<string, unknown>, ms?: number): Promise<T> =>
        method === 'seedPlan' ? ({ relations: MANAGED_MODE_RELATIONS.map(relation => ({ relation })) } as T) : side.rpc<T>(method, args, ms) };
    };
    const cli = async (extra: string[]): Promise<{ code: number; doc: Record<string, any> }> => {
      let text = '';
      const code = await withEnv({ GBRAIN_HOME: w.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => runEngineSwap(['--to', 'rust', '--resume', ...extra, '--json'], {
        openEngine: async () => Object.assign(Object.create(w.primary), { disconnect: async () => undefined }) as BrainEngine,
        readShadowStatus: async () => null, resolveBrain: () => 'host', env: { GBRAIN_SWAP_MANAGED: '1' }, home: '',
        // The store fence (run.ts `verified`) opens the run's store with the addon this file built, as openRust does;
        // the production default would look for an installed addon under the test's scratch GBRAIN_HOME.
        run: { brainInUse: () => false, addonCheck: async () => null, openRust,
          storeFence: defaultStoreFence(w.deps.rustStore, { env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }),
          prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDirFor(brainKey), 'store'), ok: true }) },
        out: t => { text += t; },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); text = r.stdout ?? ''; return r.exitCode; },
      }));
      return { code, doc: JSON.parse(text) };
    };
    const asks = await cli([]);
    expect(asks.code).toBe(3);
    expect(asks.doc.reason).toBe('managed_storage');
    expect(asks.doc.fix.requires_exclusive).toBe(true);
    const argv = asks.doc.fix.argv as string[];
    expect(argv.slice(0, 7)).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--resume', '--expect']);
    const hash = argv[7]!;
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(readSwapRecord(w.deps.recordPath)!.managed).toBeUndefined();
    const done = await cli(['--expect', hash]);
    expect(done.code).toBe(0);
    expect(done.doc.run.state).toBe('succeeded');
    expect(done.doc.run.managed).toBe(true);
    expect(configEngine(w)).toBe('rust');
  }, 180_000);
});

/** A belief_events row: a table the Rust store has no home for (a seed gap, rust/docs/store/seed.md). */
const BELIEF_ROW = `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
  VALUES ('\\x01'::bytea, 'default', gen_random_uuid(), 'notes/x', 'page', 'notes/x', 'created', 'user', 'world', gen_random_uuid(), 0, 'h', '{}'::jsonb)`;

(HAVE_ADDON ? describe : describe.skip)('the swap recounts seed gaps behind the fence (the seed count is stale)', () => {
  beforeEach(() => { world = null; });
  afterEach(async () => {
    if (world) { await world.rig.close().catch(() => undefined); await world.primary.disconnect().catch(() => undefined); }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a fresh initSchema brain with the seed fixture has no gap row: the store-free seed plan counts 0', async () => {
    const w = await open();
    const fresh = await freshGapEvidence(w.primary, () => readSeedPlanWithoutStore(w.addon));
    expect(fresh.gaps).toEqual(Object.fromEntries(Object.keys(fresh.gaps).map(k => [k, 0])));
    expect(fresh.total).toBe(0);
  }, 120_000);

  test('a gap row written after the seed (0 at seed time) refuses verification_incomplete at the fence, and authority stays', async () => {
    const w = await open();
    await w.primary.executeRaw(BELIEF_ROW);
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(error), 'verification_incomplete');
    expect((error as Error).message).toContain('belief_events 1');
    expect((error as Error).message).toContain('have no home in the Rust store');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(stopped.error).toMatchObject({ state: 'fenced', reason: 'verification_incomplete' });
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a shared-skill catalog row (still a gap) refuses the same way', async () => {
    const w = await open();
    // Fixture write with the publication triggers off (real adoption runs through the persistence coordinator); the swap only reads it.
    await w.primary.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`INSERT INTO shared_skill_heads (source_id, source_incarnation, pack_id, name, revision, metadata, policy_epoch)
        VALUES ('default', gen_random_uuid(), 'pack-a', 'skill-a', gen_random_uuid(), '{}'::jsonb, 'e1')`);
    });
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(error), 'verification_incomplete');
    expect((error as Error).message).toContain('shared_skill_heads 1');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a gap row the seed counted and that is gone by the fence does not block: the run succeeds with 0 gaps', async () => {
    const w = await open({}, async primary => { await primary.executeRaw(BELIEF_ROW); });
    await w.primary.executeRaw('DELETE FROM belief_events');
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.gaps!.total).toBe(0);
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('the store-free seed plan answers while the shadow child holds the store, opens nothing there, and equals the store\'s plan', async () => {
    const w = await open();
    await w.primary.executeRaw(BELIEF_ROW);
    const store = join(w.deps.shadowDir, 'store');
    const listing = () => readdirSync(store, { recursive: true }).map(String).sort().map(f => `${f}:${statSync(join(store, f)).mtimeMs}`);
    const before = listing();
    const fresh = await freshGapEvidence(w.primary, () => readSeedPlanWithoutStore(w.addon));
    expect(fresh.total).toBe(1);
    expect(fresh.gaps.belief_events).toBe(1);
    expect(listing()).toEqual(before);
    // The store's own plan (the authority behind the fence) is the same plan.
    expect(seedPlanDigest(await w.rig.rpc<SeedPlan>('seedPlan'))).toBe(fresh.plan_digest);
  }, 120_000);

  test('a run whose plan counted with another seed plan refuses at the fence; the matching digest runs', async () => {
    const w = await open();
    const other = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false, 'not-this-plan'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(other), 'verification_incomplete');
    expect((other as Error).message).toContain('differs from the one the plan counted gaps with (not-this-plan)');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('the matching seed plan digest is recorded and the run succeeds', async () => {
    const w = await open();
    const digest = seedPlanDigest(await readSeedPlanWithoutStore(w.addon));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false, digest), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.seed_plan_digest).toBe(digest);
  }, 120_000);
});
