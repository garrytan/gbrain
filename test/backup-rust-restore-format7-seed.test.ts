/** A historical seed archive without verified text rules refuses restore without changing the archive or publishing a brain. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { readBackupManifest } from '../src/core/backup/archive.ts';
import { restoreBackup as restore } from '../src/core/backup/rust-snapshot.ts';
import { archiveFromSnapshot, makeHome } from './helpers/rust-backup-fixture.ts';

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

  test('an archive without verified text rules refuses and keeps the archive unchanged', async () => {
    const root = join(temporary, 'home');
    makeHome(root);
    const archive = `${root}.gbrain-backup`;
    // The fixture store holds one source, `default`, with no local path.
    const manifest = await archiveFromSnapshot(root, archive, join(FIXTURE, 'snapshot'), [{ id: 'default', incarnation: '4a731ed7-ffde-48af-a7d9-30e9af37a38f', local_path: null }]);
    expect(manifest.engine_format_version).toBe(7);
    expect((readBackupManifest(archive) as Record<string, any>).store.engine_format_version).toBe(7);

    const into = join(temporary, 'restored');
    const before = readFileSync(archive);
    const error = await restore({ archive, into, mode: 'new_brain', addon }).then(() => null, error => error as Error & { code?: string });
    expect(error?.code).toBe('shadow_reseed_required');
    expect(error?.message).toContain('Nothing was read or changed');
    expect(error?.message).toContain('keep the archive unchanged and make a new backup after a verified non-destructive reseed');
    expect(error?.message).toContain('rust/docs/store/seed.md#shadow_reseed_required');
    expect(readFileSync(archive).equals(before)).toBe(true);
    expect(existsSync(join(into, '.gbrain', 'config.json'))).toBe(false);
  }, 120_000);
});
