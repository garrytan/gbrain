/**
 * Replace a file only while it still holds the text the caller compared
 * (#12344). A re-read before the write would leave a gap an editor can save
 * into, so the file is moved aside first, the moved bytes are checked, and the
 * result is created only if nothing new appeared at the path.
 */
import { randomUUID } from 'crypto';
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

export interface ReplaceUnchangedResult {
  replaced: boolean;
  /** Where an edit was kept when an even newer save took its place at the path. */
  keptCopy: string | null;
}

export function replaceUnchangedFile(
  target: string,
  expected: string,
  next: string,
  hooks: { afterMove?: () => void } = {},
): ReplaceUnchangedResult {
  const file = realpathSync(target);
  const { mode } = statSync(file);
  const aside = join(dirname(file), `.gbrain-skillpack-${process.pid}-${randomUUID()}.old`);
  renameSync(file, aside);
  let unchanged = false;
  try {
    const moved = readFileSync(aside);
    unchanged = moved.toString('utf-8') === expected;
    hooks.afterMove?.();
    writeFileSync(file, unchanged ? next : moved, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      if (unchanged) rmSync(aside);
      return { replaced: false, keptCopy: unchanged ? null : aside };
    }
    renameSync(aside, file);
    throw err;
  }
  chmodSync(file, mode);
  rmSync(aside);
  return { replaced: unchanged, keptCopy: null };
}
