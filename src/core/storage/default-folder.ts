/**
 * Where `storage: { backend: 'local' }` without a `localPath` keeps files: the `storage` folder inside this gbrain's
 * own folder. Older versions used one shared folder under /tmp, which the operating system empties (#13751).
 */
import { existsSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireBootstrapLock } from '../bootstrap/lock.ts';
import { configDir } from '../config.ts';
import { StorageAlreadyExistsError } from '../storage.ts';
import { LocalStorage } from './local.ts';

const OLD_FOLDER = '/tmp/gbrain-storage';

export const defaultStorageFolder = (): string => join(configDir(), 'storage');

/** The old shared folder, when this user made it. Someone else's folder in /tmp is never read. */
function oldFolder(path: string): string | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isDirectory() && (typeof process.getuid !== 'function' || st.uid === process.getuid()) ? path : null;
}

/** The folder that holds the files of this configuration now: the old default until a write has brought it over. */
export function localStorageFolder(config: { localPath?: string }, old = OLD_FOLDER): string {
  if (config.localPath) return config.localPath;
  const folder = defaultStorageFolder();
  return existsSync(folder) ? folder : oldFolder(old) ?? folder;
}

/** One of the two default folders. While both are there, a delete takes the file out of the other one and out of an unfinished copy too. */
class DefaultLocalStorage extends LocalStorage {
  constructor(folder: string, private readonly others: string[]) {
    super(folder);
  }

  override async delete(path: string): Promise<void> {
    for (const folder of this.others) if (existsSync(folder)) await new LocalStorage(folder).delete(path);
    await super.delete(path);
  }
}

/** Brings over every file that is only in `from`, as a hard link where both are on one disk. The answer names what stayed behind. */
async function bringOver(from: string, to: string): Promise<string[]> {
  const old = new LocalStorage(from, { readOnly: true });
  const target = new LocalStorage(to);
  const failed: string[] = [];
  try {
    for (const { key } of await old.listWithMeta('')) {
      try {
        if (await target.exists(key)) continue;
        mkdirSync(dirname(join(to, key)), { recursive: true });
        try {
          linkSync(join(from, key), join(to, key));
        } catch {
          await target.uploadFile(key, join(from, key), undefined, undefined, { exclusive: true });
        }
      } catch (e) {
        if (!(e instanceof StorageAlreadyExistsError) && await old.exists(key)) failed.push(`${key} (${(e as Error).message})`);
      }
    }
  } catch (e) {
    failed.push((e as Error).message);
  }
  return failed;
}

/**
 * Opens the default folder. The first writable open fills an unfinished copy and renames it once it holds every file of
 * the old folder; until then the old folder stays in use, so no file is ever out of reach. The old folder stays as it
 * was, and a gbrain of an older version may still write to it, so every later open brings over what is only there.
 */
export async function openDefaultStorage(readOnly: boolean, old = OLD_FOLDER): Promise<LocalStorage> {
  if (readOnly) return new LocalStorage(localStorageFolder({}, old), { readOnly });
  const from = oldFolder(old);
  const folder = defaultStorageFolder();
  const partial = `${folder}.partial`;
  const warn = (failed: string[], use: string) => {
    if (failed.length) console.error(`[gbrain storage] ${failed.length} file(s) could not be copied from ${from} to ${folder}. ${use} The next file command tries again. First: ${failed[0]}`);
  };
  if (!from) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return new LocalStorage(folder);
  }
  if (!existsSync(folder)) {
    mkdirSync(dirname(folder), { recursive: true });
    const lock = await acquireBootstrapLock(dirname(folder)).catch(() => null);
    try {
      if (lock && !existsSync(folder)) {
        rmSync(partial, { recursive: true, force: true });
        mkdirSync(partial, { mode: 0o700 });
        const failed = await bringOver(from, partial);
        if (failed.length) rmSync(partial, { recursive: true, force: true });
        else renameSync(partial, folder);
        warn(failed, `gbrain goes on using ${from}.`);
      }
    } finally {
      lock?.release();
    }
    if (!existsSync(folder)) return new DefaultLocalStorage(from, [partial, folder]);
  }
  warn(await bringOver(from, folder), `They are still in ${from}, but gbrain can't open them.`);
  return new DefaultLocalStorage(folder, [from]);
}
