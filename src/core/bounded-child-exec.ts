/**
 * `execFileBounded`: run a child process that always settles by its deadline
 * or on abort, using our own timer rather than trusting the runtime's exit
 * events. It lives in this dependency-free module so that `git-remote.ts`,
 * which `brain-repo-durability.ts` itself imports, can use it too;
 * `brain-repo-durability.ts` re-exports it for its older callers.
 */
import { readdirSync, readFileSync } from 'fs';
import { execFile, spawn, type ChildProcess, type ExecFileException } from './spawn.ts';

/** Default time a stopped child gets to exit after SIGTERM before SIGKILL; a caller passes `termGraceMs` for children that need longer to clean up. */
const BOUNDED_EXEC_TERM_GRACE_MS = 2_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;

/**
 * Whether a stopped child has exited even if the runtime lost its exit event:
 * on Linux an exited-but-unreaped child is a zombie ('Z' in /proc/<pid>/stat).
 * Elsewhere only the delivered exit counts, so the grace timer bounds the wait.
 */
function childHasExited(child: ChildProcess): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return child.pid === undefined ? false : process.platform === 'linux' ? pidGone(child.pid) : false;
}

/** Whether `pid` no longer runs: no such process, or on Linux a zombie waiting for its parent to reap it. */
function pidGone(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
    } catch {
      return true;
    }
  }
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function collectTree(
  children: Map<number, number[]>,
  roots: number[],
  pgidMembers: number[],
): number[] {
  const rootSet = new Set(roots);
  const found = new Set<number>();
  const queue = [...roots];
  while (queue.length) {
    for (const pid of children.get(queue.shift()!) ?? []) {
      if (!found.has(pid) && !rootSet.has(pid)) { found.add(pid); queue.push(pid); }
    }
  }
  for (const pid of pgidMembers) {
    if (!found.has(pid) && !rootSet.has(pid)) { found.add(pid); queue.push(pid); }
  }
  while (queue.length) {
    for (const pid of children.get(queue.shift()!) ?? []) {
      if (!found.has(pid) && !rootSet.has(pid)) { found.add(pid); queue.push(pid); }
    }
  }
  return [...found];
}

/**
 * Read live descendants on Linux directly from /proc (synchronous, zero subprocess spawn,
 * immune to Bun's execFile pipe-event drops and transient `ps` failures). Matches both
 * `ppid`-descendants of `roots` (catching `setsid()` children) and members of process
 * group `pgid` (catching grandchildren reparented to PID 1 after the child exits).
 */
function linuxDescendantsOf(roots: number[], pgid?: number): number[] {
  let entries: string[];
  try { entries = readdirSync('/proc'); } catch { return []; }
  const children = new Map<number, number[]>();
  const pgidMembers: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let stat: string;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(' ');
    if (fields[0]?.startsWith('Z')) continue;
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    if (ppid) {
      const list = children.get(ppid);
      if (list) list.push(pid); else children.set(ppid, [pid]);
    }
    if (pgid !== undefined && pgrp === pgid) pgidMembers.push(pid);
  }
  return collectTree(children, roots, pgidMembers);
}

/**
 * GST-2250: every process below `pids` (and in process group `pgid`) in the POSIX process table,
 * so a stopped child's git, ssh or hook descendants are stopped with it. On Linux reads /proc
 * synchronously; on other POSIX platforms runs an async `ps` bounded by its own timer.
 */
function descendantsOf(pids: number[], pgid?: number): Promise<number[]> {
  if (process.platform === 'linux') return Promise.resolve(linuxDescendantsOf(pids, pgid));
  return new Promise(resolve => {
    const done = (found: number[]) => { clearTimeout(bound); resolve(found); };
    const bound = setTimeout(() => done([]), 2_000);
    execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], { encoding: 'utf8', timeout: 2_000, maxBuffer: 16 * 1024 * 1024 }, (error: ExecFileException | null, listing: string) => {
      if (error) { done([]); return; }
      const children = new Map<number, number[]>();
      const pgidMembers: number[] = [];
      for (const row of listing.split('\n')) {
        const [pid, ppid, pgrp] = row.trim().split(/\s+/).map(Number);
        if (pid && ppid) {
          const list = children.get(ppid);
          if (list) list.push(pid); else children.set(ppid, [pid]);
        }
        if (pid && pgid !== undefined && pgrp === pgid) pgidMembers.push(pid);
      }
      done(collectTree(children, pids, pgidMembers));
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
  /** Stop the child's descendants too (process group + tree scan before SIGTERM, on exit check, and before SIGKILL) and settle only once none of them runs, waiting at most 1 s after SIGKILL. POSIX only. */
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
  const useGroup = killTree && process.platform !== 'win32';
  return new Promise(resolve => {
    let settled = false;
    const onParentExit = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
        try { child.kill('SIGTERM'); } catch { /* gone */ }
      }
    };
    const finish = (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer = empty) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (useGroup) process.off('exit', onParentExit);
      resolve({ error, stdout, stderr });
    };
    let stopped: ExecFileException | null = null;
    let scanning = false;
    let escalated = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let tree: number[] = [];
    const live = () => tree.filter(pid => !pidGone(pid));
    const signalTree = (name: NodeJS.Signals) => { for (const pid of live()) try { process.kill(pid, name); } catch { /* already gone */ } };
    const signalAll = (name: NodeJS.Signals) => {
      if (useGroup && child.pid !== undefined) try { process.kill(-child.pid, name); } catch { /* process group gone */ }
      child.kill(name);
      signalTree(name);
    };
    const canSettleStopped = (): boolean => {
      if (scanning || !childHasExited(child) || live().length > 0) return false;
      if (killTree && process.platform === 'linux' && child.pid !== undefined) {
        const stragglers = linuxDescendantsOf([child.pid], useGroup ? child.pid : undefined);
        if (stragglers.length > 0) {
          tree = [...new Set([...tree, ...stragglers])];
          signalAll(escalated ? 'SIGKILL' : 'SIGTERM');
          return false;
        }
      }
      return true;
    };
    const settleStopped = () => {
      clearTimeout(escalation);
      clearInterval(poll);
      if (useGroup) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      finish(stopped, empty, empty);
    };
    const onDone = (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => {
      if (stopped && !canSettleStopped()) return;
      clearTimeout(escalation);
      clearInterval(poll);
      if (stopped) finish(stopped, empty, empty);
      else finish(error, stdout, stderr);
    };
    const child: ChildProcess = useGroup ? (() => {
      const maxBuffer = rest.maxBuffer ?? DEFAULT_MAX_BUFFER;
      const proc = spawn(file, args, { env: rest.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const outChunks: Buffer[] = [], errChunks: Buffer[] = [];
      let outLen = 0, errLen = 0, overflow: ExecFileException | null = null, spawnErr: ExecFileException | null = null;
      const collect = (chunks: Buffer[], isOut: boolean) => (chunk: Buffer | string) => {
        if (overflow || stopped) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (isOut) outLen += buf.length; else errLen += buf.length;
        if ((isOut ? outLen : errLen) > maxBuffer) {
          overflow = Object.assign(new Error(`${isOut ? 'stdout' : 'stderr'} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' as const });
          proc.stdout?.destroy();
          proc.stderr?.destroy();
          if (proc.pid !== undefined) try { process.kill(-proc.pid, 'SIGTERM'); } catch { /* gone */ }
          proc.kill('SIGTERM');
          return;
        }
        chunks.push(buf);
      };
      proc.stdout?.on('data', collect(outChunks, true));
      proc.stderr?.on('data', collect(errChunks, false));
      proc.on('error', (err) => {
        spawnErr = err as ExecFileException;
        onDone(spawnErr, empty, empty);
      });
      proc.on('close', (code, sig) => {
        if (spawnErr) return;
        const outBuf = Buffer.concat(outChunks);
        const errBuf = Buffer.concat(errChunks);
        const stdout = encoding === 'buffer' ? outBuf : outBuf.toString('utf8');
        const stderr = encoding === 'buffer' ? errBuf : errBuf.toString('utf8');
        if (overflow) { onDone(overflow, stdout, stderr); return; }
        if (code !== 0 || sig !== null) {
          const err = Object.assign(
            new Error(`Command failed: ${file}`),
            { code: code ?? undefined, signal: sig ?? undefined, killed: sig !== null },
          ) as ExecFileException;
          onDone(err, stdout, stderr);
          return;
        }
        onDone(null, stdout, stderr);
      });
      process.on('exit', onParentExit);
      return proc;
    })() : execFile(file, args, { ...rest, encoding: encoding as BufferEncoding }, onDone);
    const terminate = () => {
      if (settled) return;
      signalAll('SIGTERM');
      poll = setInterval(() => { if (canSettleStopped()) settleStopped(); }, 25);
      escalation = setTimeout(async () => {
        if (settled) return;
        escalated = true;
        if (killTree && child.pid !== undefined) {
          scanning = true;
          const roots = [...(childHasExited(child) ? [] : [child.pid]), ...live()];
          const more = await descendantsOf(roots, useGroup ? child.pid : undefined);
          tree = [...new Set([...live(), ...more])];
          scanning = false;
        }
        if (settled) return;
        signalAll('SIGKILL');
        if (canSettleStopped()) { settleStopped(); return; }
        clearInterval(poll);
        const until = Date.now() + 1_000;
        poll = setInterval(() => { if (canSettleStopped() || Date.now() >= until) settleStopped(); }, 10);
      }, termGraceMs);
    };
    const stop = (message: string, code: string) => {
      if (stopped) return;
      stopped = Object.assign(new Error(message), { code, killed: true, signal: 'SIGTERM' as const });
      if (!killTree || process.platform === 'win32' || child.pid === undefined) { terminate(); return; }
      if (process.platform === 'linux') {
        tree = linuxDescendantsOf([child.pid], useGroup ? child.pid : undefined);
        terminate();
        return;
      }
      scanning = true;
      void descendantsOf([child.pid], useGroup ? child.pid : undefined).then(found => {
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
