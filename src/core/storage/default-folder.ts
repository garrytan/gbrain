/**
 * Where `storage: { backend: 'local' }` without a `localPath` keeps files: the `storage` folder inside this gbrain's
 * own folder. Older versions used one shared folder under /tmp, which the operating system empties (#13751).
 */
import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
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

/** The folder that holds the files of this configuration: the old default until the first writable open made the new one. */
export function localStorageFolder(config: { localPath?: string }, old = OLD_FOLDER): string {
  if (config.localPath) return config.localPath;
  const folder = defaultStorageFolder();
  return existsSync(folder) ? folder : oldFolder(old) ?? folder;
}

/**
 * The new folder while the old one is still there. Writes go to the new one. A read finds a file wherever it is, so a file
 * that is not copied yet, or that an older gbrain wrote since, is never out of reach. A delete takes out both copies, the
 * old one first: a copy that starts after that finds nothing to copy.
 */
class BothFolders extends LocalStorage {
  private readonly old: LocalStorage;

  constructor(folder: string, from: string, readOnly: boolean) {
    super(folder, { readOnly });
    this.old = new LocalStorage(from, { readOnly: true });
  }

  /** The old folder, when only it has this file. */
  private async only(path: string): Promise<LocalStorage | null> {
    return !await super.exists(path) && await this.old.exists(path) ? this.old : null;
  }

  override async delete(path: string): Promise<void> {
    await this.old.delete(path);
    await super.delete(path);
  }

  override async exists(path: string): Promise<boolean> { return await super.exists(path) || await this.old.exists(path); }
  override async download(path: string): Promise<Buffer> { return await (await this.only(path))?.download(path) ?? super.download(path); }
  override async downloadBounded(path: string, maxBytes: number): Promise<Buffer> { return await (await this.only(path))?.downloadBounded(path, maxBytes) ?? super.downloadBounded(path, maxBytes); }
  override async downloadRange(...args: Parameters<LocalStorage['downloadRange']>): ReturnType<LocalStorage['downloadRange']> { return await (await this.only(args[0]))?.downloadRange(...args) ?? super.downloadRange(...args); }
  override async downloadStream(...args: Parameters<LocalStorage['downloadStream']>): ReturnType<LocalStorage['downloadStream']> { return await (await this.only(args[0]))?.downloadStream(...args) ?? super.downloadStream(...args); }
  override async headMeta(path: string): ReturnType<LocalStorage['headMeta']> { return await (await this.only(path))?.headMeta(path) ?? super.headMeta(path); }
  override async hashObject(path: string): ReturnType<LocalStorage['hashObject']> { return await (await this.only(path))?.hashObject(path) ?? super.hashObject(path); }
  override async getUrl(path: string): Promise<string> { return await (await this.only(path))?.getUrl(path) ?? super.getUrl(path); }
  override async list(prefix: string): Promise<string[]> { return [...new Set([...await super.list(prefix), ...await this.old.list(prefix)])]; }
  override async listWithMeta(...args: Parameters<LocalStorage['listWithMeta']>): ReturnType<LocalStorage['listWithMeta']> {
    const files = new Map([...await this.old.listWithMeta(...args), ...await super.listWithMeta(...args)].map(file => [file.key, file]));
    return [...files.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
}

/** Copies what only the old folder has to the new one, as a hard link where both are on one disk. The answer names what stayed behind; `copied` gets the rest. */
export async function bringOverOldFolder(old = OLD_FOLDER, copied: string[] = []): Promise<string[]> {
  const from = oldFolder(old);
  if (!from) return [];
  const folder = defaultStorageFolder();
  const failed: string[] = [];
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const target = new LocalStorage(folder);
    for (const { key } of await new LocalStorage(from, { readOnly: true }).listWithMeta('')) {
      try {
        if (await target.exists(key)) continue;
        mkdirSync(dirname(join(folder, key)), { recursive: true });
        try {
          linkSync(join(from, key), join(folder, key));
        } catch {
          await target.uploadFile(key, join(from, key), undefined, undefined, { exclusive: true });
        }
        copied.push(key);
      } catch (e) {
        if (!(e instanceof StorageAlreadyExistsError) && existsSync(join(from, key))) failed.push(`${key} (${(e as Error).message})`);
      }
    }
  } catch (e) {
    failed.push((e as Error).message);
  }
  return failed;
}

/** The same right after an upgrade, so that the files don't wait in /tmp for the first command that writes one. Says what it did; the answer is the warning about files that stayed behind. */
export async function bringOverAtUpgrade(storage: unknown, old = OLD_FOLDER): Promise<string[]> {
  const { backend, localPath } = (storage ?? {}) as { backend?: string; localPath?: string };
  if (backend !== 'local' || localPath) return [];
  if (lstatSync(old, { throwIfNoEntry: false })?.isSymbolicLink() && existsSync(old) && oldFolder(realpathSync(old))) {
    const warning = `${old} is a link to ${realpathSync(old)}, and gbrain doesn't copy stored files through a link. If that folder holds files an older version stored, keep it and set storage.localPath to it in ${join(configDir(), 'config.json')}. \`gbrain files verify\` then finds them.`;
    console.warn(`\n${warning}`);
    return [warning];
  }
  const copied: string[] = [], failed = await bringOverOldFolder(old, copied);
  if (copied.length) console.log(`  Copied ${copied.length} stored file(s) from ${old}, which a restart can empty, to ${defaultStorageFolder()}. The old folder is unchanged.`);
  if (!failed.length) return [];
  const warning = `${failed.length} stored file(s) could not be copied from ${old}, which a restart can empty, to ${defaultStorageFolder()}. Fix the cause, then run \`gbrain files verify\`, which tries again. First: ${failed[0]}`;
  console.warn(`\n${warning}`);
  return [warning];
}

/** Opens the default folder. The old folder stays, and an older gbrain may still write to it, so every writable open copies what is only there. */
export async function openDefaultStorage(readOnly: boolean, old = OLD_FOLDER): Promise<LocalStorage> {
  const from = oldFolder(old);
  const folder = defaultStorageFolder();
  if (readOnly) return from && existsSync(folder) ? new BothFolders(folder, from, true) : new LocalStorage(localStorageFolder({}, old), { readOnly });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!from) return new LocalStorage(folder);
  const failed = await bringOverOldFolder(old);
  if (failed.length) console.error(`[gbrain storage] ${failed.length} file(s) could not be copied from ${from} to ${folder}. gbrain still reads them there, and the next file command tries again. First: ${failed[0]}`);
  return new BothFolders(folder, from, false);
}
