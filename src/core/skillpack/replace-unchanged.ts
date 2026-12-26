/**
 * Replace a file only while it still holds the text the caller compared
 * (#12344). A re-read before the write would leave a gap an editor can save
 * into, so: finish the new file under a private name, move the live file aside,
 * check the bytes that moved, then publish with a hard link, which fails when a
 * newer save already took the path. Nothing here overwrites or deletes a
 * version it has not kept.
 */
import { randomUUID } from 'crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname } from 'path';

export interface ReplaceUnchangedResult {
  replaced: boolean;
  /** Where the version that was at the path is now; null when it was put back. */
  keptCopy: string | null;
}

/** Link `from` to `to` unless `to` exists. */
function publish(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** `keepAs` starts the name the displaced version is kept under, on the same filesystem as `target`. Each call uses a new name. */
export function replaceUnchangedFile(
  target: string,
  expected: string,
  next: string,
  keepAs: string,
  hooks: { afterMove?: () => void } = {},
): ReplaceUnchangedResult {
  const file = realpathSync(target);
  const unique = `${keepAs}.${new Date().toISOString().replaceAll(':', '')}-${randomUUID()}`;
  const staged = `${unique}.new`;
  const probe = `${unique}.probe`;
  const aside = `${unique}.old`;
  mkdirSync(dirname(keepAs), { recursive: true });
  try {
    writeFileSync(staged, next);
    chmodSync(staged, statSync(file).mode);
    linkSync(staged, probe);
    renameSync(file, aside);
    let unchanged: boolean;
    let published: boolean;
    try {
      unchanged = readFileSync(aside, 'utf-8') === expected;
      hooks.afterMove?.();
      published = publish(unchanged ? staged : aside, file);
    } catch (err) {
      if (!publish(aside, file)) {
        throw new Error(`${(err as Error).message}; the file was saved meanwhile, and the version before that is in ${aside}`, { cause: err });
      }
      rmSync(aside);
      throw err;
    }
    const putBack = !unchanged && published;
    if (putBack) rmSync(aside);
    return { replaced: unchanged && published, keptCopy: putBack ? null : aside };
  } finally {
    rmSync(staged, { force: true });
    rmSync(probe, { force: true });
  }
}
