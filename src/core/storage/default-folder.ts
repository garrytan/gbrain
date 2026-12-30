/**
 * Where `storage: { backend: 'local' }` without a `localPath` keeps files: the `storage` folder inside this gbrain's
 * own folder. Older versions used one shared folder under /tmp, which the operating system empties (#13751).
 */
import { existsSync, linkSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

/**
 * The default folder. The old one stays as it was, and a gbrain of an older version may still write to it, so every
 * open brings over what is only there, and a delete takes the file out of both.
 */
class DefaultLocalStorage extends LocalStorage {
  constructor(folder: string, private readonly old: LocalStorage | null) {
    super(folder);
  }

  override async delete(path: string): Promise<void> {
    await this.old?.delete(path);
    await super.delete(path);
  }

  async bringOver(oldPath: string): Promise<void> {
    if (!this.old) return;
    const failed: string[] = [];
    for (const { key } of await this.old.listWithMeta('')) {
      try {
        if (await this.exists(key)) continue;
        const from = join(oldPath, key);
        const to = join(defaultStorageFolder(), key);
        mkdirSync(dirname(to), { recursive: true });
        try {
          linkSync(from, to);
        } catch {
          await this.uploadFile(key, from, undefined, undefined, { exclusive: true });
          if (!await this.old.exists(key)) await super.delete(key);
        }
      } catch (e) {
        if (!(e instanceof StorageAlreadyExistsError) && await this.old.exists(key)) failed.push(`${key} (${(e as Error).message})`);
      }
    }
    if (failed.length) {
      console.error(`[gbrain storage] ${failed.length} file(s) could not be copied from ${oldPath} to ${defaultStorageFolder()}, so gbrain can't open them. They are still in ${oldPath}, and the next file command tries again. First: ${failed[0]}`);
    }
  }
}

export async function openDefaultStorage(readOnly: boolean, old = OLD_FOLDER): Promise<LocalStorage> {
  if (readOnly) return new LocalStorage(localStorageFolder({}, old), { readOnly });
  const from = oldFolder(old);
  mkdirSync(defaultStorageFolder(), { recursive: true, mode: 0o700 });
  const storage = new DefaultLocalStorage(defaultStorageFolder(), from ? new LocalStorage(from, { readOnly: true }) : null);
  if (from) await storage.bringOver(from);
  return storage;
}
