import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { sha256 } from './digest.ts';
import type { SourceRawContentScheme } from './source-raw-content.ts';

export interface CaptureMember { path: string; sha256: string }
/** Owner-authenticated stopped snapshot, not an export reconstructed with the current parser. */
export interface FilesystemLineageManifest {
  version: 1; capture_id: string; captured_at: string; source_id: string; source_root: string;
  files: CaptureMember; pages: CaptureMember;
}
/** Preserve these optional actual cold-capture scalars; they are not producer-record wrappers or lineage guesses. */
export interface CapturedLineageFile {
  origin: string; captured_path: string; raw_sha256: string;
  content_scheme?: SourceRawContentScheme; content_sha256?: string;
}
/** source_path is an opaque exact OLD identity, not a validated active file origin; never normalize or replace it. */
export interface CapturedLineagePage { source_id: string; page_id: number; slug: string; source_path: string | null; compiled_truth: string; timeline: string; content_hash: string | null }
export class LineageCaptureError extends Error {
  constructor(public readonly code: string) { super(code); }
}
export function lineageHash(value: string): string { return sha256(value); }
export function assertLineageHash(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new LineageCaptureError('capture_hash_invalid');
}
export function exactLineageOrigin(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0') || isAbsolute(value) || value.split('/').some(p => !p || p === '.' || p === '..')) throw new LineageCaptureError('capture_path_invalid');
}
/** JSON object boundary; member-specific fields are checked by the indexer before persistence. */
function parseCaptureRow<T>(bytes: Buffer): T {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new LineageCaptureError('capture_row_invalid'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LineageCaptureError('capture_row_invalid');
  return value as T;
}
/** Every component is private and symlink-free; an open descriptor prevents replacement reads. */
export function privateCapturePath(root: string, member: string): string {
  exactLineageOrigin(member);
  if (realpathSync(root) !== root) throw new LineageCaptureError('capture_root_not_canonical');
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0 || rootStat.uid !== process.getuid?.()) throw new LineageCaptureError('capture_root_not_private');
  let path = root;
  for (const part of member.split('/')) {
    path = join(path, part);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== rootStat.uid) throw new LineageCaptureError('capture_member_not_private');
  }
  const rel = relative(root, realpathSync(path));
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || !lstatSync(path).isFile()) throw new LineageCaptureError('capture_path_invalid');
  return path;
}
function unchangedPrivateFile(before: Stats, after: Stats, linked: Stats): boolean {
  return before.isFile() && after.isFile() && linked.isFile() && !linked.isSymbolicLink() &&
    (before.mode & 0o077) === 0 && before.uid === process.getuid?.() && before.mode === after.mode && after.mode === linked.mode &&
    before.uid === after.uid && after.uid === linked.uid &&
    before.dev === after.dev && after.dev === linked.dev && before.ino === after.ino && after.ino === linked.ino &&
    before.size === after.size && after.size === linked.size && before.mtimeMs === after.mtimeMs && after.mtimeMs === linked.mtimeMs &&
    before.ctimeMs === after.ctimeMs && after.ctimeMs === linked.ctimeMs;
}
export async function hashPrivateCaptureFile(root: string, member: string, signal?: AbortSignal): Promise<string> {
  const path = privateCapturePath(root, member);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat(), hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
    if (!unchangedPrivateFile(before, before, lstatSync(privateCapturePath(root, member)))) throw new LineageCaptureError('capture_changed');
    let position = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead; hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await file.stat(), linked = lstatSync(privateCapturePath(root, member));
    if (position !== before.size || !unchangedPrivateFile(before, after, linked)) throw new LineageCaptureError('capture_changed');
    return hash.digest('hex');
  } finally { await file.close(); }
}
/** Metadata is streamed. A pathological single body is rejected instead of growing memory unbounded. */
export async function* privateCaptureRows<T>(root: string, member: CaptureMember, signal?: AbortSignal): AsyncGenerator<T> {
  assertLineageHash(member.sha256);
  if (await hashPrivateCaptureFile(root, member.path, signal) !== member.sha256) throw new LineageCaptureError('capture_changed');
  const path = privateCapturePath(root, member.path), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let pending: Buffer[] = [], pendingBytes = 0;
  try {
    const before = await file.stat(), hash = createHash('sha256');
    if (!unchangedPrivateFile(before, before, lstatSync(privateCapturePath(root, member.path)))) throw new LineageCaptureError('capture_changed');
    let position = 0;
    for (;;) {
      signal?.throwIfAborted();
      // Pending line fragments retain this buffer until their row is complete.
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const fragment = bytes.subarray(start, end);
        if (pendingBytes + fragment.length > 16 * 1024 * 1024) throw new LineageCaptureError('capture_row_too_large');
        const line = pendingBytes ? Buffer.concat([...pending, fragment], pendingBytes + fragment.length) : fragment;
        if (line.length) yield parseCaptureRow<T>(line);
        pending = []; pendingBytes = 0; start = end + 1;
      }
      if (start < bytes.length) { const fragment = bytes.subarray(start); pending.push(fragment); pendingBytes += fragment.length; }
      if (pendingBytes > 16 * 1024 * 1024) throw new LineageCaptureError('capture_row_too_large');
    }
    if (pendingBytes) yield parseCaptureRow<T>(Buffer.concat(pending, pendingBytes));
    const after = await file.stat(), linked = lstatSync(privateCapturePath(root, member.path));
    if (position !== before.size || hash.digest('hex') !== member.sha256 || !unchangedPrivateFile(before, after, linked)) throw new LineageCaptureError('capture_changed');
  } finally { await file.close(); }
}
export async function readFilesystemLineageManifest(root: string, expected: string): Promise<FilesystemLineageManifest> {
  assertLineageHash(expected);
  const path = privateCapturePath(root, 'manifest.json');
  if (lstatSync(path).size > 64 * 1024) throw new LineageCaptureError('capture_manifest_too_large');
  if (await hashPrivateCaptureFile(root, 'manifest.json') !== expected) throw new LineageCaptureError('capture_changed');
  let manifest: FilesystemLineageManifest;
  try { manifest = JSON.parse(await Bun.file(path).text()); } catch { throw new LineageCaptureError('capture_manifest_invalid'); }
  if (await hashPrivateCaptureFile(root, 'manifest.json') !== expected) throw new LineageCaptureError('capture_changed');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.version !== 1 || typeof manifest.capture_id !== 'string' || !manifest.capture_id || typeof manifest.captured_at !== 'string' || !Number.isFinite(Date.parse(manifest.captured_at)) || typeof manifest.source_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(manifest.source_id) || typeof manifest.source_root !== 'string' || !isAbsolute(manifest.source_root) || !manifest.files || !manifest.pages) throw new LineageCaptureError('capture_manifest_invalid');
  // No actual historical producer schema/artifact was supplied. A newly invented wrapper is not old lineage evidence.
  if ('producer_records' in manifest || 'producer_record_format' in manifest) throw new LineageCaptureError('producer_record_unsupported');
  for (const member of [manifest.files, manifest.pages]) { exactLineageOrigin(member.path); assertLineageHash(member.sha256); }
  return manifest;
}
