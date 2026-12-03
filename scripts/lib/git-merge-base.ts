/**
 * Shared shallow-clone merge-base and fetch serialization helper.
 *
 * scripts/run-verify-parallel.sh runs git-base guards in parallel
 * (check:public-surface, check:readme-append) on depth-1 CI checkouts.
 * Git allows only one .git/shallow.lock writer at a time, so concurrent
 * `git fetch --deepen` / `--depth=1` calls collide with exit 128.
 * Serializing shallow fetches behind an atomic mkdir lock in <git-common-dir>
 * (with double-checked merge-base lookup and stale-lock recovery) prevents
 * races and avoids redundant fetches.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type FetchOutcome = 'ok' | 'timeout' | 'failed';

export interface MergeBaseResolved {
  ok: true;
  base: string;
}

export interface MergeBaseFailed {
  ok: false;
  deepened: FetchOutcome | null;
  fetchError: string;
  timeoutSeconds: number;
}

export type MergeBaseResult = MergeBaseResolved | MergeBaseFailed;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function gitSync(root: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

export function runGitFetch(
  root: string,
  timeoutSeconds: number,
  args: string[],
): { outcome: FetchOutcome; error: string } {
  const r = spawnSync('git', ['fetch', '--no-tags', '--quiet', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: timeoutSeconds * 1000,
    killSignal: 'SIGKILL',
  });
  if (r.status === 0) return { outcome: 'ok', error: '' };
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    return { outcome: 'timeout', error: '' };
  }
  const error = (r.stderr ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4)
    .join(' / ')
    .slice(-600);
  return { outcome: 'failed', error };
}

/**
 * Run `fn` while holding an atomic mkdir lock inside <git-common-dir> so
 * concurrent verify checks never collide on .git/shallow.lock.
 */
export function withShallowFetchLock<T>(
  root: string,
  timeoutSeconds: number,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  const common = gitSync(root, ['rev-parse', '--git-common-dir']);
  const gitDir = common.ok && common.out.trim() ? resolve(root, common.out.trim()) : join(root, '.git');
  const lockDir = join(gitDir, 'gbrain-deepen.lock');
  const pidFile = join(lockDir, 'pid');
  const timeoutMs = Math.max(1000, timeoutSeconds * 1000);
  const maxStaleMs = Math.max(timeoutMs, 60_000);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    try {
      mkdirSync(lockDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const rawPid = readFileSync(pidFile, 'utf8').trim();
        const pid = Number(rawPid);
        if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) stale = true;
      } catch {
        try {
          const age = Date.now() - statSync(lockDir).mtimeMs;
          if (age > 5_000) stale = true;
        } catch {
          continue;
        }
      }
      if (!stale) {
        try {
          if (Date.now() - statSync(lockDir).mtimeMs > maxStaleMs) stale = true;
        } catch {
          continue;
        }
      }
      if (stale) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      sleepMs(50);
      continue;
    }

    try {
      writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
      return { acquired: true, value: fn() };
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }

  return { acquired: false };
}

/**
 * Resolve the merge base between `ref` and HEAD, deepening a shallow clone
 * under `withShallowFetchLock` if needed.
 */
export function resolveMergeBase(opts: {
  root: string;
  ref: string;
  timeoutSeconds: number;
}): MergeBaseResult {
  const { root, ref, timeoutSeconds } = opts;
  const direct = gitSync(root, ['merge-base', ref, 'HEAD']);
  if (direct.ok && direct.out.trim()) {
    return { ok: true, base: direct.out.trim() };
  }

  if (gitSync(root, ['rev-parse', '--is-shallow-repository']).out.trim() !== 'true') {
    return { ok: false, deepened: null, fetchError: '', timeoutSeconds };
  }

  const tip = gitSync(root, ['rev-parse', `${ref}^{commit}`]).out.trim();
  const parents = gitSync(root, ['cat-file', '-p', 'HEAD']).out
    .split('\n')
    .filter((l) => l.startsWith('parent '))
    .map((l) => l.slice('parent '.length));
  if (tip && parents.includes(tip)) {
    return { ok: true, base: tip };
  }

  const headSha = gitSync(root, ['rev-parse', 'HEAD']).out.trim();
  const locked = withShallowFetchLock(root, timeoutSeconds, (): MergeBaseResult => {
    // Re-check inside lock: another guard may have already deepened the clone.
    const afterWait = gitSync(root, ['merge-base', ref, 'HEAD']);
    if (afterWait.ok && afterWait.out.trim()) {
      return { ok: true, base: afterWait.out.trim() };
    }

    let deepened: FetchOutcome | null = null;
    let fetchError = '';
    for (const depth of [200, 2000]) {
      const res = runGitFetch(root, timeoutSeconds, ['--filter=blob:none', `--deepen=${depth}`, 'origin', headSha, tip]);
      deepened = res.outcome;
      fetchError = res.error;
      const recheck = gitSync(root, ['merge-base', ref, 'HEAD']);
      if (recheck.ok && recheck.out.trim()) {
        return { ok: true, base: recheck.out.trim() };
      }
      if (deepened === 'timeout') break;
    }

    return { ok: false, deepened, fetchError, timeoutSeconds };
  });

  if (locked.acquired) return locked.value;

  const finalCheck = gitSync(root, ['merge-base', ref, 'HEAD']);
  if (finalCheck.ok && finalCheck.out.trim()) {
    return { ok: true, base: finalCheck.out.trim() };
  }
  return {
    ok: false,
    deepened: 'timeout',
    fetchError: 'timed out waiting for gbrain-deepen.lock',
    timeoutSeconds,
  };
}
