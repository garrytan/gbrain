/**
 * The daily backup of a brain on the opt-in rust-next engine: whether it's wanted, where it goes, and how old the newest one is. Both settings are in
 * config.json, under `backup`. The folder is the engine's own (`gbrain-records/src/backups.rs`): of it only the first line of a list is read here.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { parseBoolKnob } from '../search/mode.ts';

export const BACKUP_SETTINGS = ['backup.daily', 'backup.folder'];
const DAY = 24 * 3_600_000;
/** One that was due and didn't come. The machine may have been off for a night. */
const LATE = 2 * DAY;

export interface BackupSettings { daily: boolean; folder: string; /** Whether somebody chose the folder. */ chosen: boolean }

export function readBackupSetting(key: string, value: unknown): { value: string | boolean } | { problem: string; example: string } {
  if (key === 'backup.daily') {
    const daily = parseBoolKnob(String(value));
    return daily === undefined ? { problem: `backup.daily must be true or false (got '${String(value)}').`, example: 'false' } : { value: daily };
  }
  return typeof value === 'string' && isAbsolute(value) ? { value } : { problem: `backup.folder must be the whole path of a folder (got '${String(value)}').`, example: '/Volumes/disk/brain-backups' };
}

export function backupSettings(config: GBrainConfig, dir: string): BackupSettings {
  const given = config.backup as { daily?: unknown; folder?: unknown } | undefined;
  const read = (key: string, value: unknown) => {
    if (value === undefined || value === null) return undefined;
    const it = readBackupSetting(key, value);
    if ('problem' in it) throw opError('config_error', it.problem, `Correct it with \`gbrain config set ${key} ${it.example}\`, or take it out with \`gbrain config unset ${key}\`.`);
    return it.value;
  };
  const folder = read('backup.folder', given?.folder) as string | undefined;
  return { daily: read('backup.daily', given?.daily) !== false, folder: folder ?? `${dir}-backups`, chosen: folder !== undefined };
}

/** A source whose commits a backup lacks. `last_in`: the newest one that has them. `is_over`: it's archived, its folder is gone and `last_in` has all that was ever read of it, so that is no trouble. */
export interface NotInIt { source: string; why: string; last_in?: string | null; is_over?: boolean }
export const notInIt = ({ source, why, last_in }: NotInIt) => `The commits of ${source} aren't in the backup, so a restore brings back its pages and facts, but neither its history nor its other files: ${why}${last_in ? ` (the last backup with its commits is ${last_in}, and it stays until a newer one has them)` : ''}`;

/** The first line of a list: what the backup is of. */
function head(file: string): { line?: string; at?: number; about?: { without?: NotInIt[] } } | null {
  const fd = openSync(file, 'r');
  try {
    const parts: Buffer[] = [];
    for (let at = 0; ; ) {
      const part = Buffer.alloc(64 << 10), n = readSync(fd, part, 0, part.length, at), end = part.subarray(0, n).indexOf(10);
      parts.push(part.subarray(0, end < 0 ? n : end));
      if (end >= 0 || n === 0) break;
      at += n;
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  // silent-read-ok: a damaged list is no backup; the engine names it in `gbrain engine backup --list`.
  } catch { return null; } finally { closeSync(fd); }
}
/** When the newest backup of this brain on this machine was made, and what it lacks, or `null`. Another machine's brain can have the same folder. */
function newestBackup(dir: string, folder: string): { at: number; without: NotInIt[] } | null {
  const text = <T>(read: () => T, none: T): T => { try { return read(); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return none; throw e; } };
  const line = text(() => readFileSync(join(dir, 'restored-as'), 'utf8'), '');
  for (const name of text(() => readdirSync(folder), [] as string[]).filter(f => f.endsWith('.backup')).sort().reverse()) {
    const it = text(() => head(join(folder, name)), null);
    if (it?.line === line && typeof it.at === 'number') return { at: it.at * 1000, without: it.about?.without ?? [] };
  }
  return null;
}
export const isDue = (config: GBrainConfig, dir: string, now = Date.now()): boolean => {
  const { daily, folder } = backupSettings(config, dir);
  return daily && now - (newestBackup(dir, folder)?.at ?? 0) >= DAY;
};

const age = (ms: number) => { const hours = Math.max(0, Math.floor(ms / 3_600_000)); return hours < 1 ? 'less than an hour' : hours < 48 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${Math.floor(hours / 24)} days`; };
const onOneDisk = (dir: string, folder: string) => statSync(dir).dev === statSync(folder).dev;

/** One sentence on how it stands with the backups of this brain. `late`: there should be a newer one. `newest`: when that was made. `lacks`: what a restore from it couldn't bring back. */
export function aboutBackups(config: GBrainConfig, dir: string, now = Date.now()): { says: string; late: boolean; off: boolean; newest: number; lacks: string[] } {
  const { daily, folder } = backupSettings(config, dir);
  const it = newestBackup(dir, folder), newest = it?.at ?? 0, lacks = (it?.without ?? []).filter(w => !w.is_over).map(notInIt);
  const late = daily && now - newest >= LATE;
  const how = late ? '; `gbrain autopilot --install` makes one each day, and `gbrain engine backup` makes one now' : daily ? '' : '; none is made by itself, because backup.daily is off';
  if (!it) return { says: `There is no backup of this brain in ${folder}${how}`, late, off: !daily, newest, lacks };
  const lost = onOneDisk(dir, folder) ? `, on the same disk as the brain, so it wouldn't survive the loss of that disk (\`gbrain config set backup.folder <folder>\` names another)` : '';
  return { says: `The newest backup of this brain is ${age(now - newest)} old and is in ${folder}${lost}${how}`, late, off: !daily, newest, lacks };
}

/** A folder that somebody chose and that isn't there is on a disk that isn't there now. Made anew, it would fill the wrong one. */
export function checkFolder({ folder, chosen }: BackupSettings): void {
  const isThere = (at: string) => statSync(at, { throwIfNoEntry: false })?.isDirectory() === true;
  if (chosen && !isThere(folder)) throw opError('config_error', `The folder for backups, ${folder}, isn't there. No backup was made.`, 'Attach the disk that it\'s on, make the folder, or choose another with `gbrain config set backup.folder <folder>`.');
  if (!isThere(dirname(folder))) throw opError('config_error', `${dirname(folder)} isn't there, so the folder for backups can't be made in it.`, 'Name a folder in one that is there.');
}
