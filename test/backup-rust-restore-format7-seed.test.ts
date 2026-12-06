/**
 * Restoring a backup of a shadow store that the previous build seeded and left at store format 7.
 *
 * Protects: `restoreBackup` (src/core/backup/rust-snapshot.ts) accepts an archive whose store holds a seed manifest at
 * format 7. This build's writable open upgrades such a store and moves it to 19, so the restore's census reads 19 where
 * the archive says 7; the restore must compare the archived number with the number it verified before that open, and
 * end with a store that verifies at 19. The archive is made from the snapshot a format-7 build took
 * (test/fixtures/shadow-format7-seed/snapshot), because any writable open by this build would move the number first.
 * Regression it catches: `invalid_backup` ("the archived store format does not match the restored store") for every
 * valid backup of a seeded store made before the upgrade.
 * Not covered elsewhere: test/backup-rust-roundtrip.test.ts restores native stores, which the open never moves.
 *
 * Needs the addon `bun run rust:build` writes (rust/target/addon); skips without it, and GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 * makes a missing addon an error.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { readBackupManifest } from '../src/core/backup/archive.ts';
import { restoreBackup as restore, type RustRestoreResult } from '../src/core/backup/rust-snapshot.ts';
import { archiveFromSnapshot, brainDir, makeHome } from './helpers/rust-backup-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}

const FIXTURE = join(import.meta.dir, 'fixtures', 'shadow-format7-seed');
let addon: RustAddon;
let temporary: string;

(HAVE_ADDON ? describe : describe.skip)('restore of a format-7 seeded store', () => {
  beforeAll(async () => {
    temporary = mkdtempSync(join(tmpdir(), 'gbrain-rust-f7-'));
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  });
  afterAll(() => rmSync(temporary, { recursive: true, force: true }));

  test('an archive of a seeded store at format 7 restores, and the restored store verifies at 19', async () => {
    const root = join(temporary, 'home');
    makeHome(root);
    const archive = `${root}.gbrain-backup`;
    // The fixture store holds one source, `default`, with no local path.
    const manifest = await archiveFromSnapshot(root, archive, join(FIXTURE, 'snapshot'), [{ id: 'default', incarnation: '4a731ed7-ffde-48af-a7d9-30e9af37a38f', local_path: null }]);
    expect(manifest.engine_format_version).toBe(7);
    expect((readBackupManifest(archive) as Record<string, any>).store.engine_format_version).toBe(7);

    const into = join(temporary, 'restored');
    const result = await restore({ archive, into, mode: 'new_brain', addon }) as RustRestoreResult;
    expect(result.brain_id.restored).not.toBe(result.brain_id.archived);
    const after = await verifyStoreDir(addon, brainDir(into));
    expect(after.verdict).toBe('ok');
    expect(after.engine_format_version).toBe(26);
    expect(after.format_file_version).toBe(26);
    expect(JSON.parse(readFileSync(join(brainDir(into), 'FORMAT'), 'utf8')).format_version).toBe(26);
  }, 120_000);
});
