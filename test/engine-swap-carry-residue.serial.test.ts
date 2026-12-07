/**
 * A brain that is not managed never carries managed mode: an engine swap of an unmanaged PGLite brain, and a fresh
 * `gbrain init --rust` brain, end with no change tracking on the SQL side and no carried managed records in the Rust
 * store, after the swap and after writes on both sides.
 *
 * The unmanaged swap: the primary has no tracking schema, function, trigger or evidence row (carryTrackingResidue)
 * before the swap, after it, and after writes; the store reports no carried entry for any relation of its managed
 * carry plan; the record names no managed carry. The fresh Rust brain: it has no SQL database at all, and its store
 * stays at the fresh format number after writes, which the first carry write would move to the seeded number.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { readSwapRecord, swapRecordPath } from '../src/core/engine-swap/record.ts';
import type { ManagedCarryPlan } from '../src/core/engine-swap/managed-carry.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { assertNoCarryTracking } from './helpers/carry-tracking.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const BUILT = join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
/** The format number of a fresh store, and of a seeded or carried one (rust/crates/gbrain-store/src/format.rs). */
const FRESH_FORMAT = 25;

const dirs: string[] = [];
let rig: FollowRig | null = null;
let primary: PGLiteEngine | null = null;

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-carry-residue-'));
  dirs.push(dir);
  return dir;
}

const formatVersion = (store: string): number => (JSON.parse(readFileSync(join(store, 'FORMAT'), 'utf8')) as { format_version: number }).format_version;

(HAVE_ADDON ? describe : describe.skip)('a brain that is not managed carries no managed mode', () => {
  afterEach(async () => {
    if (rig) await rig.close().catch(() => undefined);
    if (primary) await primary.disconnect().catch(() => undefined);
    rig = null;
    primary = null;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('an unmanaged PGLite brain swapped to Rust has no change tracking and no carried records, after the swap and after writes', async () => {
    const home = scratch();
    const dbPath = join(home, '.gbrain', 'brain.pglite');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
    primary = new PGLiteEngine();
    await primary.connect({ engine: 'pglite', database_path: dbPath });
    await primary.initSchema();
    await fillSeedFixture(primary);
    await primary.putPage('notes/before-swap-example', { type: 'note', title: 'Before', compiled_truth: 'Written before the swap.', timeline: '' });
    await assertNoCarryTracking(primary);
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const config = { engine: 'pglite' as const, database_path: dbPath };
    const brainKey = shadowBrainKey(config as never)!;
    const shadowDir = await withEnv({ GBRAIN_HOME: home }, async () => shadowDirFor(brainKey));
    rig = await openFollowRig(primary, addon, shadowDir, 'pglite');
    const reads = openReadSource(primary, { pauseMs: 0 });
    const r = rig;
    const deps: SwapRunDeps = {
      primary, config: config as never, brainKey, shadowDir,
      rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000003',
      openRust: async () => ({ rpc: r.rpc, reads, close: async () => undefined }),
      prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
      routeCheck: () => null,
      recordPath: await withEnv({ GBRAIN_HOME: home }, async () => swapRecordPath(brainKey)),
      intervalRows: 2,
    };
    try {
      const done = await withEnv({ GBRAIN_HOME: home }, async () => runSwapStates(startRecord(deps, 'planhash', 'policyhash'), deps));
      expect(done.state).toBe('succeeded');
      expect(readSwapRecord(deps.recordPath)!.managed_carry).toBeUndefined();
      await assertNoCarryTracking(primary);
      // Writes on the Rust side after the cutover (the primary's fence refuses ordinary writers).
      await r.rust.putPage('notes/after-swap-example', { type: 'note', title: 'After', compiled_truth: 'Written on Rust.', timeline: '' });
      await r.rust.setConfig('example.after-swap', 'rust');
      await assertNoCarryTracking(primary);
      const plan = await r.rpc<ManagedCarryPlan>('managedCarryPlan', {});
      expect(plan.relations.length).toBeGreaterThan(0);
      for (const rel of plan.relations) {
        expect({ relation: rel.relation, rows: (await r.rpc<{ rows: number }>('carryManagedDigest', { relation: rel.relation })).rows })
          .toEqual({ relation: rel.relation, rows: 0 });
      }
    } finally {
      await reads.close().catch(() => undefined);
    }
  }, 240_000);

  test('a fresh gbrain init --rust brain has no SQL database and its store stays at the fresh format after writes', async () => {
    const home = scratch();
    mkdirSync(join(home, 'tmp'));
    const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_RUST_ENGINE_ADDON: BUILT };
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ']) if (process.env[key] !== undefined) env[key] = process.env[key]!;
    const run = async (args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> => {
      const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe', timeout: 120_000, killSignal: 'SIGKILL' });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    };
    const init = await run(['init', '--rust', '--no-embedding', '--json']);
    expect({ code: init.code, stderr: init.code === 0 ? '' : init.stderr.slice(-800) }).toEqual({ code: 0, stderr: '' });
    const cfg = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { engine: string; database_path: string; database_url?: string };
    expect(cfg.engine).toBe('rust');
    expect(cfg.database_url).toBeUndefined();
    expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(false);
    expect(formatVersion(cfg.database_path)).toBe(FRESH_FORMAT);
    for (let i = 0; i < 3; i++) {
      const put = await run(['put', `notes/fresh-example-${i}`], `---\ntype: note\ntitle: Fresh ${i}\n---\n\nWritten on a fresh Rust brain.\n`);
      expect({ code: put.code, stderr: put.code === 0 ? '' : put.stderr.slice(-800) }).toEqual({ code: 0, stderr: '' });
    }
    const stats = await run(['stats', '--json']);
    expect((JSON.parse(stats.stdout) as { page_count: number }).page_count).toBe(3);
    expect(formatVersion(cfg.database_path)).toBe(FRESH_FORMAT);
  }, 240_000);
});
