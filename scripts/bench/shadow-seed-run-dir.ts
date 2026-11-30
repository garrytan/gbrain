/**
 * The run directory of one bench variant (scripts/bench/shadow-seed-synthetic.ts): `<work-dir>/<run-id>-<variant>`,
 * holding the Rust store and the shadow directory.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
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
 * True for a /proc stat line of a process that cannot be a worker because it has no environment to read: a kernel thread (the
 * PF_KTHREAD flag), or a process that already exited and is waiting to be reaped (state Z or X). The kernel answers an environment read of
 * either with an error, so without this every host would show an unreadable environment. A line that cannot be parsed is not one of these.
 * The name field can hold spaces and parentheses, so the fields are counted from the last closing parenthesis.
 */
function hasNoEnvironment(stat: string): boolean {
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const flags = Number(fields[6]);
  return fields[0] === 'Z' || fields[0] === 'X' || (Number.isInteger(flags) && (flags & 0x200000) !== 0);
}

/** `platform`, `selfPid`, `uid` (the scanner's) and `statUid` (the owner uid of a /proc path) are for tests. */
export interface ScanOptions { platform?: string; selfPid?: number; uid?: number; statUid?: (path: string) => number }

/**
 * Pids of other live processes that are, or may be, workers of the run that made `home`: processes whose environment names
 * `home` as GBRAIN_HOME (the seed, start and follow children of the run that made it: `runCli` sets it for each, spelled as
 * `--work-dir` was: through a link, or relative to the process's own directory), listed first, then live processes whose
 * environment could not be read at all. Both sides are compared by real path; a relative value is resolved against the process's own directory.
 * A value that cannot be resolved (its directory cannot be read, or the path no longer resolves) counts as a match while the process runs: refusing is safe, adopting is not.
 * A value that now resolves to a different directory with the same name as the home also counts: a home's name carries the run id and a random suffix,
 * so a process whose spelled home ends in it, through a link that was retargeted since, is that run's worker and not an unrelated one. (A fresh run
 * exports the real path of its home, so only a worker started by an older build, through a link, can still be told apart this way.)
 * A process whose environment cannot be read while it still exists (its stat file reads, or cannot be told to be gone, and it is not a kernel thread or a zombie) is
 * listed too: it may be a worker, so the destructive steps that follow a clean scan must not run. That holds for a process of the scanner's own uid or of the
 * home directory's owner uid, whether its real or its effective uid (`Uid:` of `/proc/<pid>/status`, else the owner of `/proc/<pid>`), and for one whose uid cannot be read. A process of any other uid whose
 * environment cannot be read (the kernel does not let a user read another user's) cannot be a worker of a run this user or the home's owner made, so it is skipped and
 * counted in `skippedOtherUid`, for the resume output to say that those processes were not checked. A process that has exited (its directory or its stat file is gone) is skipped.
 * The scan must be complete to count as clean. Anything that makes it incomplete is a `resume_needs_proc` refusal, never an empty list: a host that is not Linux,
 * a /proc that cannot be listed, and a /proc that does not list the scanner's own pid (an unmounted or empty /proc). The workers cannot be listed then,
 * so a resume is never adopted blind. `opts` is for tests: the platform and the scanner's own pid.
 */
export function scanWorkersOfHome(home: string, proc = '/proc', opts: ScanOptions = {}): { workers: number[]; skippedOtherUid: number } {
  const platform = opts.platform ?? process.platform;
  const self = opts.selfPid ?? process.pid;
  const needsProc = (why: string, cause?: unknown): never => { throw Object.assign(new Error(`the live processes of this host cannot be listed (${why}), so a resume cannot tell whether the run that owns the home is still running; nothing was changed or removed`), { code: 'resume_needs_proc', cause }); };
  if (platform !== 'linux') needsProc('this host is not Linux');
  const want = realpathSync(home);
  const wantName = basename(want);
  const myUid = opts.uid ?? process.getuid?.() ?? -1;
  const homeUid = statSync(want).uid;
  const statUid = opts.statUid ?? ((path: string): number => statSync(path).uid);
  let skippedOtherUid = 0;
  let names: string[] = [];
  try { names = readdirSync(proc); } catch (e) { needsProc('no readable /proc', e); }
  // A /proc that is not mounted, or is empty, lists no processes; the scanner itself is always one.
  if (!names.includes(String(self))) needsProc('/proc does not list this process');
  const out: number[] = [];
  const unknown: number[] = [];
  // True when the process may be a worker of this home: its uid is the scanner's or the home owner's, or cannot be read.
  const mayBeOurs = (pid: string): boolean => {
    let uids: number[] | null = null;
    try {
      const line = readFileSync(`${proc}/${pid}/status`, 'latin1').split('\n').find(l => l.startsWith('Uid:'));
      const f = line?.slice(4).trim().split(/\s+/).slice(0, 2).map(Number);
      if (f && f.length === 2 && f.every(n => Number.isInteger(n) && n >= 0)) uids = f;
    } catch { /* fall back to the owner of the process directory */ }
    if (!uids) { try { uids = [statUid(`${proc}/${pid}`)]; } catch { return true; } }
    return uids.some(u => u === myUid || u === homeUid);
  };
  const gone = (e: unknown): boolean => ['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException)?.code ?? '');
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === self) continue;
    let environ: string;
    try { environ = readFileSync(`${proc}/${name}/environ`, 'latin1'); } catch {
      // Not readable: the process is only skipped when it is shown to be gone, or to have no environment at all. Not allowed to read it (another user's process) is not gone.
      try { if (!hasNoEnvironment(readFileSync(`${proc}/${name}/stat`, 'latin1'))) { if (mayBeOurs(name)) unknown.push(Number(name)); else skippedOtherUid++; } } catch (e) { if (!gone(e)) unknown.push(Number(name)); }
      continue;
    }
    const value = environ.split('\0').find(e => e.startsWith('GBRAIN_HOME='))?.slice('GBRAIN_HOME='.length);
    if (!value) continue;
    let at = value;
    if (!isAbsolute(value)) {
      try { at = resolve(readlinkSync(`${proc}/${name}/cwd`), value); } catch { out.push(Number(name)); continue; }
    }
    // A home that cannot be resolved (its link was removed or is being replaced) may still be this one: busy, unless the process has exited since.
    try { const real = realpathSync(at); if (real === want || basename(real) === wantName || basename(at) === wantName) out.push(Number(name)); } catch { if (existsSync(`${proc}/${name}`)) out.push(Number(name)); }
  }
  return { workers: [...out, ...unknown], skippedOtherUid };
}

/** The pids of `scanWorkersOfHome`, for a caller that does not report the processes it could not check. */
export function workersOfHome(home: string, proc = '/proc', opts: ScanOptions = {}): number[] { return scanWorkersOfHome(home, proc, opts).workers; }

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
  if (code === 'resume_needs_proc') return { code, run_id: runId, owner_pid: null, effects: 'none', fix: 'resume on a Linux host with /proc mounted (it reads /proc to see the run\'s live processes); nothing was changed or removed' };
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


/** A directory this run made: its path and its identity (device and inode, taken without following links) at creation. */
export interface OwnedDir { path: string; dev: bigint; ino: bigint; workDir: string }

/**
 * Creates `workDir` when it is missing and returns its real path. A run takes its owner lock and creates its directories under
 * this path, so a link in `workDir` that is retargeted later changes nothing the run registered.
 */
export function resolveWorkDir(workDir: string): string {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  return realpathSync(workDir);
}

const identityOf = (path: string): OwnedDir | null => {
  const st = lstatSync(path, { bigint: true });
  return st.isDirectory() && !st.isSymbolicLink() ? { path, dev: st.dev, ino: st.ino, workDir: '' } : null;
};

/**
 * Makes a directory `<prefix><random>` inside `workDir` (a real path, from `resolveWorkDir`) and records its identity at
 * once, through lstat, which does not follow links. The path returned is the one `mkdtemp` made: it is never resolved again, so
 * a directory swapped for a link after it was made cannot make the link's target the one the cleanup removes. A made path that is not a plain directory (swapped
 * before its identity was taken) throws `unsafe_dir` and removes nothing. `hooks.afterCreate` lets a test act in that window.
 */
export function createOwnedDir(workDir: string, prefix: string, hooks: { afterCreate?: (path: string) => void } = {}): OwnedDir {
  const path = mkdtempSync(join(workDir, prefix));
  hooks.afterCreate?.(path);
  let id: OwnedDir | null = null;
  try { id = identityOf(path); } catch { /* gone: not ours to track */ }
  if (!id) throw Object.assign(new Error(`${path} was replaced right after it was made; nothing was removed`), { code: 'unsafe_dir' });
  return { ...id, workDir };
}

/** Records the identity of an existing directory (a resumed home) under `workDir`, or null when it is not a plain directory. */
export function ownedDirAt(path: string, workDir: string): OwnedDir | null {
  try { const id = identityOf(path); return id ? { ...id, workDir } : null; } catch { return null; }
}

const inside = (child: string, parent: string): boolean => child !== parent && child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

/**
 * Removes `dir` recursively, but only while it is still the directory that was made: the path is a plain directory (not a
 * link), has the recorded device and inode, and its real path is inside the real work directory. Anything else, or anything that cannot be
 * checked, refuses and removes nothing (`refused` says why, for the retained list). A directory that is already gone is
 * `{ removed: false, refused: null }`: there is nothing to keep or report.
 */
export function removeOwnedDir(dir: OwnedDir): { removed: boolean; refused: string | null } {
  let st;
  try { st = lstatSync(dir.path, { bigint: true }); } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { removed: false, refused: null } : { removed: false, refused: 'cannot_check_the_directory' };
  }
  if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== dir.dev || st.ino !== dir.ino) return { removed: false, refused: 'not_the_directory_this_run_made' };
  let real: string;
  try { real = realpathSync(dir.path); } catch { return { removed: false, refused: 'cannot_check_the_directory' }; }
  if (!inside(real, dir.workDir)) return { removed: false, refused: 'outside_the_work_directory' };
  rmSync(dir.path, { recursive: true, force: true });
  return { removed: true, refused: null };
}
