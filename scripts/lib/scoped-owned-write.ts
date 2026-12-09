/** Opt-in atomic writer for a reviewed finite set of ratchet rows. */
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export interface SourceHash { path: string; sha256: string }
export interface ManifestBase { version: 1; cutSha: string; owner: string; baseline: { path: string; sha256: string }; sources: SourceHash[]; entries: unknown[] }

export function sha256(text: string | Buffer): string { return createHash('sha256').update(text).digest('hex'); }
export function rowLines(text: string): string[] { return text.split('\n'); }
export function resolveManifest(root: string, argv: readonly string[]): string | null {
  const at = argv.indexOf('--write-owned-manifest');
  if (at < 0) return null;
  if (argv.length !== at + 2 || argv.includes('--prune') || argv.includes('--print') || argv.includes('--list')) throw new Error('--write-owned-manifest accepts exactly one manifest and no ordinary mode');
  return isAbsolute(argv[at + 1]) ? argv[at + 1] : resolve(root, argv[at + 1]);
}

function fail(message: string): never { throw new Error(`owned writer refused: ${message}`); }
function rootedFile(root: string, path: string, name: string): string {
  const absolute = resolve(root, path);
  const realRoot = realpathSync(root);
  if (!absolute.startsWith(`${root}/`) || !existsSync(absolute) || !lstatSync(absolute).isFile()) fail(`${name} must be a regular file under the tree`);
  const real = realpathSync(absolute);
  if (!real.startsWith(`${realRoot}/`)) fail(`${name} resolves outside the tree`);
  return absolute;
}
function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function string(value: unknown, name: string): string { if (typeof value !== 'string' || !value) fail(`${name} must be a nonempty string`); return value; }

export function loadManifest(root: string, file: string, owner: string, baselineRel: string): ManifestBase {
  if (!existsSync(file)) fail(`manifest ${file} does not exist`);
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { fail(`manifest ${file} is not JSON`); }
  const m = object(value, 'manifest');
  if (m.version !== 1) fail('manifest version must be 1');
  if (string(m.owner, 'owner') !== owner) fail(`owner must be ${owner}`);
  const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (string(m.cutSha, 'cutSha') !== expectedSha) fail(`cutSha must equal current HEAD ${expectedSha}`);
  const baseline = object(m.baseline, 'baseline');
  if (string(baseline.path, 'baseline.path') !== baselineRel) fail(`baseline.path must be fixed ${baselineRel}`);
  if (!/^[a-f0-9]{64}$/.test(string(baseline.sha256, 'baseline.sha256'))) fail('baseline.sha256 must be a SHA-256');
  if (!Array.isArray(m.sources) || m.sources.length === 0) fail('sources must be a nonempty array');
  if (!Array.isArray(m.entries) || m.entries.length === 0) fail('entries must be a nonempty array');
  const sources = m.sources.map((value, i) => {
    const source = object(value, `sources[${i}]`);
    const path = string(source.path, `sources[${i}].path`);
    if (isAbsolute(path) || path.startsWith('../') || path.includes('/../')) fail(`sources[${i}].path must stay under the tree`);
    const digest = string(source.sha256, `sources[${i}].sha256`);
    if (!/^[a-f0-9]{64}$/.test(digest)) fail(`sources[${i}].sha256 must be a SHA-256`);
    return { path, sha256: digest };
  });
  const unique = new Set(sources.map((source) => source.path));
  if (unique.size !== sources.length) fail('sources must not repeat a path');
  return { version: 1, cutSha: m.cutSha as string, owner, baseline: { path: baselineRel, sha256: baseline.sha256 as string }, sources, entries: m.entries };
}

function assertInputs(root: string, baselinePath: string, manifest: ManifestBase): void {
  rootedFile(root, manifest.baseline.path, `fixed baseline ${manifest.baseline.path}`);
  if (sha256(readFileSync(baselinePath)) !== manifest.baseline.sha256) fail('baseline hash changed');
  for (const source of manifest.sources) {
    const path = rootedFile(root, source.path, `source ${source.path}`);
    if (sha256(readFileSync(path)) !== source.sha256) fail(`source hash changed: ${source.path}`);
  }
}

/** Validates every input before and immediately before a same-directory atomic replacement. */
export function writeOwnedBaseline(root: string, manifestFile: string, owner: string, baselineRel: string, apply: (text: string, entries: unknown[]) => string): void {
  const manifest = loadManifest(root, manifestFile, owner, baselineRel);
  const baselinePath = join(root, baselineRel);
  assertInputs(root, baselinePath, manifest);
  const before = readFileSync(baselinePath, 'utf8');
  const after = apply(before, manifest.entries);
  if (after === before) fail('manifest made no baseline change');
  const lock = `${baselinePath}.owned-write.lock`;
  let fd: number | undefined;
  let locked = false;
  let temp: string | undefined;
  try {
    fd = openSync(lock, 'wx');
    locked = true;
    assertInputs(root, baselinePath, manifest);
    if (readFileSync(baselinePath, 'utf8') !== before) fail('baseline changed during preparation');
    temp = join(dirname(baselinePath), `.${relative(root, baselinePath).replaceAll('/', '_')}.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(temp, after, { mode: 0o644 });
    renameSync(temp, baselinePath);
    temp = undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (temp) rmSync(temp, { force: true });
    if (locked) rmSync(lock, { force: true });
  }
  console.log(`${owner}: wrote ${manifest.entries.length} approved row(s) to ${baselineRel}`);
}

export function requiredString(entry: unknown, index: number, field: string): string {
  return string(object(entry, `entries[${index}]`)[field], `entries[${index}].${field}`);
}
export function requiredNumber(entry: unknown, index: number, field: string): number {
  const value = object(entry, `entries[${index}]`)[field];
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail(`entries[${index}].${field} must be a nonnegative integer`);
  return value as number;
}
export function entryObject(entry: unknown, index: number): Record<string, unknown> { return object(entry, `entries[${index}]`); }
export function writerFailure(error: unknown): never { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
