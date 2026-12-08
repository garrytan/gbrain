/**
 * `gbrain backup restore` of a Rust backup made in an older store format. Each archive in
 * test/fixtures/goldens/rust-older-format-backup was written by an earlier build (scripts/rust/build-older-format-backup-fixture.ts)
 * and is restored here with the current addon, whose writable open upgrades the store.
 *
 * Needs the addon `bun run rust:build` writes (rust/target/addon); skips without it, and GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 * (the Rust CI job) makes a missing addon an error. Fails on: a restore that refuses an archive only because the store
 * format moved on since it was made, a restored store left at the old format, a restore that publishes a store the
 * current build does not verify, and an archive the fixture pins that changed on disk.
 *
 * Existing restore tests back up and restore with one build, so the archive and the store always share a format and
 * this refusal never shows there. The test needs no production seam: it calls `restoreBackup` with the real addon. It
 * goes red only once the addon's format is past an archive's; while every pinned archive is at the current format it
 * passes on both sides of the fix.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashFile, readBackupManifest } from '../src/core/backup/archive.ts';
import { restoreBackup as restore, type RustRestoreResult } from '../src/core/backup/rust-snapshot.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { brainDir } from './helpers/rust-backup-fixture.ts';
import { OLDER_FORMAT_DIR, readOlderFormatManifest } from './helpers/rust-older-format-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const restoreBackup = (options: Parameters<typeof restore>[0]): Promise<RustRestoreResult> => restore(options) as Promise<RustRestoreResult>;
const ARCHIVES = readOlderFormatManifest().archives;

test('the fixture pins at least one archive, and each file is the one the manifest names', () => {
  expect(ARCHIVES.length).toBeGreaterThan(0);
  for (const a of ARCHIVES) {
    expect(hashFile(join(OLDER_FORMAT_DIR, a.file))).toEqual({ size: a.size, sha256: a.sha256 });
    expect((readBackupManifest(join(OLDER_FORMAT_DIR, a.file)) as Record<string, any>).store.engine_format_version).toBe(a.engine_format_version);
  }
});

(HAVE_ADDON ? describe : describe.skip)('restore of an archive made in an older store format', () => {
  let addon: RustAddon;
  let temporary: string;
  let current: number;
  beforeAll(async () => {
    temporary = mkdtempSync(join(tmpdir(), 'gbrain-rust-older-format-'));
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    // The native format a fresh store is written at. Not the newest `formatVersions` entry: that can be the seeded-store
    // number, above the native format.
    const fresh = join(temporary, 'fresh');
    const store = await openRustStore(addon, brainDir(fresh));
    await store.close();
    const written = (await verifyStoreDir(addon, brainDir(fresh))).engine_format_version;
    if (written === null) throw new Error('a fresh Rust store reported no format');
    current = written;
  });
  afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

  for (const archived of ARCHIVES) {
    test(`a format-${archived.engine_format_version} archive restores, and the restored store is at the current format`, async () => {
      expect(addon.formatVersions).toContain(archived.engine_format_version);
      const into = join(temporary, `format-${archived.engine_format_version}`);
      const result = await restoreBackup({ archive: join(OLDER_FORMAT_DIR, archived.file), into, mode: 'new_brain', addon, purgeMirror: join(temporary, 'no-purge-mirror') });
      expect(result.brain_id.restored).not.toBe(result.brain_id.archived);
      expect(result.quarantined_jobs).toBe(1);
      const after = await verifyStoreDir(addon, brainDir(into));
      expect(after.verdict).toBe('ok');
      expect(after.engine_format_version).toBe(current);
      // A fresh process reads the restored brain at the current format.
      const child = Bun.spawn(['bun', 'run', join(import.meta.dir, 'helpers', 'rust-reopen.ts'), BUILT, brainDir(into), 'notes/a', 'zebra'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(out)).toEqual({ title: 'Alpha note', hits: ['notes/a'], titles: ['notes/b'], role: 'owner' });
    }, 120_000);
  }
});
