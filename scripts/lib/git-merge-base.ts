/**
 * Shared shallow-clone merge-base and fetch serialization helper.
 *
 * scripts/run-verify-parallel.sh runs git-base guards in parallel
 * (check:public-surface, check:readme-append) on depth-1 CI checkouts.
 * Git allows only one .git/shallow.lock writer at a time, so concurrent
 * `git fetch --deepen` / `--depth=1` calls collide with exit 128.
 * Serializing shallow fetches behind an atomic directory-rename lock in
 * <git-common-dir> (pre-populated with a unique owner file before rename so
 * non-recursive rmdir and per-owner unlink can never disturb a live owner)
 * prevents races and avoids redundant fetches.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
 * Run `fn` while holding an atomic directory-rename lock inside <git-common-dir>
 * so concurrent verify checks never collide on .git/shallow.lock.
 *
 * Each contender pre-populates a unique staging dir with `owner-<token>` before
 * calling `renameSync(tmpDir, lockDir)`. On POSIX, renaming a directory over a
 * non-empty directory fails atomically with ENOTEMPTY/EEXIST. Reclaiming a dead
 * lock unlinks only that dead owner's unique file and calls non-recursive
 * `rmdirSync`, so a waiter can never delete a newly acquired live lock.
 */
export function withShallowFetchLock<T>(
  root: string,
  waitTimeoutSeconds: number,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  const common = gitSync(root, ['rev-parse', '--git-common-dir']);
  const gitDir = common.ok && common.out.trim() ? resolve(root, common.out.trim()) : join(root, '.git');
  const lockDir = join(gitDir, 'gbrain-deepen.lock');
  const token = `${process.pid}-${process.hrtime.bigint()}-${Math.random().toString(36).slice(2, 10)}`;
  const ownerFile = `owner-${token}`;
  const tmpDir = join(gitDir, `gbrain-deepen.tmp.${token}`);
  const waitMs = Math.max(1000, waitTimeoutSeconds * 1000);
  const corruptStaleMs = Math.max(waitMs + 30_000, 90_000);
  const deadline = Date.now() + waitMs;

  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(join(tmpDir, ownerFile), `${process.pid}\n`, 'utf8');

  let acquired = false;
  try {
    while (Date.now() <= deadline) {
      try {
        renameSync(tmpDir, lockDir);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EACCES' && code !== 'EPERM') {
          throw err;
        }
      }

      let entries: string[];
      try {
        entries = readdirSync(lockDir);
      } catch {
        continue;
      }

      if (entries.length === 0) {
        try {
          rmdirSync(lockDir);
        } catch {
          // Another contender replaced it or already removed it.
        }
        continue;
      }

      let clearedAny = false;
      for (const entry of entries) {
        const entryPath = join(lockDir, entry);
        let stale = false;
        try {
          const raw = readFileSync(entryPath, 'utf8').trim();
          const pid = Number(raw.split(/\r?\n/, 1)[0]);
          if (Number.isInteger(pid) && pid > 0) {
            if (!isPidAlive(pid)) stale = true;
          } else if (Date.now() - statSync(entryPath).mtimeMs > corruptStaleMs) {
            stale = true;
          }
        } catch {
          try {
            if (Date.now() - statSync(entryPath).mtimeMs > corruptStaleMs) stale = true;
          } catch {
            // Entry vanished while checking.
          }
        }
        if (stale) {
          try {
            unlinkSync(entryPath);
            clearedAny = true;
          } catch {
            // Already unlinked by owner or another waiter.
          }
        }
      }

      if (clearedAny) {
        try {
          rmdirSync(lockDir);
        } catch {
          // Non-empty (another live owner holds it) or already gone.
        }
        continue;
      }

      sleepMs(50);
    }

    if (!acquired) return { acquired: false };

    try {
      return { acquired: true, value: fn() };
    } finally {
      try {
        unlinkSync(join(lockDir, ownerFile));
      } catch {
        // Ignore if already removed.
      }
      try {
        rmdirSync(lockDir);
      } catch {
        // Non-empty means another contender already took over the freed directory.
      }
    }
  } finally {
    if (!acquired) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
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
  // Read parent SHAs strictly from the raw commit header (before the first blank line),
  // using cat-file so .git/shallow grafts do not hide real merge parents while ignoring the commit body.
  const rawCommit = gitSync(root, ['cat-file', '-p', 'HEAD']).out;
  const headerBlock = rawCommit.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const parents = headerBlock
    .split(/\r?\n/)
    .filter((l) => l.startsWith('parent '))
    .map((l) => l.slice('parent '.length));
  if (tip && parents.includes(tip)) {
    return { ok: true, base: tip };
  }

  // GitHub replaces a pull request's merge commit when the base branch moves, and then no longer deepens the old one.
  // Its parents stay fetchable, and their merge base with `ref` is the merge commit's own.
  const isMerge = parents.length > 1;
  const heads = isMerge ? parents : [gitSync(root, ['rev-parse', 'HEAD']).out.trim()];
  const mergeBase = () => {
    const own = gitSync(root, ['merge-base', ref, 'HEAD']);
    return own.ok || !isMerge ? own : gitSync(root, ['merge-base', ref, ...parents]);
  };
  // Budget waiter timeout for both sequential fetches (200 and 2000 commits) plus margin.
  const lockWaitSeconds = timeoutSeconds * 2 + 10;
  const locked = withShallowFetchLock(root, lockWaitSeconds, (): MergeBaseResult => {
    // Re-check inside lock: another guard may have already deepened the clone.
    const afterWait = mergeBase();
    if (afterWait.ok && afterWait.out.trim()) {
      return { ok: true, base: afterWait.out.trim() };
    }

    let deepened: FetchOutcome | null = null;
    let fetchError = '';
    for (const depth of [200, 2000]) {
      const res = runGitFetch(root, timeoutSeconds, ['--filter=blob:none', `--${isMerge ? 'depth' : 'deepen'}=${depth}`, 'origin', tip, ...heads]);
      deepened = res.outcome;
      fetchError = res.error;
      const recheck = mergeBase();
      if (recheck.ok && recheck.out.trim()) {
        return { ok: true, base: recheck.out.trim() };
      }
      if (deepened === 'timeout') break;
    }

    return { ok: false, deepened, fetchError, timeoutSeconds };
  });

  if (locked.acquired) return locked.value;

  const finalCheck = mergeBase();
  if (finalCheck.ok && finalCheck.out.trim()) {
    return { ok: true, base: finalCheck.out.trim() };
  }
  return {
    ok: false,
    deepened: 'timeout',
    fetchError: 'timed out waiting for gbrain-deepen.lock',
    timeoutSeconds: lockWaitSeconds,
  };
}
