/**
 * Shared sync-delta machinery — ONE implementation of "what changed since
 * last_commit" consumed by BOTH the sync executor (`performSyncInner` in
 * `src/commands/sync.ts`) and the inline-embed cost estimator
 * (`src/core/sync-cost-estimate.ts`). Before this module the executor diffed
 * `last_commit..pin` while the estimator priced the entire tree, so the
 * gate's dollar figure had no relationship to what the sync actually embedded
 * (issue #2139: a 400x overestimate that wedged the daily cron). Routing both
 * through `computeSyncDelta` makes diff/manifest drift between estimate and
 * execution structurally impossible.
 *
 * Shell-injection safe: `execFileSync` with array args (no `/bin/sh -c`), so a
 * `sources.local_path` containing shell metacharacters can never escape — same
 * posture documented at `git-head.ts:14-19`.
 *
 * Fail-open ladder (never throws):
 *
 *   computeSyncDelta(repo, from, to)
 *        │
 *        ├─ `git cat-file -t <from>` throws  → { unavailable, anchor_missing }
 *        │    (bookmark object gc'd after a history rewrite — nothing to diff;
 *        │     caller falls back to a full reconcile / full-tree ceiling)
 *        │
 *        ├─ `git diff --name-status -M from..to` throws → { unavailable, diff_failed }
 *        │    (oversized post-rewrite diff exceeds the 30s / 100 MiB budget)
 *        │
 *        └─ ok → { ok, manifest }   (+ detached working-tree manifest merged in)
 *
 * NOTE: a present-but-non-ancestor `from` (force-push, squash, master→main) is
 * still diffable — `git diff A..B` is an endpoint-tree comparison and does NOT
 * require A to be an ancestor of B (unlike a rev-walk or `A...B` merge-base).
 * That is the #1970 property this module preserves.
 */
import { execFileSync, spawnSync } from './spawn.ts';
import { execFileBounded } from './bounded-child-exec.ts';
import { buildSyncManifest, type SyncManifest } from './sync.ts';
import { GIT_READ_ENV, gitChildEnv, literalPathspecs } from './git-env.ts';
import { HARDENED_GIT_ARGS, NO_LAZY_FETCH_ENV } from './hardened-git.ts';
import { classifyGitPathBytes, displayBytePath, probeBytePathGone, type UnsupportedPathReason } from './sync-byte-paths.ts';
import { filterUncheckableWorkingTreeManifest, parseGitUnreadableDirs, type UncheckablePath } from '../commands/sync/uncheckable.ts';

/** Runs a git subcommand in `repoPath` and returns trimmed stdout (throws on failure). */
export type GitRunner = (repoPath: string, args: string[]) => string;

// Mirrors `git()` + `buildGitInvocation()` in commands/sync.ts: `core.quotepath=false`
// so non-ASCII (CJK) paths arrive as UTF-8; 30s timeout; 100 MiB maxBuffer (a
// 100K-file `--name-status` diff tops out ~10-20 MiB — Node's 1 MiB default
// would ENOBUFS-crash the sync with no log line). GST-2331: managed discovery reads through it, so it runs under
// HARDENED_GIT_ARGS and NO_LAZY_FETCH_ENV; rename detection that needs a blob a partial clone lacks fails the diff
// (`diff_failed`, the full tree walk) instead of fetching it.
const DEFAULT_GIT_RUNNER: GitRunner = (repoPath, args) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', repoPath, ...args], {
    env: gitChildEnv({ ...GIT_READ_ENV, ...NO_LAZY_FETCH_ENV }),
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 100 * 1024 * 1024,
  }).trim();

let _gitRunner: GitRunner = DEFAULT_GIT_RUNNER;

/**
 * Test seam (probe-seam pattern, matches `git-head.ts:_setGitHeadProbeForTests`)
 * so tests drive `computeSyncDelta` without mocking child_process or routing
 * through `mock.module` (R2-compliant). Pass `null` to restore the default.
 */
export function _setGitRunnerForTests(fn: GitRunner | null): void {
  _gitRunner = fn ?? DEFAULT_GIT_RUNNER;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/** Merges a working-tree manifest into a commit-range manifest (paths deduplicated; renames and #6729 downgrades appended). */
export function mergeSyncManifests(into: SyncManifest, from: SyncManifest): SyncManifest {
  const downgradedRenames = [...(into.downgradedRenames ?? []), ...(from.downgradedRenames ?? [])];
  return {
    added: unique([...into.added, ...from.added]),
    modified: unique([...into.modified, ...from.modified]),
    deleted: unique([...into.deleted, ...from.deleted]),
    renamed: [...into.renamed, ...from.renamed],
    ...(downgradedRenames.length ? { downgradedRenames } : {}),
  };
}

/**
 * Working-tree manifest: tracked changes (`git diff --name-status -M HEAD`)
 * PLUS untracked files (`ls-files --others --exclude-standard`). Built for
 * EVERY sync now, not just detached HEADs (the name predates that): detached
 * HEADs always import it; attached HEADs use it to count uncommitted drift
 * (`SyncResult.uncommitted` + stderr warning) and, under `--working-tree` /
 * `sync.include_working_tree`, to import uncommitted state through the same
 * merge path. The ESTIMATOR still prices working-tree files only for detached
 * sources — attached repos import only the commit diff by default, so pricing
 * dirty files there would re-introduce the #2139 phantom-cost class (the
 * --working-tree opt-in is deliberately not priced; see SyncOpts.workingTree).
 */
export function buildDetachedWorkingTreeManifestWithUncheckable(
  repoPath: string,
  run: GitRunner = _gitRunner,
): { manifest: SyncManifest; uncheckable: UncheckablePath[] } {
  const raw = buildSyncManifest(run(repoPath, ['diff', '--name-status', '-M', 'HEAD']));
  let untrackedRaw: string;
  let unreadableDirs: UncheckablePath[] = [];
  if (run === DEFAULT_GIT_RUNNER) {
    const res = spawnSync(
      'git',
      ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', repoPath, 'ls-files', '--others', '--exclude-standard'],
      {
        env: gitChildEnv({ ...GIT_READ_ENV, ...NO_LAZY_FETCH_ENV, LC_ALL: 'C' }),
        encoding: 'utf-8',
        timeout: 30_000,
        maxBuffer: 100 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`git ls-files failed (exit ${res.status ?? 'signal'}): ${(res.stderr ?? '').trim()}`);
    }
    untrackedRaw = (res.stdout ?? '').trim();
    unreadableDirs = res.stderr ? parseGitUnreadableDirs(repoPath, res.stderr) : [];
  } else {
    untrackedRaw = run(repoPath, ['ls-files', '--others', '--exclude-standard']);
  }
  const { manifest, uncheckable } = filterUncheckableWorkingTreeManifest(repoPath, raw, unreadableDirs);
  const allUncheckable = unreadableDirs.length > 0 ? [...uncheckable, ...unreadableDirs] : uncheckable;
  const untracked = untrackedRaw
    .split('\n')
    .filter(line => line.length > 0);
  return {
    manifest: {
      added: unique([...manifest.added, ...untracked]),
      modified: unique(manifest.modified),
      deleted: unique(manifest.deleted),
      renamed: manifest.renamed,
    },
    uncheckable: allUncheckable,
  };
}

export function buildDetachedWorkingTreeManifest(
  repoPath: string,
  run: GitRunner = _gitRunner,
): SyncManifest {
  return buildDetachedWorkingTreeManifestWithUncheckable(repoPath, run).manifest;
}

export type SyncDeltaResult =
  | { status: 'ok'; manifest: SyncManifest }
  | { status: 'unavailable'; reason: 'anchor_missing' | 'diff_failed' };

export interface ComputeSyncDeltaOpts {
  /**
   * Pre-computed detached working-tree manifest to merge into the commit diff
   * (the executor already builds one for its `up_to_date` gate; pass it to
   * avoid a redundant `git diff HEAD` + `ls-files`). When omitted and
   * `detached` is true, this module builds it.
   */
  detachedManifest?: SyncManifest | null;
  /** Build the detached manifest internally (estimator path). Ignored if `detachedManifest` is provided. */
  detached?: boolean;
}

/**
 * The single source of truth for "what changed between two commits in this
 * repo." Returns the RAW merged manifest (added/modified/deleted/renamed) —
 * callers apply their own `isSyncable` filtering + side effects.
 */
export function computeSyncDelta(
  repoPath: string,
  fromCommit: string,
  toCommit: string,
  opts: ComputeSyncDeltaOpts = {},
): SyncDeltaResult {
  const run = _gitRunner;

  // Reachability: a gc'd bookmark object can't be diffed (#1970).
  try {
    run(repoPath, ['cat-file', '-t', fromCommit]);
  } catch {
    return { status: 'unavailable', reason: 'anchor_missing' };
  }

  let diffOutput: string;
  try {
    diffOutput = run(repoPath, ['diff', '--name-status', '-M', `${fromCommit}..${toCommit}`]);
  } catch {
    return { status: 'unavailable', reason: 'diff_failed' };
  }

  const manifest = buildSyncManifest(diffOutput);

  const detached =
    opts.detachedManifest !== undefined && opts.detachedManifest !== null
      ? opts.detachedManifest
      : opts.detached
        ? buildDetachedWorkingTreeManifest(repoPath, run)
        : null;
  return { status: 'ok', manifest: detached ? mergeSyncManifests(manifest, detached) : manifest };
}

/** Runs a read-only git subcommand in `repoPath` and returns its stdout bytes untouched (throws or rejects on failure). */
export type GitBytesRunner = (repoPath: string, args: string[]) => Buffer | Promise<Buffer>;

/** GBRA-133 2b.3: async, so a classic sync a resident runs in-process never blocks its event loop on the diff or listing. */
async function gitBytes(repoPath: string, args: string[], env = GIT_READ_ENV, timeout = 30_000) {
  const r = await execFileBounded('git', ['-C', repoPath, ...args], { env: gitChildEnv(env), timeout, maxBuffer: 100 * 1024 * 1024, encoding: 'buffer' });
  if (r.error) throw r.error;
  return r;
}
const DEFAULT_GIT_BYTES_RUNNER: GitBytesRunner = async (repoPath, args) => (await gitBytes(repoPath, args)).stdout;

let _gitBytesRunner: GitBytesRunner = DEFAULT_GIT_BYTES_RUNNER;

/** Test seam for the lossless parser; `null` restores the default. */
export function _setGitBytesRunnerForTests(fn: GitBytesRunner | null): void {
  _gitBytesRunner = fn ?? DEFAULT_GIT_BYTES_RUNNER;
}

/** A delta path that is not a usable page path (not UTF-8, or a control character), as its exact bytes. */
export interface UnsupportedGitPath { raw: Buffer; reason: UnsupportedPathReason }

/**
 * Classic sync's delta read as bytes (GBRA-133): the manifest of every path that decodes as UTF-8 without a control
 * character, exactly as Git has it (no trim, no unquoting), plus what the text manifest cannot carry: `unsupported`
 * paths present after the range, `gone` unsupported paths that left the tree, and gitlinks (submodules, embedded
 * repositories) that appeared, which sync does not follow.
 */
export interface LosslessDelta {
  manifest: SyncManifest;
  unsupported: UnsupportedGitPath[];
  gone: Buffer[];
  gitlinks: string[];
  /** #12104: working-tree paths reported deleted/renamed by git whose absence could not be verified (EACCES/EIO). */
  uncheckable?: UncheckablePath[];
}

export type LosslessDeltaResult = ({ status: 'ok' } & LosslessDelta) | { status: 'unavailable'; reason: 'anchor_missing' | 'diff_failed' };

function splitNul(out: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  for (let start = 0; start < out.length;) {
    const end = out.indexOf(0, start);
    if (end === -1) { fields.push(out.subarray(start)); break; }
    fields.push(out.subarray(start, end));
    start = end + 1;
  }
  return fields;
}

/** Parses `git diff --raw -z -M` output. Status letters map as `buildSyncManifest` maps them; a gitlink (mode 160000) never enters the manifest. */
export function parseRawDiffZ(out: Buffer): LosslessDelta {
  const delta: LosslessDelta = { manifest: { added: [], modified: [], deleted: [], renamed: [] }, unsupported: [], gone: [], gitlinks: [] };
  const { manifest } = delta;
  const present = (raw: Buffer, list: string[]) => {
    const parsed = classifyGitPathBytes(raw);
    if ('path' in parsed) list.push(parsed.path);
    else delta.unsupported.push({ raw: Buffer.from(raw), reason: parsed.reason });
  };
  const left = (raw: Buffer) => {
    const parsed = classifyGitPathBytes(raw);
    if ('path' in parsed) manifest.deleted.push(parsed.path);
    else delta.gone.push(Buffer.from(raw));
  };
  const gitlink = (raw: Buffer) => {
    const parsed = classifyGitPathBytes(raw);
    delta.gitlinks.push('path' in parsed ? parsed.path : displayBytePath(raw));
  };
  const fields = splitNul(out);
  for (let i = 0; i < fields.length;) {
    const header = fields[i++]!.toString('latin1');
    if (!header.startsWith(':')) continue;
    const [oldMode, newMode, , , status = ''] = header.slice(1).split(' ');
    const action = status[0];
    const first = fields[i++];
    if (!first) break;
    const oldLink = oldMode === '160000', newLink = newMode === '160000';
    if (action === 'R' || action === 'C') {
      const second = fields[i++];
      if (!second) break;
      if (action === 'C') { present(second, manifest.added); continue; }
      const from = classifyGitPathBytes(first), to = classifyGitPathBytes(second);
      if ('path' in from && 'path' in to) {
        const similarity = Number(status.slice(1));
        manifest.renamed.push({ from: from.path, to: to.path, ...(status.length > 1 && Number.isInteger(similarity) ? { similarity } : {}) });
        continue;
      }
      if (!('path' in from)) delta.gone.push(Buffer.from(first));
      present(second, manifest.added);
      continue;
    }
    if (newLink && !oldLink) {
      gitlink(first);
      if (action !== 'A') left(first);
      continue;
    }
    if (oldLink && newLink) continue;
    if (action === 'A') present(first, manifest.added);
    else if (action === 'M' || action === 'T' || action === 'U') present(first, manifest.modified);
    else if (action === 'D' && !oldLink) left(first);
  }
  return delta;
}

/** Out-of-source paths can exhaust Git's rename search. Retry just the pinned source subtree,
 * keeping the original diff for cross-boundary pairs and range-wide identity confirmation. */
async function readCommitDelta(repo: string, args: string[], scope: string, run: GitBytesRunner): Promise<LosslessDelta> {
  if (!scope || run !== DEFAULT_GIT_BYTES_RUNNER) return parseRawDiffZ(await run(repo, args));
  const deadline = Date.now() + 30_000;
  const { stdout, stderr } = await gitBytes(repo, args, { ...GIT_READ_ENV, LC_ALL: 'C' });
  const delta = parseRawDiffZ(stdout);
  if (!stderr.includes('rename detection was skipped due to too many files')) return delta;
  const { manifest } = delta;
  const inScope = (path: string) => path.startsWith(scope + '/');
  const added = new Set(manifest.added.filter(inScope)), deleted = new Set(manifest.deleted.filter(inScope));
  if (!added.size || !deleted.size) return delta;
  if (added.size === manifest.added.length && deleted.size === manifest.deleted.length) {
    // Unsupported names count toward Git's limit even though the page manifest omits them.
    const prefix = Buffer.from(scope + '/');
    const outsideScope = (raw: Buffer) => !raw.subarray(0, prefix.length).equals(prefix);
    if (!delta.unsupported.some(({ raw }) => outsideScope(raw)) && !delta.gone.some(outsideScope)) return delta;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) return delta;
  const scoped = await gitBytes(repo, [...args, '--', ...literalPathspecs([scope])], { ...GIT_READ_ENV, ...NO_LAZY_FETCH_ENV }, remaining)
    .catch(() => null); // The full diff still carries every changed path.
  if (!scoped) return delta;
  const pairs = parseRawDiffZ(scoped.stdout).manifest.renamed.filter(r => added.has(r.to) && deleted.has(r.from));
  const movedFrom = new Set(pairs.map(r => r.from)), movedTo = new Set(pairs.map(r => r.to));
  manifest.renamed = manifest.renamed.concat(pairs);
  manifest.deleted = manifest.deleted.filter(path => !movedFrom.has(path));
  manifest.added = manifest.added.filter(path => !movedTo.has(path));
  return delta;
}

/** `computeSyncDelta` read as bytes (classic sync); the same anchor and diff ladder. */
export async function computeLosslessSyncDelta(repoPath: string, fromCommit: string, toCommit: string, scope = ''): Promise<LosslessDeltaResult> {
  const run = _gitBytesRunner;
  try {
    await run(repoPath, ['cat-file', '-t', fromCommit]);
  } catch {
    return { status: 'unavailable', reason: 'anchor_missing' };
  }
  try {
    const delta = await readCommitDelta(repoPath, ['diff', '--raw', '-z', '-M', `${fromCommit}..${toCommit}`], scope, run);
    return { status: 'ok', ...delta };
  } catch {
    return { status: 'unavailable', reason: 'diff_failed' };
  }
}

/** `buildDetachedWorkingTreeManifest` read as bytes (classic sync): tracked changes against HEAD plus untracked files. */
export async function buildLosslessWorkingTreeManifest(repoPath: string): Promise<LosslessDelta> {
  const run = _gitBytesRunner;
  const delta = parseRawDiffZ(await run(repoPath, ['diff', '--raw', '-z', '-M', 'HEAD']));
  let othersOut: Buffer;
  let unreadableDirs: UncheckablePath[] = [];
  if (run === DEFAULT_GIT_BYTES_RUNNER) {
    const r = await execFileBounded('git', [...HARDENED_GIT_ARGS, '-C', repoPath, 'ls-files', '-z', '--others', '--exclude-standard'], {
      env: gitChildEnv({ ...GIT_READ_ENV, ...NO_LAZY_FETCH_ENV, LC_ALL: 'C' }), timeout: 30_000, maxBuffer: 100 * 1024 * 1024, encoding: 'buffer',
    });
    if (r.error) throw r.error;
    othersOut = r.stdout;
    unreadableDirs = parseGitUnreadableDirs(repoPath, r.stderr.toString('utf8'));
  } else {
    othersOut = await run(repoPath, ['ls-files', '-z', '--others', '--exclude-standard']);
  }
  const { manifest: checked, uncheckable } = filterUncheckableWorkingTreeManifest(repoPath, delta.manifest, unreadableDirs);
  const allUncheckable = unreadableDirs.length > 0 ? [...uncheckable, ...unreadableDirs] : [...uncheckable];
  // #12104: gate byte-path deletions (delta.gone) on confirmed missingness so
  // unsupported_path holds inside unreadable dirs are never cleared prematurely,
  // while readable present files (e.g. git rm --cached) do not wedge sync.
  const confirmedGone: Buffer[] = [];
  for (const raw of delta.gone) {
    const probed = probeBytePathGone(repoPath, raw);
    if (probed === 'gone') {
      confirmedGone.push(raw);
    } else if (probed !== 'present') {
      allUncheckable.push({
        path: displayBytePath(raw),
        code: probed.code,
        message: probed.message,
      });
    }
  }
  for (const raw of splitNul(othersOut)) {
    if (raw.length === 0) continue;
    const parsed = classifyGitPathBytes(raw);
    if ('path' in parsed) checked.added.push(parsed.path);
    else delta.unsupported.push({ raw: Buffer.from(raw), reason: parsed.reason });
  }
  return {
    ...delta,
    gone: confirmedGone,
    manifest: { ...checked, added: unique(checked.added), modified: unique(checked.modified), deleted: unique(checked.deleted) },
    ...(allUncheckable.length > 0 ? { uncheckable: allUncheckable } : {}),
  };
}
