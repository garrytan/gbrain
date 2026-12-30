/**
 * The files of a brain that live outside its managed data paths: each source's folder and a local attachment store.
 * `backup create` copies them into the archive under managed paths of their own (`restored-sources/<source id>`,
 * `restored-attachments`), so the restore code, also that of an older gbrain, checks and writes them like any other managed
 * file. A source stays unconnected after a restore; `restoredSourceLines` says where its files are.
 *
 * Nothing here makes a backup fail: a file that cannot be read or does not fit is left out and named.
 */
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { AgentInstallError, checkedRelativePath, privateWrite } from '../agent-install/state.ts';
import type { GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { isHostAbsolutePath } from '../path-confine.ts';
import { isPhysicalRootMetadata } from '../persistence/root-metadata.ts';
import { BACKUP_ARCHIVE_MAX_BYTES, BACKUP_ARCHIVE_MAX_FILES, BACKUP_ARCHIVE_MAX_MANIFEST, isBackupArchiveFile, type ArchiveInput } from './archive.ts';
import { relativeBackupPath } from './quarantine.ts';
import { localStorageFolder } from '../storage/default-folder.ts';

const RESTORED_SOURCES = 'restored-sources';
const RESTORED_ATTACHMENTS = 'restored-attachments';
/** Files whose own path an archive cannot hold; `source_names` in the manifest has the path each gets back. */
const RESTORED_NAMES = 'restored-names';
/** Every checkout has them and they are no content, so they are not named one by one. */
const UNNAMED = new Set(['.git', 'node_modules', '.ds_store']);
const REBUILT_FOLDERS = new Set(['.cache', 'browser-profile', 'browser-profiles', 'chrome-profile', 'chromium-profile', '.mozilla']);
const NAMED_MAX = 20;
/** The manifest's room for the names of files left out, and for everything in it but the files. */
const LEFT_OUT_ROOM = 16 * 1024 * 1024, MANIFEST_ROOM = 28 * 1024 * 1024;
/** Disk space left free beside the archive, and what the archived configuration may grow by. */
const DISK_ROOM = 64 * 1024 * 1024, CONFIG_ROOM = 4096;
/** The longest path and name an archive gets for a source file: a restore adds its own folder in front, and some systems stop at 1,024 bytes. */
const PATH_MAX = 700, NAME_MAX = 255;
const CONNECT_DOCS = 'docs/guides/in-agent-setup.md#connect-the-restored-files';

export interface ArchivedSource { id: string; local_path: string | null; managed_relative_path: string | null; archived_files?: string }
/** Files the owner leaves out: the folders of these sources, or `'all'` for every source folder and the attachment store. */
export type SkippedSources = 'all' | readonly string[];
/** What a backup will hold, known before any source file is copied. */
export interface BackupSize { database: number; folders: Array<{ name: string; bytes: number }>; total: number; free: number; fits: boolean }
export interface SourceFileOptions { skipSources?: SkippedSources; onSize?: (size: BackupSize) => void }
export interface OutsideFiles {
  /** Managed paths to add to the archive's inventory. */
  managed: string[]; files: ArchiveInput[]; omitted: string[];
  /** Every file left out, by its folder and the reason, as far as the manifest has room; `omitted` names the first ones. */
  leftOut: Record<string, string[]>;
  /** Archived path -> the path the file gets back. */
  names: Record<string, string>;
  /** Where each source's files are in the archive. */
  sources: Record<string, string>;
  /** The configuration as the archive holds it: a local attachment store is at its place in the archive. */
  config: GBrainConfig;
}

interface Folder { label: string; real: string; to: string; left: Map<string, string[]> }
interface Found { folder: Folder; file: string; rel: string; size: number }
const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The files of `sources` and of the attachment store. `used` is what the archive holds without them, the configuration aside. */
export function collectOutsideFiles(options: {
  root: string; work: string; sources: readonly ArchivedSource[]; managedPaths: readonly string[]; config: GBrainConfig; used: ReadonlyArray<{ path: string; size: number }>;
  skip?: SkippedSources; onSize?: (size: BackupSize) => void;
  /** The `sync.repo_path` setting. */
  syncRepoPath?: string | null;
}): OutsideFiles {
  const { root, work, sources, managedPaths, config, skip = [], syncRepoPath } = options;
  const result: OutsideFiles = { managed: [], files: [], omitted: [], leftOut: {}, names: {}, sources: {}, config };
  // A default source without a folder of its own keeps its files in `sync.repo_path`, unless that is another source's folder, which is archived as that source's.
  const defaultPath = syncRepoPath && isHostAbsolutePath(syncRepoPath) && !sources.some(s => s.local_path && relativeBackupPath(s.local_path, syncRepoPath) !== null) ? syncRepoPath : null;
  const taken = [...managedPaths, ...[defaultPath, ...sources.map(s => s.local_path)].flatMap(path => (path && relativeBackupPath(root, path)) || [])].map(p => p.toLowerCase());
  /**
   * A free managed path. One that a source has as its own folder would come back connected, without the files left out here.
   * The number goes on the first folder, so a source connected at that whole folder leaves the next one free.
   */
  const freePath = (first: string, name?: string): string => {
    for (let n = 1; ; n++) {
      const path = [n === 1 ? first : `${first}-${n}`, ...(name === undefined ? [] : [name])].join('/'), key = path.toLowerCase();
      if (!taken.some(other => under(other, key) || under(key, other))) { taken.push(key); return path; }
    }
  };

  const visited = new Map(managedPaths.map(path => [join(root, path), path]));
  const found: Found[] = [], folders: Folder[] = [], skipped = new Set<string>();
  /** Returns where the folder's files are in the archive, or null when it cannot be read. `onlyTheRest` skips the folders in it that are archived already. */
  const add = (label: string, path: string, first: string, name?: string, onlyTheRest = false): string | null => {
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
    const folder: Folder = { label, real, to: freePath(first, name), left: new Map() };
    const before = found.length;
    folders.push(folder);
    walk(folder, real, '', { found, visited, skipped, onlyTheRest, home: join(root, '.gbrain'), work });
    if (!onlyTheRest || found.length > before) result.managed.push(folder.to);
    return folder.to;
  };

  const unconnected = readRestoredSources(root);
  // The shortest path first, so a folder inside another source's folder is archived once.
  const wanted = sources.filter(s => !s.managed_relative_path)
    .flatMap(s => { const path = s.local_path ?? (s.id === 'default' ? defaultPath : null) ?? (Object.hasOwn(unconnected, s.id) ? join(root, unconnected[s.id]!) : null); return path === null ? [] : [{ id: s.id, path }]; })
    .sort((a, b) => a.path.length - b.path.length);
  const configSize = Buffer.byteLength(JSON.stringify(config, null, 2)) + CONFIG_ROOM;
  const report = (): void => {
    const database = options.used.reduce((sum, f) => sum + f.size, configSize), { bavail, bsize } = statfsSync(work), free = bavail * bsize;
    const bytes = new Map(folders.map(folder => [folder, 0]));
    for (const { folder, size } of found) bytes.set(folder, bytes.get(folder)! + size);
    const sizes = [...bytes].map(([folder, size]) => ({ name: folder.label, bytes: size })), files = sizes.reduce((sum, f) => sum + f.bytes, 0), total = database + files;
    options.onSize?.({ database, folders: sizes.sort((a, b) => b.bytes - a.bytes), total, free, fits: total <= BACKUP_ARCHIVE_MAX_BYTES && database + 2 * files + DISK_ROOM <= free });
  };
  if (skip === 'all') {
    report();
    return withoutFiles(config, 'No source files and no local attachments from outside the managed folders are in this backup, because it was made with --no-source-files.');
  }
  const unknown = skip.filter(id => !wanted.some(s => s.id === id));
  if (unknown.length) {
    throw opError('invalid_params', `No source with a folder of its own is called ${unknown.join(', ')}, so --skip-source cannot leave it out. Nothing was written.`,
      wanted.length ? `Sources it can leave out: ${wanted.map(s => s.id).join(', ')}.` : 'This brain has no source with a folder outside its own data.');
  }
  const left = wanted.filter(s => skip.includes(s.id)).map(s => ({ ...s, real: existsSync(s.path) ? realpathSync(s.path) : s.path }));
  const storage = config.storage as { backend?: string; localPath?: string } | undefined;
  const storagePath = storage?.backend === 'local' ? localStorageFolder(storage) : null;
  const store = storagePath && existsSync(storagePath) ? realpathSync(storagePath) : null;
  // A folder in the attachment store stays in: pages of other sources can have their files there.
  for (const { real } of left) if (!store || (real !== store && !real.startsWith(store + sep))) skipped.add(real);
  for (const { id, path } of wanted) {
    if (skip.includes(id)) continue;
    const rel = relativeBackupPath(root, path);
    const managed = rel && managedPaths.some(p => under(rel, p)) ? rel : null;
    const to = managed ?? add(`External source ${id}`, path, RESTORED_SOURCES, folderName(id));
    if (to) result.sources[id] = to;
  }
  if (storagePath && store) {
    const rel = relativeBackupPath(root, storagePath);
    const to = rel && managedPaths.some(p => under(rel, p)) ? null : add('Local attachment storage', storagePath, RESTORED_ATTACHMENTS);
    if (to) result.config = { ...config, storage: { ...storage, localPath: join(root, to) } } as GBrainConfig;
  }
  // Whatever else an earlier restore put here stays in the next backup, whether or not anything still points at it.
  for (const name of readdirSync(root).sort()) {
    const first = /^(restored-(?:sources|attachments|names))(?:-\d+)?$/.exec(name)?.[1];
    if (first && !visited.has(join(root, name)) && !skipped.has(join(root, name)) && lstatSync(join(root, name)).isDirectory()) add(`Restored folder ${name}`, join(root, name), first, undefined, true);
  }

  for (const { id, path, real } of left) {
    const inside = visited.get(real);
    if (inside !== undefined || !skipped.has(real)) {
      if (inside !== undefined) result.sources[id] = inside;
      result.omitted.push(`--skip-source ${id}: ${path} is also the folder of another source or part of the local attachment storage. This option does not skip files when that other source or the attachment storage is backed up.`);
    } else result.omitted.push(`External source ${id}: ${path} (its files are not in this backup, because it was made with --skip-source ${id}).`);
  }
  report();

  const namesFolder = freePath(RESTORED_NAMES);
  copy(found, [...options.used, { path: 'config.json', size: configSize }], work, namesFolder, result);
  const filled = new Set<string>();
  for (const path of result.files.map(f => f.path.slice(6))) {
    for (let at = dirname(result.names[path] ?? path); at !== '.' && !filled.has(at); at = dirname(at)) filled.add(at);
  }
  // A folder of which nothing fits is not in the archive.
  for (const [id, to] of Object.entries(result.sources)) if (result.managed.some(p => under(to, p)) && !filled.has(to)) delete result.sources[id];
  const renamed = Object.keys(result.names).length;
  if (renamed) {
    result.managed.push(namesFolder);
    result.omitted.push(`${renamed} file(s) have a name that some systems refuse, or a very long path. This version of gbrain gives the names back; an older one leaves the files in ${namesFolder}, and source_names in the backup file has their names.`);
  }
  let room = LEFT_OUT_ROOM;
  for (const { label, real, left } of folders) {
    for (const [why, names] of left) {
      const listed = result.leftOut[`${label}, ${why}`] = names.filter(name => (room -= Buffer.byteLength(JSON.stringify(name)) + 1) > 0);
      result.omitted.push(`${label}: ${names.length} not in this backup from ${real}, ${why}: ${names.slice(0, NAMED_MAX).join(', ')}${names.length > NAMED_MAX
        ? ` and ${names.length - NAMED_MAX} more; source_files_left_out in the backup file lists ${listed.length === names.length ? 'all' : `the first ${listed.length}`} of them` : ''}.`);
    }
  }
  return result;
}

const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const folderName = (id: string): string => /^[A-Za-z0-9_-]{1,64}$/.test(id) && isArchivePath(id) ? id : `source-${shortHash(id)}`;
function leave(folder: Folder, why: string, rel: string): void {
  const names = folder.left.get(why);
  if (names) names.push(rel); else folder.left.set(why, [rel]);
}

function walk(folder: Folder, dir: string, rel: string, state: { found: Found[]; visited: Map<string, string>; skipped: ReadonlySet<string>; onlyTheRest: boolean; home: string; work: string }): void {
  const unreadable = (at: string, error: unknown): void => leave(folder, 'unreadable', `${at} (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch (error) { unreadable(rel, error); return; }
  // A folder under a name the archive cannot hold is no place to point another source at.
  const to = rel ? `${folder.to}/${rel}` : folder.to;
  if (isArchivePath(to)) state.visited.set(dir, to);
  for (const name of names) {
    const file = join(dir, name), at = rel ? `${rel}/${name}` : name;
    // The brain itself and this backup's own work folder.
    if (file === state.home || file === state.work || state.skipped.has(file) || isPhysicalRootMetadata(name) || (state.onlyTheRest && state.visited.has(file))) continue;
    try {
      const stat = lstatSync(file), lower = name.toLowerCase();
      if (UNNAMED.has(lower)) continue;
      if (stat.isDirectory()) {
        if (REBUILT_FOLDERS.has(lower)) leave(folder, 'cache or browser profile', at);
        else if (/^\.gbrain-backup-[A-Za-z0-9]{6}$/.test(name) && ['database.tar', 'snapshot-1', 'source-files', 'config.json'].some(made => existsSync(join(file, made)))) leave(folder, 'work folder of an unfinished backup', at);
        else walk(folder, file, at, state);
      } else if (!stat.isFile()) leave(folder, 'links and special files', at);
      else if (lower.endsWith('.gbrain-backup') || isBackupArchiveFile(file)) leave(folder, 'previous GBrain backup archive', at);
      else state.found.push({ folder, file, rel: at, size: stat.size });
    } catch (error) { unreadable(at, error); }
  }
}

/** Copies the files beside the database dump, so one that changes later cannot spoil the archive. Notes first, then the smallest. */
function copy(found: Found[], used: ReadonlyArray<{ path: string; size: number }>, work: string, namesFolder: string, result: OutsideFiles): void {
  const inventoryBytes = (path: string, own = ''): number => Buffer.byteLength(JSON.stringify(own ? [path, path, own] : path)) + 150;
  const usedBytes = used.reduce((sum, f) => sum + f.size, 0);
  let bytes = BACKUP_ARCHIVE_MAX_BYTES - usedBytes, files = BACKUP_ARCHIVE_MAX_FILES - used.length;
  let manifest = BACKUP_ARCHIVE_MAX_MANIFEST - MANIFEST_ROOM - used.reduce((sum, f) => sum + inventoryBytes(f.path), 0);
  // The archive still needs room for everything in it, and each copy is on the disk twice until it is written.
  const { bavail, bsize } = statfsSync(work);
  bytes = Math.min(bytes, Math.floor((bavail * bsize - usedBytes - DISK_ROOM) / 2));
  const copies = join(work, 'source-files');
  mkdirSync(copies, { mode: 0o700 });
  const paths = new ArchivePaths();
  const rank = (f: Found): number => /\.mdx?$/i.test(f.rel) ? 0 : 1;
  for (const { folder, file, rel, size } of [...found].sort((a, b) => rank(a) - rank(b) || a.size - b.size)) {
    const own = `${folder.to}/${rel}`;
    const path = paths.claim(own) ? own : `${namesFolder}/${shortHash(own)}-${rel.slice(rel.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9._-]/g, '_').slice(-60).replace(/\.+$/, '')}`;
    const entry = inventoryBytes(path, path === own ? '' : own);
    const tooBig = (): void => leave(folder, 'over the room left in the archive or on the disk', rel);
    if (size > bytes || files < 1 || entry > manifest) { tooBig(); continue; }
    const to = join(copies, String(result.files.length));
    try {
      copyFileSync(file, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const copied = lstatSync(to).size;
      if (copied > bytes) { rmSync(to); tooBig(); continue; }
      bytes -= copied; files--; manifest -= entry;
      result.files.push({ path: `files/${path}`, file: to });
      if (path !== own) result.names[path] = own;
    } catch (error) {
      rmSync(to, { force: true });
      leave(folder, 'unreadable', `${rel} (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }
}

/** Writes the archive with the outside files, or without them when the disk refuses the larger file. */
export async function publishWithOutside<T>(outside: OutsideFiles, work: string, config: GBrainConfig, publish: (outside: OutsideFiles) => Promise<T>): Promise<T> {
  try { return await publish(outside); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!outside.files.length || !['EFBIG', 'ENOSPC', 'EDQUOT'].includes(code)) throw error;
    rmSync(join(work, 'source-files'), { recursive: true, force: true });
    return publish(withoutFiles(config, `No source files and no local attachments from outside the managed folders are in this backup: the disk refused the archive with them (${code}). Back up again to a disk with more room, or leave large folders out with --skip-source <id>: ${outside.managed.join(', ')}.`));
  }
}

const withoutFiles = (config: GBrainConfig, why: string): OutsideFiles => ({ managed: [], files: [], omitted: [why], leftOut: {}, names: {}, sources: {}, config });

function isArchivePath(path: string): boolean {
  if (Buffer.byteLength(path) > PATH_MAX || path.split('/').some(part => Buffer.byteLength(part) > NAME_MAX)) return false;
  try { checkedRelativePath(path); return true; } catch { return false; }
}

/** The paths an archive accepts together: two that differ only in case or accent form cannot both be in it. */
class ArchivePaths {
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

/** Gives files their own names back in the unpacked archive. Returns the paths and managed paths it then holds; a name this machine refuses keeps the archived one and is named. */
export function giveBackNames(files: string, paths: readonly string[], managed: readonly string[], names: Record<string, string>): { paths: string[]; managed: string[]; notices: string[] } {
  const notices: string[] = [];
  const result = paths.map(path => {
    const own = Object.hasOwn(names, path) ? names[path]! : undefined;
    if (own === undefined) return path;
    // Only a file straight in the names folder may move, so no folder is left empty for Git to take as part of a repository.
    const folder = /^restored-names(?:-\d+)?\/[^/]+$/.test(path) ? managed.find(p => own.startsWith(`${p}/`)) : undefined;
    const parts = own.split('/'), target = resolve(files, ...parts);
    const missing = parts.map((_, i) => join(files, ...parts.slice(0, i + 1))).slice(0, -1).find(at => !existsSync(at));
    try {
      if (process.platform === 'win32' || folder === undefined || own.includes('\0') || parts.some(p => !p || p === '.' || p === '..') || !target.startsWith(resolve(files, folder) + sep) || existsSync(target)) throw new Error('refused');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(join(files, path), target);
      return own;
    } catch {
      // An empty folder left behind could turn the folder around it into a Git repository (restored-files.ts).
      if (missing?.startsWith(resolve(files) + sep) && existsSync(missing)) rmSync(missing, { recursive: true, force: true });
      notices.push(`Restored ${path} under this name: this machine cannot hold its own name, ${JSON.stringify(own)}.`);
      return path;
    }
  });
  const emptied = managed.filter(p => paths.some(path => under(path, p)) && !result.some(path => under(path, p)));
  for (const path of emptied) rmSync(join(files, path), { recursive: true, force: true });
  return { paths: result, managed: managed.filter(p => !emptied.includes(p)), notices };
}

const recordPath = (home: string): string => join(home, 'restored-sources.json');

/** Remembers where the files of each unconnected source are, so the next backup finds them. */
export function recordRestoredSources(home: string, sources: readonly ArchivedSource[], managed: readonly string[]): void {
  const record = Object.fromEntries(unconnectedSources(sources, managed));
  if (Object.keys(record).length) privateWrite(recordPath(home), JSON.stringify(record, null, 2) + '\n');
}

function readRestoredSources(root: string): Record<string, string> {
  try {
    const record = JSON.parse(readFileSync(recordPath(join(root, '.gbrain')), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && isArchivePath(entry[1])));
  // silent-read-ok: a brain that was never restored has no record; the folders of an unreadable one are still archived by name
  } catch { return {}; }
}

/** The sources a restore leaves unconnected, each with the archived path of its files. */
function unconnectedSources(sources: readonly ArchivedSource[], managed: readonly string[]): Array<[string, string]> {
  return sources.flatMap(({ id, managed_relative_path, archived_files: at }) => managed_relative_path || typeof at !== 'string' || !managed.some(p => under(at, p)) ? [] : [[id, at] as [string, string]]);
}

/** Where the restored files of each unconnected source are. */
export function restoredSourceLines(sources: readonly ArchivedSource[], managed: readonly string[], root: string, purged: boolean): string[] {
  const lines = unconnectedSources(sources, managed).map(([id, at]) => `Source ${id}: its files from the backup are in ${join(root, at)}, not connected yet. To connect them: ${CONNECT_DOCS}.`);
  return lines.length && purged ? [...lines, 'Pages were purged after this backup was made. Their files can still be in these folders: remove them before you connect a folder.'] : lines;
}
