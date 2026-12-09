/**
 * v0.41.27.0 — git HEAD freshness probe for `gbrain doctor`.
 *
 * Single primitive. Returns true iff a `local_path` directory is a git repo
 * whose current HEAD matches the `last_commit` SHA the DB recorded at last
 * sync completion. When `requireCleanWorkingTree` is set, also requires the
 * working tree to be clean — mirroring `gbrain sync`'s force-walk gate at
 * sync.ts:1075 so doctor and sync agree on "is there work to do?".
 *
 * Fail-open contract: any error (missing path, not a git repo, git not
 * installed, timeout, NULL inputs, dirty probe errored) returns `false`,
 * which preserves the caller's prior time-based behavior. We never raise.
 *
 * Shell-injection safe: uses execFileSync with array args so a `local_path`
 * containing `$(...)`, backticks, or other shell metacharacters can never
 * escape to a shell. The PR #1564 community version used
 * `execSync(`git -C ${JSON.stringify(path)} ...`)`, which runs through
 * `/bin/sh -c` — `JSON.stringify` escapes for JSON, not shell, so a
 * mutable `sources.local_path` was an RCE-style surface.
 *
 * Designed for reuse: autopilot's per-source dispatch will want the same
 * gate. See plan note "v0.41.27.1+ TODOs" in
 * ~/.claude/plans/system-instruction-you-are-working-eager-bird.md.
 */
import { execFileSync } from './spawn.ts';
import { gitChildEnv } from './git-env.ts';

export type GitHeadProbe = (localPath: string) => string | null;
// `null` distinguishes probe error from known-dirty (false). Doctor treats
// both as "do not short-circuit", but tests need to assert which path fired.
// `ignoreUntracked` (v0.41.32.0): when true, untracked files (`git status`
// `??` rows) do NOT count as dirty — they are not part of the repo and sync's
// incremental path (commit-diff at sync.ts:1057) never imports them, so a
// quiet repo with stray untracked dirs is still "unchanged".
export type GitCleanProbe = (localPath: string, ignoreUntracked?: boolean) => boolean | null;
export type GitDetachedProbe = (localPath: string) => boolean | null;

const DEFAULT_HEAD_PROBE: GitHeadProbe = (localPath) => {
  try {
    const out = execFileSync('git', ['-C', localPath, 'rev-parse', 'HEAD'], {
      env: gitChildEnv(),
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
};

const DEFAULT_CLEAN_PROBE: GitCleanProbe = (localPath, ignoreUntracked) => {
  try {
    // `--untracked-files=no` makes `git status --porcelain` emit ONLY tracked
    // changes. Empty output then means "clean ignoring untracked." This is the
    // v0.41.32.0 fix for the false-SEVERE bug: untracked dirs (`?? companies/`,
    // `?? media/`) on an otherwise-caught-up repo previously made the tree look
    // dirty and defeated the short-circuit.
    const args = ['-C', localPath, 'status', '--porcelain'];
    if (ignoreUntracked) args.push('--untracked-files=no');
    const out = execFileSync('git', args, {
      env: gitChildEnv(),
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().length === 0;
  } catch {
    return null;
  }
};

const DEFAULT_DETACHED_PROBE: GitDetachedProbe = (localPath) => {
  try {
    execFileSync('git', ['-C', localPath, 'symbolic-ref', '--quiet', 'HEAD'], {
      env: gitChildEnv(),
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return false;
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    return status === 1 ? true : null;
  }
};

let _headProbe: GitHeadProbe = DEFAULT_HEAD_PROBE;
let _cleanProbe: GitCleanProbe = DEFAULT_CLEAN_PROBE;
let _detachedProbe: GitDetachedProbe = DEFAULT_DETACHED_PROBE;

// Test seam. Matches the `_setChatTransportForTests` precedent at
// src/core/last-retrieved.ts so tests can drive the public function
// without mocking child_process or routing through mock.module (R2-compliant).
export function _setGitHeadProbeForTests(fn: GitHeadProbe | null): void {
  _headProbe = fn ?? DEFAULT_HEAD_PROBE;
}

export function _setGitCleanProbeForTests(fn: GitCleanProbe | null): void {
  _cleanProbe = fn ?? DEFAULT_CLEAN_PROBE;
}

export function _setGitDetachedProbeForTests(fn: GitDetachedProbe | null): void {
  _detachedProbe = fn ?? DEFAULT_DETACHED_PROBE;
}

export interface GitFreshnessOpts {
  /**
   * Working-tree cleanliness requirement on top of the HEAD==lastCommit check:
   *   - `false`/omitted: HEAD comparison only.
   *   - `true`: require a fully clean tree (tracked AND untracked) — the
   *     v0.41.27.0 posture mirroring `gbrain sync`'s gate at sync.ts:1075.
   *   - `'ignore-untracked'` (v0.41.32.0): require no TRACKED changes but allow
   *     untracked files.
   *   - `'ignore-untracked-when-detached'`: require no TRACKED changes only when
   *     HEAD is detached (matching commit-driven sync's working-tree rule when
   *     `sync.include_working_tree` is off).
   */
  requireCleanWorkingTree?: boolean | 'ignore-untracked' | 'ignore-untracked-when-detached';
}

/**
 * Three-state git probe verdict for a federated source clone.
 *
 *   - `'unchanged'`:   HEAD matches `last_commit` (and, when requested, the
 *                      working tree is clean). Sync has nothing to do.
 *   - `'changed'`:     the clone is readable but HEAD moved, the tree is
 *                      dirty, or the DB never recorded a `last_commit` —
 *                      sync genuinely has (or may have) work.
 *   - `'unavailable'`: the HEAD probe itself could not run — the clone
 *                      directory is missing, not a git repo, or git errored.
 *                      On stateless deploys (containers on EB / K8s / Fly,
 *                      where `local_path` dies with the filesystem and is
 *                      lazily re-materialized by the next per-source sync)
 *                      this is a NORMAL steady state for quiet sources, not
 *                      evidence of pending work. Callers can fall back to a
 *                      DB-only freshness signal instead of wall-clock age.
 */
export type SourceGitState = 'unchanged' | 'changed' | 'unavailable';

/**
 * Probe a source clone and classify it (see `SourceGitState`).
 *
 * This is NOT a full mirror of `gbrain sync`'s "do work?" predicate.
 * Chunker-version match is computed by the caller because it depends on
 * engine state (`sources.chunker_version` vs `CURRENT_CHUNKER_VERSION`).
 * See `src/commands/doctor/checks/extraction-sync.ts:checkSyncFreshness` for the AND
 * combination at the call site.
 *
 * NULL-input guard stays first: a NULL `last_commit` (legacy row) returns
 * `'changed'` WITHOUT running the head probe — same short-circuit contract
 * `isSourceUnchangedSinceSync` always had (pinned by doctor.test.ts case 4).
 */
export function probeSourceGitState(
  localPath: string | null | undefined,
  lastCommit: string | null | undefined,
  opts?: GitFreshnessOpts,
): SourceGitState {
  if (!localPath || !lastCommit) return 'changed';
  const head = _headProbe(localPath);
  if (head === null) return 'unavailable';
  if (head !== lastCommit) return 'changed';
  if (opts?.requireCleanWorkingTree) {
    const checkWorkingTree = opts.requireCleanWorkingTree !== 'ignore-untracked-when-detached'
      || _detachedProbe(localPath) !== false;
    if (checkWorkingTree) {
      const ignoreUntracked = opts.requireCleanWorkingTree !== true;
      const isClean = _cleanProbe(localPath, ignoreUntracked);
      // null (probe error) AND false (known dirty) both fail the gate. A clean
      // probe error with a READABLE head is not classified 'unavailable' —
      // fail toward "may have work" so the gate can only relax, never mask.
      if (isClean !== true) return 'changed';
    }
  }
  return 'unchanged';
}

/**
 * Returns true iff `localPath` is a git repo whose current HEAD matches
 * `lastCommit`, AND (when `requireCleanWorkingTree`) the working tree
 * is clean.
 *
 * Boolean façade over `probeSourceGitState` — `'unavailable'` and
 * `'changed'` both collapse to `false`, preserving the v0.41.27.0
 * fail-open contract for callers that only care about the short-circuit
 * (`src/core/source-health.ts`).
 */
export function isSourceUnchangedSinceSync(
  localPath: string | null | undefined,
  lastCommit: string | null | undefined,
  opts?: GitFreshnessOpts,
): boolean {
  return probeSourceGitState(localPath, lastCommit, opts) === 'unchanged';
}
