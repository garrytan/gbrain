// Red test: rollback after new writes. A brain moves from PGLite to the Rust engine, the user writes on Rust, and then
// goes back to PGLite. This file shows what is kept and what is lost at master. See recovery-drills/rollback-after-writes.md.
//
// Run: bun run rust:build && bun test recovery-drills/rollback-after-writes.test.ts
// The "kept" and "routes" tests pass at master 5a8279cca5. The "RED" test fails: the writes made on Rust do not reach
// the PGLite brain, and no command refuses the rollback first.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';

// The test preload scrubs GBRAIN_* from the environment, so the addon comes from the build output.
const ADDON = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${detectAddonTarget() ?? 'unsupported'}.node`);
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const SRC = { sourceId: 'default' };

let dir = '';
let home = '';
let addon: RustAddon;
const pglitePath = () => join(home, '.gbrain', 'brain.pglite');
const rustPath = () => join(home, '.gbrain', 'brain.rust');

function writeConfig(engine: 'pglite' | 'rust'): void {
  const database_path = engine === 'rust' ? rustPath() : pglitePath();
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine, database_path, embedding_disabled: true }));
  chmodSync(join(home, '.gbrain', 'config.json'), 0o600);
}

function cli(args: string[]): { code: number; out: string; json: Record<string, unknown> | null } {
  const env = { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: ADDON, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', NO_COLOR: '1' };
  const r = Bun.spawnSync(['bun', CLI, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  const out = r.stdout.toString();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(out); } catch { json = null; }
  return { code: r.exitCode ?? -1, out: out + r.stderr.toString(), json };
}

async function withPglite<T>(fn: (e: BrainEngine) => Promise<T>): Promise<T> {
  const e = new PGLiteEngine();
  await e.connect({ engine: 'pglite', database_path: pglitePath() } as never);
  try { return await fn(e); } finally { await e.disconnect(); }
}

async function withRust<T>(fn: (e: BrainEngine) => Promise<T>): Promise<T> {
  const e = openRustEngine({ addon, databasePath: rustPath() });
  await e.connect({ engine: 'rust', database_path: rustPath() } as never);
  try { return await fn(e as unknown as BrainEngine); } finally { await e.disconnect(); }
}

/** The brain both engines hold at swap time. */
async function writeSwapTimeBrain(e: BrainEngine): Promise<void> {
  await e.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'Alpha before the swap.' }, SRC);
  await e.putPage('notes/beta', { type: 'note', title: 'Beta', compiled_truth: 'Beta before the swap.' }, SRC);
  await e.addTag('notes/beta', 'kept', SRC);
}

/** What the plan's snapshot of the brain says, read the same way on both engines. */
async function snapshot(e: BrainEngine) {
  const body = async (slug: string) => (await e.getPage(slug, SRC))?.compiled_truth ?? null;
  return { alpha: await body('notes/alpha'), beta: await body('notes/beta'), gamma: await body('notes/gamma'), betaTags: (await e.getTags('notes/beta', SRC)).sort() };
}

const AT_SWAP = { alpha: 'Alpha before the swap.', beta: 'Beta before the swap.', gamma: null, betaTags: ['kept'] };
const AFTER_RUST_WRITES = { alpha: 'Alpha edited on Rust.', beta: 'Beta before the swap.', gamma: 'Gamma written on Rust.', betaTags: ['kept', 'rust-tag'] };

beforeAll(async () => {
  if (!existsSync(ADDON)) throw new Error(`${ADDON} does not exist; run bun run rust:build`);
  dir = mkdtempSync('/var/tmp/gbrain-rollback-');
  home = join(dir, 'home');
  mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
  addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
  // 1. The PGLite brain before the swap.
  await withPglite(async e => { await e.initSchema(); await writeSwapTimeBrain(e); });
  // 2. The swap: the Rust brain holds the same pages (master has no swap run, so the copy is written directly).
  await withRust(writeSwapTimeBrain);
  writeConfig('rust');
  // 3. New writes after the swap, through members the Rust engine serves.
  await withRust(async e => {
    await e.putPage('notes/gamma', { type: 'note', title: 'Gamma', compiled_truth: 'Gamma written on Rust.' }, SRC);
    await e.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'Alpha edited on Rust.' }, SRC);
    await e.addTag('notes/beta', 'rust-tag', SRC);
  });
}, 180_000);

afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('rollback to PGLite after new writes on Rust', () => {
  test('both brains hold what they should before the rollback', async () => {
    expect(await withPglite(snapshot)).toEqual(AT_SWAP);
    expect(await withRust(snapshot)).toEqual(AFTER_RUST_WRITES);
  });

  test('routes: every command that could copy the writes back refuses at master', () => {
    const swapBack = cli(['engine', 'swap', '--to', 'pglite', '--json']);
    expect(swapBack.code).not.toBe(0);
    expect(swapBack.json?.code).toBe('invalid_params');
    const migrateBack = cli(['migrate', '--to', 'pglite', '--path', join(dir, 'copy.pglite'), '--json']);
    expect(migrateBack.code).not.toBe(0);
    expect(migrateBack.json?.code).toBe('engine_capability_missing');
    expect(existsSync(join(dir, 'copy.pglite'))).toBe(false);
  }, 120_000);

  test('kept: going back to PGLite (the config edit) keeps the swap-time brain and leaves the Rust store as it was', async () => {
    writeConfig('pglite');
    try {
      expect(await withPglite(snapshot)).toEqual(AT_SWAP);
      expect(await withRust(snapshot)).toEqual(AFTER_RUST_WRITES);
    } finally { writeConfig('rust'); }
  });

  test('RED: after the rollback the PGLite brain holds the writes made on Rust', async () => {
    // The rollback a user can do at master: the swap back refuses, so they point the config at the old brain again.
    // Nothing refuses this step and nothing copies the Rust writes, so the PGLite brain answers with swap-time data.
    writeConfig('pglite');
    try {
      const status = cli(['engine', 'status', '--json']);
      expect(status.out).toContain('pglite');
      expect(await withPglite(snapshot)).toEqual(AFTER_RUST_WRITES);
    } finally { writeConfig('rust'); }
  }, 120_000);
});
