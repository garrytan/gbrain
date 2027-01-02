/**
 * One checkout brought level with its upstream, the engine-free half of `gbrain sources git-reconcile` (the managed half
 * runs `gbrain sources refresh`). Idempotent: a checkout already level costs one fetch and reports in_sync. Behind:
 * the shared pull (fast-forward, never a rebase). Ahead or diverged: the upstream-rewrite check, then the shared
 * publish with the secret gate (merged in memory, never a rebase or force-push, refusing on a conflict), bound with
 * --expect-remote to the upstream the rewrite check read, so a force-push after the check refuses instead of being
 * merged back. The pull and the publish run as bounded `gbrain git commit-push` children (their Git work is synchronous),
 * so a caller's event loop (the autopilot daemon's) never blocks. Concurrent callers take turns on the reconcile lock.
 */
import { execFileBounded } from '../bounded-child-exec.ts';
import { classifyGitCheckout } from '../git-checkout.ts';
import { CHECKOUT_BLOCKED_EXIT_CODE } from '../exit-codes.ts';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV_AUTH, GIT_SSRF_SUBCOMMAND_FLAGS, ownRemoteTransportFlags } from '../git-transport.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { acquireNativeLock } from '../persistence/native-lock.ts';
import { CHILD_ENV, resolveChildCliInvocation } from '../minions/job-isolation.ts';
import type { Notice } from '../agent-output.ts';
import { noteFetched, type Blocking } from './behind.ts';
import type { MergedEdits } from './merge-edits.ts';
import type { Behind, BlockedFiles } from './fast-forward.ts';
import { refusedBefore } from './user-hooks.ts';
import { upstreamBeforeFetch, upstreamRewrite, type GitRead } from './upstream-history.ts';

export type CheckoutReconcileStatus = 'in_sync' | 'published' | 'fast_forwarded' | 'lagging' | 'unpublished' | 'no_repo' | 'no_upstream';

export interface CheckoutLevel { branch: string; upstream: string; remote: string; mergeRef: string; head: string; target: string; ahead: number; behind: number }

export interface CheckoutReconcile {
  root: string; status: CheckoutReconcileStatus; ahead: number; behind: number;
  /** The upstream tip after the run (what the remote holds), when there is an upstream. */
  sha?: string; integrated?: number; reason?: string;
  /** `lagging`: the files that keep the checkout from advancing. */
  blocked_files?: BlockedFiles;
  /** `lagging`: how far behind, each file in the way with its next step, and the question for the user once it has lasted (behind.ts). */
  lag?: Behind; blocking?: Blocking[]; notices?: Notice[];
  merged_edits?: MergedEdits;
  /** Local commits were left unpublished because automatic publishing is off; the upstream's were still brought in. */
  held?: true;
}

export function gitReader(root: string, timeoutMs = 120_000): GitRead {
  return async (args, ...expected) => {
    const out = await execFileBounded('git', ['-C', root, ...args], { timeout: timeoutMs, env: gitChildEnv({ GIT_TERMINAL_PROMPT: '0' }), maxBuffer: 64 * 1024 * 1024 });
    const code = out.error ? (typeof out.error.code === 'number' ? out.error.code : -1) : 0;
    if (code === 0 || expected.includes(code)) return { stdout: String(out.stdout) };
    throw opError('git_unavailable', `git ${args.join(' ')} failed in ${root}: ${String(out.stderr).trim().split('\n')[0] || `exit ${code}`}`,
      `Run git -C ${root} status, fix what git reports, then retry.`);
  };
}

/** The upstream fetch: the checkout's own remote, with transport hardening (no redirects, no external helpers, no submodules) and credentials allowed but never a prompt. */
export function upstreamFetch(root: string, remote: string, ref: string, timeout = 120_000): { argv: string[]; env: NodeJS.ProcessEnv; options: { timeout: number; env: NodeJS.ProcessEnv } } {
  const options = { timeout, env: gitChildEnv({ ...GIT_ENV_AUTH }) };
  return { argv: ['-C', root, ...ownRemoteTransportFlags(), '-c', 'core.logAllRefUpdates=true', 'fetch', ...GIT_SSRF_SUBCOMMAND_FLAGS, '--no-tags', '--quiet', remote, ref],
    env: options.env, options };
}

/** Fetch the branch's upstream (logging the tracking ref's move, so a later rewrite check has a record) and count both sides; null without an upstream. */
export async function fetchLevel(root: string, read: GitRead, fetchTimeoutMs = 120_000): Promise<CheckoutLevel | null> {
  const branch = (await read(['symbolic-ref', '--quiet', '--short', 'HEAD'], 1)).stdout.trim();
  if (!branch) return null;
  const upstream = (await read(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 128)).stdout.trim();
  if (!upstream) return null;
  const remote = (await read(['config', '--get', `branch.${branch}.remote`], 1)).stdout.trim();
  const merge = (await read(['config', '--get', `branch.${branch}.merge`], 1)).stdout.trim();
  if (remote && remote !== '.') {
    const { argv, options } = upstreamFetch(root, remote, merge || branch, fetchTimeoutMs);
    let fetched = await execFileBounded('git', argv, options);
    for (let attempt = 1; fetched.error && attempt < 4 && /cannot lock ref|unable to update local ref/.test(String(fetched.stderr)); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
      fetched = await execFileBounded('git', argv, options);
    }
    if (fetched.error) throw opError('fetch_failed', `git fetch ${remote} failed in ${root} (${String(fetched.stderr).trim().split('\n')[0] || fetched.error.message}); nothing changed.`,
      'Check the remote and its credentials, then retry.', { retryable: true });
    noteFetched(root);
  }
  const head = (await read(['rev-parse', 'HEAD'])).stdout.trim();
  const target = (await read(['rev-parse', '@{upstream}'])).stdout.trim();
  const [behind, ahead] = (await read(['rev-list', '--left-right', '--count', `${target}...${head}`])).stdout.trim().split(/\s+/).map(Number);
  return { branch, upstream, remote, mergeRef: merge || `refs/heads/${branch}`, head, target, ahead, behind };
}

/** One reconcile of a checkout at a time: concurrent callers wait (up to `waitMs`), then find it level. Only reconcile takes this lock, and it takes it outermost, so it never waits on a lock held by a publish that waits on it. */
export async function withReconcileLock<T>(root: string, waitMs: number, fn: () => Promise<T>): Promise<T> {
  const path = (await gitReader(root)(['rev-parse', '--path-format=absolute', '--git-path', 'gbrain-reconcile.lock'])).stdout.trim();
  const lock = await acquireNativeLock(path, { timeoutMs: waitMs, pollMs: 100 });
  if (!lock) throw opError('commit_lock_busy', `Another reconcile of ${root} held its lock for ${Math.round(waitMs / 1000)}s; nothing changed.`,
    'Retry: the running reconcile brings the checkout level, after which a new one reports in_sync.', { retryable: true });
  try { return await fn(); } finally { await lock.release(); }
}

/** Throws the refusal the user's hook gave for this commit before (#295631). */
export function assertNotRefused(root: string, head: string): void {
  const refusal = refusedBefore(root, head);
  if (refusal) throw refusal;
}

export interface ReconcileCheckoutOptions {
  fetchTimeoutMs?: number; dryRun?: boolean; waitMs?: number; childTimeoutMs?: number;
  /** False leaves local commits where they are and reports them unpublished (the user turned automatic publishing off); what the upstream has still comes in, merged with them when both moved. */
  publish?: boolean;
  /** Nobody asked for this run (autopilot): commits the user's own Git hook refused stay held instead of being brought to it again. */
  unattended?: boolean;
  /** Why local commits were left, when `publish` is false. */
  unpublishedReason?: string;
}

/** A remote that moves between the rewrite check and the push is fetched and checked again, this many times in all. */
const MOVED_REMOTE_ATTEMPTS = 4;

/** The bound on one `gbrain git commit-push` child (a fetch, an in-memory merge and a push, repeated while the remote keeps moving). */
export const COMMIT_PUSH_CHILD_TIMEOUT_MS = 600_000;

/** Run `gbrain git commit-push <args> --path <root> --json [-- <paths>]` in a bounded child; its JSON document, or its refusal rethrown. */
export async function commitPushChild(root: string, args: string[], timeoutMs = COMMIT_PUSH_CHILD_TIMEOUT_MS, paths: readonly string[] = []): Promise<Record<string, unknown>> {
  const cli = resolveChildCliInvocation(process.env, process.execPath, process.argv[1], () => null);
  if (!cli) throw opError('git_push_unavailable', `This process could not locate its own CLI executable to reconcile ${root}; nothing changed.`,
    `Set ${CHILD_ENV.childCliOverride} to the path of the CLI executable and retry.`);
  const child = await execFileBounded(cli.cmd, [...cli.argsPrefix, 'git', 'commit-push', ...args, '--path', root, '--json', ...(paths.length ? ['--', ...paths] : [])],
    { timeout: timeoutMs, termGraceMs: 10_000, maxBuffer: 64 * 1024 * 1024, env: process.env, killTree: true });
  let doc: Record<string, unknown> | null = null;
  try { doc = JSON.parse(String(child.stdout).trim()); } catch { /* reported below */ }
  if ((!child.error || child.error.code === CHECKOUT_BLOCKED_EXIT_CODE) && doc && typeof doc.code !== 'string') return doc;
  if (doc && typeof doc.code === 'string' && typeof doc.message === 'string') {
    throw opError(doc.code as Parameters<typeof opError>[0], doc.message, typeof doc.suggestion === 'string' ? doc.suggestion : '',
      { ...(typeof doc.detail === 'string' ? { detail: doc.detail } : {}), retryable: doc.retryable === true });
  }
  throw opError('push_unconfirmed', `gbrain git commit-push ${args[0]} in ${root} did not report a result (${child.error ? `exit ${String(child.error.code ?? child.error.signal ?? 'unknown')}` : 'unreadable output'}: ${String(child.stderr).trim().slice(0, 300) || 'no detail'}); the remote may already hold the push.`,
    'Retry: a reconcile of a level checkout reports in_sync.', { retryable: true });
}

const blockedOf = (doc: Record<string, unknown>) => ({
  ...(doc.merged_edits ? { merged_edits: doc.merged_edits as MergedEdits } : {}),
  ...(doc.blocked_files ? { blocked_files: doc.blocked_files as BlockedFiles } : {}), ...(doc.behind ? { lag: doc.behind as Behind } : {}),
  ...(doc.blocking ? { blocking: doc.blocking as Blocking[] } : {}), ...(doc.notices ? { notices: doc.notices as Notice[] } : {}),
});

const remoteMovedUnderPush = (error: unknown) => error instanceof OperationError && error.code === 'push_unconfirmed' && /after --expect-remote/.test(error.message);

export async function reconcileCheckout(root: string, opts: ReconcileCheckoutOptions = {}): Promise<CheckoutReconcile> {
  if (classifyGitCheckout(root) === 'not_git') return { root, status: 'no_repo', ahead: 0, behind: 0 };
  return withReconcileLock(root, opts.waitMs ?? 300_000, () => reconcileLocked(root, opts));
}

async function reconcileLocked(root: string, opts: ReconcileCheckoutOptions): Promise<CheckoutReconcile> {
  const read = gitReader(root);
  const hasUpstream = (await read(['rev-parse', '--verify', '-q', '@{upstream}'], 1, 128)).stdout.trim();
  if (!hasUpstream) return { root, status: 'no_upstream', ahead: 0, behind: 0 };
  for (let attempt = 1; ; attempt++) {
    const before = await upstreamBeforeFetch(read);
    const level = await fetchLevel(root, read, opts.fetchTimeoutMs);
    if (!level) return { root, status: 'no_upstream', ahead: 0, behind: 0 };
    const { ahead, behind, target, head, upstream, branch, remote, mergeRef } = level;
    if (!ahead && !behind) return { root, status: 'in_sync', ahead, behind, sha: target };
    const held = ahead > 0 && opts.publish === false;
    const unpublished = { root, status: 'unpublished' as const, ahead, behind, sha: target, reason: opts.unpublishedReason ?? 'automatic publishing is off (sources.refresh_publish_diverged false)' };
    if (held && (!behind || opts.dryRun)) return unpublished;
    if (ahead && !held && opts.unattended) assertNotRefused(root, head);
    if (opts.dryRun) return { root, status: ahead ? 'published' : 'fast_forwarded', ahead, behind, sha: target, reason: 'dry run: nothing changed' };
    const rewrite = !ahead ? null : await upstreamRewrite(read, before, { root, branch, remote, mergeRef }, target, head);
    if (rewrite) throw opError('upstream_rewritten', `${rewrite.reason} Nothing was pushed from ${root}.`,
      `${rewrite.ways?.suggestion ?? 'Ask the user.'} git -C ${root} log --stat ${upstream}..HEAD lists the local commits${rewrite.ways ? '' : `; publishing them anyway is gbrain git commit-push --push-only --scan-secrets --path ${root} --expect-remote ${target}`}.`);
    if (!ahead || held) {
      const pulled = await commitPushChild(root, ['--pull'], opts.childTimeoutMs);
      if (pulled.status === 'lagging') return { root, status: 'lagging', ahead, behind, sha: target, ...(held ? { held: true as const } : {}), ...(typeof pulled.reason === 'string' ? { reason: pulled.reason } : {}), ...blockedOf(pulled) };
      if (held) return { ...unpublished, ...(pulled.status === 'advanced' ? { integrated: behind, held: true } : {}), ...blockedOf(pulled) };
      return { root, status: pulled.status === 'advanced' ? 'fast_forwarded' : 'in_sync', ahead, behind, sha: typeof pulled.to === 'string' ? pulled.to : target, ...blockedOf(pulled) };
    }
    try {
      const pushed = await commitPushChild(root, ['--push-only', '--scan-secrets', '--expect-remote', target], opts.childTimeoutMs);
      return { root, status: pushed.checkout === 'lagging' ? 'lagging' : 'published', ahead, behind, ...(typeof pushed.sha === 'string' ? { sha: pushed.sha } : {}),
        integrated: Number(pushed.integrated) || 0, ...(typeof pushed.lagging_reason === 'string' ? { reason: pushed.lagging_reason } : {}), ...blockedOf(pushed) };
    } catch (error) {
      if (attempt >= MOVED_REMOTE_ATTEMPTS || !remoteMovedUnderPush(error)) throw error;
    }
  }
}
