/** Where custody may write: every path is resolved through its real parent folders first, then checked against the refusal list. */
import { existsSync, lstatSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { custodyError } from './errors.ts';
import { onReadOnlyDisk } from './key-file.ts';
import { safeFolder } from './owner-only.ts';

export interface DestinationRules {
  gbrainHome: string;
  /** Folders of encrypted files that can be outside the gbrain home. */
  stores: readonly string[];
  /** Files that hold a key, by path. */
  keyFiles: readonly string[];
  /** The machine key in use, which is one of them. */
  machineKeyFile?: string;
  /** Managed paths of the local install, local storage and every registered source, archived ones too. */
  reserved: readonly string[];
  /** False when the list of brain sources could not be read. */
  sourcesKnown: boolean;
  allowUnchecked?: boolean;
  allowGit?: boolean;
}

export interface Destination { path: string; existing: Stats | null }

const unsafe = (message: string, rule: string): never => { throw custodyError('custody_destination_unsafe', message, { detail: { rule } }); };

const statOrNull = (path: string, follow = true): Stats | null => {
  try { return follow ? statSync(path) : lstatSync(path); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; throw error; }
};

/** The real path of the nearest folder that exists, with what is still missing below it. */
export function resolveReal(path: string): string {
  let parent = resolve(path);
  const missing: string[] = [];
  while (!existsSync(parent) && dirname(parent) !== parent) { missing.unshift(basename(parent)); parent = dirname(parent); }
  return join(realpathSync(parent), ...missing);
}

function* ancestors(path: string): Generator<string> {
  for (let at = path; ; at = dirname(at)) { yield at; if (dirname(at) === at) return; }
}

/** True when `path` is `folder` or below it. Folders are compared by device and file number, so case and mounts don't hide one. */
export function isInside(path: string, folder: string): boolean {
  const real = resolveReal(folder);
  const target = statOrNull(real);
  for (const at of ancestors(path)) {
    if (at === real) return true;
    const stat = target && statOrNull(at);
    if (stat && target && stat.dev === target.dev && stat.ino === target.ino) return true;
  }
  return false;
}

/** The Git checkout that holds this path, found by looking for `.git` in parent folders. */
export function gitRootOf(path: string): string | null {
  for (const at of ancestors(dirname(path))) if (statOrNull(join(at, '.git'), false)) return at;
  return null;
}

const home = (): string => process.env.HOME || homedir();
export const inHomeFolder = (path: string): boolean => isInside(resolveReal(path), home());
/** Where a path that a credential describes is on this machine. */
export const nativePath = (path: string): string => path.startsWith('~/') ? join(home(), path.slice(2)) : path;

/** `/dev/shm` is memory-backed storage, not a device, so secrets that are meant to be short-lived may go there. */
const systemFolder = (path: string, kind: string): boolean => /^\/(?:dev|proc|sys)(?:\/|$)/.test(path) && !(kind !== 'backup' && kind !== 'machine_key' && /^\/dev\/shm\/./.test(path));

const USE = { secret: 'out', folder: 'out', key: 'recovery-out', machine_key: 'machine-key' } as const;

/**
 * `kind` decides which exceptions apply: neither key may ever go into a Git checkout, whatever the owner allows.
 * The caller creates the file exclusively, so nothing is overwritten between check and write. Only an encrypted backup may
 * go where another user could change a folder on the way.
 */
export function checkDestination(path: string, kind: 'secret' | 'key' | 'machine_key' | 'folder' | 'backup', rules: DestinationRules): Destination {
  if (!path || path === '-' || path.includes('\0')) unsafe('The output has to be a file path.', 'not_a_path');
  const absolute = resolve(path);
  if (systemFolder(absolute, kind)) unsafe('The output is in a system folder. Choose a new private path, for example in /dev/shm or in your home folder.', 'system_folder');
  // The host's own file: nobody in here can put another one in its place.
  const hosts = kind === 'machine_key' && onReadOnlyDisk(absolute);
  const parent = kind === 'backup' || hosts || process.platform === 'win32' ? resolveReal(dirname(absolute)) : safeFolder(dirname(absolute), USE[kind]);
  const real = join(parent, basename(absolute)), last = statOrNull(real, hosts);
  if (last?.isSymbolicLink()) unsafe('The output path is a symlink.', 'symlink');
  if (last && kind === 'folder' && !last.isDirectory()) unsafe('A file is at the path where the new folder would go. Name a folder that does not exist yet.', 'not_a_folder');
  if (last && kind !== 'folder' && !last.isFile()) unsafe('Something other than a regular file is at the output path.', 'not_regular');
  if (systemFolder(real, kind)) unsafe('The output is in a system folder. Choose a new private path, for example in /dev/shm or in your home folder.', 'system_folder');
  if (kind === 'backup') {
    if ([rules.gbrainHome, ...rules.stores].some(folder => isInside(real, folder))) unsafe('The output is inside the gbrain folder, which this backup is meant to outlive.', 'gbrain_folder');
    for (const key of rules.keyFiles) {
      if (existsSync(key) && dirname(resolveReal(key)) === dirname(real)) throw custodyError('custody_key_beside_backup', 'A recovery key file is in the folder where this backup would go.');
    }
    return { path: real, existing: last };
  }
  if (isInside(real, rules.gbrainHome)) unsafe('The output is inside the gbrain folder.', 'gbrain_folder');
  for (const key of rules.keyFiles) {
    if (kind === 'machine_key' && last && key === rules.machineKeyFile) continue;
    if (kind === 'machine_key' && key === rules.machineKeyFile && resolveReal(key) === real) {
      unsafe('The machine key in use belongs at this path, and no file is there. GBrain can\'t tell whether the key is lost or its disk just isn\'t there, so it makes no new key at this path. Put the file back, or name a new path with --machine-key <path>.', 'key_file');
    }
    const keyStat = statOrNull(key);
    if (resolveReal(key) === real || keyStat && last && keyStat.dev === last.dev && keyStat.ino === last.ino) unsafe('The output path is a key file.', 'key_file');
  }
  for (const folder of rules.reserved) if (isInside(real, folder)) unsafe('The output is inside a folder that gbrain reads, copies or manages.', 'managed_folder');
  const git = gitRootOf(real);
  if (git !== null) {
    if (kind === 'key' || kind === 'machine_key') unsafe('A key can never be written inside a Git checkout. Choose a path outside it; for the machine key use --machine-key <path>.', 'git_checkout');
    if (!rules.allowGit) unsafe('The output is inside a Git checkout, where it could be committed.', 'git_checkout');
  }
  if (!rules.sourcesKnown && !rules.allowUnchecked) {
    throw custodyError('custody_destination_unsafe', 'gbrain could not read the list of brain sources, so it cannot tell whether this path is inside one.', {
      next: 'Stop the program that holds the brain database and run the command again. If the owner is sure that the path is outside every brain source, --allow-unchecked-destination skips this check.',
      detail: { rule: 'sources_unknown' },
    });
  }
  return { path: real, existing: last };
}

/** Folders that sit directly in `path`, for an empty-folder test. */
export const isEmptyFolder = (path: string): boolean => readdirSync(path).length === 0;
