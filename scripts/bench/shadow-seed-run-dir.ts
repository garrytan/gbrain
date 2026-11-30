/**
 * The run directory of one bench variant (scripts/bench/shadow-seed-synthetic.ts): `<work-dir>/<run-id>-<variant>`,
 * holding the Rust store and the shadow directory.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { takeLifecycleLock } from '../../src/shadow/lifecycle-lock.ts';

/**
 * Creates the run directory, and its `store` and `shadow` subdirectories, as this run's own. An existing directory (a
 * store a run kept with --keep, or another run's live store) is refused and left untouched, so the run's cleanup only
 * ever removes what it created. Returns true once the directory is this run's.
 */
export function claimRunDir(runDir: string): boolean {
  mkdirSync(dirname(runDir), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(runDir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') throw Object.assign(new Error(`the run directory ${runDir} already exists; pick another --run-id (nothing was removed)`), { code: 'run_dir_exists' });
    throw e;
  }
  mkdirSync(join(runDir, 'store'), { mode: 0o700 });
  mkdirSync(join(runDir, 'shadow'), { mode: 0o700 });
  return true;
}

/**
 * Makes this process the one owner of a coverage run database (and the home bound to it) under `workDir`, or throws
 * `run_busy` and changes nothing. A run takes it before it registers any cleanup that drops the database or removes the
 * home, so a second run on the same database never removes the first one's. A dead owner's lock is taken over.
 */
export function claimRunOwner(workDir: string, database: string): () => Promise<void> {
  const lock = takeLifecycleLock(join(resolve(workDir), '.owners', database), 'bench');
  if (!lock.ok) throw Object.assign(new Error(`another benchmark run (pid ${lock.holder?.pid ?? 'unknown'}) owns ${database}; nothing was changed or removed`), { code: 'run_busy', ownerPid: lock.holder?.pid ?? null });
  return async () => { lock.release(); };
}

export interface Refusal { code: 'run_dir_exists' | 'run_busy'; run_id: string; owner_pid: number | null; effects: 'none'; fix: string }

/**
 * The typed refusal of a run that found its run directory (`run_dir_exists`) or its run database (`run_busy`) in use, or
 * null for any other error. It changes nothing, so it has nothing to trace; it carries the code, the run id, the owner's
 * pid where known, `effects: none` and the fix, and never the error's text (which names paths).
 */
export function refusalOf(e: unknown, runId: string): Refusal | null {
  const code = (e as { code?: unknown } | null)?.code;
  const pid = (e as { ownerPid?: unknown } | null)?.ownerPid;
  const owner = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  if (code === 'run_dir_exists') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'choose a run id that is not in use; nothing was changed or removed' };
  if (code === 'run_busy') return { code, run_id: runId, owner_pid: owner, effects: 'none', fix: `wait for the benchmark run${owner === null ? ' that owns it' : ` with pid ${owner}`} to finish, then retry once` };
  return null;
}

/**
 * Writes the private (0600) trace of a failed run to `<work-dir>/trace-<run-id>-<pid>-<ms>.log` and returns its path, or
 * null when it could not be written. The file is opened exclusively, so a trace is never overwritten: a second failure
 * with the same run id writes its own file and the first one stays as it was.
 */
export function writeTrace(workDir: string, runId: string, stage: string, e: unknown): string | null {
  try {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const text = `stage=${stage}\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`;
    for (let ms = Date.now(), tries = 0; tries < 50; tries++, ms++) {
      const path = join(workDir, `trace-${runId}-${process.pid}-${ms}.log`);
      let fd: number;
      try { fd = openSync(path, 'wx', 0o600); } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
        return null;
      }
      try { writeSync(fd, text); } finally { closeSync(fd); }
      return path;
    }
    return null;
  } catch { return null; }
}
