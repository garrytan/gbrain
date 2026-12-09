/**
 * The addon digest an evidence epoch records is the digest of the code the process loaded (outside-voice p18 findings 4 and 6).
 *
 * The loader opens the addon file once; the digest is read from disk later. A file replaced or removed in between is not the code the
 * process runs, so the digest must be null (the epoch records `unreadable`, and a reader counts no evidence), never the new file's digest
 * (finding 4) and never a digest a process kept after the file changed (finding 6).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addonPath, cachedManifestPath, loadRustEngineAddonSync, type RustAddonLoaderDeps } from '../src/core/rust-engine/addon-loader.ts';
import { RUST_ABORTED_TRANSACTION_REVISION, RUST_ENGINE_ABI } from '../src/core/rust-engine/addon-manifest.ts';
import { addonFileSha256, buildEpochInputs, computeRunningInputs, resetRunningInputsCache } from '../src/shadow/epoch-inputs.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterEach(() => {
  resetRunningInputsCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
/** Runs `fn` with the process override naming `file` too: the cache key reads it, and so did the digest reader before it took the loaded file. */
const inEnv = (file: string, fn: () => void): Promise<void> => withEnv({ GBRAIN_RUST_ENGINE_ADDON: file }, async () => fn());

/** The loader refuses an addon whose Brain lacks checkTransaction or that reports an older aborted-transaction revision; the fakes are current. */
class CurrentBrain { checkTransaction(): Promise<void> { return Promise.resolve(); } }

/** A scratch addon file and loader deps that "load" it without native code: the loader's own env names the file, and dlopen returns a fake addon. */
function scratchAddon(onDlopen: (path: string) => void = () => {}): { dir: string; file: string; deps: Partial<RustAddonLoaderDeps> } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-addon-identity-'));
  dirs.push(dir);
  const file = join(dir, 'addon.node');
  writeFileSync(file, 'addon bytes A');
  const deps: Partial<RustAddonLoaderDeps> = {
    env: { GBRAIN_RUST_ENGINE_ADDON: file }, target: 't',
    dlopen: (path) => { onDlopen(path); return { engineAbi: RUST_ENGINE_ABI, abortedTransactionRevision: RUST_ABORTED_TRANSACTION_REVISION, target: 't', engineBuild: 'b', catalogVersion: 3, formatVersions: [], Brain: CurrentBrain }; },
  };
  return { dir, file, deps };
}

/** Puts other bytes at `file` by an atomic rename, as an install or a rebuild does. */
function replace(dir: string, file: string, bytes: string): void {
  const next = join(dir, 'addon-next.node');
  writeFileSync(next, bytes);
  renameSync(next, file);
}

describe('the epoch records the digest of the addon the process loaded (finding 4)', () => {
  test('control: an addon file that did not change gives its own digest', async () => {
    const { file, deps } = scratchAddon();
    await inEnv(file, () => {
      const load = loadRustEngineAddonSync(deps);
      expect(load.ok).toBe(true);
      expect(buildEpochInputs('seed-1', load).rust_addon_sha256).toBe(sha(file));
    });
  });

  test('a file replaced after the load is unreadable, not the replacement\'s digest', async () => {
    const { dir, file, deps } = scratchAddon();
    await inEnv(file, () => {
      const load = loadRustEngineAddonSync(deps);
      replace(dir, file, 'addon bytes B, another build');
      const recorded = buildEpochInputs('seed-1', load).rust_addon_sha256;
      expect(recorded).not.toBe(sha(file));
      expect(recorded).toBe('unreadable');
    });
  });

  test('a file removed after the load is unreadable', async () => {
    const { file, deps } = scratchAddon();
    await inEnv(file, () => {
      const load = loadRustEngineAddonSync(deps);
      rmSync(file);
      expect(buildEpochInputs('seed-1', load).rust_addon_sha256).toBe('unreadable');
    });
  });

  test('a file replaced while it was being loaded is unreadable, even if it is not replaced again', async () => {
    let dir = '';
    const s = scratchAddon((path) => replace(dir, path, 'addon bytes B, replaced during dlopen'));
    dir = s.dir;
    await inEnv(s.file, () => {
      const load = loadRustEngineAddonSync(s.deps);
      expect(load.ok).toBe(true);
      expect(buildEpochInputs('seed-1', load).rust_addon_sha256).toBe('unreadable');
    });
  });

  test('a load the loader did not make names no file, so it has no digest', async () => {
    const { file } = scratchAddon();
    await inEnv(file, () => {
      const built = { ok: true as const, addon: { engineAbi: RUST_ENGINE_ABI, abortedTransactionRevision: RUST_ABORTED_TRANSACTION_REVISION, target: 't', engineBuild: 'b', catalogVersion: 3, formatVersions: [], Brain: CurrentBrain } };
      expect(buildEpochInputs('seed-1', built).rust_addon_sha256).toBe('unreadable');
      expect(addonFileSha256(undefined)).toBeNull();
      expect(sha(file)).toHaveLength(64); // the file itself is readable: only its link to a load is missing
    });
  });
});

describe('a process that keeps its load does not keep a digest the file no longer has (finding 6)', () => {
  function seeded(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-addon-identity-shadow-'));
    dirs.push(dir);
    writeSeedRecord(dir, { version: 1, seed_id: 'seed-1', started_at: '2026-10-31T00:00:00.000Z', finished_at: '2026-10-31T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as never);
    return dir;
  }

  test('control: the same file read twice gives the same current inputs', async () => {
    const { file, deps } = scratchAddon();
    await inEnv(file, () => {
      const shadow = seeded();
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(sha(file));
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(sha(file));
    });
  });

  test('after the file is removed the running inputs are null', async () => {
    const { file, deps } = scratchAddon();
    await inEnv(file, () => {
      const shadow = seeded();
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(sha(file));
      rmSync(file);
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })).toBeNull();
    });
  });

  test('after the file is replaced the running inputs are null, never the old digest, and stay null if the old bytes come back', async () => {
    const { dir, file, deps } = scratchAddon();
    await inEnv(file, () => {
      const shadow = seeded();
      const first = sha(file);
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(first);
      replace(dir, file, 'addon bytes B, another build');
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })).toBeNull();
      replace(dir, file, 'addon bytes A'); // same bytes, another file: this process still runs the code it loaded, which no file now names
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })).toBeNull();
    });
  });
});

describe('the loaded file is the file that was checked and the code that runs (p19 review, outside-voice findings 3, 4 and 5)', () => {
  const RELEASE_T = 'linux-x64-glibc'; // a published target: the cached path refuses any other
  /** An installed release addon: the cached manifest names `bytes` for a published target, and the loader's dlopen is a fake that runs no native code. */
  function installed(bytes = 'release addon bytes A', build = 'b'.repeat(64)): { rustDir: string; file: string; deps: Partial<RustAddonLoaderDeps>; install: (bytes: string, build: string) => string } {
    const rustDir = mkdtempSync(join(tmpdir(), 'gbrain-addon-identity-cache-'));
    dirs.push(rustDir);
    const install = (b: string, eb: string): string => {
      const digest = createHash('sha256').update(b).digest('hex');
      const file = addonPath(rustDir, eb, RELEASE_T, digest);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, b);
      const manifestPath = cachedManifestPath(rustDir, '9.9.9.9');
      const stagedManifest = `${manifestPath}.tmp`;
      writeFileSync(stagedManifest, JSON.stringify({ gbrain_version: '9.9.9.9', engine_abi: RUST_ENGINE_ABI, engine_build: eb, targets: { [RELEASE_T]: { asset: `gbrain-engine-rust-${RELEASE_T}.node`, sha256: digest, bytes: b.length } } }));
      renameSync(stagedManifest, manifestPath);
      return file;
    };
    const file = install(bytes, build);
    const deps: Partial<RustAddonLoaderDeps> = {
      env: {}, rustDir, version: '9.9.9.9', target: RELEASE_T, computeDigest: (path) => sha(path),
      dlopen: () => ({ engineAbi: RUST_ENGINE_ABI, abortedTransactionRevision: RUST_ABORTED_TRANSACTION_REVISION, target: RELEASE_T, engineBuild: JSON.parse(readFileSync(cachedManifestPath(rustDir, '9.9.9.9'), 'utf8')).engine_build, catalogVersion: 3, formatVersions: [], Brain: CurrentBrain }),
    };
    return { rustDir, file, deps, install };
  }
  const noOverride = (fn: () => void): Promise<void> => withEnv({ GBRAIN_RUST_ENGINE_ADDON: undefined }, async () => fn());

  test('control: an installed release addon that did not change gives its own digest', async () => {
    const { file, deps } = installed();
    await noOverride(() => {
      const load = loadRustEngineAddonSync(deps);
      expect(load.ok).toBe(true);
      expect(buildEpochInputs('seed-1', load).rust_addon_sha256).toBe(sha(file));
    });
  });

  test('a cached file replaced after its SHA-256 was checked and before it was loaded is unreadable (finding 3)', async () => {
    const { file, deps } = installed();
    await noOverride(() => {
      const checked = deps.computeDigest!;
      const load = loadRustEngineAddonSync({ ...deps, computeDigest: (path) => { const d = checked(path); replace(dirname(path), path, 'bytes the manifest never named'); return d; } });
      expect(load.ok).toBe(true);
      expect(buildEpochInputs('seed-1', load).rust_addon_sha256).toBe('unreadable');
      expect(readFileSync(file, 'utf8')).toBe('bytes the manifest never named'); // the loaded path now holds the replacement
    });
  });

  test('a second load of a path this process already loaded, after the file was replaced, is unreadable: the code that runs may be the first file (finding 4)', async () => {
    const { dir, file, deps } = scratchAddon();
    await inEnv(file, () => {
      expect(buildEpochInputs('seed-1', loadRustEngineAddonSync(deps)).rust_addon_sha256).toBe(sha(file));
      replace(dir, file, 'addon bytes B, a rebuild');
      const again = loadRustEngineAddonSync(deps);
      expect(again.ok).toBe(true);
      expect(buildEpochInputs('seed-1', again).rust_addon_sha256).toBe('unreadable');
    });
  });

  function seededShadow(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-addon-identity-shadow-'));
    dirs.push(dir);
    writeSeedRecord(dir, { version: 1, seed_id: 'seed-1', started_at: '2026-10-31T00:00:00.000Z', finished_at: '2026-10-31T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as never);
    return dir;
  }

  test('after the release manifest is removed, a long-running reader no longer reports the old addon (finding 5)', async () => {
    const { rustDir, file, deps } = installed();
    await noOverride(() => {
      const shadow = seededShadow();
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(sha(file));
      rmSync(cachedManifestPath(rustDir, '9.9.9.9'));
      expect(() => loadRustEngineAddonSync(deps)).not.toThrow(); // a fresh load refuses (a result, not a throw)
      expect(loadRustEngineAddonSync(deps).ok).toBe(false);
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })).toBeNull();
    });
  });

  test('after the release manifest names another installed file, a long-running reader reports that file, never the old digest (finding 5)', async () => {
    const { file, deps, install } = installed();
    await noOverride(() => {
      const shadow = seededShadow();
      const old = sha(file);
      expect(computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256).toBe(old);
      const next = install('release addon bytes C, the next build', 'c'.repeat(64));
      const now = computeRunningInputs(shadow, { loaderOverrides: deps })?.rust_addon_sha256 ?? null;
      expect(now).not.toBe(old);
      expect(now).toBe(sha(next));
    });
  });
});
