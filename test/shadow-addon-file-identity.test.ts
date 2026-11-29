/**
 * The addon digest an evidence epoch records is the digest of the code the process loaded (outside-voice p18 findings 4 and 6).
 *
 * The loader opens the addon file once; the digest is read from disk later. A file replaced or removed in between is not the code the
 * process runs, so the digest must be null (the epoch records `unreadable`, and a reader counts no evidence), never the new file's digest
 * (finding 4) and never a digest a process kept after the file changed (finding 6).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustEngineAddonSync, type RustAddonLoaderDeps } from '../src/core/rust-engine/addon-loader.ts';
import { RUST_ENGINE_ABI } from '../src/core/rust-engine/addon-manifest.ts';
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

/** A scratch addon file and loader deps that "load" it without native code: the loader's own env names the file, and dlopen returns a fake addon. */
function scratchAddon(onDlopen: (path: string) => void = () => {}): { dir: string; file: string; deps: Partial<RustAddonLoaderDeps> } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-addon-identity-'));
  dirs.push(dir);
  const file = join(dir, 'addon.node');
  writeFileSync(file, 'addon bytes A');
  const deps: Partial<RustAddonLoaderDeps> = {
    env: { GBRAIN_RUST_ENGINE_ADDON: file }, target: 't',
    dlopen: (path) => { onDlopen(path); return { engineAbi: RUST_ENGINE_ABI, target: 't', engineBuild: 'b', catalogVersion: 3, formatVersions: [] }; },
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
      const built = { ok: true as const, addon: { engineAbi: RUST_ENGINE_ABI, target: 't', engineBuild: 'b', catalogVersion: 3, formatVersions: [] } };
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
