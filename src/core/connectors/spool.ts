/**
 * spool.ts — transient spool of fetched conversations in native-export shape.
 *
 * The connector writes fetched conversations to a file shaped exactly like the
 * provider's native export (a top-level JSON array), then hands the path to
 * `runTranscriptsIngest`. The spool holds UNREDACTED text, so it is written
 * 0600 under the 0700 connectors dir and pruned immediately after ingest
 * (`finally` in the orchestrator), not left lying around. A file name carries
 * the writer's process id, so what an interrupted sync left behind is removed
 * by the next one without touching a sync that still runs. Batched writes keep a
 * multi-thousand-thread `--full` backfill memory-bounded and bank progress.
 */

import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive } from '../autopilot-lock.ts';
import { connectorsDir } from './credentials.ts';
import type { ConnectorProviderName } from './types.ts';

/** Batch size for spool-then-ingest chunking (memory bound on `--full`). */
export const CONNECTOR_SPOOL_BATCH = 200;
/** A batch is ingested before it grows past this size: conversations carry their tool results, and the adapter refuses a file over 200 MB. */
export const CONNECTOR_SPOOL_BYTES = 64 * 1024 * 1024;

/** `<stamp>-b<n>.p<pid>.json` or its half-written `.tmp`; releases before this one put the pid on the `.tmp` only. */
const SPOOL_FILE_RE = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-b\d+(?:-\d+){0,2}(?:\.p(\d+)\.json(?:\.tmp)?|\.json(?:\.tmp-(\d+))?)$/;
const DAY_MS = 86_400_000;
/** What this process is reading or writing now. */
const inUse = new Set<string>();

export function spoolDir(provider: ConnectorProviderName): string {
  return join(connectorsDir(), 'spool', provider);
}

function ensureSpoolDir(provider: ConnectorProviderName): string {
  const dir = spoolDir(provider);
  mkdirSync(dir, { recursive: true });
  try {
    chmodSync(join(connectorsDir(), 'spool'), 0o700);
    chmodSync(dir, 0o700);
  } catch {
    // best-effort
  }
  return dir;
}

/**
 * Write a batch of native-export-shaped conversation objects to a spool file
 * (0600) and return its path. `stamp` must be caller-provided (a timestamp or
 * batch ordinal) — this module never reads the clock. Two syncs of one service
 * in this process can pass the same one, so a name in use gets a number.
 */
export function writeSpool(
  provider: ConnectorProviderName,
  conversations: Array<Record<string, unknown>>,
  stamp: string,
): string {
  const dir = ensureSpoolDir(provider);
  let target = join(dir, `${stamp}.p${process.pid}.json`);
  for (let n = 2; inUse.has(target); n++) target = join(dir, `${stamp}-${n}.p${process.pid}.json`);
  const tmp = `${target}.tmp`;
  inUse.add(target);
  try {
    writeFileSync(tmp, JSON.stringify(conversations), { mode: 0o600 });
    renameSync(tmp, target);
  } catch (e) {
    removeSpool(target);
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    chmodSync(target, 0o600);
  } catch {
    // best-effort
  }
  return target;
}

/** Delete a single spool file (best-effort; called in the orchestrator finally). */
export function removeSpool(path: string): void {
  inUse.delete(path);
  try {
    rmSync(path);
  } catch {
    // best-effort
  }
}

/**
 * Remove what interrupted syncs left behind: spool files, finished or half written, whose process is gone. One from an
 * earlier release names no process, so it goes once it is a day old. Any other file in the folder stays.
 */
export function pruneSpool(provider: ConnectorProviderName): void {
  const dir = spoolDir(provider);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // dir missing → nothing to prune
  }
  for (const name of names) {
    const match = SPOOL_FILE_RE.exec(name);
    if (!match || inUse.has(join(dir, name.replace(/\.tmp$/, '')))) continue;
    const pid = Number(match[1] ?? match[2] ?? 0);
    try {
      if (pid ? pid === process.pid || !isPidAlive(pid) : statSync(join(dir, name)).mtimeMs < Date.now() - DAY_MS) rmSync(join(dir, name));
    } catch {
      // best-effort
    }
  }
}
