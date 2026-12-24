/**
 * How `gbrain context-reader` (src/commands/context-reader.ts) shares a PGLite brain with every other gbrain process.
 *
 * Only one process can have the brain open, and the reader opens it without being asked, so it must never be in the
 * way. A process that finds the brain held writes `<data dir>.gbrain-wanted`: who holds it now, and who waits. The
 * reader leaves when the file names it, and it does not open the brain while the file is fresh. The process that asked
 * waits for that (a second or less in practice) instead of refusing its user.
 *
 * The file is a hint, like the holder metadata beside it: the kernel lock alone decides who opens the brain.
 */
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { parseGlobalFlags } from './cli-options.ts';

export const READER_COMMAND = 'context-reader';
/** How long a process waits for a reader it asked to leave: enough for one that is still opening a large brain. */
export const READER_WAIT_MS = 20_000;
export const READER_LEAVE_CAP_MS = 15_000;
/** A waiting server looks again every 5 s, so an older file has nobody behind it. */
const WANTED_FRESH_MS = 7_000;
const REFRESH_MS = 2_000;

const wantedPath = (canonicalDataDir: string): string => `${canonicalDataDir}.gbrain-wanted`;
const written = new Map<string, number>();

export function isReaderProcess(): boolean {
  return parseGlobalFlags(process.argv.slice(2)).rest[0] === READER_COMMAND;
}

/** Say that this process waits for the brain `holder` (its owner token) has open. A reader waits for nobody. */
export function wantBrain(canonicalDataDir: string, holder: string): void {
  if (isReaderProcess()) return;
  const asked = readWanted(canonicalDataDir), mine = asked?.pid === process.pid;
  // Another process that waits for the same holder asks for both, and keeps its own request when this one gives up.
  if (asked?.holder === holder && (mine ? Date.now() - (written.get(canonicalDataDir) ?? 0) < REFRESH_MS : someoneWaits(canonicalDataDir))) return;
  const path = wantedPath(canonicalDataDir), temporary = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, JSON.stringify({ holder, pid: process.pid }), { mode: 0o600 });
    renameSync(temporary, path);
    written.set(canonicalDataDir, Date.now());
  } catch { // silent-read-ok: the folder takes no writes; the caller then waits like for any other holder
    rmSync(temporary, { force: true });
  }
}

/** This process has the brain or gave up on it: take back what it wrote, and leave what another waiting process wrote. */
export function stopWaiting(canonicalDataDir: string): void {
  if (!written.delete(canonicalDataDir)) return;
  if (readWanted(canonicalDataDir)?.pid === process.pid) rmSync(wantedPath(canonicalDataDir), { force: true });
}

function readWanted(canonicalDataDir: string): { holder?: unknown; pid?: unknown } | null {
  try { return JSON.parse(readFileSync(wantedPath(canonicalDataDir), 'utf8')); }
  catch { // silent-read-ok: no file means nobody waits
    return null;
  }
}

/** Another process asked the holder with this owner token to leave. */
export function askedToLeave(canonicalDataDir: string, holder: string): boolean {
  return readWanted(canonicalDataDir)?.holder === holder;
}

/** Another process waits for the brain, whoever holds it. */
export function someoneWaits(canonicalDataDir: string): boolean {
  try { return Date.now() - statSync(wantedPath(canonicalDataDir)).mtimeMs < WANTED_FRESH_MS; }
  catch { // silent-read-ok: no file means nobody waits
    return false;
  }
}
