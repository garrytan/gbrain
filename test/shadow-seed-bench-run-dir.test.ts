/**
 * The bench's run directory (scripts/bench/shadow-seed-run-dir.ts).
 *
 * Protects: a bench run creates its run directory itself and refuses one that already exists, so its cleanup can only
 * remove what it created.
 * Regression it catches: a run that reused an existing `<run-id>-<variant>` directory (a store kept with --keep, or
 * another run's live store) and removed it when it failed; a coverage resume (scripts/bench/shadow-seed-coverage.ts)
 * that another run owns and that removed that run's home when it failed; a home directory swapped for a link to another
 * directory between its creation and its cleanup, whose cleanup then removed the other directory; a resume that read an
 * unreadable, empty or missing /proc as "no live worker" and removed a home a seed child was still using.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimRunDir, createOwnedDir, removeOwnedDir, resolveWorkDir, scanWorkersOfHome, workersOfHome, writeTrace } from '../scripts/bench/shadow-seed-run-dir.ts';
import { takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';

// The resume's live-worker check reads /proc, which only Linux has.
const linuxOnly = process.platform === 'linux' ? test : test.skip;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function workDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-bench-rundir-'));
  dirs.push(d);
  return d;
}

describe('bench run directory', () => {
  test('a new run directory is created with its store and shadow directories', () => {
    const runDir = join(workDir(), 'runs', 'r1-pieces');
    expect(claimRunDir(runDir)).toBe(true);
    expect(existsSync(join(runDir, 'store'))).toBe(true);
    expect(existsSync(join(runDir, 'shadow'))).toBe(true);
  });

  test('an existing run directory is refused and left as it was', () => {
    const runDir = join(workDir(), 'r1-pieces');
    mkdirSync(join(runDir, 'store'), { recursive: true });
    writeFileSync(join(runDir, 'store', 'kept'), 'a store kept by --keep');
    expect(() => claimRunDir(runDir)).toThrow(/already exists/);
    expect(existsSync(join(runDir, 'store', 'kept'))).toBe(true);
    expect(existsSync(join(runDir, 'shadow'))).toBe(false);
  });
});

describe('bench trace file', () => {
  const traces = (d: string): string[] => readdirSync(d).filter(n => n.startsWith('trace-'));

  test('a second trace with the same run id leaves the first one intact', () => {
    const work = workDir();
    const first = writeTrace(work, 'same-id', 'seed', new Error('first failure'));
    const second = writeTrace(work, 'same-id', 'seed', new Error('second failure'));
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(readFileSync(first!, 'utf8')).toContain('first failure');
    expect(readFileSync(second!, 'utf8')).toContain('second failure');
    expect(statSync(first!).mode & 0o777).toBe(0o600);
    expect(traces(work).length).toBe(2);
  });

  test('a refused run directory writes no trace (synthetic bench)', () => {
    const work = workDir();
    mkdirSync(join(work, 'r2-baseline', 'store'), { recursive: true });
    writeFileSync(join(work, 'r2-baseline', 'store', 'kept'), 'a store kept by --keep');
    // Port 1 refuses at once: a run that went on to the fixture would fail there and write a trace.
    const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-synthetic.ts'), '--variant', 'baseline', '--database-url',
      'postgresql://postgres@127.0.0.1:1/postgres', '--work-dir', work, '--run-id', 'r2'], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
    expect(res.status).toBe(1);
    const doc = JSON.parse(res.stdout.trim().split('\n').at(-1)!);
    expect(doc.cause).toBe('run_dir_exists');
    expect(doc.trace).toBeNull();
    expect(doc.refusal).toEqual({ code: 'run_dir_exists', run_id: 'r2', owner_pid: null, effects: 'none', fix: 'choose a run id that is not in use; nothing was changed or removed' });
    // No raw error text: the run directory path stays out of the output.
    expect(res.stdout).not.toContain(work);
    expect(traces(work)).toEqual([]);
    expect(existsSync(join(work, 'r2-baseline', 'store', 'kept'))).toBe(true);
  });
});

describe('coverage run owner', () => {
  test('a resume of a run database another run owns is refused before it registers any cleanup, and the home stays', () => {
    const work = workDir();
    const db = 'gbrain_seedbench_cov_owned1';
    // Port 1 refuses at once: a run that got past the owner check fails at its first query and runs its cleanups.
    const admin = 'postgresql://postgres@127.0.0.1:1/postgres';
    const home = join(work, 'cov-owned1');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: `postgresql://postgres@127.0.0.1:1/${db}` }));
    writeFileSync(join(home, 'store-and-progress'), 'the owning run\'s files');
    // The owning run: this test process holds the owner lock of the database.
    const owner = takeLifecycleLock(join(work, '.owners', db), 'bench');
    expect(owner.ok).toBe(true);
    try {
      const out = join(work, 'out.json');
      const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts'), '--database-url', admin, '--work-dir', work,
        '--resume-database', db, '--resume-home', home, '--run-id', 'owned1', '--out', out], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
      expect(res.status).toBe(1);
      expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.cause).toBe('run_busy');
      expect(doc.trace).toBeNull();
      expect(doc.retained).toEqual([]);
      expect(doc.refusal).toEqual({ code: 'run_busy', run_id: 'owned1', owner_pid: process.pid, effects: 'none', fix: `wait for the benchmark run with pid ${process.pid} to finish, then retry once` });
      expect(res.stdout).not.toContain(work);
      expect(res.stdout).not.toContain('postgresql://');
      expect(readdirSync(work).filter(n => n.startsWith('trace-'))).toEqual([]);
    } finally {
      if (owner.ok) owner.release();
    }
  });
});

describe('fresh coverage run owner', () => {
  test('a fresh run whose database another run owns is refused as run_busy before it clones anything', () => {
    const work = workDir();
    const db = 'gbrain_seedbench_cov_fresh1';
    const owner = takeLifecycleLock(join(work, '.owners', db), 'bench');
    expect(owner.ok).toBe(true);
    try {
      const out = join(work, 'out.json');
      // Port 1 refuses at once: a run that cloned the database first would fail there with a connection error, not run_busy.
      const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts'), '--database-url', 'postgresql://postgres@127.0.0.1:1/postgres', '--work-dir', work,
        '--run-id', 'fresh1', '--out', out], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
      expect(res.status).toBe(1);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.cause).toBe('run_busy');
      expect(doc.trace).toBeNull();
      expect(doc.refusal).toMatchObject({ code: 'run_busy', run_id: 'fresh1', owner_pid: process.pid, effects: 'none' });
      expect(doc.retained).toEqual([]);
    } finally {
      if (owner.ok) owner.release();
    }
  });
});

describe('workersOfHome without /proc', () => {
  test('a missing /proc is a refusal to resume, not a thrown ENOENT and not an empty answer', () => {
    const home = workDir();
    let caught: unknown;
    try { workersOfHome(home, join(home, 'no-such-proc')); } catch (e) { caught = e; }
    expect((caught as { code?: string } | undefined)?.code).toBe('resume_needs_proc');
  });

  test('a /proc that cannot be listed (not a directory) is the same refusal', () => {
    const home = workDir();
    const notADir = join(home, 'proc-file');
    writeFileSync(notADir, 'x');
    expect(codeOf(() => workersOfHome(home, notADir, { platform: 'linux', selfPid: 4242 }))).toBe('resume_needs_proc');
  });
});

/** The code of the error `fn` throws, or null when it returns. */
function codeOf(fn: () => unknown): string | null {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? 'no_code'; }
  return null;
}

describe('workersOfHome scans a /proc it can trust', () => {
  const SELF = 4242;
  const opts = { platform: 'linux', selfPid: SELF };
  /** Stands for the home of the fake /proc, which is made together with it. */
  const HOME = '@home';

  /** A fake /proc: one dir per pid, each with a stat file (so the process exists) and an environ naming `GBRAIN_HOME`. */
  function fakeProc(procs: Array<{ pid: number; home?: string; environ?: 'unreadable'; stat?: boolean | string; uid?: number | 'unreadable' }>): { proc: string; home: string } {
    const root = workDir();
    const home = join(root, 'cov-fake-abc123');
    mkdirSync(home, { recursive: true });
    const proc = join(root, 'proc');
    mkdirSync(proc);
    for (const p of [{ pid: SELF, stat: true }, ...procs]) {
      const d = join(proc, String(p.pid));
      mkdirSync(d);
      if (p.stat !== false) writeFileSync(join(d, 'stat'), typeof p.stat === 'string' ? p.stat : `${p.pid} (x) S 1\n`);
      // The process's own uid, as /proc/<pid>/status has it (real, effective, saved, fs). 'unreadable' leaves no status file.
      if (p.uid !== undefined && p.uid !== 'unreadable') writeFileSync(join(d, 'status'), `Name:\tx\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\nGid:\t0\t0\t0\t0\n`);
      // A directory in place of the file makes the read fail with EISDIR for any user, root included.
      if (p.environ === 'unreadable') mkdirSync(join(d, 'environ'));
      else if (p.home !== undefined) writeFileSync(join(d, 'environ'), `PATH=/bin\0GBRAIN_HOME=${p.home === HOME ? home : p.home}\0`);
      else writeFileSync(join(d, 'environ'), 'PATH=/bin\0');
    }
    return { proc, home };
  }

  test('a live pid whose environment cannot be read counts as a possible worker, and a pid that already exited is skipped', () => {
    const { proc, home } = fakeProc([{ pid: 300, environ: 'unreadable' }, { pid: 301, stat: false, environ: 'unreadable' }]);
    expect(workersOfHome(home, proc, opts)).toEqual([300]);
  });

  test('a pid that exited between the listing and the read (its directory is empty) is skipped, and a confirmed worker is listed before an unreadable one', () => {
    const { proc, home } = fakeProc([{ pid: 100, environ: 'unreadable' }, { pid: 200, home: HOME }, { pid: 301, stat: false, environ: 'unreadable' }]);
    expect(workersOfHome(home, proc, opts)).toEqual([200, 100]);
  });

  test('a kernel thread and a zombie have no environment to read and cannot be workers, so they do not block a resume', () => {
    // Real /proc stat lines: the state follows the closing parenthesis of the name, and the flags field has PF_KTHREAD (0x200000) set for a kernel thread.
    const { proc, home } = fakeProc([
      { pid: 2, environ: 'unreadable', stat: '2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0 0 0 20 0 1 0 1\n' },
      { pid: 77, environ: 'unreadable', stat: '77 (a (b) c) Z 1 77 77 0 -1 4194316 0 0 0 0 0 0 0 0 20 0 1 0 1\n' },
      { pid: 300, environ: 'unreadable', stat: '300 (bun) S 1 300 300 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 1\n' },
    ]);
    expect(workersOfHome(home, proc, opts)).toEqual([300]);
  });

  describe('an unreadable environment of a live process, by the uid of the process', () => {
    const mine = process.getuid!();
    const other = mine + 4242;
    const unreadable = (pid: number, uid?: number | 'unreadable') => ({ pid, environ: 'unreadable' as const, uid });

    test('a process of the scanner\'s own uid is busy', () => {
      const { proc, home } = fakeProc([unreadable(300, mine)]);
      expect(scanWorkersOfHome(home, proc, opts)).toEqual({ workers: [300], skippedOtherUid: 0 });
    });

    test('a process of the home owner\'s uid is busy even when the scanner is another user', () => {
      // The home is owned by this test's user; a process of that uid is the same case seen from another scanner, so the scanner's uid is not the only one that counts.
      const { proc, home } = fakeProc([unreadable(300, mine)]);
      expect(scanWorkersOfHome(home, proc, { ...opts, uid: other }).workers).toEqual([300]);
    });

    test('a process of another uid is skipped and counted, and does not block', () => {
      const { proc, home } = fakeProc([unreadable(300, other), unreadable(301, other)]);
      expect(scanWorkersOfHome(home, proc, opts)).toEqual({ workers: [], skippedOtherUid: 2 });
      expect(workersOfHome(home, proc, opts)).toEqual([]);
    });

    test('the effective uid counts too: a process whose real uid is another but whose effective uid is the scanner\'s is busy', () => {
      const { proc, home } = fakeProc([{ pid: 300, environ: 'unreadable', uid: other }]);
      writeFileSync(join(proc, '300', 'status'), `Name:\tx\nUid:\t${other}\t${mine}\t${other}\t${mine}\n`);
      expect(scanWorkersOfHome(home, proc, opts)).toEqual({ workers: [300], skippedOtherUid: 0 });
    });

    test('a uid that cannot be read at all is busy, never skipped', () => {
      const { proc, home } = fakeProc([unreadable(300, 'unreadable'), unreadable(301, 'unreadable')]);
      // No status file and a stat of the directory that fails: a directory that is not the process's own cannot tell either.
      const out = scanWorkersOfHome(home, proc, { ...opts, statUid: () => { throw new Error('EACCES'); } });
      expect({ workers: out.workers.sort(), skippedOtherUid: out.skippedOtherUid }).toEqual({ workers: [300, 301], skippedOtherUid: 0 });
    });

    test('with no status file, the owner of the process directory is the uid', () => {
      const { proc, home } = fakeProc([unreadable(300, 'unreadable'), unreadable(301, 'unreadable')]);
      expect(scanWorkersOfHome(home, proc, { ...opts, statUid: p => (p.endsWith('/300') ? mine : other) })).toEqual({ workers: [300], skippedOtherUid: 1 });
    });

    test('a confirmed worker is still listed before an unreadable one, and other-user processes beside it are only counted', () => {
      const { proc, home } = fakeProc([unreadable(100, mine), { pid: 200, home: HOME }, unreadable(150, other)]);
      expect(scanWorkersOfHome(home, proc, opts)).toEqual({ workers: [200, 100], skippedOtherUid: 1 });
    });
  });

  test('a readable environment that names another home is not a worker', () => {
    const other = join(workDir(), 'cov-other-ffffff');
    mkdirSync(other);
    const { proc, home } = fakeProc([{ pid: 300, home: other }]);
    expect(workersOfHome(home, proc, opts)).toEqual([]);
  });

  test('a /proc that does not list the scanner\'s own pid is not a real /proc: the answer is unknown, not empty', () => {
    const { proc, home } = fakeProc([{ pid: 300, home: HOME }]);
    rmSync(join(proc, String(SELF)), { recursive: true });
    expect(codeOf(() => workersOfHome(home, proc, opts))).toBe('resume_needs_proc');
  });

  test('an empty /proc is the same refusal', () => {
    const { proc, home } = fakeProc([]);
    rmSync(join(proc, String(SELF)), { recursive: true });
    expect(codeOf(() => workersOfHome(home, proc, opts))).toBe('resume_needs_proc');
  });

  test('on a host that is not Linux the workers cannot be listed, even when a /proc looks complete', () => {
    const { proc, home } = fakeProc([]);
    expect(workersOfHome(home, proc, opts)).toEqual([]);
    expect(codeOf(() => workersOfHome(home, proc, { platform: 'darwin', selfPid: SELF }))).toBe('resume_needs_proc');
    expect(codeOf(() => workersOfHome(home, proc, { platform: 'win32', selfPid: SELF }))).toBe('resume_needs_proc');
  });
});

describe('a bench directory is removed only while it is still the one this run made', () => {
  /** A work directory, an outside directory the cleanup must never touch, and the run's made directory. */
  function setup(): { work: string; outside: string } {
    const root = workDir();
    const work = resolveWorkDir(join(root, 'work'));
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious'), 'not the bench\'s to remove');
    return { work, outside };
  }

  test('the work directory is resolved to its real path, and created when it is missing', () => {
    const root = workDir();
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    expect(resolveWorkDir(join(root, 'link', 'nested'))).toBe(join(realpathSync(root), 'real', 'nested'));
    expect(existsSync(join(root, 'real', 'nested'))).toBe(true);
  });

  test('a directory made and removed normally is removed', () => {
    const { work } = setup();
    const made = createOwnedDir(work, 'cov-ok-');
    expect(made.path.startsWith(`${work}/cov-ok-`)).toBe(true);
    writeFileSync(join(made.path, 'file'), 'x');
    expect(removeOwnedDir(made)).toEqual({ removed: true, refused: null });
    expect(existsSync(made.path)).toBe(false);
  });

  test('a directory that is already gone is not an error and not reported as retained', () => {
    const { work } = setup();
    const made = createOwnedDir(work, 'cov-gone-');
    rmSync(made.path, { recursive: true });
    expect(removeOwnedDir(made)).toEqual({ removed: false, refused: null });
  });

  test('a made directory swapped for a link between its creation and its resolution never registers the link\'s target', () => {
    const { work, outside } = setup();
    let made: ReturnType<typeof createOwnedDir> | null = null;
    let code: string | null = null;
    try {
      made = createOwnedDir(work, 'cov-swap-', { afterCreate: p => { rmSync(p, { recursive: true }); symlinkSync(outside, p); } });
    } catch (e) { code = (e as { code?: string }).code ?? null; }
    // What the run's cleanup does with whatever was registered.
    if (made) removeOwnedDir(made);
    expect(existsSync(join(outside, 'precious'))).toBe(true);
    expect(code).toBe('unsafe_dir');
    expect(made).toBeNull();
  });

  test('a directory replaced by a link to an outside directory before the cleanup is refused, reported, and the outside directory stays', () => {
    const { work, outside } = setup();
    const made = createOwnedDir(work, 'cov-link-');
    rmSync(made.path, { recursive: true });
    symlinkSync(outside, made.path);
    const out = removeOwnedDir(made);
    expect(out.removed).toBe(false);
    expect(out.refused).toBe('not_the_directory_this_run_made');
    expect(existsSync(join(outside, 'precious'))).toBe(true);
    expect(realpathSync(made.path)).toBe(realpathSync(outside));
  });

  test('another directory at the same path (a different inode) is refused and stays', () => {
    const { work } = setup();
    const made = createOwnedDir(work, 'cov-ino-');
    renameSync(made.path, `${made.path}-moved`);
    mkdirSync(made.path);
    writeFileSync(join(made.path, 'someone-elses'), 'x');
    const out = removeOwnedDir(made);
    expect(out).toEqual({ removed: false, refused: 'not_the_directory_this_run_made' });
    expect(existsSync(join(made.path, 'someone-elses'))).toBe(true);
    expect(existsSync(`${made.path}-moved`)).toBe(true);
  });

  test('the same directory reached through a path whose real path leaves the work directory is refused and stays', () => {
    const { work } = setup();
    const made = createOwnedDir(work, 'cov-out-');
    writeFileSync(join(made.path, 'mine'), 'x');
    // The work directory is moved and a link left in its place: the path is unchanged, the inode too, but the real path is elsewhere.
    const moved = `${work}-moved`;
    renameSync(work, moved);
    symlinkSync(moved, work);
    const out = removeOwnedDir(made);
    expect(out).toEqual({ removed: false, refused: 'outside_the_work_directory' });
    expect(existsSync(join(moved, made.path.slice(work.length + 1), 'mine'))).toBe(true);
  });
});

describe('coverage run resume through a nested work directory', () => {
  const SCRIPT = join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts');
  const db = 'gbrain_seedbench_cov_nest1';
  // Port 1 refuses at once: a run that got past the home check fails at its first query and runs its cleanups.
  const admin = 'postgresql://postgres@127.0.0.1:1/postgres';

  function homeIn(parent: string, name: string): string {
    const home = join(parent, name);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: `postgresql://postgres@127.0.0.1:1/${db}` }));
    writeFileSync(join(home, 'store-and-progress'), 'the owning run\'s files');
    return home;
  }

  function resume(work: string, home: string, out: string): ReturnType<typeof spawnSync> {
    return spawnSync(process.execPath, [SCRIPT, '--database-url', admin, '--work-dir', work, '--resume-database', db, '--resume-home', home, '--run-id', 'nest2', '--out', out],
      { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
  }

  test('a resume of another run\'s home through an ancestor work directory is refused, and the home and the database stay', () => {
    const root = workDir();
    const workA = join(root, 'a-work');
    const home = homeIn(workA, 'cov-nest1-abc123');
    // Run A owns the database under its own work directory; run B names the parent directory, so it looks for the lock elsewhere.
    const owner = takeLifecycleLock(join(workA, '.owners', db), 'bench');
    expect(owner.ok).toBe(true);
    try {
      const out = join(root, 'out.json');
      const res = resume(root, home, out);
      expect(res.status).toBe(1);
      expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
      expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(true);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.cause).toBe('resume_home_not_in_work_dir');
      expect(doc.retained).toEqual([]);
      // A rejected resume changes nothing, so it has nothing to trace.
      expect(doc.trace).toBeNull();
      expect(doc.refusal).toMatchObject({ code: 'resume_home_not_in_work_dir', run_id: 'nest2', effects: 'none' });
      expect(readdirSync(root).filter(n => n.startsWith('trace-'))).toEqual([]);
    } finally {
      if (owner.ok) owner.release();
    }
  });

  test('a home that is a link to a directory outside the work directory is refused, and the target stays', () => {
    const root = workDir();
    const work = join(root, 'work');
    const elsewhere = homeIn(join(root, 'elsewhere'), 'cov-nest1-target');
    mkdirSync(work, { recursive: true });
    symlinkSync(elsewhere, join(work, 'cov-nest1-link'));
    const out = join(root, 'out.json');
    const res = resume(work, join(work, 'cov-nest1-link'), out);
    expect(res.status).toBe(1);
    expect(existsSync(join(elsewhere, 'store-and-progress'))).toBe(true);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.cause).toBe('resume_home_not_in_work_dir');
    expect(doc.trace).toBeNull();
    expect(readdirSync(work).filter(n => n.startsWith('trace-'))).toEqual([]);
  });

  test('a home whose config names another database is refused without a trace, and the home stays', () => {
    const work = workDir();
    const home = homeIn(work, 'cov-nest1-other');
    const out = join(work, 'out.json');
    const res = spawnSync(process.execPath, [SCRIPT, '--database-url', admin, '--work-dir', work, '--resume-database', 'gbrain_seedbench_cov_nest9', '--resume-home', home, '--run-id', 'nest3', '--out', out],
      { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
    expect(res.status).toBe(1);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.cause).toBe('resume_home_not_bound');
    expect(doc.trace).toBeNull();
    expect(doc.refusal).toMatchObject({ code: 'resume_home_not_bound', run_id: 'nest3', effects: 'none' });
    expect(doc.retained).toEqual([]);
    expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
    expect(readdirSync(work).filter(n => n.startsWith('trace-'))).toEqual([]);
  });

  test('the owner lock is the same through a link to the work directory', () => {
    const root = workDir();
    const real = join(root, 'real-work');
    const home = homeIn(real, 'cov-nest1-linked');
    symlinkSync(real, join(root, 'link-work'));
    const owner = takeLifecycleLock(join(real, '.owners', db), 'bench');
    expect(owner.ok).toBe(true);
    try {
      const out = join(root, 'out.json');
      const res = resume(join(root, 'link-work'), home, out);
      expect(res.status).toBe(1);
      expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
      expect(JSON.parse(readFileSync(out, 'utf8')).cause).toBe('run_busy');
    } finally {
      if (owner.ok) owner.release();
    }
  });
});

describe('coverage run resume while the stopped run\'s seed child is still running', () => {
  /**
   * `spell` is how the stopped run's child had its GBRAIN_HOME written (the fresh run exports the home as spelled through
   * --work-dir): the real path, through a symlink to the work directory, or relative to the child's own directory.
   */
  const cases: Array<{ name: string; removeAlias?: true; spell: (work: string, alias: string, base: string) => { home: string; cwd?: string } }> = [
    { name: 'the real path', spell: (work, _alias, base) => ({ home: join(work, base) }) },
    { name: 'a path through a symlink to the work directory', spell: (_work, alias, base) => ({ home: join(alias, base) }) },
    { name: 'a path relative to the child\'s directory', spell: (work, _alias, base) => ({ home: base, cwd: work }) },
    // The link the child's home goes through is gone (removed, or being replaced) while the child still runs: its home cannot be resolved, and that must not read as "not this home".
    { name: 'a path through a symlink that no longer exists', removeAlias: true, spell: (_work, alias, base) => ({ home: join(alias, base) }) },
    { name: 'a relative path with a dot segment, through a symlink', spell: (_work, alias, base) => ({ home: `./${base}`, cwd: alias }) },
  ];

  for (const [i, c] of cases.entries()) {
    linuxOnly(`killing only the bench parent leaves the seed child running, and the next run refuses to adopt its home (child home spelled as ${c.name})`, async () => {
      const db = `gbrain_seedbench_cov_busy${i + 1}`;
      const work = workDir();
      const alias = `${work}-alias`;
      symlinkSync(work, alias);
      dirs.push(alias);
      const base = `cov-busy${i + 1}-abc123`;
      const home = join(work, base);
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: `postgresql://postgres@127.0.0.1:1/${db}` }));
      writeFileSync(join(home, 'store-and-progress'), 'the seed child\'s files');
      const spelled = c.spell(work, alias, base);
      // The stopped run: a bench parent that owns the database and runs a seed child on the home (the child's environment names the home, as runCli does).
      const parentCode = `
        const { spawn } = require('node:child_process');
        const { takeLifecycleLock } = require(${JSON.stringify(join(import.meta.dir, '..', 'src', 'shadow', 'lifecycle-lock.ts'))});
        if (!takeLifecycleLock(${JSON.stringify(join(work, '.owners', db))}, 'bench').ok) process.exit(3);
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: ${JSON.stringify(spelled.cwd ?? work)}, env: { ...process.env, GBRAIN_HOME: ${JSON.stringify(spelled.home)} }, stdio: 'ignore' });
        process.stdout.write(child.pid + '\\n');
        setInterval(() => {}, 1000);
      `;
      const parent = spawn(process.execPath, ['-e', parentCode], { stdio: ['ignore', 'pipe', 'inherit'] });
      let childPid = 0;
      try {
        childPid = await new Promise<number>((res, rej) => { parent.stdout.once('data', d => res(Number(String(d).trim()))); parent.once('exit', code => rej(new Error(`parent exited ${code}`))); });
        expect(childPid).toBeGreaterThan(0);
        // Kill ONLY the parent: its owner lock is now a dead process's, and the seed child keeps running.
        const gone = new Promise(res => parent.once('exit', res));
        parent.kill('SIGKILL');
        await gone;
        expect(() => process.kill(childPid, 0)).not.toThrow();
        if (c.removeAlias) unlinkSync(alias);
        const out = join(work, 'out.json');
        const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts'), '--database-url', 'postgresql://postgres@127.0.0.1:1/postgres', '--work-dir', work,
          '--resume-database', db, '--resume-home', home, '--run-id', 'busy2', '--out', out], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
        expect(res.status).toBe(1);
        expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
        expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(true);
        const doc = JSON.parse(readFileSync(out, 'utf8'));
        expect(doc.cause).toBe('run_busy');
        expect(doc.refusal.owner_pid).toBe(childPid);
        expect(doc.refusal.effects).toBe('none');
        expect(doc.retained).toEqual([]);
        expect(() => process.kill(childPid, 0)).not.toThrow();
      } finally {
        parent.kill('SIGKILL');
        if (childPid > 0) { try { process.kill(childPid, 'SIGKILL'); } catch { /* gone */ } }
      }
    });
  }
  linuxOnly('a seed child spelled through a link that was retargeted to another directory with the same home name still blocks the resume of the original home', async () => {
    const db = 'gbrain_seedbench_cov_retarget1';
    const work = workDir();
    const other = workDir();
    const alias = `${work}-alias`;
    symlinkSync(work, alias);
    dirs.push(alias);
    const base = 'cov-retarget1-abc123';
    const home = join(work, base);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: `postgresql://postgres@127.0.0.1:1/${db}` }));
    writeFileSync(join(home, 'store-and-progress'), 'the seed child\'s files');
    // Another existing directory with the same home name: the link will point at it.
    mkdirSync(join(other, base), { recursive: true });
    const parentCode = `
      const { spawn } = require('node:child_process');
      const { takeLifecycleLock } = require(${JSON.stringify(join(import.meta.dir, '..', 'src', 'shadow', 'lifecycle-lock.ts'))});
      if (!takeLifecycleLock(${JSON.stringify(join(work, '.owners', db))}, 'bench').ok) process.exit(3);
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: ${JSON.stringify(work)}, env: { ...process.env, GBRAIN_HOME: ${JSON.stringify(join(alias, base))} }, stdio: 'ignore' });
      process.stdout.write(child.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ['-e', parentCode], { stdio: ['ignore', 'pipe', 'inherit'] });
    let childPid = 0;
    try {
      childPid = await new Promise<number>((res, rej) => { parent.stdout.once('data', d => res(Number(String(d).trim()))); parent.once('exit', code => rej(new Error(`parent exited ${code}`))); });
      const gone = new Promise(res => parent.once('exit', res));
      parent.kill('SIGKILL');
      await gone;
      // The link now resolves to a different existing directory, so the child's home path no longer has the original home's real path.
      unlinkSync(alias);
      symlinkSync(other, alias);
      expect(realpathSync(join(alias, base))).not.toBe(realpathSync(home));
      const out = join(work, 'out.json');
      const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts'), '--database-url', 'postgresql://postgres@127.0.0.1:1/postgres', '--work-dir', work,
        '--resume-database', db, '--resume-home', home, '--run-id', 'retarget2', '--out', out], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
      expect(res.status).toBe(1);
      expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
      expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(true);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.cause).toBe('run_busy');
      expect(doc.refusal.owner_pid).toBe(childPid);
      expect(doc.retained).toEqual([]);
    } finally {
      parent.kill('SIGKILL');
      if (childPid > 0) { try { process.kill(childPid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });
});
