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
  /** Where an edit was kept when an even newer save took its place at the path. */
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

/** `previous` is where the replaced version stays, on the same filesystem as `target`. */
export function replaceUnchangedFile(
  target: string,
  expected: string,
  next: string,
  previous: string,
  hooks: { afterMove?: () => void } = {},
): ReplaceUnchangedResult {
  const file = realpathSync(target);
  const id = randomUUID();
  const staged = `${previous}.${id}.new`;
  const probe = `${previous}.${id}.probe`;
  const aside = `${previous}.${id}.old`;
  mkdirSync(dirname(previous), { recursive: true });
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
      if (publish(aside, file)) rmSync(aside);
      throw err;
    }
    if (unchanged) renameSync(aside, previous);
    else if (published) rmSync(aside);
    return { replaced: unchanged && published, keptCopy: unchanged || published ? null : aside };
  } finally {
    rmSync(staged, { force: true });
    rmSync(probe, { force: true });
  }
}
