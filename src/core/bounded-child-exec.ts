/**
 * `execFileBounded`: run a child process that always settles by its deadline
 * or on abort, using our own timer rather than trusting the runtime's exit
 * events. It lives in this dependency-free module so that `git-remote.ts`,
 * which `brain-repo-durability.ts` itself imports, can use it too;
 * `brain-repo-durability.ts` re-exports it for its older callers.
 */
import { readdirSync, readFileSync } from 'fs';
import { execFile, type ChildProcess, type ExecFileException } from './spawn.ts';

/** Default time a stopped child gets to exit after SIGTERM before SIGKILL; a caller passes `termGraceMs` for children that need longer to clean up. */
const BOUNDED_EXEC_TERM_GRACE_MS = 2_000;

/**
 * True when a Linux `/proc/<pid>/stat` line reports an exited process:
 * `Z` (zombie waiting to be reaped) or `X`/`x` (dead, mid-reap in `release_task()`,
 * where `kill(pid, 0)` and `/proc/<pid>/stat` can still answer briefly).
 */
export function linuxStatIsDead(stat: string): boolean {
  const close = stat.lastIndexOf(')');
  if (close < 0) return false;
  const state = stat[close + 2];
  return state === 'Z' || state === 'X' || state === 'x';
}

/**
 * Whether a stopped child has exited even if the runtime lost its exit event:
 * on Linux an exited-but-unreaped child is `Z` or `X`/`x` in `/proc/<pid>/stat`.
 * Elsewhere only the delivered exit counts, so the grace timer bounds the wait.
 */
function childHasExited(child: ChildProcess): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return child.pid === undefined ? false : process.platform === 'linux' ? pidGone(child.pid) : false;
}

/** Whether `pid` no longer runs: no such process, or on Linux a zombie/dead task being reaped. */
function pidGone(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      return linuxStatIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return true;
    }
  }
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function collectTree(children: Map<number, number[]>, roots: number[]): number[] {
  const rootSet = new Set(roots);
  const found = new Set<number>();
  const queue = [...roots];
  while (queue.length) {
    for (const pid of children.get(queue.shift()!) ?? []) {
      if (!found.has(pid) && !rootSet.has(pid)) { found.add(pid); queue.push(pid); }
    }
  }
  return [...found];
}

/**
 * Read live descendants on Linux directly from /proc (synchronous, zero subprocess spawn,
 * immune to Bun's execFile pipe-event drops and transient `ps` failures). Walks ppid
 * links from `roots`, so descendants that called `setsid()` are still found without
 * detaching the direct child from its caller's process group.
 */
function linuxDescendantsOf(roots: number[]): number[] {
  if (roots.length === 0) return [];
  let entries: string[];
  // silent-read-ok: /proc unavailable means no readable descendant list; direct child.kill still runs
  try { entries = readdirSync('/proc'); } catch { return []; }
  const children = new Map<number, number[]>();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let stat: string;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
    if (linuxStatIsDead(stat)) continue;
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(' ');
    const ppid = Number(fields[1]);
    if (ppid) {
      const list = children.get(ppid);
      if (list) list.push(pid); else children.set(ppid, [pid]);
    }
  }
  return collectTree(children, roots);
}

/**
 * GST-2250: every process below `pids` in the POSIX process table, so a stopped
 * child's git, ssh or hook descendants are stopped with it. On Linux reads /proc
 * synchronously; on other POSIX platforms runs an async `ps` bounded by its own timer.
 */
function descendantsOf(pids: number[]): Promise<number[]> {
  if (pids.length === 0) return Promise.resolve([]);
  if (process.platform === 'linux') return Promise.resolve(linuxDescendantsOf(pids));
  return new Promise(resolve => {
    const done = (found: number[]) => { clearTimeout(bound); resolve(found); };
    const bound = setTimeout(() => done([]), 2_000);
    execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8', timeout: 2_000, maxBuffer: 16 * 1024 * 1024 }, (error: ExecFileException | null, listing: string) => {
      if (error) { done([]); return; }
      const children = new Map<number, number[]>();
      for (const row of listing.split('\n')) {
        const [pid, ppid] = row.trim().split(/\s+/).map(Number);
        if (pid && ppid) {
          const list = children.get(ppid);
          if (list) list.push(pid); else children.set(ppid, [pid]);
        }
      }
      done(collectTree(children, pids));
    });
  });
}

export interface BoundedExecOptions {
  timeout: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  signal?: AbortSignal;
  termGraceMs?: number;
  /** 'buffer' returns stdout and stderr as raw bytes (NUL-delimited git listings); default 'utf8'. */
  encoding?: 'utf8' | 'buffer';
  /** Stop the child's descendants too (tree scan before SIGTERM and again before SIGKILL) and settle only once none of them runs, waiting at most 1 s after SIGKILL. POSIX only. */
  killTree?: boolean;
}

/**
 * `execFile` that settles within `timeout` or on abort even when the runtime
 * never delivers the child's exit or pipe close. Bun drops one-shot pipe
 * events (and, before 1.3.14, pidfd exit events: oven-sh/bun#30301) when a
 * callback re-enters the event loop (bun:test `expect().resolves/.rejects`;
 * pipe loss still reproduces on 1.4.2): execFile's
 * callback and its own `timeout` then never fire and the child stays a zombie,
 * so the deadline and abort are enforced with our own timer.
 *
 * Stopping sends SIGTERM first so git can remove its lockfiles (a SIGKILLed
 * `git add`/`commit` leaves `.git/index.lock` behind and every later git call
 * in that worktree fails), then SIGKILLs after a short grace period and
 * settles from the timer even if the exit event never arrives. A git stalled in
 * uninterruptible I/O or memory reclaim acts on SIGTERM only seconds later, so
 * git callers pass a longer `termGraceMs` (#6932).
 */
export function execFileBounded(file: string, args: string[], options: BoundedExecOptions & { encoding: 'buffer' }): Promise<{ error: ExecFileException | null; stdout: Buffer; stderr: Buffer }>;
export function execFileBounded(file: string, args: string[], options: BoundedExecOptions): Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>;
export function execFileBounded(file: string, args: string[], options: BoundedExecOptions): Promise<{ error: ExecFileException | null; stdout: string | Buffer; stderr: string | Buffer }> {
  const { timeout, signal, termGraceMs = BOUNDED_EXEC_TERM_GRACE_MS, encoding = 'utf8', killTree = false, ...rest } = options;
  const empty = encoding === 'buffer' ? Buffer.alloc(0) : '';
  return new Promise(resolve => {
    let settled = false;
    const finish = (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer = empty) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ error, stdout, stderr });
    };
    let stopped: ExecFileException | null = null;
    let scanning = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let tree: number[] = [];
    const live = () => tree.filter(pid => !pidGone(pid));
    const signalTree = (name: NodeJS.Signals) => { for (const pid of live()) try { process.kill(pid, name); } catch { /* already gone */ } };
    const settleStopped = () => {
      clearTimeout(escalation);
      clearInterval(poll);
      finish(stopped, empty, empty);
    };
    const canSettleStopped = () => !scanning && childHasExited(child) && live().length === 0;
    const child: ChildProcess = execFile(file, args, { ...rest, encoding: encoding as BufferEncoding }, (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => {
      if (stopped && !canSettleStopped()) return;
      clearTimeout(escalation);
      clearInterval(poll);
      if (stopped) finish(stopped, empty, empty);
      else finish(error, stdout, stderr);
    });
    const terminate = () => {
      if (settled) return;
      child.kill('SIGTERM');
      signalTree('SIGTERM');
      poll = setInterval(() => { if (canSettleStopped()) settleStopped(); }, 25);
      escalation = setTimeout(async () => {
        if (settled) return;
        if (killTree && process.platform !== 'win32') {
          scanning = true;
          const roots = [...(child.pid !== undefined && !childHasExited(child) ? [child.pid] : []), ...live()];
          const more = await descendantsOf(roots);
          tree = [...new Set([...live(), ...more])];
          scanning = false;
        }
        if (settled) return;
        child.kill('SIGKILL');
        signalTree('SIGKILL');
        if (canSettleStopped()) { settleStopped(); return; }
        clearInterval(poll);
        const until = Date.now() + 1_000;
        poll = setInterval(() => { if (canSettleStopped() || Date.now() >= until) settleStopped(); }, 10);
      }, termGraceMs);
    };
    const stop = (message: string, code: string) => {
      if (stopped) return;
      stopped = Object.assign(new Error(message), { code, killed: true, signal: 'SIGTERM' as const });
      if (!killTree || process.platform === 'win32' || child.pid === undefined || childHasExited(child)) { terminate(); return; }
      if (process.platform === 'linux') {
        tree = linuxDescendantsOf([child.pid]);
        terminate();
        return;
      }
      scanning = true;
      void descendantsOf([child.pid]).then(found => {
        tree = found;
        scanning = false;
        terminate();
      });
    };
    const timer = setTimeout(() => stop(`${file} did not finish within ${timeout}ms`, 'ETIMEDOUT'), timeout);
    const onAbort = () => stop(`${file} was aborted`, 'ABORT_ERR');
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}
