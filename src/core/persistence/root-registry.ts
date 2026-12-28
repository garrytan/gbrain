import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { gitChildEnv } from '../git-env.ts';
import { HARDENED_GIT_ARGS, noLazyFetchEnv, unbornHead } from '../hardened-git.ts';
import { execFileSync } from '../spawn.ts';
import { opError, OperationError } from '../ops/contract.ts';

export interface ManagedRootRecord {
  local_path: string;
  source_id?: string;
  source_incarnation?: string;
  worktree_id?: string;
  topology_generation?: string | number;
  relative_path?: string | null;
  relative_paths?: string[];
  /** #7338: the brain's own database path, marked in its own directory: it is not a checkout, so no enclosing repository is marked. */
  datastore?: true;
}

export interface RegisteredManagedRootRecord {
  root: string;
  source_id?: string;
  source_incarnation?: string;
  worktree_id?: string;
  brain_id?: string;
  relative_path?: string;
  relative_paths?: string[];
}
function registryDirectory(): string { return join(configDir(), 'persistence', 'managed-roots'); }
function gitMetadataDirectory(root: string): string | null {
  const git = join(root, '.git');
  if (!existsSync(git)) return null;
  if (statSync(git).isDirectory()) return git;
  const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(git, 'utf8'));
  return match ? resolve(root, match[1]) : null;
}
/** The git metadata directory of the checkout enclosing `root` (walks up to a `.git` directory or `gitdir:` file). */
export function enclosingGitMetadata(root: string): string | null {
  let current = root;
  for (;;) {
    const metadata = gitMetadataDirectory(current);
    if (metadata) return metadata;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
/**
 * #7988: the git metadata directory of the checkout `root` belongs to: its own `.git`, or an enclosing checkout whose HEAD
 * tracks `root` (a committed subdirectory). A directory a checkout only encloses (a connector clone or a plain directory
 * under a dotfiles home) belongs to none, and so does a `.git`, its own or an enclosing one, that is not a repository
 * (#9430). A Git read that fails for another reason keeps the enclosing checkout, unless the root has its own invalid
 * `.git`: an empty file or a gitdir file pointing nowhere fails every Git read there, so nothing proves the enclosing
 * checkout tracks it. An enclosing repository with no commit yet (a fresh `git init`) tracks nothing and excludes
 * nothing, so its directories stay with it.
 */
export function checkoutGitMetadata(root: string): string | null {
  const own = gitMetadataDirectory(root);
  if (own && isGitDirectory(own)) return own;
  const enclosing = enclosingGitMetadata(dirname(root));
  if (!enclosing) return null;
  try { execFileSync('git', [...HARDENED_GIT_ARGS, '-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD:./'], { stdio: 'ignore', timeout: 10_000, env: gitChildEnv(noLazyFetchEnv()) }); }
  catch (error) {
    if (existsSync(join(root, '.git')) || !isGitDirectory(enclosing)) return null;
    if ((error as { status?: unknown }).status === 1 && !unbornHead(root)) return null;
  }
  return enclosing;
}
/** True when `root` itself holds a valid `.git` repository or linked worktree (#9430: not a stray empty `.git` dir or dangling `gitdir:` file). */
export function isOwnGitCheckoutRoot(root: string): boolean {
  const own = gitMetadataDirectory(root);
  return own !== null && isGitDirectory(own);
}
/** True when `root` itself has a non-directory `.git` file (such as a linked-worktree `gitdir:` file), where Git stops instead of walking up (#6210). */
export function hasOwnGitFile(root: string): boolean {
  const git = join(root, '.git');
  return existsSync(git) && !statSync(git).isDirectory();
}
/** True when `dir/.git` itself is a symbolic link (e.g. a subdirectory symlinked to an enclosing repo's `.git`). */
export function hasSymlinkedDotGit(dir: string): boolean {
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is a canonicalized Git toplevel joined with the literal '.git' segment; lstatSync boolean probe only
    return lstatSync(join(dir, '.git')).isSymbolicLink();
  } catch { // silent-read-ok: missing or unreadable .git is not a symlink
    return false;
  }
}
/** True when `top` is a linked Git worktree created by `git worktree add` (a `.git` file whose gitdir contains `commondir`). */
export function isLinkedGitWorktree(top: string): boolean {
  try {
    const dotGit = join(top, '.git');
    if (!lstatSync(dotGit).isFile()) return false;
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match) return false;
    const gitDir = resolve(top, match[1]!.trim());
    return existsSync(join(gitDir, 'commondir'));
  } catch { // silent-read-ok: unreadable .git metadata is treated as non-worktree
    return false;
  }
}
export function belongsToGitCheckout(root: string): boolean {
  return checkoutGitMetadata(root) !== null;
}
/**
 * #9546/#8886: true only when a registered local root is a readable directory with no recorded Git history
 * (`last_commit` null), no own `.git` entry (valid or broken), and no enclosing Git checkout that tracks it.
 * Missing roots, broken `.git` markers, and previously synced sources return false so callers keep their error paths.
 */
export function isPlainUnindexedDirectory(localPath: string | null, lastCommit: string | null): boolean {
  if (lastCommit || !localPath || !isAbsolute(localPath)) return false;
  let realRoot: string;
  try {
    realRoot = realpathSync(localPath);
    if (!statSync(realRoot).isDirectory()) return false;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  try {
    lstatSync(join(realRoot, '.git'));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  return !belongsToGitCheckout(realRoot);
}
/** True when an enclosing Git repository holds `commit` (a source previously synced from that enclosing repo before upgrade). */
export function enclosingRepoHasCommit(root: string, commit: string | null | undefined): boolean {
  if (!commit || !/^[0-9a-f]{7,64}$/i.test(commit) || !enclosingGitMetadata(dirname(root))) return false;
  try {
    execFileSync('git', [...HARDENED_GIT_ARGS, '-C', root, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore', timeout: 10_000, env: gitChildEnv(noLazyFetchEnv()) });
    return true;
  } catch (error) { return (error as { status?: unknown }).status === 0; }
}
export function supportsVerifiedForeignMarkerRead(): boolean {
  return constants.O_NOFOLLOW !== undefined;
}
/** #9430: Git's own test for a repository directory: HEAD, plus objects/ and refs/ in its common directory (`commondir` in a linked worktree). */
function isGitDirectory(metadata: string): boolean {
  if (!existsSync(join(metadata, 'HEAD'))) return false;
  let common = metadata;
  try { common = resolve(metadata, readFileSync(join(metadata, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
  return existsSync(join(common, 'objects')) && existsSync(join(common, 'refs'));
}
/** An idle refresh must not touch inode metadata, so chmod only when the mode differs (#5297). */
function ensureMode(path: string, mode: number): void {
  if ((statSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
}
/** Returns whether the record changed; a changed record is already durable with its directory entry. */
function writePrivateRecord(file: string, value: string): boolean {
  if (existsSync(file) && readFileSync(file, 'utf8') === value) { ensureMode(file, 0o600); return false; }
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temporary, file); flushDirectory(dirname(file)); }
  finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  return true;
}
function markerExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw opError('writer_coordinator_required', 'Managed-root marker cannot be inspected.',
      `gbrain could not read ${path} (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}), so it cannot tell whether this checkout is managed and refuses the write. Fix the path's permissions for this user, then run the command again.`);
  }
}
/** Shared refusal marker helps installations with separate homes. It NEVER grants ownership. */
export function hasManagedRootMarker(path: string): boolean {
  return managedRootMarkerFor(path) !== null;
}
/** The nearest ownership marker covering `path`: the root it marks and the marker file that proves it. */
export function managedRootMarkerFor(path: string): { root: string; marker: string } | null {
  const first = coveringRootMarkers(path).next();
  return first.done ? null : { root: first.value.root, marker: first.value.marker };
}
function* coveringRootMarkers(path: string): Generator<{ root: string; marker: string; kind: 'reservation' | 'stamp' | 'managed' }, void> {
  let current = canonicalFilesystemPath(path);
  for (;;) {
    // A prepared claim is already a durable refusal, including when its target
    // directory does not yet exist. Ownership still requires SQL/native proof.
    const reservation = join(dirname(current), `.gbrain-owner-${createHash('sha256').update(current).digest('hex')}.json`);
    if (markerExists(reservation)) yield { root: current, marker: reservation, kind: 'reservation' };
    if (existsSync(current) && statSync(current).isDirectory()) {
      for (const [name, kind] of [['.gbrain-owner.json', 'stamp'], ['.gbrain-managed', 'managed']] as const) {
        const marker = join(current, name);
        if (markerExists(marker)) yield { root: current, marker, kind };
      }
      const metadata = gitMetadataDirectory(current);
      if (metadata && markerExists(join(metadata, 'gbrain-managed.json'))) yield { root: current, marker: join(metadata, 'gbrain-managed.json'), kind: 'managed' };
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSIGNED_INT = /^\d+$/;
const SIGNED_INODE = /^-?\d+$/;
const nullableInt = (value: unknown, signed = false) => value === null || typeof value === 'string' && (signed ? SIGNED_INODE : UNSIGNED_INT).test(value);
export function isRootBrainId(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID.test(value);
}
function readVerifiedRecord(file: string, privateMode: boolean) {
  if (!lstatSync(file).isFile() || constants.O_NOFOLLOW === undefined) throw new Error('Not a verifiable regular file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 16_384 || privateMode && (info.mode & 0o077) !== 0) throw new Error('Invalid ownership record');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    for (;;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) break;
      offset += n;
      if (offset > info.size) throw new Error('Ownership record grew during inspection');
    }
    if (offset !== info.size) throw new Error('Ownership record shrank during inspection');
    return JSON.parse(bytes.toString('utf8', 0, info.size));
  } finally { closeSync(fd); }
}
function validForeignMarker(kind: 'reservation' | 'stamp' | 'managed', root: string, value: Record<string, unknown> | null, foreign: (id: unknown) => boolean): boolean {
  if (!value || value.version !== 1) return false;
  if (kind === 'managed') return value.managed === true && foreign(value.brain_id);
  if (!isRootBrainId(value.token) || !foreign(value.brainId) || !isRootBrainId(value.worktreeId)) return false;
  if (kind === 'stamp') {
    if (value.root !== root || typeof value.device !== 'string' || !UNSIGNED_INT.test(value.device)
      || typeof value.inode !== 'string' || !SIGNED_INODE.test(value.inode)
      || typeof value.birth !== 'string' || !UNSIGNED_INT.test(value.birth)) return false;
    // A stamp is evidence only for the directory it was written in: a copy carried to another directory names another root,
    // inode or birth time (the birth tolerance is samePhysicalBirth's, physical-root-record.ts). A failed stat throws: no evidence.
    const info = statSync(root, { bigint: true }), birth = BigInt(value.birth);
    const drift = birth > info.birthtimeNs ? birth - info.birthtimeNs : info.birthtimeNs - birth;
    return value.device === info.dev.toString() && value.inode === info.ino.toString()
      && (drift === 0n || birth !== 0n && info.birthtimeNs !== 0n && drift <= 1_000n);
  }
  return isRootBrainId(value.hostId) && value.root === root
    && typeof value.coordinationPath === 'string' && isAbsolute(value.coordinationPath) && !value.coordinationPath.includes('\0')
    && nullableInt(value.initialDevice) && nullableInt(value.initialInode, true) && nullableInt(value.initialBirth);
}
export function verifiedForeignRootEvidence(path: string, brainId: string, registeredOwners: unknown[], matchedRoots: readonly string[] = []): boolean {
  const foreign = (id: unknown) => isRootBrainId(id) && id.toLowerCase() !== brainId.toLowerCase();
  if (!registeredOwners.every(foreign)) return false;
  const canonicalTarget = canonicalFilesystemPath(path);
  const targets = new Set<string>([canonicalTarget]);
  for (const matched of matchedRoots) targets.add(canonicalFilesystemPath(matched));
  const seen = new Set<string>();
  let totalVerified = 0;
  for (const target of targets) {
    let targetVerified = 0;
    for (const { root, marker, kind } of coveringRootMarkers(target)) {
      if (!seen.has(marker)) {
        let valid: boolean;
        try {
          const value: unknown = readVerifiedRecord(marker, kind !== 'managed');
          valid = validForeignMarker(kind, root, value && typeof value === 'object' ? value as Record<string, unknown> : null, foreign);
        } catch (error) { if (error instanceof Error) return false; throw error; }
        if (!valid) return false;
        seen.add(marker);
      }
      targetVerified += 1;
      totalVerified += 1;
    }
    if (target !== canonicalTarget && targetVerified === 0) return false;
  }
  return totalVerified > 0;
}
/** Resolve existing ancestors too, so an alias to a managed tree cannot bypass the fence. */
export function canonicalFilesystemPath(path: string): string {
  return resolveFilesystemPath(path, realpathSync);
}
export function nativeFilesystemPath(path: string): string {
  return resolveFilesystemPath(path, realpathSync.native);
}
function resolveFilesystemPath(path: string, realpath: (path: string) => string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try { return resolve(realpath(current), ...missing.reverse()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(basename(current)); current = parent;
    }
  }
}
/** #10122: a recorded root this user cannot traverse (EACCES/EPERM) keeps fencing by its literal path; any other failure throws. */
function recordedRootPath(root: string): string {
  try { return canonicalFilesystemPath(root); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return resolve(root);
    throw error;
  }
}
const rootRank = (record: ManagedRootRecord) => [record.worktree_id ? 0 : 1, record.worktree_id, record.source_id, record.source_incarnation, record.topology_generation, record.relative_path]
  .map(value => value == null ? '\u{10FFFF}' : String(value));
/**
 * #7203: one record per filesystem identity. Aliases of one directory (a
 * symlink, macOS /var vs /private/var, a case variant) collapse to its
 * canonical path, and a bound worktree row outranks an unbound source path
 * regardless of spelling or input order. When multiple bindings collapse onto
 * the same worktree root, every source's relative_path is preserved in sorted
 * order (with any unbound/whole-repo record contributing '' so whole-repo
 * protection stays fail-closed).
 */
export function canonicalManagedRoots(records: ManagedRootRecord[]): ManagedRootRecord[] {
  const groups = new Map<string, { winner: ManagedRootRecord; items: ManagedRootRecord[] }>();
  for (const record of records) {
    const root = recordedRootPath(record.local_path);
    const group = groups.get(root);
    if (!group) {
      groups.set(root, { winner: { ...record, local_path: root }, items: [record] });
      continue;
    }
    group.items.push(record);
    const [next, current] = [rootRank(record), rootRank(group.winner)];
    const at = next.findIndex((value, i) => value !== current[i]);
    if (at >= 0 && next[at]! < current[at]!) {
      group.winner = { ...record, local_path: root };
    }
  }
  const out: ManagedRootRecord[] = [];
  for (const { winner, items } of groups.values()) {
    const hasDeclaredRel = items.some(item => typeof item.relative_path === 'string' || Array.isArray(item.relative_paths));
    if (!hasDeclaredRel) {
      out.push(winner);
      continue;
    }
    const relSet = new Set<string>();
    for (const item of items) {
      if (item.datastore === true) continue;
      if (Array.isArray(item.relative_paths)) {
        if (!item.relative_paths.length) relSet.add('');
        else for (const p of item.relative_paths) relSet.add(typeof p === 'string' ? p : '');
      } else if (typeof item.relative_path === 'string') {
        relSet.add(item.relative_path);
      } else {
        relSet.add('');
      }
    }
    const sorted = [...relSet].sort();
    const collapsed: ManagedRootRecord = { ...winner };
    if (sorted.length) {
      collapsed.relative_path = sorted.includes('') ? '' : (typeof winner.relative_path === 'string' ? winner.relative_path : sorted[0]!);
      if (sorted.length > 1) collapsed.relative_paths = sorted;
      else delete collapsed.relative_paths;
    }
    out.push(collapsed);
  }
  return out;
}
/**
 * One private immutable path identity per brain/root; topology metadata can be
 * refreshed but stale roots stay fenced until an explicit verified drain clears
 * them. Per-root files prevent independent registration from dropping siblings.
 * Returns the canonical records it holds, one per root.
 */
const MAX_RELOCATED_FROM_HISTORY = 16;
const MAX_RELOCATED_FROM_BYTES = 4_096;
function safeCanonical(path: string): string {
  try { return canonicalFilesystemPath(path); } catch { return resolve(path); }
}
/** Canonicalizes existing ancestors without following a symlink on the final segment (e.g. a relocated symlink still pointing at target). */
export function canonicalAncestorPath(path: string): string {
  const abs = resolve(path);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(safeCanonical(parent), basename(abs));
}
/**
 * Normalizes `path` relative to `normRecorded` without dereferencing a live
 * symlink at `recorded` (which points at `target` during `relocatePhysicalRoot`),
 * so nested child source records `<recorded>/<subpath>` keep their pre-move
 * ancestry under `normRecorded` while ancestors above `recorded` still canonicalize.
 */
function normalizeRelativeToRecorded(path: string, normRecorded: string): string {
  let current = resolve(path);
  const trailing: string[] = [];
  for (;;) {
    if (canonicalAncestorPath(current) === normRecorded) {
      return trailing.length ? join(normRecorded, ...trailing.reverse()) : normRecorded;
    }
    const parent = dirname(current);
    if (parent === current) return canonicalAncestorPath(path);
    trailing.push(basename(current));
    current = parent;
  }
}
/** Keeps the newest distinct absolute paths within both count and UTF-8 byte caps (well below the 16 KiB verified-record limit). */
function boundRelocatedFrom(paths: string[]): string[] {
  const deduped = [...new Set(paths)].slice(-MAX_RELOCATED_FROM_HISTORY);
  const kept: string[] = [];
  let usedBytes = 2; // []
  for (let i = deduped.length - 1; i >= 0; i--) {
    const entry = deduped[i]!;
    const cost = Buffer.byteLength(JSON.stringify(entry)) + (kept.length ? 1 : 0);
    if (usedBytes + cost > MAX_RELOCATED_FROM_BYTES && kept.length > 0) break;
    kept.push(entry);
    usedBytes += cost;
  }
  return kept.reverse();
}
function parseRelocatedFrom(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && isAbsolute(item)) seen.push(canonicalAncestorPath(item));
  }
  return boundRelocatedFrom(seen);
}
function readExistingRelocatedFrom(file: string, brainId: string, worktreeId: string | undefined): string[] {
  if (!worktreeId) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || rec.brain_id !== brainId || rec.worktree_id !== worktreeId) return [];
    return parseRelocatedFrom(rec.relocated_from);
  } catch { // silent-read-ok: missing or unreadable existing record contributes no prior relocated_from history (fail-closed)
    return [];
  }
}
function normalizeStrictRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\\/g, '/').trim();
  if (!trimmed || trimmed.startsWith('/')) return null;
  const norm = posix.normalize(trimmed).replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return null;
  return norm;
}
function readExistingScope(file: string, brainId: string): { exists: boolean; wholeRepo: boolean; legacy: boolean; worktreeId?: string; paths: string[] } {
  if (!existsSync(file)) return { exists: false, wholeRepo: false, legacy: false, paths: [] };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, wholeRepo: true, legacy: false, paths: [] };
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || rec.brain_id !== brainId) return { exists: true, wholeRepo: true, legacy: false, paths: [] };
    if (rec.datastore === true) return { exists: false, wholeRepo: false, legacy: false, paths: [] };
    const worktreeId = typeof rec.worktree_id === 'string' && rec.worktree_id.length > 0 ? rec.worktree_id : undefined;
    if (Array.isArray(rec.relative_paths)) {
      const normalized = rec.relative_paths.map(normalizeStrictRelativePath);
      if (!normalized.length || normalized.some(p => p === null)) return { exists: true, wholeRepo: true, legacy: false, worktreeId, paths: [] };
      return { exists: true, wholeRepo: false, legacy: false, worktreeId, paths: [...new Set(normalized as string[])].sort() };
    }
    if (typeof rec.relative_path === 'string') {
      const norm = normalizeStrictRelativePath(rec.relative_path);
      if (norm === null) return { exists: true, wholeRepo: true, legacy: false, worktreeId, paths: [] };
      return { exists: true, wholeRepo: false, legacy: false, worktreeId, paths: [norm] };
    }
    return { exists: true, wholeRepo: true, legacy: worktreeId !== undefined, worktreeId, paths: [] };
  } catch { // silent-read-ok: unreadable existing record stays fail-closed (wholeRepo: true) when preserving scope
    return { exists: true, wholeRepo: true, legacy: false, paths: [] };
  }
}
function mergeMonotonicScope(record: ManagedRootRecord, file: string, brainId: string): ManagedRootRecord {
  if (record.datastore === true) return record;
  const prev = readExistingScope(file, brainId);
  if (!prev.exists) return record;
  const base: ManagedRootRecord = prev.worktreeId && !record.worktree_id ? { ...record, worktree_id: prev.worktreeId } : { ...record };
  if (prev.legacy) {
    // Keep pre-upgrade legacy records without explicit relative_path/relative_paths until COMMIT's post-commit refresh
    // so they remain fail-closed during the tx AND keep needsRegistryRefresh auto-healing if the tx rolls back.
    delete base.relative_path;
    delete base.relative_paths;
    return base;
  }
  const hasNextScope = Array.isArray(record.relative_paths) || typeof record.relative_path === 'string';
  const rawNext = hasNextScope ? (Array.isArray(record.relative_paths) ? record.relative_paths : [record.relative_path!]) : [];
  const normNext = rawNext.map(normalizeStrictRelativePath);
  const nextWholeRepo = !hasNextScope || !normNext.length || normNext.some(p => p === null);
  if (prev.wholeRepo || nextWholeRepo) {
    const merged: ManagedRootRecord = { ...base, relative_path: '' };
    const extras = [...new Set([...prev.paths, ...normNext.filter((p): p is string => p !== null)])].sort();
    if (extras.length) merged.relative_paths = ['', ...extras];
    else delete merged.relative_paths;
    return merged;
  }
  const union = [...new Set([...prev.paths, ...(normNext as string[])])].sort();
  const preferred = normalizeStrictRelativePath(record.relative_path);
  const merged: ManagedRootRecord = { ...base, relative_path: preferred && union.includes(preferred) ? preferred : union[0]! };
  if (union.length > 1) merged.relative_paths = union;
  else delete merged.relative_paths;
  return merged;
}
export function recordManagedRoots(brainId: string, records: ManagedRootRecord[], modeEpoch?: number, opts?: { preserveExistingScope?: boolean }): ManagedRootRecord[] {
  if (!/^[a-f0-9-]{36}$/i.test(brainId)) {
    throw opError('storage_error', 'Invalid managed-root brain identity.',
      'The managed-root registry was given a brain identity that is not a UUID, so nothing was recorded. This is an internal fault: run gbrain doctor --json and report it to the user.');
  }
  const canonical = canonicalManagedRoots(records);
  if (!canonical.length) return canonical;
  const directory = registryDirectory(); mkdirSync(directory, { recursive: true, mode: 0o700 }); ensureMode(directory, 0o700);
  let changed = false;
  // diff-guard-ok: bounded loop over this host's canonical managed roots (typically 1-5 entries)
  for (const rawRecord of canonical) {
    const root = rawRecord.local_path;
    const key = createHash('sha256').update(root).digest('hex');
    const file = join(directory, `${brainId}.${key}.json`);
    const record = opts?.preserveExistingScope ? mergeMonotonicScope(rawRecord, file, brainId) : rawRecord;
    const relocatedFrom = readExistingRelocatedFrom(file, brainId, record.worktree_id);
    const value = JSON.stringify({ version: 1, brain_id: brainId, root, ...record, local_path: root,
      ...(record.topology_generation != null ? { topology_generation: String(record.topology_generation) } : {}),
      ...(modeEpoch !== undefined ? { mode_epoch: modeEpoch } : {}),
      ...(relocatedFrom.length ? { relocated_from: relocatedFrom } : {}) });
    changed = writePrivateRecord(file, value) || changed;
    if (existsSync(root) && statSync(root).isDirectory()) {
      // #7338/#7988: a datastore, or a root no checkout tracks, is marked in its own directory, never in the metadata of a
      // repository that only encloses it.
      const metadata = record.datastore ? null : checkoutGitMetadata(root);
      const marker = metadata ? join(metadata, 'gbrain-managed.json') : join(root, '.gbrain-managed');
      if (!existsSync(marker)) writePrivateRecord(marker, JSON.stringify({ version: 1, managed: true, brain_id: brainId, ...(modeEpoch !== undefined ? { mode_epoch: modeEpoch } : {}) }));
    }
  }
  if (changed) flushDirectory(directory);
  return canonical;
}
function isSameOrUnder(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
function unlinkUnchangedRecord(file: string, expectedRaw: string): boolean {
  try {
    if (readFileSync(file, 'utf8') !== expectedRaw) return false;
    unlinkSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
/**
 * #12084: records `oldRoot` in `relocated_from` on the active target worktree
 * registry record so doctor can verify relocation provenance even after stale
 * pre-upgrade records are unlinked.
 */
export function recordRelocatedRootProvenance(brainId: string, currentRoot: string, worktreeId: string, oldRoot: string, priorRoots: unknown = []): boolean {
  if (!isRootBrainId(brainId) || !isAbsolute(currentRoot) || !isAbsolute(oldRoot)) return false;
  const normCurrent = safeCanonical(currentRoot);
  const normOld = canonicalAncestorPath(oldRoot);
  if (normCurrent === normOld) return false;
  const directory = registryDirectory();
  const key = createHash('sha256').update(normCurrent).digest('hex');
  const file = join(directory, `${brainId}.${key}.json`);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { // silent-read-ok: missing or unreadable target record returns false so caller keeps stale record pending
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== 1 || rec.brain_id !== brainId || rec.worktree_id !== worktreeId) return false;
  const existing = parseRelocatedFrom(rec.relocated_from);
  const additions = [...parseRelocatedFrom(priorRoots), normOld].filter(p => p !== normCurrent);
  const merged = boundRelocatedFrom([...existing, ...additions]);
  if (merged.length === existing.length && merged.every((v, idx) => v === existing[idx])) return true;
  if (writePrivateRecord(file, JSON.stringify({ ...rec, relocated_from: merged }))) {
    flushDirectory(directory);
  }
  return true;
}
export interface BrainManagedRootEntry {
  root: string;
  worktree_id?: string;
  mode_epoch?: number;
  relocated_from?: string[];
  datastore?: boolean;
}
/** Reads validated v1 managed-root registry entries for `brainId` (fail-closed: skips invalid files). */
export function readBrainManagedRootEntries(brainId: string): BrainManagedRootEntry[] {
  if (!isRootBrainId(brainId)) return [];
  const directory = registryDirectory();
  let files: string[];
  try { files = readdirSync(directory).filter(file => file.startsWith(`${brainId}.`) && file.endsWith('.json')); }
  catch { // silent-read-ok: missing or unlistable registry returns no provenance entries so doctor fails closed
    return [];
  }
  const entries: BrainManagedRootEntry[] = [];
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, file), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.version !== 1 || rec.brain_id !== brainId || typeof rec.root !== 'string' || !isAbsolute(rec.root)) continue;
      const epoch = rec.mode_epoch === undefined ? undefined : Number(rec.mode_epoch);
      const relocatedFrom = parseRelocatedFrom(rec.relocated_from);
      entries.push({
        root: canonicalAncestorPath(rec.root),
        ...(typeof rec.worktree_id === 'string' ? { worktree_id: rec.worktree_id } : {}),
        ...(epoch !== undefined ? { mode_epoch: epoch } : {}),
        ...(relocatedFrom.length ? { relocated_from: relocatedFrom } : {}),
        ...(rec.datastore === true ? { datastore: true } : {}),
      });
    } catch { continue; }
  }
  return entries;
}
/**
 * #12084: moves managed-root registry records of a verified physical relocation
 * from `recorded` to `target`. Ensures the relocated target record exists on
 * disk before unlinking each obsolete `recorded` record (zero fencing gap),
 * preserves relocation provenance (`relocated_from`) on the target worktree
 * record, matches only records of `brainId` and `worktreeId` (or child source
 * records inside `recorded` without a different worktree id), never touches
 * datastore or foreign-brain records, and leaves unreadable files intact so
 * fail-closed registry readers still surface corruption.
 */
export function relocateManagedRootRecords(brainId: string, recorded: string, target: string, worktreeId: string): string[] {
  if (!isRootBrainId(brainId)) return [];
  const normRecorded = canonicalAncestorPath(recorded), normTarget = safeCanonical(target);
  if (normRecorded === normTarget) return [];
  const directory = registryDirectory();
  let files: string[];
  try { files = readdirSync(directory).filter(file => file.startsWith(`${brainId}.`) && file.endsWith('.json')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  interface RelocationCandidate {
    oldFile: string;
    raw: string;
    value: Record<string, unknown>;
    normRoot: string;
    nextRoot: string;
    nextFile: string;
    isParentWorktree: boolean;
  }
  const candidates: RelocationCandidate[] = [];
  for (const file of files) {
    const oldFile = join(directory, file);
    let raw: string, value: Record<string, unknown>;
    try {
      raw = readFileSync(oldFile, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      value = parsed as Record<string, unknown>;
    } catch { continue; }
    if (value.version !== 1 || value.brain_id !== brainId || value.datastore === true) continue;
    if (typeof value.root !== 'string' || !isAbsolute(value.root)) continue;
    if (value.worktree_id != null && value.worktree_id !== worktreeId) continue;
    const normRoot = normalizeRelativeToRecorded(value.root, normRecorded);
    if (!isSameOrUnder(normRecorded, normRoot) || (isSameOrUnder(normRecorded, normTarget) && isSameOrUnder(normTarget, normRoot))) continue;
    const rel = relative(normRecorded, normRoot);
    const nextRoot = rel === '' ? normTarget : join(normTarget, rel);
    if (nextRoot === normRoot) continue;
    const nextKey = createHash('sha256').update(nextRoot).digest('hex');
    const nextFile = join(directory, `${brainId}.${nextKey}.json`);
    if (nextFile === oldFile) continue;
    candidates.push({ oldFile, raw, value, normRoot, nextRoot, nextFile, isParentWorktree: typeof value.worktree_id === 'string' });
  }
  const readTargetRecord = (file: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      return rec.version === 1 && rec.brain_id === brainId ? rec : null;
    } catch { // silent-read-ok: missing or unreadable target record allows fresh target write
      return null;
    }
  };
  const removed: string[] = [];
  let changed = false;
  // Write parent worktree records BEFORE worktree_id:null alias/child records so a parent record
  // always wins on same-target collisions, and never overwrite an existing datastore or foreign-worktree record.
  const ordered = [...candidates].sort((a, b) => Number(b.isParentWorktree) - Number(a.isParentWorktree));
  const ready: RelocationCandidate[] = [];
  for (const item of ordered) {
    try {
      const existingRec = readTargetRecord(item.nextFile);
      if (existingRec) {
        if (existingRec.datastore === true) continue;
        if (existingRec.worktree_id != null && existingRec.worktree_id !== worktreeId) continue;
        if (!item.isParentWorktree && typeof existingRec.worktree_id === 'string') {
          // A bound worktree record already owns item.nextFile; keep it intact and only retire the stale alias/child.
          ready.push(item);
          continue;
        }
      }
      const migratedObj: Record<string, unknown> = { ...item.value, root: item.nextRoot, local_path: item.nextRoot };
      if (item.isParentWorktree) {
        const existingTarget = existingRec && existingRec.worktree_id === worktreeId ? parseRelocatedFrom(existingRec.relocated_from) : [];
        const existingOld = parseRelocatedFrom(item.value.relocated_from);
        migratedObj.relocated_from = boundRelocatedFrom([...existingOld, ...existingTarget, item.normRoot].filter(p => p !== item.nextRoot));
      }
      changed = writePrivateRecord(item.nextFile, JSON.stringify(migratedObj)) || changed;
      ready.push(item);
    } catch { continue; }
  }
  if (changed) { try { flushDirectory(directory); } catch { /* best-effort */ } }
  // Unlink child and same-root alias source records (worktree_id == null) BEFORE their parent worktree record
  // so any partial failure keeps the parent record for cleanupRetiredManagedMarkers to retry.
  const children = ready.filter(item => !item.isParentWorktree).sort((a, b) => b.normRoot.length - a.normRoot.length);
  const parents = ready.filter(item => item.isParentWorktree);
  const unlinkedChildren = new Set<string>();
  for (const child of children) {
    try {
      if (unlinkUnchangedRecord(child.oldFile, child.raw)) {
        unlinkedChildren.add(child.oldFile);
        removed.push(child.oldFile);
        changed = true;
      }
    } catch { continue; }
  }
  for (const parent of parents) {
    const ownedChildren = candidates.filter(c => !c.isParentWorktree && isSameOrUnder(parent.normRoot, c.normRoot));
    if (ownedChildren.some(c => !unlinkedChildren.has(c.oldFile))) continue;
    try {
      if (unlinkUnchangedRecord(parent.oldFile, parent.raw)) {
        removed.push(parent.oldFile);
        changed = true;
      }
    } catch { continue; }
  }
  if (changed) { try { flushDirectory(directory); } catch { /* best-effort */ } }
  return removed;
}
/** Available before connect, including while another process owns local PGLite. */
export function registeredManagedRoots(): string[] {
  return registeredManagedRootRecords().map(record => record.root);
}
/** The registry records with the source each root was recorded for (when the binding named one). */
export function registeredManagedRootRecords(verifyOwners = false, includeBrainId = verifyOwners): RegisteredManagedRootRecord[] {
  const directory = registryDirectory();
  let files: string[];
  try { files = readdirSync(directory); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    // GST-1623: an unlistable registry is a typed refusal, never a raw error.
    throw opError('writer_coordinator_required', 'Managed-root ownership records cannot be listed.',
      `gbrain could not read ${directory} (${code ?? 'unknown error'}), so it cannot tell which checkouts this brain manages and refuses the command. Fix the path's permissions for this user (or move aside a file standing where that directory belongs), then run the command again.`);
  }
  const records: RegisteredManagedRootRecord[] = [];
  for (const file of files.filter(file => file.endsWith('.json'))) {
    try {
      const path = join(directory, file);
      const value = verifyOwners ? readVerifiedRecord(path, false) : JSON.parse(readFileSync(path, 'utf8'));
      if (value.version !== 1 || typeof value.root !== 'string' || !isAbsolute(value.root)) throw new Error('invalid record');
      const rec: RegisteredManagedRootRecord = {
        root: recordedRootPath(value.root),
        ...(includeBrainId && typeof value.brain_id === 'string' ? { brain_id: value.brain_id } : {}),
        ...(typeof value.source_id === 'string' ? { source_id: value.source_id } : {}),
        ...(typeof value.source_incarnation === 'string' && value.source_incarnation.length > 0 ? { source_incarnation: value.source_incarnation } : {}),
        ...(typeof value.worktree_id === 'string' && value.worktree_id.length > 0 ? { worktree_id: value.worktree_id } : {}),
      };
      if (value.relative_path !== undefined && value.relative_path !== null) {
        rec.relative_path = typeof value.relative_path === 'string' ? value.relative_path : '';
      }
      if (value.relative_paths !== undefined && value.relative_paths !== null) {
        rec.relative_paths = Array.isArray(value.relative_paths) && value.relative_paths.length > 0 && value.relative_paths.every((p: unknown) => typeof p === 'string')
          ? value.relative_paths as string[]
          : [''];
      }
      records.push(rec);
    } catch (error) {
      const cause = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
      throw new OperationError('writer_coordinator_required', 'Managed-root ownership records are unreadable.',
        `gbrain could not read the managed-root record ${join(directory, file)} (${cause}). Repair the local persistence registry through writer administration before running filesystem maintenance.`);
    }
  }
  return records;
}
