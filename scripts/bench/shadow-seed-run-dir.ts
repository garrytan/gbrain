/**
 * The run directory of one bench variant (scripts/bench/shadow-seed-synthetic.ts): `<work-dir>/<run-id>-<variant>`,
 * holding the Rust store and the shadow directory.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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

/**
 * Pids of other live processes whose environment names `home` as GBRAIN_HOME: the seed, start and follow children of the
 * run that made it (`runCli` sets it for each, spelled as `--work-dir` was: through a link, or relative to the process's
 * own directory). Both sides are compared by real path; a relative value is resolved against the process's own directory.
 * A value that cannot be resolved (its directory cannot be read, or the path no longer resolves) counts as a match while the process runs: refusing is safe, adopting is not.
 * A value that now resolves to a different directory with the same name as the home also counts: a home's name carries the run id and a random suffix,
 * so a process whose spelled home ends in it, through a link that was retargeted since, is that run's worker and not an unrelated one. (A fresh run
 * exports the real path of its home, so only a worker started by an older build, through a link, can still be told apart this way.)
 * Without /proc the workers cannot be listed, and the answer is a `resume_needs_proc` refusal rather than an empty list, so a resume is never adopted blind.
 */
export function workersOfHome(home: string, proc = '/proc'): number[] {
  const want = realpathSync(home);
  const wantName = basename(want);
  let names: string[];
  try { names = readdirSync(proc); } catch (e) {
    throw Object.assign(new Error('the live processes of this host cannot be listed (no /proc), so a resume cannot tell whether the run that owns the home is still running; nothing was changed or removed'), { code: 'resume_needs_proc', cause: e });
  }
  const out: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const value = readFileSync(`${proc}/${name}/environ`, 'latin1').split('\0').find(e => e.startsWith('GBRAIN_HOME='))?.slice('GBRAIN_HOME='.length);
      if (!value) continue;
      let at = value;
      if (!isAbsolute(value)) {
        try { at = resolve(readlinkSync(`${proc}/${name}/cwd`), value); } catch { out.push(Number(name)); continue; }
      }
      // A home that cannot be resolved (its link was removed or is being replaced) may still be this one: busy, unless the process has exited since.
      try { const real = realpathSync(at); if (real === want || basename(real) === wantName || basename(at) === wantName) out.push(Number(name)); } catch { if (existsSync(`${proc}/${name}`)) out.push(Number(name)); }
    } catch { /* gone, or not ours to read */ }
  }
  return out;
}

export interface Refusal { code: 'run_dir_exists' | 'run_busy' | 'resume_home_not_in_work_dir' | 'resume_home_not_bound' | 'resume_needs_proc'; run_id: string; owner_pid: number | null; effects: 'none'; fix: string }

/**
 * The typed refusal of a run that found its run directory (`run_dir_exists`) or its run database (`run_busy`) in use, or
 * a resume whose home is not this benchmark's (`resume_home_not_in_work_dir`, `resume_home_not_bound`) or cannot be checked
 * (`resume_needs_proc`), or null for any other error. It changes nothing, so it has nothing to trace; it carries the code,
 * the run id, the owner's pid where known, `effects: none` and the fix, and never the error's text (which names paths).
 */
export function refusalOf(e: unknown, runId: string): Refusal | null {
  const code = (e as { code?: unknown } | null)?.code;
  const pid = (e as { ownerPid?: unknown } | null)?.ownerPid;
  const owner = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  if (code === 'run_dir_exists') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'choose a run id that is not in use; nothing was changed or removed' };
  if (code === 'run_busy') return { code, run_id: runId, owner_pid: owner, effects: 'none', fix: `wait for the benchmark run${owner === null ? ' that owns it' : ` with pid ${owner}`} to finish, then retry once` };
  if (code === 'resume_home_not_in_work_dir') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'name a cov-* home directly inside --work-dir; nothing was changed or removed' };
  if (code === 'resume_home_not_bound') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'name the home whose config holds the --resume-database database; nothing was changed or removed' };
  if (code === 'resume_needs_proc') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'resume on a Linux host (it reads /proc to see the run\'s live processes); nothing was changed or removed' };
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
