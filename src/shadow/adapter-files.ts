/**
 * Which files make up the shadow adapter, and their per-file SHA-256. One list for both callers: the generator
 * (scripts/build-adapter-digests.ts writes adapter-digests.generated.ts for compiled binaries) and the run-time hash a
 * source checkout computes (adapter-identity.ts), so the two cannot disagree on what counts.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Line endings do not count: a CRLF checkout (git `core.autocrlf=true`) gets the same digests as an LF one. */
const lf = (text: string): string => text.replace(/\r\n/g, '\n');

/** The rust-engine directory of this source tree (`src/core/rust-engine`). Inside a compiled binary it is not on disk. */
export const RUST_ENGINE_DIR = join(import.meta.dir, '..', 'core', 'rust-engine');

/** True when the entry is a file, or a link whose target is one (`statSync` follows it; a dangling link throws and is not one). */
const isSourceFile = (dir: string, e: { name: string; isFile(): boolean; isSymbolicLink(): boolean }): boolean => {
  if (e.isFile()) return true;
  if (!e.isSymbolicLink()) return false;
  try { return statSync(join(dir, e.name)).isFile(); } catch { return false; }
};

/**
 * The adapter source files in `dir`: files named `*.ts`, not hidden. A visible symlink counts and its target's bytes are
 * hashed (Bun loads it, so an edit to the target is an edit to the adapter). A hidden entry (an editor's `.#pages.ts` lock,
 * `.pages.ts.swp`) or a dangling link is not source: reading it would fail the whole identity.
 */
const sourceNames = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).filter((e) => e.name.endsWith('.ts') && !e.name.startsWith('.') && isSourceFile(dir, e)).map((e) => e.name);

/** The adapter file paths under `dir`, relative to it, in path order. */
export function adapterFilePaths(dir: string = RUST_ENGINE_DIR): string[] {
  const members = sourceNames(join(dir, 'store-members')).map((n) => `store-members/${n}`);
  // members/*.ts are the capability maps members.ts is built from (which member refuses with which capability).
  const memberMaps = sourceNames(join(dir, 'members')).map((n) => `members/${n}`);
  // chunk-input.ts picks the embedding model written with each chunk; store-errors.ts maps native rejections to engine
  // errors; store.ts holds the follower and reconcile calls into the addon (what the shadow store holds and follows).
  return [...members, ...memberMaps, 'store-codec.ts', 'members.ts', 'chunk-input.ts', 'store-errors.ts', 'store.ts'].sort();
}

/** [path relative to `dir`, sha256 hex of its LF-normalized text] for every adapter file, in path order. */
export function collectAdapterDigests(dir: string = RUST_ENGINE_DIR): Array<[string, string]> {
  return adapterFilePaths(dir).map((p) => [p, createHash('sha256').update(lf(readFileSync(join(dir, p), 'utf8'))).digest('hex')]);
}

/** True when `dir` holds the adapter sources (a source checkout), false inside a compiled binary. */
export function adapterSourcesOnDisk(dir: string = RUST_ENGINE_DIR): boolean {
  return existsSync(join(dir, 'store-members')) && existsSync(join(dir, 'members.ts'));
}
