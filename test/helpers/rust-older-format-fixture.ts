/**
 * The pinned Rust backup archives in older store formats. `scripts/rust/build-older-format-backup-fixture.ts` writes one
 * archive per format it was built at and lists it in `MANIFEST.json`; `test/backup-rust-older-format.test.ts` restores
 * each one with the current addon.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOLDENS_DIR } from './golden.ts';

export const OLDER_FORMAT_DIR = join(GOLDENS_DIR, 'rust-older-format-backup');
export const OLDER_FORMAT_MANIFEST = join(OLDER_FORMAT_DIR, 'MANIFEST.json');

export interface OlderFormatArchive {
  /** File name inside OLDER_FORMAT_DIR. */
  file: string;
  /** The store format the archive records (`store.engine_format_version`). */
  engine_format_version: number;
  schema_version: number;
  gbrain_version: string;
  engine_build: string;
  size: number;
  sha256: string;
  build_command: string;
}

export function readOlderFormatManifest(): { archives: OlderFormatArchive[] } {
  if (!existsSync(OLDER_FORMAT_MANIFEST)) return { archives: [] };
  return JSON.parse(readFileSync(OLDER_FORMAT_MANIFEST, 'utf8')) as { archives: OlderFormatArchive[] };
}
