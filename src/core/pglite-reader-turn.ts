/**
 * How `gbrain context-reader` (src/commands/context-reader.ts) shares a PGLite brain with every other gbrain process.
 *
 * Only one process can have the brain open, and the reader opens it without being asked, so it must never be in the
 * way. A process that finds the brain held writes `<data dir>.gbrain-wanted.<its pid>`: who holds it now. The
 * reader leaves when such a file names it, and it does not open the brain while one is fresh. The process that asked
 * waits for that (a second or less in practice) instead of refusing its user.
 *
 * The file is a hint, like the holder metadata beside it: the kernel lock alone decides who opens the brain.
 */
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseGlobalFlags } from './cli-options.ts';

export const READER_COMMAND = 'context-reader';
/** How long a process waits for a reader it asked to leave: enough for one that is still opening a large brain. */
export const READER_WAIT_MS = 20_000;
/** What a leaving reader allows for the answers it is giving, and then for closing the brain. Both end far sooner. */
export const READER_ANSWER_CAP_MS = 10_000;
export const READER_CLOSE_CAP_MS = 8_000;
/** A waiting server looks again every 5 s, so an older file has nobody behind it. */
const WANTED_FRESH_MS = 7_000;
const REFRESH_MS = 2_000;

const wantedPath = (canonicalDataDir: string): string => `${canonicalDataDir}.gbrain-wanted.${process.pid}`;
const written = new Map<string, { holder: string; at: number }>();

export function isReaderProcess(): boolean {
  return parseGlobalFlags(process.argv.slice(2)).rest[0] === READER_COMMAND;
}

/** Say that this process waits for the brain `holder` (its owner token) has open. A reader waits for nobody. */
export function wantBrain(canonicalDataDir: string, holder: string): void {
  const last = written.get(canonicalDataDir);
  if ((last?.holder === holder && Date.now() - last.at < REFRESH_MS) || isReaderProcess()) return;
  const temporary = `${canonicalDataDir}.gbrain-wanted-tmp.${process.pid}`;
  try {
    writeFileSync(temporary, holder, { mode: 0o600 });
    renameSync(temporary, wantedPath(canonicalDataDir));
    written.set(canonicalDataDir, { holder, at: Date.now() });
  } catch { // silent-read-ok: the folder takes no writes; the caller then waits like for any other holder
    rmSync(temporary, { force: true });
  }
}

/** This process has the brain or gave up on it. */
export function stopWaiting(canonicalDataDir: string): void {
  if (written.delete(canonicalDataDir)) rmSync(wantedPath(canonicalDataDir), { force: true });
}

/** The holder each fresh request names. A request whose process was killed is removed once it is old. */
function requests(canonicalDataDir: string): string[] {
  const folder = dirname(canonicalDataDir), prefix = `${basename(canonicalDataDir)}.gbrain-wanted.`, holders: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { // silent-read-ok: an unreadable folder holds no request anyone could see
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(folder, name);
    try {
      if (Date.now() - statSync(path).mtimeMs < WANTED_FRESH_MS) holders.push(readFileSync(path, 'utf8'));
      else rmSync(path, { force: true });
    } catch { // silent-read-ok: its process took it back between the listing and the read
    }
  }
  return holders;
}

/** Another process asked the holder with this owner token to leave. */
export function askedToLeave(canonicalDataDir: string, holder: string): boolean {
  return requests(canonicalDataDir).includes(holder);
}

/** Another process waits for the brain, whoever holds it. */
export function someoneWaits(canonicalDataDir: string): boolean {
  return requests(canonicalDataDir).length > 0;
}
