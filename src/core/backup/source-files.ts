/**
 * The files of a brain that live outside its managed data paths: each source's folder and a local attachment store.
 * `backup create` copies them into the archive under managed paths of their own (`restored-sources/<source id>`,
 * `restored-attachments`), so the restore code, also that of an older gbrain, checks and writes them like any other managed
 * file. A source stays detached after a restore; `restoredSourceLines` says where its files are.
 *
 * Nothing here makes a backup fail: a file that cannot be read or does not fit is left out and named in `omitted`.
 */
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, type Stats } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { AgentInstallError, checkedRelativePath } from '../agent-install/state.ts';
import { isPhysicalRootMetadata } from '../persistence/root-metadata.ts';
import { BACKUP_ARCHIVE_MAX_BYTES, BACKUP_ARCHIVE_MAX_FILES, BACKUP_ARCHIVE_MAX_MANIFEST, type ArchiveInput } from './archive.ts';
import { relativeBackupPath } from './quarantine.ts';

const RESTORED_SOURCES = 'restored-sources';
const RESTORED_ATTACHMENTS = 'restored-attachments';
/** Files whose own name an archive path cannot hold; `source_names` in the manifest has the name each gets back. */
const RENAMED = '.renamed-by-backup';
/** Ordinary folder names in someone's notes, though a managed tree leaves them out. */
const KEPT_FOLDERS = new Set(['cache', 'caches', 'backup', 'backups']);
/** Every checkout has them and they are no content, so they are not named one by one. */
const UNNAMED = new Set(['.git', 'node_modules', '.ds_store']);
const NAMED_MAX = 20;
const CONNECT_DOCS = 'docs/guides/in-agent-setup.md#connect-the-restored-files';
/** Room for the rest of the manifest, and disk space left free beside the archive. */
const MANIFEST_ROOM = 1024 * 1024, DISK_ROOM = 64 * 1024 * 1024;

export interface ArchivedSource { id: string; local_path: string | null; managed_relative_path: string | null; archived_files?: string }
export interface SourceFiles {
  /** Managed paths to add to the archive's inventory. */
  managed: string[]; files: ArchiveInput[]; omitted: string[];
  /** Archived path -> the file's own path in its folder, for a name the archive cannot hold. */
  names: Record<string, string>;
  /** Where each source's files are in the archive. */
  sources: Record<string, string>;
  /** Where the local attachment store is in the archive. */
  storage: string | null;
}

interface Folder { label: string; real: string; to: string; left: Map<string, string[]> }
interface Found { folder: Folder; file: string; rel: string; size: number }

export function collectSourceFiles(options: {
  root: string; work: string; sources: readonly ArchivedSource[]; managedPaths: readonly string[]; storagePath: string | null;
  /** What the archive holds without these files. */
  used: ReadonlyArray<{ path: string; size: number }>;
  exclusion: (file: string, name: string, stat: Stats) => string | null;
}): SourceFiles {
  const { root, work, sources, managedPaths } = options;
  const result: SourceFiles = { managed: [], files: [], omitted: [], names: {}, sources: {}, storage: null };
  const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);
  const taken = [...managedPaths, ...sources.flatMap(s => (s.local_path && relativeBackupPath(root, s.local_path)) || [])].map(p => p.toLowerCase());
  /** A free managed path. One that a source has as its own folder would come back connected, without the files left out here. */
  const freePath = (wanted: string): string => {
    for (let n = 1; ; n++) {
      const path = n === 1 ? wanted : `${wanted}-${n}`;
      if (!taken.some(other => under(other, path.toLowerCase()) || under(path.toLowerCase(), other))) { taken.push(path.toLowerCase()); return path; }
    }
  };

  const visited = new Map<string, string>();
  const found: Found[] = [], folders: Folder[] = [];
  /** Returns where the folder's files are in the archive, or null when it cannot be read. */
  const add = (label: string, path: string, wanted: string): string | null => {
    let real: string;
    try {
      real = realpathSync(path);
      if (!lstatSync(real).isDirectory()) throw new Error('not a folder');
      readdirSync(real);
    } catch (error) {
      result.omitted.push(`${label}: ${path} (its files are not in this backup: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the folder is not on this machine' : (error as NodeJS.ErrnoException).code ?? (error as Error).message}).`);
      return null;
    }
    const inside = visited.get(real);
    if (inside !== undefined) return inside;
    const folder: Folder = { label, real, to: freePath(wanted), left: new Map() };
    folders.push(folder);
    result.managed.push(folder.to);
    walk(folder, real, '', { found, visited, exclusion: options.exclusion, home: join(root, '.gbrain'), work });
    return folder.to;
  };

  // The shortest path first, so a folder inside another source's folder is archived once.
  const wanted = sources.filter(s => !s.managed_relative_path).map(s => {
    const known = join(root, RESTORED_SOURCES, folderName(s.id));
    // The files of a source that an earlier restore detached stay in the next backup.
    return { id: s.id, path: s.local_path ?? (existsSync(known) ? known : null) };
  }).filter((s): s is { id: string; path: string } => s.path !== null).sort((a, b) => a.path.length - b.path.length);
  for (const { id, path } of wanted) {
    const rel = relativeBackupPath(root, path);
    const managed = rel && managedPaths.some(p => under(rel, p)) ? rel : null;
    const to = managed ?? add(`External source ${id}`, path, `${RESTORED_SOURCES}/${folderName(id)}`);
    if (to) result.sources[id] = to;
  }
  if (options.storagePath && existsSync(options.storagePath)) {
    const rel = relativeBackupPath(root, options.storagePath);
    if (!rel || !managedPaths.some(p => under(rel, p))) result.storage = add('Local attachment storage', options.storagePath, RESTORED_ATTACHMENTS);
  }

  copy(found, options.used, work, result);
  for (const { label, real, left } of folders) {
    for (const [why, names] of left) result.omitted.push(`${label}: ${names.length} not in this backup from ${real}, ${why}: ${names.slice(0, NAMED_MAX).join(', ')}${names.length > NAMED_MAX ? ` and ${names.length - NAMED_MAX} more` : ''}.`);
  }
  return result;
}

const folderName = (id: string): string => /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : `source-${shortHash(id)}`;
const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
function leave(folder: Folder, why: string, rel: string): void {
  const names = folder.left.get(why);
  if (names) names.push(rel); else folder.left.set(why, [rel]);
}

function walk(folder: Folder, dir: string, rel: string, state: { found: Found[]; visited: Map<string, string>; exclusion: (file: string, name: string, stat: Stats) => string | null; home: string; work: string }): void {
  const unreadable = (at: string, error: unknown): void => leave(folder, 'unreadable', `${at} (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch (error) { unreadable(rel, error); return; }
  // A folder under a name the archive cannot hold is no place to point another source at.
  const to = rel ? `${folder.to}/${rel}` : folder.to;
  if (isArchivePath(to)) state.visited.set(dir, to);
  for (const name of names) {
    const file = join(dir, name), at = rel ? `${rel}/${name}` : name;
    // The brain itself, and this or an interrupted backup's own work folder.
    if (file === state.home || file === state.work || name.startsWith('.gbrain-backup-') || isPhysicalRootMetadata(name)) continue;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() && !stat.isDirectory()) { leave(folder, 'links and special files', at); continue; }
      const lower = name.toLowerCase();
      if (UNNAMED.has(lower)) continue;
      const why = stat.isDirectory() && KEPT_FOLDERS.has(lower) ? null : state.exclusion(file, lower, stat);
      if (why) leave(folder, why, at);
      else if (stat.isDirectory()) walk(folder, file, at, state);
      else state.found.push({ folder, file, rel: at, size: stat.size });
    } catch (error) { unreadable(at, error); }
  }
}

/** Copies the files beside the database dump, so one that changes later cannot spoil the archive. Notes first, then the smallest. */
function copy(found: Found[], used: ReadonlyArray<{ path: string; size: number }>, work: string, result: SourceFiles): void {
  const inventoryBytes = (path: string, own = ''): number => Buffer.byteLength(JSON.stringify([path, path, own])) + 100;
  const usedBytes = used.reduce((sum, f) => sum + f.size, 0);
  let bytes = BACKUP_ARCHIVE_MAX_BYTES - usedBytes, files = BACKUP_ARCHIVE_MAX_FILES - used.length;
  let manifest = BACKUP_ARCHIVE_MAX_MANIFEST - MANIFEST_ROOM - used.reduce((sum, f) => sum + inventoryBytes(f.path), 0);
  // The archive still needs room for everything in it, and each copy is on the disk twice until it is written.
  const { bavail, bsize } = statfsSync(work);
  bytes = Math.min(bytes, Math.floor((bavail * bsize - usedBytes - DISK_ROOM) / 2));
  const copies = join(work, 'source-files');
  mkdirSync(copies, { mode: 0o700 });
  const names = new ArchiveNames();
  const rank = (f: Found): number => /\.mdx?$/i.test(f.rel) ? 0 : 1;
  for (const { folder, file, rel, size } of [...found].sort((a, b) => rank(a) - rank(b) || a.size - b.size)) {
    let path = `${folder.to}/${rel}`;
    if (!names.claim(path)) {
      path = `${folder.to}/${RENAMED}/${shortHash(rel)}-${rel.slice(rel.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9._-]/g, '_').slice(-60).replace(/\.+$/, '')}`;
      names.claim(path);
      result.names[path] = rel;
    }
    const entry = inventoryBytes(path, result.names[path]);
    const tooBig = (): void => { delete result.names[path]; leave(folder, 'over the room left in the archive or on the disk', rel); };
    if (size > bytes || files < 1 || entry > manifest) { tooBig(); continue; }
    const to = join(copies, String(result.files.length));
    try {
      copyFileSync(file, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const copied = lstatSync(to).size;
      if (copied > bytes) { rmSync(to); tooBig(); continue; }
      bytes -= copied; files--; manifest -= entry;
      result.files.push({ path: `files/${path}`, file: to });
    } catch (error) {
      rmSync(to, { force: true });
      delete result.names[path];
      leave(folder, 'unreadable', `${rel} (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }
}

function isArchivePath(path: string): boolean {
  try { checkedRelativePath(path); return true; } catch { return false; }
}

/** The paths an archive accepts together: two that differ only in case or accent form cannot both be in it. */
class ArchiveNames {
  private readonly known = new Map<string, string>();
  claim(path: string): boolean {
    if (!isArchivePath(path)) return false;
    const parts = path.split('/');
    const steps = parts.map((_, i) => { const at = parts.slice(0, i + 1).join('/'); return [at.normalize('NFC').toLowerCase(), i < parts.length - 1 ? `${at}/` : at] as const; });
    if (steps.some(([key, at], i) => { const previous = this.known.get(key); return previous !== undefined && (previous !== at || i === steps.length - 1); })) return false;
    for (const [key, at] of steps) this.known.set(key, at);
    return true;
  }
}

/** Refuses an inventory of names that is not one. */
export function checkedSourceNames(input: unknown): Record<string, string> {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.values(input).some(own => typeof own !== 'string')) throw new AgentInstallError('invalid_backup', 'Invalid file name inventory.');
  return input as Record<string, string>;
}

/** Gives files their own names back in the unpacked archive. Returns the paths it then holds; a name this machine refuses keeps the archived one and is named. */
export function giveBackNames(files: string, paths: readonly string[], managed: readonly string[], names: Record<string, string>): { paths: string[]; notices: string[] } {
  const notices: string[] = [], kept = new Set<string>();
  const result = paths.map(path => {
    const own = Object.hasOwn(names, path) ? names[path] : undefined;
    const folder = own === undefined ? undefined : managed.find(p => path.startsWith(`${p}/${RENAMED}/`));
    if (own === undefined || folder === undefined) return path;
    const parts = own.split('/');
    const base = resolve(files, folder), target = resolve(base, ...parts);
    try {
      if (process.platform === 'win32' || own.includes('\0') || parts.some(p => !p || p === '.' || p === '..') || !target.startsWith(base + sep) || existsSync(target)) throw new Error('refused');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(join(files, path), target);
      return `${folder}/${own}`;
    } catch { kept.add(folder); notices.push(`Restored ${path} under this name: this machine cannot hold its own name, ${JSON.stringify(own)}.`); return path; }
  });
  for (const folder of managed) {
    const renamed = join(files, folder, RENAMED);
    if (!kept.has(folder) && existsSync(renamed) && !readdirSync(renamed).length) rmdirSync(renamed);
  }
  return { paths: result, notices };
}

/** Where the restored files of each detached source are. */
export function restoredSourceLines(sources: readonly ArchivedSource[], managed: readonly string[], root: string, purged: boolean): string[] {
  const lines = sources.flatMap(({ id, managed_relative_path, archived_files: at }) => {
    if (managed_relative_path || typeof at !== 'string' || !managed.some(p => at === p || at.startsWith(`${p}/`))) return [];
    return [`Source ${id}: its files from the backup are in ${join(root, at)}, not connected yet. To connect them: ${CONNECT_DOCS}.`];
  });
  return lines.length && purged ? [...lines, 'Pages were purged after this backup was made. Their files can still be in these folders: remove them before you connect a folder.'] : lines;
}
