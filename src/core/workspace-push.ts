import { assertManagedFilesystemWrite, isManagedFilesystemPath, managedFilesystemRootFor } from './persistence/filesystem-guard.ts';
import { OWNERSHIP_MARKER_GLOBS, withoutPhysicalRootMetadata } from './persistence/root-metadata.ts';
import { OperationError } from './ops/contract.ts';
/**
 * workspace-push.ts — the `gbrain sources push` core: scan-gated
 * add → commit → pull → push for an agent-workspace repo
 * (agent-bootstrap plan: D6, G6, G8, G14/A5, B4, CX2-3, CX2-6, CX2-7, S3#2).
 *
 * The WHOLE sequence runs under ONE cross-platform lock [G14/A5, CX2-6]:
 * an atomic-mkdir lock dir at `<gbrainHome>/locks/push-<hash>.lock` with an
 * owner file ({pid, acquired_at, token}). flock(1) is NOT a dependency
 * (absent on macOS, the v1 target). Steal policy applies the pid-reuse
 * learning (pglite-lock #2058/#2348): a holder is stolen ONLY when its pid
 * is affirmatively dead AND the lock is older than the stale window — BOTH
 * conditions. A second concurrent caller gets a clean `skipped_in_flight`
 * (exit 0 at the CLI), never an error.
 *
 * Sequence (each step gates the next):
 *   1. resolve the repo ROOT via `git rev-parse --show-toplevel` [CX2-3] —
 *      a workspace layout registers `repo/brain` as the source dir while the
 *      enclosing repo owns `.git`; push always operates on the root.
 *      An unfinished merge, rebase, cherry-pick or stash pop refuses here,
 *      before anything is staged (#13741).
 *   2. deny-glob backstop [G6]: a TRACKED file matching the deny list
 *      (`*.pglite`, `.env*`, `*.pem`, `*.key`, `.gbrain/**`) HARD-FAILS the
 *      push regardless of .gitignore state (a truncated .gitignore can't
 *      leak). Untracked deny matches — INCLUDING gitignored ones — are
 *      excluded from staging, loudly.
 *   3. `git add -A` FIRST, then un-stage any staged deny match. Repo-local
 *      git identity (`gbrain-bootstrap` / `bootstrap@localhost`) is set ONLY
 *      when none exists, so a commit can never fail on a fresh machine.
 *   4. secret scan (src/core/secret-scan.ts) over the STAGED blobs
 *      (`git cat-file -p :<path>`, size-capped, binary-skipped) so scanned
 *      bytes == committed bytes — no scan→stage TOCTOU window. Findings
 *      block the commit (index restored to HEAD, disk untouched) and name
 *      file+pattern; per-finding override via `<ws>/.gbrain-scan-allow`.
 *   5. commit (skipped when clean).
 *   6. COMMIT FIRST, then `divergenceSafePull` [CX2-7] — pulling before
 *      committing returns `skipped_dirty` and strands local work.
 *   7. push — even on a clean tree: a prior failed run may have left local
 *      ahead of origin.
 *   8. write `<gbrainHome>/bootstrap/push-status.json` {ts, ok, reason?,
 *      ahead?} on success AND failure [B4] (doctor + SessionStart digest
 *      read it).
 *
 * Who can read the remote doesn't stop the push: the owner named it. (One
 * exception, asked after the pull: imported chats under .gbrain-owned/ aren't
 * pushed to a repository known to be public.) The first time a push URL is, or
 * might be, public, the result carries one warning
 * (`notice`, repo-visibility.ts publicRemoteNotice). CLI `allowUnverifiedRemote`,
 * env GBRAIN_ALLOW_UNVERIFIED_REMOTE=1 and file-plane config
 * `push.allow_unverified_remote` turn the check and the warning off.
 */

import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { createHash, randomBytes } from 'crypto';
import { execFileSync, spawn } from './spawn.ts';
import { GIT_ENV, GIT_ENV_AUTH, GIT_SSRF_SUBCOMMAND_FLAGS, divergenceSafePull, type PullStrategy } from './git-remote.ts';
import { loadConfigFileOnly } from './config.ts';
import { OWNED_FOLDER_ROOT } from './owned-folder/root.ts';
import { ensureGbrainHome, resolveGbrainHome } from './gbrain-home.ts';
import { invalidateBackupStatus, loadBackupStatus } from './backup/status-file.ts';
import {
  githubOwnerRepoString,
  noteRemoteVerdict,
  publicRemoteNotice,
  remoteIsPublic,
  readCachedPrivateVerdict,
  verifyRepoVisibility,
} from './repo-visibility.ts';
import { isProcessAlive } from './pglite-lock.ts';
import {
  ALLOWLIST_FINGERPRINT_MIN_HEX, loadWorkspaceAllowlist, matchesGlob, pathAllowlisted, scanText,
  SCAN_ALLOW_FILENAME, SCAN_MAX_FILE_BYTES,
  type SecretFinding,
} from './secret-scan.ts';
import { scanTextStream } from './secret-scan-stream.ts';
import { withoutRuleAllowed, type AllowlistProblem } from './secret-scan-allowlist.ts';
import { shellQuote } from './mcp-registration.ts';
import { gitChildEnv } from './git-env.ts';
import { detectExecutionEnvironment } from './execution-env.ts';
import { recordCommit, recordIntent } from './git/commit-ledger.ts';
import { askSync, assertUpstreamKept, clearUpstreamReplaced, noteUpstream, pushesElsewhere, upstreamHeld } from './git/upstream-history.ts';
import { git as runGit } from './git/git-run.ts';
import { commitHookRefusal, obeyPrePushSync, refusedBefore } from './git/user-hooks.ts';
import { scanAllowProblems, stagedScanPublishRefusal } from './git/range-secret-scan.ts';

// ── Types ───────────────────────────────────────────────────────────────────

export type WorkspacePushStatus =
  | 'pushed'                // local HEAD reached origin (with or without a new commit)
  | 'skipped_in_flight'     // another push holds the lock — clean skip [G14/A5]
  | 'blocked_tracked_deny'  // a TRACKED file matches the deny globs [G6]
  | 'blocked_secrets'       // unallowlisted secret-scan findings [D6]
  | 'blocked_unscannable'   // a staged blob could not be scanned — fail CLOSED
  | 'blocked_history'       // the range scan of the commits it would push refused (publish_secret_found / publish_scan_unreadable)
  | 'refused_visibility'    // imported chats would go to a repository known to be public
  | 'pull_conflict'         // divergenceSafePull aborted a conflicted rebase
  | 'push_failed'           // push rejected / origin unreachable
  | 'error';                // not a git repo / no origin / unexpected failure

export interface WorkspacePushResult {
  ok: boolean;
  status: WorkspacePushStatus;
  reason?: string;
  repoRoot?: string;
  branch?: string;
  /** True when this run created a new commit. */
  committed?: boolean;
  /** Commits local is ahead of origin/<branch> after the run (0 on success). */
  ahead?: number;
  lockHolderPid?: number | null;
  /** Tracked paths that hard-failed the deny-glob backstop. */
  denyMatches?: string[];
  /** Untracked deny-glob matches excluded from staging (kept on disk). */
  excludedUntracked?: string[];
  /** The one warning that origin is, or might be, public. */
  notice?: string;
  findings?: PushSecretFinding[];
  /** Staged paths the secret scan could not read (fail-closed block reason). */
  unscannable?: string[];
  /** blocked_secrets: `.gbrain-scan-allow` lines that allow nothing (a malformed rule entry, an unknown rule name). */
  allowlistProblems?: AllowlistProblem[];
  /** blocked_history or `git_hook_refused`: the refusal's code, what to do (a longer `--scan-timeout` after a timeout) and its findings JSON (never a value). */
  code?: string;
  suggestion?: string;
  detail?: string;
}

/** Troubleshooting section for push refusals (DX-8 in docs/guides/write-refusals.md). */
export const SECRET_SCAN_REFUSAL_DOCS =
  'https://github.com/garrytan/gbrain/blob/master/docs/guides/write-refusals.md#secret-scan-refusals-and-redaction';

/**
 * An allowlist line that suppressed a private key's header-only value before
 * the scanner claimed the key body too. The line no longer matches; the
 * finding's current fingerprint is the reviewed replacement.
 */
export interface StaleAllowlistEntry {
  entry: string;
  replacement: string;
}

/**
 * A blocking finding plus everything needed to act on it from any working
 * directory (DX-3/ENG-11). The guidance rides here, not in `reason`, because
 * `reason` is clipped to 140 chars by `sanitizePushReason` on every status
 * surface.
 */
export interface PushSecretFinding extends SecretFinding {
  file: string;
  /** The gbrain version that added or changed the rule, when the scanner reports one. */
  since?: string;
  /** Absolute path of the `.gbrain-scan-allow` file the gate reads. */
  allowlistPath: string;
  /** Shell command appending this finding's fingerprint to the allowlist. */
  allowCommand: string;
  /** Shell command re-running this push, runnable from any directory. */
  retryCommand: string;
  docs: string;
  staleAllowlistEntry?: StaleAllowlistEntry;
}

export interface WorkspacePushOpts {
  /** Any directory inside the repo; the root is resolved via rev-parse [CX2-3]. */
  dir: string;
  /** Branch of origin to pull and push; default {@link publishedBranch}. */
  branch?: string;
  /** How the pre-push pull reconciles divergence (`sources.config.pull_strategy`, #5429); default rebase. */
  pullStrategy?: PullStrategy;
  /** Don't check whether origin is public, and don't warn about it. */
  allowUnverifiedRemote?: boolean;
  /** A person or their agent reads `logger`, so the public-remote warning counts as given. */
  seen?: boolean;
  commitMessage?: string;
  logger?: (line: string) => void;
  /** The range secret scan's time budget (`--scan-timeout`; default 300 s). */
  scanTimeoutMs?: number;
  /**
   * TEST SEAM: hold the lock for N ms after acquisition, before any git work.
   * Lets a concurrency test make "N callers, 1 winner" deterministic.
   */
  holdLockMs?: number;
}

/**
 * Deny-glob backstop list [G6]. Matched with secret-scan's glob dialect.
 * #5186: ownership markers (`OWNERSHIP_MARKER_GLOBS`) and the bootstrap lock
 * are denied like credentials; the ownership token never reaches a remote.
 */
export const PUSH_DENY_GLOBS: readonly string[] = [
  '*.pglite', '.env*', '*.pem', '*.key', '.gbrain/**', ...OWNERSHIP_MARKER_GLOBS, '.gbrain-bootstrap.lock/**',
];

/**
 * Staged blobs up to this size are read whole and scanned in memory; larger
 * ones are streamed through the windowed scan (secret-scan-stream.ts) up to
 * PUSH_STREAM_SCAN_MAX_BYTES.
 */
export const PUSH_MAX_SCAN_BYTES = SCAN_MAX_FILE_BYTES;

/**
 * Hard ceiling of the streamed pre-push scan: a staged blob over it blocks the
 * push as unscannable. Above the largest canonical file (a 256 MiB page plus
 * its frontmatter).
 */
export const PUSH_STREAM_SCAN_MAX_BYTES = 512 * 1024 ** 2;

// ── Cross-platform push lock [CX2-6, G14/A5] ────────────────────────────────

/** A holder is stolen only when pid is DEAD **and** the lock is older than this. */
export const PUSH_LOCK_STALE_MS = 120_000;

interface LockOwner {
  pid: number;
  acquired_at: string; // ISO
  token: string;
}

export interface PushLockHandle {
  dir: string;
  token: string;
  release(): void;
}

export type PushLockResult =
  | { acquired: true; handle: PushLockHandle }
  | { acquired: false; holderPid: number | null };

export function pushLockDir(repoRoot: string): string {
  let canonical = repoRoot;
  try { canonical = realpathSync(repoRoot); } catch { /* absent or unresolvable: hash the raw path */ }
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return join(ensureGbrainHome(), 'locks', `push-${hash}.lock`);
}

function readLockOwner(lockDir: string): LockOwner | null {
  try {
    const raw = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf-8'));
    if (typeof raw?.pid === 'number' && typeof raw?.acquired_at === 'string' && typeof raw?.token === 'string') {
      return raw as LockOwner;
    }
    return null;
  } catch {
    return null;
  }
}

function lockAgeMs(lockDir: string, owner: LockOwner | null): number {
  if (owner) {
    const t = Date.parse(owner.acquired_at);
    if (Number.isFinite(t)) return Date.now() - t;
  }
  try {
    return Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return 0; // can't tell → treat as fresh (never steal on uncertainty)
  }
}

function tryMkdirLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir); // atomic on POSIX — the lock primitive [CX2-6]
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire the per-repo push lock. Never blocks: returns `{acquired: false}`
 * with the live holder's pid when contended. Steals ONLY dead-pid AND
 * stale-age holders (both — the pid-reuse learning); a live pid is never
 * stolen regardless of age, and a young lock is never stolen regardless of
 * pid state (a concurrent acquirer may not have written owner.json yet).
 */
export function acquirePushLock(repoRoot: string): PushLockResult {
  const lockDir = pushLockDir(repoRoot);
  mkdirSync(dirname(lockDir), { recursive: true, mode: 0o700 });

  const writeOwnerAndHandle = (): PushLockResult => {
    const owner: LockOwner = {
      pid: process.pid,
      acquired_at: new Date().toISOString(),
      token: randomBytes(16).toString('hex'),
    };
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
    return {
      acquired: true,
      handle: {
        dir: lockDir,
        token: owner.token,
        release: () => releasePushLock(lockDir, owner.token),
      },
    };
  };

  if (tryMkdirLock(lockDir)) return writeOwnerAndHandle();

  const owner = readLockOwner(lockDir);
  const alive = owner ? isProcessAlive(owner.pid) : false; // no owner file → can't prove alive
  const age = lockAgeMs(lockDir, owner);
  if (!alive && age > PUSH_LOCK_STALE_MS) {
    // Dead AND stale → steal: remove, then re-race the mkdir exactly once.
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch { /* raced with another stealer */ }
    if (tryMkdirLock(lockDir)) return writeOwnerAndHandle();
    return { acquired: false, holderPid: readLockOwner(lockDir)?.pid ?? null };
  }
  return { acquired: false, holderPid: owner?.pid ?? null };
}

/** Ownership-checked release: only removes the lock if OUR token still owns it. */
function releasePushLock(lockDir: string, token: string): void {
  try {
    const owner = readLockOwner(lockDir);
    if (owner && owner.token !== token) return; // stolen + re-acquired — not ours
    rmSync(lockDir, { recursive: true, force: true });
  } catch { /* best-effort */ }
}

// ── git helpers ─────────────────────────────────────────────────────────────

function git(
  root: string,
  args: string[],
  opts: { timeoutMs?: number; auth?: boolean } = {},
): string {
  return execFileSync('git', ['-C', root, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeoutMs ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: gitChildEnv({ ...(opts.auth ? GIT_ENV_AUTH : GIT_ENV) }),
  }).toString();
}

/** PR B: the workspace push commit, with its commit-ledger intent and commit lines (src/core/git/commit-ledger.ts). */
function commitRecorded(root: string, message: string): void {
  recordIntent(root, { writer: 'workspace_push', head_before: tryGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']), message });
  git(root, ['commit', '-m', message], { timeoutMs: 60_000 });
  recordCommit(root, { sha: tryGit(root, ['rev-parse', 'HEAD']) ?? '', writer: 'workspace_push' });
}

function tryGit(root: string, args: string[], opts: { timeoutMs?: number; auth?: boolean } = {}): string | null {
  try {
    return git(root, args, opts).trim();
  } catch {
    return null;
  }
}

/** Raw-bytes git output (no encoding) — for reading staged blobs verbatim. */
function gitBuffer(root: string, args: string[], timeoutMs = 60_000): Buffer {
  return execFileSync('git', ['-C', root, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: gitChildEnv({ ...GIT_ENV }),
  });
}

/**
 * Mirror of git-remote.ts's private `durableSsrfFlags()`: push acts on an
 * ALREADY-configured origin; the file transport honors the same env escape
 * hatch (`GBRAIN_GIT_ALLOW_FILE_TRANSPORT=1`) the durability paths and the
 * test suite use. Default stays `never`.
 */
function pushSsrfFlags(): string[] {
  const fileAllow = process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT === '1' ? 'always' : 'never';
  return [
    '-c', 'http.followRedirects=false',
    '-c', `protocol.file.allow=${fileAllow}`,
    '-c', 'protocol.ext.allow=never',
  ];
}

/** Resolve the repo ROOT for any dir inside it [CX2-3]; null when not a repo. */
export function resolveWorkspaceRoot(dir: string): string | null {
  return tryGit(dir, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000 });
}

function listZ(root: string, args: string[]): string[] {
  const out = git(root, [...args, '-z']);
  return out.split('\0').filter((s) => s.length > 0);
}

/**
 * Index blob id and size of each of `paths` (stage 0 entries only), from one
 * `ls-files -s` and one `cat-file --batch-check`. Empty on any git error: a
 * path missing here takes the whole-blob read, which fails closed.
 */
function stagedBlobSizes(root: string, paths: readonly string[]): Map<string, { oid: string; size: number }> {
  const out = new Map<string, { oid: string; size: number }>();
  try {
    const wanted = new Set(paths);
    const entries = listZ(root, ['ls-files', '-s']).flatMap((rec) => {
      const m = /^(\d{6}) ([0-9a-f]+) 0\t(.*)$/s.exec(rec);
      return m && m[1] !== '160000' && wanted.has(m[3]!) ? [{ oid: m[2]!, path: m[3]! }] : [];
    });
    if (entries.length === 0) return out;
    const batch = execFileSync('git', ['-C', root, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
      input: entries.map((e) => e.oid).join('\n') + '\n',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: gitChildEnv({ ...GIT_ENV }),
    }).toString();
    const sizes = new Map<string, number>();
    for (const line of batch.split('\n')) {
      const [oid, type, size] = line.split(' ');
      if (type === 'blob') sizes.set(oid!, Number(size));
    }
    for (const e of entries) {
      const size = sizes.get(e.oid);
      if (size !== undefined) out.set(e.path, { oid: e.oid, size });
    }
  } catch {
    out.clear();
  }
  return out;
}

/**
 * Stream one staged blob (`git cat-file blob <oid>`) through the windowed
 * scan, never holding it whole. Throws when git fails, exceeds 10 minutes, or
 * delivers a byte count other than the index recorded.
 */
async function scanStagedBlobStreamed(root: string, blob: { oid: string; size: number }, allowlist: string[]): Promise<SecretFinding[]> {
  const child = spawn('git', ['-C', root, 'cat-file', 'blob', blob.oid], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitChildEnv({ ...GIT_ENV }),
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  exited.catch(() => {});
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(0, 200); });
  let bytes = 0;
  async function* counted(): AsyncGenerator<Uint8Array> {
    for await (const chunk of child.stdout) {
      bytes += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), 600_000);
  try {
    const findings = await scanTextStream(counted(), { allowlist });
    const code = await exited;
    if (code !== 0) throw new Error(`git cat-file exited ${code}: ${stderr.trim()}`);
    if (bytes !== blob.size) throw new Error(`read ${bytes} of ${blob.size} bytes`);
    return findings;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

/**
 * Read and scan one staged, non-deleted blob: its findings, or the
 * `unscannable` entry naming why it cannot be proven clean (fail closed).
 * Up to PUSH_MAX_SCAN_BYTES (or when its size is unknown) the blob is read
 * whole; above it, streamed by oid up to PUSH_STREAM_SCAN_MAX_BYTES.
 */
async function scanStagedBlob(
  root: string, rel: string, staged: { oid: string; size: number } | undefined, allowlist: string[],
): Promise<SecretFinding[] | string> {
  if (staged && staged.size > PUSH_MAX_SCAN_BYTES) {
    if (staged.size > PUSH_STREAM_SCAN_MAX_BYTES) return `${rel} (${staged.size}B exceeds the ${PUSH_STREAM_SCAN_MAX_BYTES}B scan ceiling)`;
    try {
      return await scanStagedBlobStreamed(root, staged, allowlist);
    } catch (e) {
      return `${rel} (unreadable: ${(e as Error).message.slice(0, 80)})`;
    }
  }
  let blob: Buffer;
  try {
    blob = gitBuffer(root, ['cat-file', '-p', `:${rel}`]);
  } catch (e) {
    // NOT a deletion (the caller checked) — we cannot prove this file is clean.
    // A blob we can't read (missing index entry, over maxBuffer, git error)
    // must never sail through the only pre-push secret gate.
    return `${rel} (unreadable: ${(e as Error).message.slice(0, 80)})`;
  }
  if (blob.length > PUSH_MAX_SCAN_BYTES) {
    // Its size was not looked up, and it is too big to scan in-memory → block rather than exempt.
    return `${rel} (${blob.length}B exceeds the ${PUSH_MAX_SCAN_BYTES}B scan cap)`;
  }
  // Binary (NUL-sniffed) files are scanned ANYWAY — a NUL byte doesn't mean
  // the blob is secret-free (an ASCII key can sit inside a "binary" file).
  // Buffer.toString('utf-8') keeps ASCII runs intact so the named patterns
  // still fire; invalid byte sequences become U+FFFD and simply don't match.
  const text = blob.toString('utf-8');
  return scanText(text, { allowlist });
}

/**
 * Ensure SOME git identity exists so the commit can't fail on a fresh
 * machine. Never overrides an existing name/email (any config scope).
 */
function ensureLocalIdentity(root: string): void {
  if (tryGit(root, ['config', '--get', 'user.email']) === null) {
    git(root, ['config', 'user.email', 'bootstrap@localhost']);
  }
  if (tryGit(root, ['config', '--get', 'user.name']) === null) {
    git(root, ['config', 'user.name', 'gbrain-bootstrap']);
  }
}

// ── Remote-privacy verification [G8] ────────────────────────────────────────

export type RemotePrivacyVerdict =
  | { verdict: 'private' }
  | { verdict: 'not_private'; detail: string }
  | { verdict: 'unverifiable'; detail: string };

/** Parse `owner/repo` out of a github.com remote URL (https, scp-like, or
 * ssh://). Back-compat adapter over the canonical repo-visibility parser. */
export function parseGithubOwnerRepo(url: string): string | null {
  return githubOwnerRepoString(url);
}

/** Whether origin is private, for `gbrain bootstrap verify` (repo-visibility.ts has the verdict matrix; a private verdict is cached for an hour). */
export async function verifyRemotePrivacy(root: string): Promise<RemotePrivacyVerdict> {
  const url = tryGit(root, ['remote', 'get-url', 'origin'], { timeoutMs: 10_000 });
  if (!url) return { verdict: 'unverifiable', detail: 'no origin remote configured' };
  if (readCachedPrivateVerdict(url) !== null) return { verdict: 'private' };
  const v = await verifyRepoVisibility({ originUrl: url, repoDir: root });
  if (v.verdict === 'private') noteRemoteVerdict(url, v, { seen: false });
  if (v.verdict === 'private') return { verdict: 'private' };
  if (v.verdict === 'public') return { verdict: 'not_private', detail: v.detail };
  return { verdict: 'unverifiable', detail: v.detail };
}

export const PUBLIC_CHATS_REASON = 'origin is public and the unpushed commits hold imported chats (.gbrain-owned/), so nothing was pushed. Make the repository private and push again';
/** Every commit that touches an owned folder, at any depth of the repository. Ask with `--full-history`: with a path, Git otherwise follows only one side of a merge. */
export const OWNED_FOLDER_PATHSPEC = `:(glob)**/${OWNED_FOLDER_ROOT}/**`;

/** Where `git push origin` sends the commits: every push URL, or the fetch URL when none is set. */
function pushUrls(root: string, originUrl: string): string[] {
  const urls = tryGit(root, ['remote', 'get-url', '--push', '--all', 'origin'], { timeoutMs: 10_000 })?.split('\n').map(u => u.trim()).filter(Boolean);
  return urls?.length ? urls : [originUrl];
}

/**
 * Whether pushing `target` to `url` adds imported chat files there. Asks the remote for its tip, because origin may have been
 * pointed at another repository since the last fetch; what Git cannot tell counts as yes.
 */
function addsChats(root: string, target: string, branch: string, url: string): boolean {
  const tip = tryGit(root, [...pushSsrfFlags(), 'ls-remote', '--heads', '--end-of-options', url, `refs/heads/${branch}`], { timeoutMs: 120_000, auth: true })?.split(/\s/)[0];
  if (!tip) return true;
  // `-c` names a merge's files only where it differs from all its parents, so merging a branch older than the chats already there adds none.
  return tryGit(root, ['--no-replace-objects', 'log', '--full-history', '-c', '--root', '--name-only', '--format=', '--no-show-signature', '--no-follow', `${tip}..${target}`, '--', OWNED_FOLDER_PATHSPEC]) !== '';
}

/** File-plane off switch for the check and the warning: `gbrain config set push.allow_unverified_remote true`.
 * Read tolerantly from ~/.gbrain/config.json — detached hook children never see
 * a shell export, and the DB plane is unreadable while a serve holds the
 * single-writer lock, so the file plane is the only channel that always works. */
export function configAllowsUnverifiedRemote(): boolean {
  try {
    const cfg = loadConfigFileOnly();
    const v = cfg?.push?.allow_unverified_remote as unknown;
    return v === true || v === 'true' || v === '1';
  } catch {
    return false;
  }
}

// ── push-status.json [B4] ───────────────────────────────────────────────────

/** Legacy single-file location (pre-per-root). Read-only compatibility: the
 * reader consults it only when NO per-root files exist yet (fresh upgrade). */
export function pushStatusPath(): string {
  return join(resolveGbrainHome(), 'bootstrap', 'push-status.json');
}

/** Stable short key for per-root state files [D3/D13]: one gbrain home serves
 * many bootstrap workspaces, so every push/debounce/announce state file is
 * keyed by workspace root — a single shared file is last-writer-wins, which
 * either masks one workspace's failure or defeats another's debounce. */
export function workspaceRootHash(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 12);
}

export function pushStatusPathForRoot(root: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- resolveGbrainHome() is the validated GBRAIN_HOME directory and workspaceRootHash(root) is a 12-char sha256 hex digest
  return join(resolveGbrainHome(), 'bootstrap', `push-status-${workspaceRootHash(root)}.json`);
}

/** One parsed push-status record [D8: one reader, three formatters]. */
export interface PushStatusEntry {
  ts?: string;
  ok?: boolean;
  reason?: string;
  ahead?: number;
  repoRoot?: string;
  /** #6083: machine code of a refusal (`writer_coordinator_required` on a managed worktree). */
  code?: string;
  /** What to do about a push that waits for an answer of the user's, with its command. */
  suggestion?: string;
  /** The branch that answer is about. */
  waits?: string;
  /** Absolute path of the status file (per-root announce-state keying). */
  file: string;
}

const PUSH_STATUS_FILE_RE = /^push-status-[0-9a-f]{12}\.json$/;

/** One push-status file as a record, or null when it is missing, torn or not
 * a JSON object (#7377: a whole-file primitive, array or null is unreadable,
 * never an empty record that reads as a success). Never throws. */
function parsePushStatusFile(file: string): PushStatusEntry | null {
  try {
    const s: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return s !== null && typeof s === 'object' && !Array.isArray(s) ? { ...(s as Omit<PushStatusEntry, 'file'>), file } : null;
  } catch {
    return null;
  }
}

/** #7377: a recorded repoRoot is gone only when stat answers ENOENT or
 * ENOTDIR. A denied traversal (EACCES, EPERM), an I/O error or a value that
 * is not an absolute path is unreadable, never proof the workspace is gone. */
function pushStatusRootState(root: unknown): 'present' | 'gone' | 'unreadable' {
  if (root === undefined) return 'present';
  if (typeof root !== 'string' || !isAbsolute(root)) return 'unreadable';
  try {
    statSync(root);
    return 'present';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unreadable';
  }
}

/** Every authoritative push-status file, classified: a live record, the
 * record of a workspace that no longer exists, or unreadable. Per-root files
 * win; the legacy global file is consulted only when none exist. */
function classifyPushStatusFiles(): Array<PushStatusEntry | 'gone' | 'unreadable'> {
  let dir: string;
  let names: string[] = [];
  try {
    dir = join(resolveGbrainHome(), 'bootstrap');
    names = readdirSync(dir).filter((n) => PUSH_STATUS_FILE_RE.test(n));
  } catch {
    return [];
  }
  // The legacy file is consulted only when NO per-root FILES exist on disk —
  // a stale pre-upgrade record must never shadow live-but-unreadable state.
  if (names.length === 0) {
    const legacy = parsePushStatusFile(pushStatusPath());
    return legacy ? [legacy] : existsSync(pushStatusPath()) ? ['unreadable'] : [];
  }
  return names.map((n) => {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- n is a readdirSync(dir) entry that matched PUSH_STATUS_FILE_RE
    const entry = parsePushStatusFile(join(dir, n));
    if (!entry) return 'unreadable';
    // A record whose workspace no longer exists is a ghost: it can never be
    // cleared by a re-push (the root is gone), so it must not feed the
    // failure banner / staleness note forever (deleted Conductor workspaces
    // are routine). Entries without repoRoot (legacy shape in a per-root
    // file) are kept — absence of evidence is not a ghost.
    const state = pushStatusRootState(entry.repoRoot);
    return state === 'present' ? entry : state;
  });
}

/** Tolerant reader over every push-status file (banner, SessionStart note,
 * and doctor all consume THIS — one parse, one schema owner). Per-root files
 * win; the legacy global file is consulted only when none exist, so a stale
 * pre-upgrade record can't shadow live per-root state. Unreadable files and
 * records of gone workspaces are skipped; doctor tells them apart with
 * pushStatusRecordCounts. */
export function readPushStatuses(): PushStatusEntry[] {
  return classifyPushStatusFiles().filter((e): e is PushStatusEntry => typeof e !== 'string');
}

/** #7377: how many authoritative push-status files hold the record of a
 * workspace that no longer exists, and how many hold nothing readable. Doctor
 * reads an empty readPushStatuses() through this, so retained history of
 * deleted workspaces is not reported as an unreadable status. */
export function pushStatusRecordCounts(): { gone: number; unreadable: number } {
  const states = classifyPushStatusFiles();
  return { gone: states.filter((s) => s === 'gone').length, unreadable: states.filter((s) => s === 'unreadable').length };
}

/** True when any push-status file exists on disk (parseable or not). The
 * reader skips corrupt files silently; doctor pairs this with an empty read
 * to say "status present but unreadable" instead of saying nothing. */
export function pushStatusFilesExist(): boolean {
  try {
    const dir = join(resolveGbrainHome(), 'bootstrap');
    if (readdirSync(dir).some((n) => PUSH_STATUS_FILE_RE.test(n))) return true;
  } catch {
    /* fall through */
  }
  try {
    return existsSync(pushStatusPath());
  } catch { /* silent-read-ok: invalid GBRAIN_HOME reports no push-status files instead of throwing from read-only probe */
    return false;
  }
}

/** The per-root status for one workspace, or null. Direct keyed read first —
 * the scan is only a fallback for legacy records carrying a repoRoot field. */
export function readPushStatusForRoot(root: string): PushStatusEntry | null {
  let direct: PushStatusEntry | null = null;
  try {
    direct = parsePushStatusFile(pushStatusPathForRoot(root));
  } catch { /* silent-read-ok: invalid GBRAIN_HOME falls back cleanly on read-only push-status lookup */
    direct = null;
  }
  return direct ?? readPushStatuses().find((e) => e.repoRoot === root) ?? null;
}

/**
 * #5432: the push-status record that belongs to workspace `ws`, or null. A
 * record matches by its repoRoot (symlinks resolved on both sides); a single
 * legacy record with no repoRoot is attributed to `ws`. Another root's record
 * is never reported as this workspace's push state.
 */
export function pushStatusForWorkspace(entries: readonly PushStatusEntry[], ws: string): PushStatusEntry | null {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- comparison only: normalizes the operator's own push-status repoRoot and workspace path to compare them; nothing is read or written at the resolved path
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const target = real(ws);
  const own = entries.find((e) => e.repoRoot !== undefined && real(e.repoRoot) === target);
  if (own) return own;
  return entries.length === 1 && entries[0]!.repoRoot === undefined ? entries[0]! : null;
}

/** One aggregation for every status surface (SessionStart note, doctor,
 * banner counting): the failing entries and the stalest success timestamp. */
/** Failure reasons carry remote-influenced text (git stderr → rung log →
 * push-status.reason). Clamp to a safe printable charset + length before ANY
 * model- or human-visible surface embeds it (banner, doctor, status blob) so
 * it can't become an injection or formatting vector — the free-form
 * counterpart to hook.ts's reasonCode() for typed codes. */
export function sanitizePushReason(reason: string | undefined): string {
  if (!reason) return 'unknown reason';
  return reason.replace(/[^\x20-\x7E]/g, ' ').replace(/[`$\\]/g, "'").slice(0, 140);
}

const PUSH_REASON_MAX_CHARS = 140;

/**
 * The `blocked_secrets` reason: a summary that `sanitizePushReason` passes
 * through unclipped, so hook and doctor surfaces show the count, the first
 * location and where the fix steps are. The location keeps its tail (file
 * name and line) when the budget is short.
 */
export function blockedSecretsReason(findings: readonly PushSecretFinding[]): string {
  const first = findings[0]!;
  const head = `${findings.length} secret finding(s), first `;
  const tail = ` [${first.pattern}]; nothing committed. Run gbrain sources push for fix steps`;
  const budget = PUSH_REASON_MAX_CHARS - head.length - tail.length;
  const loc = `${first.file}:${first.line}`;
  const shown = loc.length <= budget ? loc : `...${loc.slice(-Math.max(1, budget - 3))}`;
  return `${head}${shown}${tail}`.slice(0, PUSH_REASON_MAX_CHARS);
}

/**
 * DX-4: before the scanner learned truncated key bodies, a private key with
 * no END fence in view was claimed header-only, so an allowlist line could
 * hold the fingerprint of the bare BEGIN header. The scanner reports that
 * pre-wave fingerprint as `legacyFingerprint`; return the allowlist entry it
 * matches, if any.
 */
function staleHeaderOnlyEntry(legacyFingerprint: string | undefined, allowlist: readonly string[]): string | undefined {
  if (!legacyFingerprint) return undefined;
  const legacyHex = legacyFingerprint.slice('sha256:'.length);
  return allowlist.find((entry) => {
    if (!entry.startsWith('sha256:')) return false;
    const prefix = entry.slice('sha256:'.length).toLowerCase();
    return prefix.length >= ALLOWLIST_FINGERPRINT_MIN_HEX && prefix.startsWith(legacyHex);
  });
}

/** The exact `gbrain sources push` invocation that re-runs this push from any directory. */
function pushRetryCommand(opts: WorkspacePushOpts): string {
  return [
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- display only: the printed retry command names the caller's own workspace dir; nothing is read or written here.
    'gbrain sources push --path', shellQuote(resolve(opts.dir)),
    ...(opts.branch ? ['--branch', shellQuote(opts.branch)] : []),
    ...(opts.allowUnverifiedRemote ? ['--allow-unverified-remote'] : []),
  ].join(' ');
}

/** Attach the DX-3 refusal guidance to one file's findings; no value ever reaches the output. */
export function buildPushFindings(input: {
  file: string;
  findings: readonly SecretFinding[];
  allowlist: readonly string[];
  allowlistPath: string;
  retryCommand: string;
}): PushSecretFinding[] {
  return input.findings.map(({ legacyFingerprint, ...f }) => {
    const out: PushSecretFinding = {
      ...f,
      file: input.file,
      allowlistPath: input.allowlistPath,
      allowCommand: `printf '\\n%s\\n' ${f.fingerprint} >> ${shellQuote(input.allowlistPath)}`,
      retryCommand: input.retryCommand,
      docs: SECRET_SCAN_REFUSAL_DOCS,
    };
    const entry = staleHeaderOnlyEntry(legacyFingerprint, input.allowlist);
    if (entry) out.staleAllowlistEntry = { entry, replacement: f.fingerprint };
    return out;
  });
}

/**
 * Human rendering of a `blocked_secrets` result for `gbrain sources push`.
 * Every line comes from the structured findings, so the CLI text and the
 * `--json` output carry the same commands.
 */
export function formatBlockedSecrets(findings: readonly PushSecretFinding[]): string[] {
  const version = (since: string) => `gbrain v${since.replace(/^v/, '')}`;
  const lines = ['PUSH BLOCKED — secret scan findings (nothing committed):'];
  for (const f of findings) {
    lines.push(`  ${f.file}:${f.line} [${f.pattern}] ${f.redactedPreview}`);
    lines.push(`    fingerprint: ${f.fingerprint}`);
    if (f.since) lines.push(`    rule [${f.pattern}] blocks pushes since ${version(f.since)}`);
    if (f.staleAllowlistEntry) {
      const { entry, replacement } = f.staleAllowlistEntry;
      lines.push(
        `    stale allowlist entry: ${entry} matched only this key's BEGIN header ` +
          `${f.since ? `before ${version(f.since)}` : 'before this version'}; the fingerprint now covers the key body.`,
      );
      lines.push(`    if the key is a reviewed false positive, replace that line in ${shellQuote(f.allowlistPath)} with: ${replacement}`);
    }
    lines.push(`    allow this finding: ${f.allowCommand}`);
  }
  const first = findings[0];
  if (!first) return lines;
  lines.push(
    'Remove a real credential from the file (and rotate it) first. Allowlist only a reviewed false positive',
    `with the "allow this finding" command above (it appends to ${shellQuote(first.allowlistPath)}), then retry:`,
    `  ${first.retryCommand}`,
    `Docs: ${first.docs}`,
  );
  return lines;
}

/**
 * #5799: a recorded push status that no longer describes a live legacy push.
 * On a managed canonical worktree the legacy push is fenced
 * (`writer_coordinator_required`) and the coordinator's git effect publishes
 * page writes without ever writing push-status, so the refusal record (or a
 * success from before the worktree was claimed) would feed the FAILING
 * banner and the staleness note forever. True for a refusal record (its
 * `code`, or the `reason` prefix an older record carries) and for any record
 * whose root is a managed worktree now. A root whose marker cannot be read
 * is not assumed managed.
 */
export function isSupersededPushStatus(entry: Pick<PushStatusEntry, 'code' | 'reason' | 'repoRoot'>): boolean {
  if (entry.code === 'writer_coordinator_required' || entry.reason?.startsWith('writer_coordinator_required:')) return true;
  if (entry.repoRoot === undefined) return false;
  try {
    return isManagedFilesystemPath(entry.repoRoot);
  } catch {
    return false;
  }
}

/** The recorded statuses that still describe a live legacy push (#5799); the status surfaces read these. */
export function livePushStatuses(entries: readonly PushStatusEntry[]): PushStatusEntry[] {
  return entries.filter((e) => !isSupersededPushStatus(e));
}

export function summarizePushStatuses(entries: PushStatusEntry[]): {
  failing: PushStatusEntry[];
  stalestTs: number | null;
} {
  const failing = entries.filter((e) => e.ok === false);
  const stamps = entries.map((e) => Date.parse(e.ts ?? '')).filter((t) => Number.isFinite(t));
  return { failing, stalestTs: stamps.length > 0 ? Math.min(...stamps) : null };
}

function writePushStatus(
  status: { ts: string; ok: boolean; reason?: string; ahead?: number; repoRoot: string; code?: string; suggestion?: string },
): void {
  try {
    ensureGbrainHome();
    const p = pushStatusPathForRoot(status.repoRoot);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    // tmp+rename (the writeReceipt pattern): a concurrent reader never sees a
    // torn half-written status file.
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, p);
  } catch { /* best-effort — status telemetry never fails a push */ }
}

// ── The push sequence ───────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Commits ahead of origin/<branch> (undefined when git can't answer).
 * Exported for the backup-coverage probe (src/core/backup/coverage.ts). */
export function aheadCount(root: string, branch: string): number | undefined {
  const out = tryGit(root, ['rev-list', '--count', `origin/${branch}..HEAD`], { timeoutMs: 15_000 });
  if (out === null) return undefined;
  const n = parseInt(out, 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * #5606: `sources push` on a managed canonical worktree is refused with the
 * managed equivalent named, not a bare "submit through the coordinator": the
 * persistence owner's Git effect is the writer for page files, the writer
 * verbs check and enable it, and files that are not pages are the operator's
 * to push with plain git. Same code, so every surface that keys on it still does.
 */
export function managedPushRefusal(dir: string, root: string | null | undefined, cause: OperationError): OperationError {
  const managed = managedFilesystemRootFor(root ?? dir) ?? managedFilesystemRootFor(dir);
  const source = managed?.sourceId;
  const name = source ?? '<source>';
  const error = new OperationError('writer_coordinator_required',
    `${managed?.root ?? root ?? dir} is the managed canonical worktree${source ? ` of source ${source}` : ''}; gbrain sources push is not its Git writer.`,
    `Page writes there are committed and pushed by the persistence owner's Git effect, not by sources push. Check it with gbrain sources writer status${source ? ` ${source}` : ''} --json `
    + `(git_durability, parked effects). If git_durability is off or unknown, enable it with gbrain sources writer git-durability ${name} --enable --dry-run, then the apply command it prints; `
    + `after a push credential change, gbrain sources writer git-durability ${name} --pat-file <path> re-wires it and retries the parked pushes. `
    + 'Files that are not gbrain pages (MEMORY.md, daily notes) are not published by the owner: review the diff and push them with plain git; the sources push secret scan does not run then.');
  error.detail = cause.detail;
  return error;
}

type PushFailure = Pick<WorkspacePushResult, 'reason' | 'code' | 'suggestion' | 'detail'> & { status: 'error' | 'push_failed' | 'blocked_history' };

/** Set on the push a session hook starts by itself. A commit the user's own Git hook refused is not brought to that hook again (#295631). */
export const PUSH_UNSEEN_ENV = 'GBRAIN_PUSH_UNSEEN';

/** The result of a refusal by the user's own hook. */
const hookFailure = (root: string, e: OperationError) => ({ code: e.code, reason: e.message,
  suggestion: `${e.suggestion ?? ''} In this workspace that is: gbrain sources push --path ${shellQuote(root)}`.trim(), ...(e.detail !== undefined ? { detail: String(e.detail) } : {}) });

const unattended = () => process.env[PUSH_UNSEEN_ENV] === '1';

/**
 * Step 7 of {@link workspacePush}: the push carries every local commit origin lacks, including ones a script made with
 * plain `git commit` that the staged scan never saw, so the exact commit pushed is range-scanned against origin's tip,
 * read from origin itself (the pull may have fetched another upstream remote) and leased on (#8902). Tags never ride
 * along. Returns the failure (blocked_history for a scan refusal), or null when pushed.
 */
function pushScannedCommit(root: string, target: string, branch: string, log: (line: string) => void, scanTimeoutMs?: number): PushFailure | null {
  const upstream = { root, branch, remote: 'origin', mergeRef: `refs/heads/${branch}`, trackingRef: `refs/remotes/origin/${branch}` };
  const ask = (args: string[]) => runGit(root, args);
  // Read before origin is asked: a post-commit hook may push the branch in between, which is then there and not gone.
  let held = askSync(upstreamHeld(upstream.trackingRef, 'origin'), ask);
  const heads = tryGit(root, [...pushSsrfFlags(), 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeoutMs: 120_000, auth: true });
  if (heads === null) return { status: 'push_failed', reason: `could not read origin's ${branch}; nothing pushed` };
  // What origin's default branch has needs no second scan on a new branch, and a branch that was merged there and then deleted took nothing out.
  const main = !heads && tryGit(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']) !== upstream.trackingRef
    && tryGit(root, [...pushSsrfFlags(), 'fetch', ...GIT_SSRF_SUBCOMMAND_FLAGS, '--no-tags', 'origin', 'HEAD'], { timeoutMs: 120_000, auth: true }) !== null
    ? tryGit(root, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}']) : null;
  if (main) held = held.filter(commit => tryGit(root, ['merge-base', '--is-ancestor', commit, main]) === null);
  const fetched = !heads || tryGit(root, [...pushSsrfFlags(), '-c', 'core.logAllRefUpdates=true', 'fetch', ...GIT_SSRF_SUBCOMMAND_FLAGS, '--no-tags', 'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeoutMs: 120_000, auth: true }) !== null;
  if (!fetched) return { status: 'push_failed', reason: `could not fetch origin's ${branch}; nothing pushed` };
  const base = heads ? tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]) ?? '' : '';
  if (heads && !base) return { status: 'push_failed', reason: `could not read origin's ${branch} after fetching it; nothing pushed` };
  if (base && tryGit(root, ['merge-base', '--is-ancestor', base, target]) === null) {
    return { status: 'push_failed', reason: `local ${branch} does not contain origin/${branch}; nothing pushed (rerun to pull first)` };
  }
  const refusal = stagedScanPublishRefusal(root, base || main && tryGit(root, ['merge-base', main, target]) || '', target, { timeoutMs: scanTimeoutMs, progress: log, retryArgv: ['gbrain', 'sources', 'push', '--path', root] });
  if (refusal) {
    log(`PUSH BLOCKED: ${refusal.code}: ${refusal.message}`);
    return { status: 'blocked_history', code: refusal.code, reason: `${refusal.code}: ${refusal.message}`, suggestion: refusal.suggestion,
      ...(refusal.detail !== undefined ? { detail: String(refusal.detail) } : {}) };
  }
  try {
    assertUpstreamKept(upstream, base || null, target, held,
      () => tryGit(root, [...pushSsrfFlags(), 'fetch', ...GIT_SSRF_SUBCOMMAND_FLAGS, '--no-tags', '--unshallow', 'origin', upstream.mergeRef], { timeoutMs: 300_000, auth: true }) !== null);
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    log(`PUSH BLOCKED: ${e.code}: ${e.message}`);
    return { status: 'push_failed', code: e.code, reason: e.message, ...(e.suggestion ? { suggestion: e.suggestion } : {}), ...(e.detail !== undefined ? { detail: String(e.detail) } : {}) };
  }
  try {
    obeyPrePushSync(root, { remote: 'origin', branch, sha: target, ref: `refs/heads/${branch}`, tip: base }, target, unattended());
  } catch (e) {
    return { status: 'push_failed', ...(e instanceof OperationError ? hookFailure(root, e) : { reason: (e as Error).message }) };
  }
  try {
    git(root, [...pushSsrfFlags(), 'push', ...GIT_SSRF_SUBCOMMAND_FLAGS, '--no-verify', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=refs/heads/${branch}:${base}`, 'origin', `${target}:refs/heads/${branch}`], {
      timeoutMs: 120_000, auth: true,
    });
    if (!askSync(pushesElsewhere('origin'), ask)) askSync(noteUpstream(upstream.trackingRef, target), ask);
    clearUpstreamReplaced(root);
    return null;
  } catch (e) {
    return { status: 'push_failed', reason: `git push failed: ${(e as Error).message.slice(0, 200)}` };
  }
}

/**
 * One line naming the merge, rebase, cherry-pick or stash pop that isn't finished in `root`, or null (#13741). `git add -A` would
 * mark its conflicts resolved as they stand, and the push would publish them. Same checks as `gbrain git commit-push`; ending
 * the operation is up to the agent's harness and the user.
 */
async function unfinishedGitOperation(root: string): Promise<Required<Pick<WorkspacePushResult, 'code' | 'reason'>> | null> {
  const [{ assertNoOperationInProgress }, { unmergedPaths }] = await Promise.all([import('./git/commit-push.ts'), import('./git/skipped-paths.ts')]);
  try {
    assertNoOperationInProgress(root);
    return unmergedPaths(root, []).length // no paths named: the whole index
      ? { code: 'commit_paths_unmerged', reason: `commit_paths_unmerged: A git merge or stash pop has unresolved conflicts in ${root}. Nothing was committed or pushed.` }
      : null;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    return { code: e.code, reason: `${e.code}: ${e.message} Nothing was committed or pushed.` };
  }
}

/** Puts back what an update of the checkout that stopped left cut short or missing (#14140); `git add -A` would take it for the user's edits. What it says when it can't, or when the user may have made such an edit. */
async function cutShortByUpdate(root: string): Promise<Required<Pick<WorkspacePushResult, 'code' | 'reason' | 'suggestion'>> | null> {
  const [{ acquireCommitLockAsync }, { assertNoneCutShort, hasUnfinishedMove }] = await Promise.all([import('./git/commit-push.ts'), import('./git/unfinished-move.ts')]);
  if (!hasUnfinishedMove(root)) return null;
  try {
    const lock = await acquireCommitLockAsync(root);
    try { assertNoneCutShort(root, ['.']); } finally { await lock.release(); }
    return null;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    return { code: e.code, reason: `${e.code}: ${e.message}`, suggestion: e.suggestion ?? '' };
  }
}

/** `free`: origin answered and has no branch of that name, or one that only this checkout pushed. */
type Unpublished = Required<Pick<WorkspacePushResult, 'reason' | 'suggestion'>> & Pick<WorkspacePushResult, 'code'> & { free?: boolean };
/** A push that waits for an answer of the user's: its status keeps the command, and the same answer is not asked for again. */
const WAITS_FOR_USER: readonly unknown[] = ['push_branch_unpublished', 'git_detached_head'];

/**
 * The branch of origin that gets this checkout's work, and that `sources pull` reads, when nobody named one (#13529): the one that the checked-out branch follows, if it has the
 * same name and origin still has it. Without an upstream only origin's default or only branch, or an empty origin, is safe: another branch of that name may be somebody else's.
 */
export function publishedBranch(root: string): string | Unpublished {
  const again = `gbrain sources push --path ${shellQuote(root)}`, branch = checkedOutBranch(root);
  if (!branch) return { code: 'git_detached_head', reason: 'the checkout is on a detached HEAD, not on a branch; nothing was committed or pushed',
    suggestion: `Check out the branch this work belongs to (git -C ${shellQuote(root)} switch <branch>), then run: ${again}` };
  const known = tryGit(root, ['show-ref', '--verify', `refs/remotes/origin/${branch}`]) !== null;
  let main = tryGit(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])?.replace(/^refs\/remotes\/origin\//, '');
  if (branch === main && known || tryGit(root, ['remote', 'get-url', 'origin']) === null) return branch;
  const upstream = upstreamOnOrigin(root, branch), follows = upstream !== undefined && upstream !== branch;
  if (follows && /^(upstream|tracking)$/.test(tryGit(root, ['config', '--get', 'push.default']) ?? '')) return upstream;
  const said = tryGit(root, [...pushSsrfFlags(), 'ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*'], { timeoutMs: 120_000, auth: true });
  const heads = said === null ? null : [...said.matchAll(/^[0-9a-f]+\trefs\/heads\/(.+)$/gm)].map(match => match[1]!);
  if (!follows && !heads) {
    if (upstream) return branch; // The push itself says what is wrong with origin.
    return { reason: `origin did not answer, so it is not known whether it has branch ${branch}; nothing was committed or pushed`, suggestion: `Try again once origin can be reached: ${again}` };
  }
  main = (said && /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(said)?.[1]) || main;
  const there = heads?.includes(branch), at = there && said!.split('\n').find(line => line.endsWith(`\trefs/heads/${branch}`))!.split('\t')[0]!;
  const moves = (ref: string) => tryGit(root, ['reflog', 'show', '--format=%H %gs', ref])?.split('\n') ?? [];
  const madeHere = (move: string) => move.startsWith(`${at} `) && /^\w+ (?:commit|cherry-pick|revert|am)\b|: Merge made by|\(finish\): /.test(move) && !/fast-forward$/i.test(move) && !move.endsWith(` onto ${at}`);
  // What origin has of it was pushed or made here, so nobody else's work is on it.
  const free = there === false || !!at && tryGit(root, ['merge-base', '--is-ancestor', at, 'HEAD']) !== null && (moves(`refs/remotes/origin/${branch}`).includes(`${at} update by push`) || moves(`refs/heads/${branch}`).some(madeHere));
  if (!follows) {
    if (!heads!.length || there && (upstream || main === branch || heads!.length === 1)) return branch;
    if (there) return { code: 'push_branch_unpublished', free, reason: `branch ${branch} follows no branch, and origin has one of that name that may be somebody else's, so nothing was committed or pushed`,
      suggestion: `Ask the user where this work belongs. To add it to origin's ${branch}, run this once; later pushes then go there by themselves: ${again} --branch ${shellQuote(branch)}. Otherwise give the branch a name of its own first: git -C ${shellQuote(root)} branch -m <name>` };
  }
  const other = follows ? upstream : main && main !== branch ? main : '<branch>';
  return { code: 'push_branch_unpublished', free, reason: `branch ${branch} ${follows ? `follows origin/${upstream} and was never published itself` : 'is not on origin'}, so nothing was committed or pushed`,
    suggestion: `Ask the user where this work belongs. To publish the branch under its own name, run this once; later pushes then go there by themselves: ${again} --branch ${shellQuote(branch)}. To put the work on another branch of origin: ${again} --branch ${other === '<branch>' ? other : shellQuote(other)}` };
}

/**
 * Where a push goes while `here` is checked out. A cloud machine is removed with everything on it, so there a branch that
 * origin lacks, or has from this checkout, is published under its own name. A named branch that exists here but is neither checked out nor on origin
 * is refused: the command may be an answer given for that branch, and the work in the folder belongs to another.
 */
function pushTarget(root: string, here: string | null, named?: string): string | Unpublished {
  if (!named) {
    const own = publishedBranch(root);
    return typeof own !== 'string' && own.free && here && detectExecutionEnvironment() === 'cloud-sandbox' ? here : own;
  }
  if (here && named !== here && tryGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${named}`]) !== null) {
    const said = tryGit(root, [...pushSsrfFlags(), 'ls-remote', 'origin', `refs/heads/${named}`], { timeoutMs: 120_000, auth: true });
    if (said) return named;
    if (said === null) return { reason: `branch ${here} is checked out, not ${named}, and origin did not answer whether it has ${named}, so nothing was committed or pushed`,
      suggestion: `Try again once origin can be reached: gbrain sources push --path ${shellQuote(root)} --branch ${shellQuote(named)}` };
    return { code: 'push_branch_unpublished', reason: `branch ${here} is checked out, not ${named}, and origin does not have ${named} yet, so nothing was committed or pushed`,
      suggestion: `To publish ${named}, check it out first: git -C ${shellQuote(root)} switch ${shellQuote(named)}. To publish the work in the folder now: gbrain sources push --path ${shellQuote(root)} --branch ${shellQuote(here)}` };
  }
  return named;
}

/** Whether the checkout, and `branch` if it is another one, has neither a change nor a commit that no branch of origin has. */
export function nothingToPush(root: string, branch?: string): boolean {
  const status = tryGit(root, ['status', '--porcelain'], { timeoutMs: 2_000 });
  return status !== null && withoutPhysicalRootMetadata(status) === '' && tryGit(root, ['rev-list', '--count', ...branch && tryGit(root, ['show-ref', '--verify', `refs/heads/${branch}`]) ? [`refs/heads/${branch}`] : [], 'HEAD', '--not', '--glob', 'refs/remotes/origin'], { timeoutMs: 2_000 }) === '0';
}

/** Whether `entry` is a push that waited for an answer about work that is gone or on origin by now. */
export const settledByItself = (entry: PushStatusEntry): boolean => !entry.ok && WAITS_FOR_USER.includes(entry.code) && !!entry.repoRoot && nothingToPush(entry.repoRoot, entry.waits);

/** Records the upstream as `git push -u` does, so that the next push knows that this branch is published: where there is none, and where the user named the branch although it followed another. Returns how to take that back: the branch then follows none, so a hook that pushes doesn't send it to the one it came from. */
function recordPublished(root: string, branch: string, named: boolean): (() => void) | undefined {
  const keys = [`branch.${branch}.remote`, `branch.${branch}.merge`] as const, before = keys.map(key => tryGit(root, ['config', '--get', key]));
  if (before[0] !== null && before[0] !== '.' && !(named && before[0] === 'origin' && upstreamOnOrigin(root, branch) !== branch)) return;
  ['origin', `refs/heads/${branch}`].forEach((value, i) => tryGit(root, ['config', keys[i]!, value]));
  return () => keys.forEach(key => tryGit(root, ['config', '--unset', key]));
}

/** Not `--short`: that answers `heads/<branch>` when a tag has the same name. */
export const checkedOutBranch = (root: string): string | null => tryGit(root, ['symbolic-ref', '--quiet', 'HEAD'])?.replace(/^refs\/heads\//, '') || null;

const upstreamOnOrigin = (root: string, branch: string): string | undefined =>
  tryGit(root, ['config', '--get', `branch.${branch}.remote`]) === 'origin' ? tryGit(root, ['config', '--get', `branch.${branch}.merge`])?.replace(/^refs\/heads\//, '') : undefined;

/** Step 5 of {@link workspacePush}. A refusal by the user's own hook leaves nothing staged for a later commit to sweep in, as a blocked secret does; the files keep their bytes. */
function commitStaged(root: string, message: string): { committed: boolean; failed?: Pick<WorkspacePushResult, 'reason' | 'code' | 'suggestion' | 'detail'> } {
  if (tryGit(root, ['diff', '--cached', '--quiet']) !== null) return { committed: false };
  const tree = tryGit(root, ['write-tree']) ?? '';
  let refusal = unattended() && tree ? refusedBefore(root, tree) : null;
  if (!refusal) {
    try {
      commitRecorded(root, message);
      return { committed: true };
    } catch (e) {
      const { status, stdout, stderr } = e as { status?: number | null; stdout?: unknown; stderr?: unknown };
      refusal = commitHookRefusal(root, { code: status ?? null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }, tree);
      if (!refusal) return { committed: false, failed: { reason: `stage/commit failed: ${(e as Error).message.slice(0, 200)}` } };
    }
  }
  tryGit(root, ['reset', '-q']);
  return { committed: false, failed: hookFailure(root, refusal) };
}

export async function workspacePush(opts: WorkspacePushOpts): Promise<WorkspacePushResult> {
  const log = (line: string) => opts.logger?.(line);

  const root = resolveWorkspaceRoot(opts.dir);
  try {
    assertManagedFilesystemWrite(opts.dir);
    if (root) assertManagedFilesystemWrite(root);
  } catch (e) {
    // #5198: the managed-worktree guard refuses before the lock and before
    // finish(), so without this the previous success stays on record and every
    // status surface calls a push that can never run "stale" instead of failing.
    // No lock winner can be in flight here: the same guard refuses every legacy
    // push of this root.
    const refusal = e instanceof OperationError && e.code === 'writer_coordinator_required' ? managedPushRefusal(opts.dir, root, e) : e;
    if (root && refusal instanceof OperationError) {
      writePushStatus({ ts: new Date().toISOString(), ok: false, code: refusal.code, reason: `${refusal.code}: ${refusal.message}`, repoRoot: root });
    }
    throw refusal;
  }
  if (!root) {
    return { ok: false, status: 'error', reason: `not a git repository: ${opts.dir}` };
  }
  // ONE lock spans scan → stage → commit → pull → push [G14/A5, CX2-6].
  const lock = acquirePushLock(root);
  if (!lock.acquired) {
    return {
      ok: true,
      status: 'skipped_in_flight',
      repoRoot: root,
      branch: opts.branch ?? checkedOutBranch(root) ?? undefined,
      lockHolderPid: lock.holderPid,
      reason: `push in flight (pid ${lock.holderPid ?? 'unknown'})`,
    };
  }

  const previous = readPushStatusForRoot(root);
  /** A branch nobody named and that didn't get to origin isn't published: somebody else may take the name there until the next push. */
  let unrecord: (() => void) | undefined;
  const finish = (r: WorkspacePushResult): WorkspacePushResult => {
    if (r.ok) unrecord = undefined;
    // B4: written on success AND failure — only by the lock WINNER (a skip
    // must not clobber the in-flight run's eventual status). Keyed per root
    // [D13] so one workspace's success can never mask another's failure.
    // A refusal already on record is not announced again, and one about no work at all is none.
    if (WAITS_FOR_USER.includes(r.code) && nothingToPush(root)) {
      if (previous && settledByItself(previous)) writePushStatus({ ts: new Date().toISOString(), ok: true, repoRoot: root });
    } else if (!(r.code === 'git_hook_refused' || WAITS_FOR_USER.includes(r.code)) || previous?.code !== r.code || previous?.reason !== r.reason) writePushStatus({
      ts: new Date().toISOString(),
      ok: r.ok,
      ...(r.code !== undefined ? { code: r.code } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      ...(WAITS_FOR_USER.includes(r.code) && r.suggestion ? { suggestion: r.suggestion, waits: checkedOutBranch(root) ?? undefined } : {}),
      ...(r.ahead !== undefined ? { ahead: r.ahead } : {}),
      repoRoot: root,
    });
    // Fix-path invalidation: a successful push changes the backup-coverage
    // answer (workspace failing→ok, unpushed→pushed) — but ONLY when the
    // cached verdict carried something a push can fix. The routine healthy
    // stop-push must not delete an ok cache every session (that would defeat
    // the monthly compute throttle for the healthiest cohort).
    if (r.ok) {
      try {
        const s = loadBackupStatus();
        if (s && (s.overall === 'warn' || s.totals.failing > 0 || s.totals.unpushed > 0)) {
          invalidateBackupStatus();
        }
      } catch {
        /* best-effort */
      }
    }
    return r;
  };

  try {
    if (opts.holdLockMs && opts.holdLockMs > 0) await sleep(opts.holdLockMs);

    const unfinished = await unfinishedGitOperation(root);
    if (unfinished) {
      log(`PUSH BLOCKED: ${unfinished.reason}`);
      return finish({ ok: false, status: 'error', ...unfinished, repoRoot: root, branch: opts.branch });
    }
    const here = checkedOutBranch(root), branch = pushTarget(root, here, opts.branch);
    if (typeof branch !== 'string') {
      const { free: _free, ...refusal } = branch;
      log(`PUSH BLOCKED: ${refusal.code ? `${refusal.code}: ` : ''}${refusal.reason}`);
      return finish({ ok: false, status: 'error', ...refusal, repoRoot: root });
    }
    // Asking origin takes a while. `git add -A` would mark the conflicts of a merge that stopped meanwhile as resolved.
    const started = await unfinishedGitOperation(root);
    if (started) {
      log(`PUSH BLOCKED: ${started.reason}`);
      return finish({ ok: false, status: 'error', ...started, repoRoot: root, branch });
    }
    const cut = await cutShortByUpdate(root);
    if (cut) {
      log(`PUSH BLOCKED: ${cut.reason}`);
      return finish({ ok: false, status: 'error', ...cut, repoRoot: root, branch });
    }
    const switched = () => checkedOutBranch(root) !== here;

    // 2. deny-glob inputs: tracked + untracked listings. `--others` deliberately WITHOUT
    // --exclude-standard: a gitignored deny match (brain.pglite behind a
    // `*.pglite` ignore line) is still reported loudly in excludedUntracked.
    let tracked: string[];
    let untracked: string[];
    try {
      tracked = listZ(root, ['ls-files', '--cached']);
      untracked = listZ(root, ['ls-files', '--others']);
    } catch (e) {
      return finish({
        ok: false, status: 'error', repoRoot: root, branch,
        reason: `git ls-files failed: ${(e as Error).message.slice(0, 140)}`,
      });
    }

    // Deny-glob backstop [G6]: TRACKED match = hard fail, .gitignore state
    // irrelevant (that's the point — a truncated .gitignore can't leak).
    const denyMatch = (p: string) => PUSH_DENY_GLOBS.some((g) => matchesGlob(g, p));
    const trackedDeny = tracked.filter(denyMatch);
    if (trackedDeny.length > 0) {
      const reason =
        `tracked file(s) match the deny list (${trackedDeny.slice(0, 10).join(', ')}` +
        `${trackedDeny.length > 10 ? ', …' : ''}) — remove from the index ` +
        `(git rm --cached <path>) before pushing`;
      log(`PUSH BLOCKED: ${reason}`);
      return finish({
        ok: false, status: 'blocked_tracked_deny', repoRoot: root, branch,
        denyMatches: trackedDeny, reason,
      });
    }
    // `--others` excludes index entries, so every listing IS untracked.
    const untrackedDeny = untracked.filter(denyMatch);

    // 3. stage FIRST — the scan below reads the STAGED blobs, so scanned
    // bytes == committed bytes (scanning disk before `add -A` left a TOCTOU
    // window where a file mutated after the snapshot was committed unscanned).
    const excludedUntracked: string[] = [];
    let stagedForScan: string[];
    try {
      ensureLocalIdentity(root);
      git(root, ['add', '-A'], { timeoutMs: 120_000 });
      // Un-stage any newly-added deny match (tracked ones already hard-failed
      // above, so anything staged AND deny-matched got here via add -A —
      // untrackedDeny names the expected set; the staged list is the source
      // of truth). `git rm --cached` un-adds without touching the disk file.
      const staged = listZ(root, ['diff', '--cached', '--name-only']);
      for (const p of staged.filter(denyMatch)) {
        git(root, ['rm', '--cached', '-q', '--', p]);
        excludedUntracked.push(p);
        log(`excluded from commit (deny list): ${p}`);
      }
      for (const p of untrackedDeny) {
        if (!excludedUntracked.includes(p)) {
          excludedUntracked.push(p); // ignored-but-deny-matched: never staged, still reported
        }
      }
      stagedForScan = staged.filter((p) => !denyMatch(p));
    } catch (e) {
      return finish({
        ok: false, status: 'error', repoRoot: root, branch,
        reason: `stage/commit failed: ${(e as Error).message.slice(0, 200)}`,
      });
    }

    // 4. secret scan over the STAGED content. This is the SOLE
    // block-secrets-before-they-leave control, so it FAILS CLOSED: the only
    // benign "no blob" case is a staged DELETION (removes content — nothing to
    // leak); every OTHER unscannable case (cat-file error, a blob over
    // PUSH_STREAM_SCAN_MAX_BYTES) BLOCKS the push naming the path, rather than
    // silently exempting it. `git cat-file -p :<path>` reads the index blob
    // verbatim (no filters) — exactly what a commit would record; a blob over
    // PUSH_MAX_SCAN_BYTES is streamed by its index oid and scanned in windows.
    let stagedDeletions: Set<string>;
    try {
      stagedDeletions = new Set(listZ(root, ['diff', '--cached', '--name-only', '--diff-filter=D']));
    } catch {
      // Can't enumerate deletions → treat nothing as a deletion (fail closed:
      // a real deletion then reports unscannable, which is safe — it blocks,
      // never leaks).
      stagedDeletions = new Set();
    }
    const allowlist = loadWorkspaceAllowlist(root);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- fixed filename under the resolved workspace root (same path loadWorkspaceAllowlist reads); used only in printed guidance.
    const allowlistPath = join(root, SCAN_ALLOW_FILENAME);
    const allowlistProblems = scanAllowProblems(allowlist);
    for (const p of allowlistProblems) log(`${SCAN_ALLOW_FILENAME} line ${p.entry}: ${p.problem}`);
    const retryCommand = pushRetryCommand(opts);
    const findings: PushSecretFinding[] = [];
    const unscannable: string[] = [];
    const stagedBlobs = stagedBlobSizes(root, stagedForScan);
    for (const rel of stagedForScan) {
      if (pathAllowlisted(rel, allowlist)) continue; // user-declared safe path
      if (stagedDeletions.has(rel)) continue;        // deletion — no content to scan
      const fileFindings = await scanStagedBlob(root, rel, stagedBlobs.get(rel), allowlist);
      if (typeof fileFindings === 'string') {
        unscannable.push(fileFindings);
        continue;
      }
      const blocking = withoutRuleAllowed(fileFindings, rel, allowlist, hit => log(`${rel}:${hit.line} ${hit.pattern} allowed by ${SCAN_ALLOW_FILENAME} line: ${hit.entry}`));
      if (blocking.length === 0) continue;
      for (const f of buildPushFindings({ file: rel, findings: blocking, allowlist, allowlistPath, retryCommand })) {
        findings.push(f);
      }
    }
    if (findings.length > 0) {
      // Restore the index to HEAD (disk files untouched) — a blocked push
      // leaves nothing staged and nothing committed, same as before.
      tryGit(root, ['reset', '-q']);
      const reason = blockedSecretsReason(findings);
      log(`PUSH BLOCKED: ${reason}`);
      return finish({
        ok: false, status: 'blocked_secrets', repoRoot: root, branch, findings, reason,
        ...(allowlistProblems.length ? { allowlistProblems } : {}),
      });
    }
    if (unscannable.length > 0) {
      // Fail CLOSED: an unscannable staged file could hide a secret. Restore
      // the index to HEAD (nothing staged, nothing committed) and block.
      tryGit(root, ['reset', '-q']);
      const summary = unscannable.slice(0, 10).join(', ') + (unscannable.length > 10 ? ', …' : '');
      const reason =
        `secret scan could not read ${unscannable.length} staged file(s): ${summary} — nothing committed. ` +
        `The pre-push secret gate fails closed: remove the file from the index (git rm --cached <path>), ` +
        `keep it under the scan ceiling (${PUSH_STREAM_SCAN_MAX_BYTES}B), or allowlist it in ${SCAN_ALLOW_FILENAME}.`;
      log(`PUSH BLOCKED: ${reason}`);
      return finish({
        ok: false, status: 'blocked_unscannable', repoRoot: root, branch, unscannable, reason,
      });
    }

    // Somebody may start other work on another branch while this runs: that is not committed here, and never pushed to this one's place.
    if (switched()) {
      tryGit(root, ['reset', '-q']);
      const reason = `another branch was checked out while this push of ${here ?? 'a detached HEAD'} ran; nothing was committed or pushed`;
      log(`PUSH STOPPED: ${reason}`);
      return finish({ ok: false, status: 'error', repoRoot: root, branch, reason });
    }

    // The answer to a push can get lost, and a post-commit hook pushes to where the branch goes, so a branch that is to be published is recorded first. A name origin turns out not to have is asked about again. Any other is recorded after its push.
    const named = opts.branch !== undefined || detectExecutionEnvironment() === 'cloud-sandbox';
    const back = branch === here && named ? recordPublished(root, branch, true) : undefined;
    if (opts.branch === undefined) unrecord = back;

    // 5. commit (COMMIT FIRST, then pull — see step 6) [CX2-7].
    const commit = commitStaged(root, opts.commitMessage ?? 'gbrain: workspace push');
    if (commit.failed) return finish({ ok: false, status: 'error', repoRoot: root, branch, ...commit.failed });
    const { committed } = commit;

    const originUrl = tryGit(root, ['remote', 'get-url', 'origin'], { timeoutMs: 10_000 });
    if (originUrl === null) {
      return finish({
        ok: false, status: 'error', repoRoot: root, branch, committed,
        reason: 'no origin remote configured — nothing to push to',
      });
    }
    const urls = pushUrls(root, originUrl);

    // 6. pull AFTER commit [CX2-7] — a dirty tree is impossible here short of
    // a mid-run writer, and divergenceSafePull handles that as skipped_dirty.
    try {
      const pull = switched() ? { status: 'skipped_dirty' as const, detail: '' } : divergenceSafePull(root, branch, { strategy: opts.pullStrategy, on: here ?? undefined });
      if (pull.status === 'conflict_aborted') {
        return finish({
          ok: false, status: 'pull_conflict', repoRoot: root, branch, committed,
          ahead: aheadCount(root, branch),
          reason: pull.detail,
        });
      }
      if (pull.status === 'blocked') log(`WARN: ${pull.detail} Pushing the committed HEAD anyway`);
      if (pull.status === 'skipped_dirty') {
        log('WARN: tree re-dirtied mid-run — pull skipped; pushing the committed HEAD anyway');
      }
    } catch (e) {
      // fetch failure etc. — still attempt the push; it will name the problem.
      log(`WARN: pull failed (${(e as Error).message.slice(0, 120)}); attempting push`);
    }

    // Imported chats stay out of a public repository. Asked after the pull, so the remote's own commits are known here, about
    // the one commit the push then names (another can land meanwhile) and the history it sends (`git replace` hides part of it from `git log`).
    const target = tryGit(root, ['rev-parse', '--verify', `${here ? `refs/heads/${here}` : 'HEAD'}^{commit}`]);
    if (!target) return finish({ ok: false, status: 'error', repoRoot: root, branch, committed, reason: 'HEAD names no commit; nothing to push' });
    const chats = tryGit(root, ['--no-replace-objects', 'rev-list', '--count', '--full-history', target, '--', OWNED_FOLDER_PATHSPEC]) !== '0';
    for (const url of chats ? urls : []) {
      if (!await remoteIsPublic({ originUrl: url, repoDir: root }) || !addsChats(root, target, branch, url)) continue;
      const reason = PUBLIC_CHATS_REASON;
      log(`PUSH REFUSED: ${reason}`);
      return finish({ ok: false, status: 'refused_visibility', repoRoot: root, branch, committed, reason });
    }

    // Said right before the push, so a run that stops earlier doesn't use the warning up.
    const quiet = opts.allowUnverifiedRemote || process.env.GBRAIN_ALLOW_UNVERIFIED_REMOTE === '1' || configAllowsUnverifiedRemote();
    const notices: string[] = [];
    for (const url of quiet ? [] : urls) {
      const due = await publicRemoteNotice({ originUrl: url, repoDir: root, seen: opts.seen === true });
      if (due) notices.push(due);
    }
    const notice = notices.join(' ');
    if (notice) log(`WARN: ${notice}`);

    // 7. push — even with no new commit (a prior failure may have left local ahead).
    const failed = pushScannedCommit(root, target, branch, log, opts.scanTimeoutMs);
    if (failed) return finish({ ok: false, ...failed, repoRoot: root, branch, committed, ahead: aheadCount(root, branch), ...(notice ? { notice } : {}) });

    if (branch === here && !named) recordPublished(root, branch, false);
    const ahead = aheadCount(root, branch) ?? 0;
    log(`pushed ${root} → origin/${branch}${committed ? ' (new commit)' : ''}`);
    return finish({
      ok: true, status: 'pushed', repoRoot: root, branch, committed, ahead,
      ...(excludedUntracked.length > 0 ? { excludedUntracked } : {}),
      ...(notice ? { notice } : {}),
    });
  } finally {
    unrecord?.();
    lock.handle.release();
  }
}
