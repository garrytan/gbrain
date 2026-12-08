#!/usr/bin/env bun
/**
 * Build a pinned Rust backup archive in the store format this build writes, for the older-format restore test.
 *
 * It seeds a managed Rust home with the shared backup fixture (test/helpers/rust-backup-fixture.ts), backs it up with
 * `backup create`, and copies the archive to test/fixtures/goldens/rust-older-format-backup/format-<N>.gbrain-backup
 * next to a MANIFEST.json entry. <N> is the store format the archive records, read from the archive, never a literal.
 *
 * The archive is a golden: build it on master with the addon for that tree, commit it, and never rebuild it inside the
 * change that raises the format. test/backup-rust-older-format.test.ts restores every archive the manifest lists with
 * the current addon, so a store whose format moved past the archive's still restores.
 *
 * Usage: bun scripts/rust/build-older-format-backup-fixture.ts [path to the addon]
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashFile, readBackupManifest } from '../../src/core/backup/archive.ts';
import { createBackup } from '../../src/core/backup/rust-snapshot.ts';
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { makeHome, seedBrain } from '../../test/helpers/rust-backup-fixture.ts';
import { OLDER_FORMAT_DIR, OLDER_FORMAT_MANIFEST, readOlderFormatManifest, type OlderFormatArchive } from '../../test/helpers/rust-older-format-fixture.ts';

const REPO = join(import.meta.dir, '..', '..');
const BUILD_COMMAND = 'bun scripts/rust/build-older-format-backup-fixture.ts';
/** Keep the committed binary small; fail loudly instead of committing a blob. */
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;

async function main(): Promise<void> {
  const built = process.argv[2] ?? join(REPO, 'rust', 'target', 'addon', `gbrain_engine.${detectAddonTarget() ?? 'unsupported'}.node`);
  if (!existsSync(built)) throw new Error(`${built} does not exist; run bun run rust:build`);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: built } });
  const scratch = mkdtempSync(join(tmpdir(), 'gbrain-older-format-fixture-'));
  try {
    const root = join(scratch, 'home');
    makeHome(root);
    await seedBrain(addon, root);
    const archive = join(scratch, 'brain.gbrain-backup');
    await createBackup({ output: archive, root, addon });
    const metadata = readBackupManifest(archive) as Record<string, any>;
    const format = metadata.store?.engine_format_version;
    if (!Number.isInteger(format)) throw new Error('The archive records no store format.');
    const { size, sha256 } = hashFile(archive);
    if (size > MAX_ARCHIVE_BYTES) throw new Error(`The archive is ${size} bytes, over the ${MAX_ARCHIVE_BYTES}-byte limit.`);
    const file = `format-${format}.gbrain-backup`;
    mkdirSync(OLDER_FORMAT_DIR, { recursive: true });
    copyFileSync(archive, join(OLDER_FORMAT_DIR, file));
    const entry: OlderFormatArchive = {
      file, engine_format_version: format, schema_version: metadata.store.schema_version,
      gbrain_version: JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version,
      engine_build: String(addon.engineBuild), size, sha256, build_command: BUILD_COMMAND,
    };
    const archives = readOlderFormatManifest().archives.filter(a => a.file !== file).concat(entry).sort((a, b) => a.engine_format_version - b.engine_format_version);
    writeFileSync(OLDER_FORMAT_MANIFEST, JSON.stringify({ archives }, null, 2) + '\n');
    console.log(JSON.stringify(entry));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

await main();
