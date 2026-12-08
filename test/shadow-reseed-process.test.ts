/**
 * `gbrain engine shadow reseed` as real processes (src/commands/engine-shadow-reseed.ts) on a PGLite brain with the real addon.
 *
 * Protects: one reseed at a time per brain, across processes. A process that holds the shadow directory's lock (the drill
 * lock `stop --delete`, the drill and every `seed` take) makes `reseed --yes --expect <hash>` refuse with exit 1 and move
 * nothing; once the lock is let go the same command finishes. Two reseeds started together on one confirmed hash: exactly
 * one finishes, the other is refused (exit 1 for a lock or a busy brain, exit 3 once the plan changed), the old store is
 * retired once, and the progress file is finalized into the retirement directory.
 * Regression it catches: a reseed that releases the store before it moves it, so a second reseed or a seed runs inside the
 * window, two reseeds overwriting one journal, and a reseed that moves a store it could not open (and so could not lock).
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error; the Rust engine workflow's shadow-follow job runs it so).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constructEngine } from '../src/core/engine-construct.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { takeDrillLockForDelete } from '../src/shadow/drill.ts';
import { readSeedRecord } from '../src/shadow/seed.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const d = HAVE_ADDON ? describe : describe.skip;

interface Run { code: number; out: string; err: string }

d('gbrain engine shadow reseed across processes', () => {
  let home = '';
  let dir = '';
  let env: Record<string, string> = {};

  const gbrain = async (args: string[]): Promise<Run> => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  };
  const planHash = async (): Promise<string> => {
    const plan = await gbrain(['engine', 'shadow', 'reseed', '--plan']);
    expect(plan.code, plan.err).toBe(0);
    return /plan_hash: ([0-9a-f]{16})/.exec(plan.out)![1]!;
  };
  const retired = (): string[] => (existsSync(join(dir, 'retired')) ? readdirSync(join(dir, 'retired')) : []);

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-process-'));
    const databasePath = join(home, 'brain.pglite');
    const brain = await constructEngine({ engine: 'pglite', database_path: databasePath });
    await brain.connect({ engine: 'pglite', database_path: databasePath });
    try { await brain.initSchema(); await fillSeedFixture(brain); } finally { await brain.disconnect(); }
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: databasePath }));
    env = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== 'DATABASE_URL' && key !== 'GBRAIN_DATABASE_URL') env[key] = value;
    Object.assign(env, { GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT });
    dir = await withEnv({ GBRAIN_HOME: home }, async () => shadowDirFor(shadowBrainKey({ engine: 'pglite', database_path: databasePath })!));
    const seeded = await gbrain(['engine', 'shadow', 'seed']);
    expect(seeded.code, seeded.err).toBe(0);
  }, 180_000);
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  test('a process holding the shadow directory lock makes the reseed refuse and move nothing; after the release the same command finishes', async () => {
    const hash = await planHash();
    const oldSeed = readSeedRecord(dir)!.seed_id;
    const done = takeDrillLockForDelete(dir)!;
    expect(done).not.toBeNull();
    let refused: Run;
    try { refused = await gbrain(['engine', 'shadow', 'reseed', '--yes', '--expect', hash]); } finally { done(false); }
    expect(refused.code, refused.out).toBe(1);
    expect(refused.err).toContain('store_held');
    expect(refused.err).toContain('drills/drill.lock');
    expect(retired()).toEqual([]);
    expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
    expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
    // A plain seed is refused by the same lock too.
    const held = takeDrillLockForDelete(dir)!;
    let seedRefused: Run;
    try { seedRefused = await gbrain(['engine', 'shadow', 'seed']); } finally { held(false); }
    expect(seedRefused.code).toBe(1);
    expect(seedRefused.err).toContain('drills/drill.lock');
    const ok = await gbrain(['engine', 'shadow', 'reseed', '--yes', '--expect', hash]);
    expect(ok.code, ok.err).toBe(0);
    expect(retired()).toHaveLength(1);
    expect(readSeedRecord(dir)?.seed_id).not.toBe(oldSeed);
  }, 240_000);

  test('two reseeds started together on one hash: exactly one finishes, one entry is retired, the progress file is finalized', async () => {
    const hash = await planHash();
    const before = retired().length;
    const runs = await Promise.all([0, 1].map(() => gbrain(['engine', 'shadow', 'reseed', '--yes', '--expect', hash])));
    const codes = runs.map(r => r.code).sort();
    expect(codes[0], runs.map(r => r.err).join('\n')).toBe(0);
    expect([1, 3]).toContain(codes[1]!);
    expect(retired()).toHaveLength(before + 1);
    expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
    expect(existsSync(join(dir, 'retired', retired().at(-1)!, 'reseed.json'))).toBe(true);
    expect(readSeedRecord(dir)).not.toBeNull();
  }, 240_000);

  test('a store in a format this build does not read (a newer gbrain may hold it) is refused with store_unreadable and never moved', async () => {
    const format = join(dir, 'store', 'FORMAT');
    const original = readFileSync(format, 'utf8');
    const hash = await planHash();
    const oldSeed = readSeedRecord(dir)!.seed_id;
    const before = retired();
    writeFileSync(format, JSON.stringify({ ...JSON.parse(original), format_version: 999_999 }));
    let refused: Run;
    try { refused = await gbrain(['engine', 'shadow', 'reseed', '--yes', '--expect', hash]); } finally { writeFileSync(format, original); }
    expect(refused.code, refused.out).toBe(1);
    expect(refused.err).toContain('store_unreadable');
    expect(retired()).toEqual(before);
    expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
    expect(existsSync(join(dir, 'store', 'FORMAT'))).toBe(true);
    expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
  }, 240_000);
});
