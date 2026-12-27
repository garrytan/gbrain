/**
 * The first Rust engine is retired: `gbrain engine install rust` refuses, an upgrade says so to a brain that uses Rust,
 * and an addon an earlier release installed is still reported but never opened. The installer itself, src/core/rust-engine/addon-install.ts,
 * is gone.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: the install command and the post-upgrade step answer `rust_engine_retired`, name the last release that
 *    can open a Rust brain and the way back to PGLite or Postgres, and touch neither the network nor the gbrain home;
 *    a PGLite or Postgres brain hears nothing. No addon a release left behind is opened, in either place the loader knows.
 * 2. Credible regressions: the refusal losing the release or the way out; an upgrade failing over a Rust brain or
 *    warning a PGLite one; old native code running against a brain because a version happens to match; the loader sending a user to an install that can only refuse.
 * 3. Why not already covered: rust-engine-addon-loader.test.ts covers the loader's order and checks, not what a user of
 *    the retired engine is told.
 * 4. Production seam: `RustAddonStatusDeps`, `RustAddonLoaderDeps`, and the injected `usesRust` and `log`. The
 *    real-addon case loads the addon `bun run rust:build` made from a cached release layout; without that build it skips
 *    (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 fails instead).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { rustAddonStatus } from '../src/core/rust-engine/addon-status.ts';
import { addonPath, cachedManifestPath, loadRustEngineAddon } from '../src/core/rust-engine/addon-loader.ts';
import { RUST_ENGINE_ABI, rustAddonAssetName } from '../src/core/rust-engine/addon-manifest.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { LAST_RUST_ENGINE_RELEASE } from '../src/core/retired-rust-engine.ts';
import { runEngineInstall } from '../src/commands/engine-install.ts';
import { configuredBrainUsesRust, warnRustEngineRetiredAfterUpgrade } from '../src/commands/rust-addon-upgrade.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { VERSION as GBRAIN_VERSION } from '../src/version.ts';
import { withEnv } from './helpers/with-env.ts';

const VERSION = '9.9.9.9';
const TARGET = 'linux-x64-glibc';
const BUILD = 'b'.repeat(64);
const RELEASE = `v${LAST_RUST_ENGINE_RELEASE}`;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-addon-install-'));
  dirs.push(d);
  return d;
}

/** Lays out an installed addon the way the last Rust engine release left it. */
function installed(addon: Uint8Array, target = TARGET, engineBuild = BUILD): string {
  const rustDir = join(tmp(), 'engines', 'rust');
  const path = addonPath(rustDir, engineBuild, target, sha256(addon));
  mkdirSync(join(rustDir, engineBuild), { recursive: true });
  writeFileSync(path, addon);
  writeFileSync(cachedManifestPath(rustDir, VERSION), JSON.stringify({
    gbrain_version: VERSION, engine_abi: RUST_ENGINE_ABI, engine_build: engineBuild,
    targets: { [target]: { asset: rustAddonAssetName(target), sha256: sha256(addon), bytes: addon.byteLength } },
  }));
  return rustDir;
}

async function install(args: string[]): Promise<{ exit: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const exit = await runEngineInstall(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { exit, out: out.join('\n'), err: err.join('\n') };
}

const versionParts = (v: string) => v.split('.').map(Number);

describe('gbrain engine install rust', () => {
  test('refuses, names the last release and the way back, and changes nothing', async () => {
    const home = tmp();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const plain = await install(['rust']);
      expect(plain).toMatchObject({ exit: 1, out: '' });
      for (const said of ['rust_engine_retired', RELEASE, 'Nothing was opened, downloaded or changed', 'gbrain init --pglite', 'gbrain import', 'archive/legacy-rust-engine', 'scripts/recover-rust-brain.ts']) expect(plain.err).toContain(said);
      const json = await install(['rust', '--json']);
      expect({ exit: json.exit, err: json.err }).toEqual({ exit: 1, err: '' });
      const doc = JSON.parse(json.out);
      expect(doc).toMatchObject({ schema_version: 1, status: 'refused', code: 'rust_engine_retired' });
      expect(doc.message).toContain(RELEASE);
      expect(doc.suggestion).toContain('gbrain init --pglite');
      expect(existsSync(join(home, '.gbrain'))).toBe(false);
    });
  });

  test('--from is refused the same way; another engine is a usage error; --help explains', async () => {
    expect((await install(['rust', '--from', '/tmp/addon.node'])).err).toContain('rust_engine_retired');
    expect((await install([])).exit).toBe(2);
    expect((await install(['sqlite'])).exit).toBe(2);
    const help = await install(['--help']);
    expect(help.exit).toBe(0);
    expect(help.out).toContain(RELEASE);
  });

  test('the release it names is not newer than this gbrain', () => {
    const last = versionParts(LAST_RUST_ENGINE_RELEASE);
    const mine = versionParts(GBRAIN_VERSION);
    expect(last).toHaveLength(4);
    const newer = last.map((n, i) => n - mine[i]!).find((d) => d !== 0) ?? 0;
    expect(newer).toBeLessThanOrEqual(0);
  });
});

describe('after an upgrade', () => {
  test('a brain that uses Rust is warned once, with the release and the way back', () => {
    const lines: string[] = [];
    const warning = warnRustEngineRetiredAfterUpgrade(() => true, (l) => lines.push(l));
    expect(lines).toEqual([warning!]);
    expect(warning).toContain(RELEASE);
    expect(warning).toContain('gbrain init --pglite');
  });

  test('any other brain, or an unreadable config, hears nothing', () => {
    const lines: string[] = [];
    expect(warnRustEngineRetiredAfterUpgrade(() => false, (l) => lines.push(l))).toBeNull();
    expect(warnRustEngineRetiredAfterUpgrade(() => { throw new Error('bad config'); }, (l) => lines.push(l))).toBeNull();
    expect(lines).toEqual([]);
  });

  test('only a Rust brain counts as using Rust', () => {
    expect(configuredBrainUsesRust(null)).toBe(false);
    expect(configuredBrainUsesRust({ engine: 'pglite', database_path: join(tmp(), 'brain.pglite') } as EngineConfig)).toBe(false);
    expect(configuredBrainUsesRust({ engine: 'rust', database_path: join(tmp(), 'brain.rust') } as EngineConfig)).toBe(true);
  });
});

test('the installer is gone, and nothing that reads an addon can download one', () => {
  const folder = join(import.meta.dir, '..', 'src/core/rust-engine');
  expect(existsSync(join(import.meta.dir, '..', 'src/core/rust-engine/addon-install.ts'))).toBe(false);
  // test-reads-source-ok[structural]: proving that no addon module can download needs their text; no call shows an absent network path
  const readers = readdirSync(folder).filter((name) => name.startsWith('addon-')).map((name) => readFileSync(join(folder, name), 'utf8'));
  expect(readers.length).toBeGreaterThan(0);
  // test-reads-source-ok[structural]: proving that no addon module can download needs their text; no call shows an absent network path
  for (const text of [...readers, readFileSync(join(import.meta.dir, '..', 'src/commands/engine-install.ts'), 'utf8')]) expect(text).not.toMatch(/\bfetch\(|node:https?|https?:\/\//);
});

test('the loader names the last release instead of an install that can only refuse', async () => {
  const load = await loadRustEngineAddon({ env: {}, rustDir: join(tmp(), 'engines', 'rust'), version: VERSION, target: TARGET });
  expect(load).toMatchObject({ ok: false, code: 'rust_engine_addon_missing', reason: 'not_installed' });
  if (!load.ok) {
    expect(load.message).toContain(RELEASE);
    expect(load.message).not.toContain('gbrain engine install rust');
  }
});

describe('rustAddonStatus', () => {
  test('reports the pinned and installed SHA-256 from disk', () => {
    const none = { rustDir: join(tmp(), 'engines', 'rust'), version: VERSION, target: TARGET };
    expect(rustAddonStatus({}, none)).toEqual({ target: TARGET, preview_target: true, override: false, installed: false, path: null, sha256: null, pinned_sha256: null, engine_build: null });
    const addon = new TextEncoder().encode('a release addon');
    const rustDir = installed(addon);
    const deps = { rustDir, version: VERSION, target: TARGET };
    expect(rustAddonStatus({ GBRAIN_RUST_ENGINE_ADDON: '/x/y.node' }, deps)).toMatchObject({ override: true, installed: true, sha256: sha256(addon), pinned_sha256: sha256(addon), engine_build: BUILD });
    writeFileSync(addonPath(rustDir, BUILD, TARGET, sha256(addon)), 'other bytes');
    expect(rustAddonStatus({}, deps)).toMatchObject({ override: false, installed: false, pinned_sha256: sha256(addon) });
  });
});

const BUILT_TARGET = detectAddonTarget();
const BUILT = BUILT_TARGET ? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${BUILT_TARGET}.node`) : '';
const HAVE_ADDON = !!BUILT_TARGET && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT || 'no addon target'} does not exist; run bun run rust:build`);
}

test.skipIf(!HAVE_ADDON)('the real addon in an installed release layout loads with no GBRAIN_RUST_ENGINE_ADDON', async () => {
  const bytes = new Uint8Array(readFileSync(BUILT));
  const module = { exports: {} as Record<string, unknown> };
  process.dlopen(module as unknown as NodeJS.Module, BUILT);
  const engineBuild = String(module.exports.engineBuild);
  const load = await loadRustEngineAddon({ env: {}, rustDir: installed(bytes, BUILT_TARGET!, engineBuild), version: VERSION, target: BUILT_TARGET });
  expect(load.ok).toBe(true);
  if (load.ok) expect(load.addon.engineBuild).toBe(engineBuild);
});

test('an addon a release left behind is not opened, not even by a matching version or a path in the environment', async () => {
  const opened: string[] = [], open = (path: string): never => { opened.push(path); throw new Error('opened'); };
  const home = tmp(), rustDir = join(home, '.gbrain', 'engines', 'rust'), bytes = new Uint8Array([1, 2, 3]), left = addonPath(rustDir, BUILD, TARGET, sha256(bytes));
  mkdirSync(join(rustDir, BUILD), { recursive: true });
  writeFileSync(left, bytes);
  for (const version of ['0.60.784.0', LAST_RUST_ENGINE_RELEASE, GBRAIN_VERSION]) writeFileSync(cachedManifestPath(rustDir, version), JSON.stringify({
    gbrain_version: version, engine_abi: RUST_ENGINE_ABI, engine_build: BUILD, targets: { [TARGET]: { asset: rustAddonAssetName(TARGET), sha256: sha256(bytes), bytes: bytes.byteLength } },
  }));
  for (const GBRAIN_RUST_ENGINE_ADDON of [undefined, left]) await withEnv({ GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON }, async () => {
    for (const where of [{}, { rustDir }]) expect(await loadRustEngineAddon({ ...where, target: TARGET, computeDigest: open, dlopen: open })).toMatchObject({ ok: false, code: 'rust_engine_addon_missing', reason: 'not_installed', message: expect.stringContaining('retired') });
  });
  expect(opened).toEqual([]);
  expect(readFileSync(left)).toEqual(Buffer.from(bytes));
});
