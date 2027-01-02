/**
 * What gbrain wrote or removed in a checkout while an update of it is unfinished (#14140), kept beside the record of that
 * update. Whoever puts the update's leftovers back leaves these files alone, as long as they are still as gbrain made them.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const UNFINISHED_NOTE = 'gbrain-unfinished-move.json';
const WRITTEN = 'gbrain-unfinished-move-written.log';

export const isUpdateUnfinished = (gitDir: string): boolean => existsSync(join(gitDir, UNFINISHED_NOTE));

/** `gitDir`: the checkout's Git directory; `path`: below its top folder, with `/`; `before` and `hash`: of what the file held and holds now, null for no file. */
export function rememberWritten(gitDir: string, path: string, hash: () => string | null, before?: string | null): void {
  if (!isUpdateUnfinished(gitDir)) return;
  appendFileSync(join(gitDir, WRITTEN), `${JSON.stringify({ path, hash: hash(), before })}\n`, { mode: 0o600 });
}

/** Per path what gbrain left there last. A file that is back to what it held before gbrain's first change (a save that was taken back) isn't gbrain's. */
export function writtenSinceStop(gitDir: string): Map<string, string | null> {
  const written = new Map<string, string | null>(), first = new Map<string, string | null | undefined>();
  let text: string;
  try { text = readFileSync(join(gitDir, WRITTEN), 'utf8'); } catch { return written; } // silent-read-ok: gbrain wrote nothing since
  for (const line of text.split('\n')) try {
    const { path, hash, before } = JSON.parse(line) as { path: string; hash: string | null; before?: string | null };
    if (!first.has(path)) first.set(path, before);
    written.set(path, hash);
  } catch { /* silent-read-ok: a line cut short */ }
  for (const [path, before] of first) if (written.get(path) === before) written.delete(path);
  return written;
}

export const forgetWritten = (gitDir: string): void => rmSync(join(gitDir, WRITTEN), { force: true });
