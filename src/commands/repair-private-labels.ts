/**
 * The undo ledger of `gbrain repair private-labels`, kept by the CLI so the
 * repair core touches no filesystem (GBRA-248): one JSON line per cleared or
 * restored page at <gbrain home>/repair/private-labels/<brain_id>.jsonl, in a
 * 0700 directory, the file 0600. The core reads the lines for --class restore
 * and appends through `record`.
 */
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { gbrainPath } from '../core/config.ts';
import type { PrivateLabelsLedger } from '../core/repair/private-labels.ts';

export function privateLabelsLedger(brainId: string): PrivateLabelsLedger {
  return repairLedger('private-labels', brainId);
}

/** A repair kind's undo ledger at <gbrain home>/repair/<kind>/<brain_id>.jsonl (`gbrain repair open-facts` keeps one too). */
export function repairLedger<Line>(kind: string, brainId: string): { path: string; lines: unknown[]; unreadable: number; record(line: Line): void } {
  return ledgerAt<Line>(gbrainPath('repair', kind, `${brainId.replace(/[^A-Za-z0-9._-]/g, '_')}.jsonl`), true);
}

/**
 * The JSONL ledger at `path`: its parsed lines, the count it could not parse, and an append that keeps the file 0600.
 * `ownDir`: the directory is gbrain's own, created 0700; a ledger the operator named elsewhere leaves its directory as it is.
 */
export function ledgerAt<Line>(path: string, ownDir: boolean): { path: string; lines: unknown[]; unreadable: number; record(line: Line): void } {
  const lines: unknown[] = [];
  let unreadable = 0;
  for (const text of existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []) {
    if (!text.trim()) continue;
    try { lines.push(JSON.parse(text)); } catch { unreadable++; }
  }
  return { path, lines, unreadable, record(line) {
    if (ownDir) privateDir(path);
    appendFileSync(path, `${tornTail(path) ? '\n' : ''}${JSON.stringify(line)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  } };
}

/** The folder of a file of gbrain's own, 0700. */
export function privateDir(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
}

/** A ledger whose last line a crash cut off: the next line starts on a fresh one, so it stays readable. */
function tornTail(path: string): boolean {
  const size = existsSync(path) ? statSync(path).size : 0;
  if (!size) return false;
  const fd = openSync(path, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally { closeSync(fd); }
}
