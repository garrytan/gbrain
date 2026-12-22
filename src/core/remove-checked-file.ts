import { linkSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Deletes a file only if it is still the one the caller checked, also when another program puts its own file at that name in
 * the last instant. The file first moves to a random name beside it, where no other program looks for it, and `isChecked`
 * looks at it there. Any other file goes back to its name without replacing what came there meanwhile. A stop in between
 * leaves the file under the random name.
 *
 * Returns null when the file is deleted, or the path where the file stands now. Throws when it can't be moved at all.
 */
export function removeCheckedFile(path: string, isChecked: (movedTo: string) => boolean): string | null {
  const movedTo = `${path}.gbrain-${randomBytes(8).toString('hex')}`;
  renameSync(path, movedTo);
  try {
    if (isChecked(movedTo)) {
      unlinkSync(movedTo);
      return null;
    }
  } catch { /* silent-read-ok: a file that can't be checked or deleted goes back, and the caller names it */ }
  try {
    linkSync(movedTo, path);
  } catch {
    return movedTo;
  }
  unlinkSync(movedTo);
  return path;
}
