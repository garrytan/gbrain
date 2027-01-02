/**
 * What gbrain wrote or removed in a checkout while an update of it is unfinished (#14140), kept beside the record of that
 * update. Whoever puts the update's leftovers back leaves these files alone, as long as they are still as gbrain made them.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const UNFINISHED_NOTE = 'gbrain-unfinished-move.json';
const WRITTEN = 'gbrain-unfinished-move-written.log';

export const isUpdateUnfinished = (gitDir: string): boolean => existsSync(join(gitDir, UNFINISHED_NOTE));

/** `gitDir`: the checkout's Git directory; `path`: below its top folder, with `/`; `hash`: of what the file holds now, null when it is gone. */
export function rememberWritten(gitDir: string, path: string, hash: () => string | null): void {
  if (!isUpdateUnfinished(gitDir)) return;
  appendFileSync(join(gitDir, WRITTEN), `${JSON.stringify([path, hash()])}\n`, { mode: 0o600 });
}

/** Per path what gbrain left there last. */
export function writtenSinceStop(gitDir: string): Map<string, string | null> {
  const written = new Map<string, string | null>();
  let text: string;
  try { text = readFileSync(join(gitDir, WRITTEN), 'utf8'); } catch { return written; } // silent-read-ok: gbrain wrote nothing since
  for (const line of text.split('\n')) try { const [path, hash] = JSON.parse(line) as [string, string | null]; written.set(path, hash); } catch { /* silent-read-ok: a line cut short */ }
  return written;
}

export const forgetWritten = (gitDir: string): void => rmSync(join(gitDir, WRITTEN), { force: true });
