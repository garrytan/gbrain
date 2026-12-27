#!/usr/bin/env bun
/**
 * Narrow fail-closed CI workflow_dispatch deduplication controller (DEDUP-284307 v1 + #284365).
 *
 * Avoids redundant workflow_dispatch compute on identical git trees ONLY when
 * proven equivalent trusted workflow_dispatch-origin full-suite evidence already
 * exists (reuse) or is currently in flight (join + bounded wait + post-completion
 * revalidation): exact repo, exact workflow, workflow_dispatch origin ONLY,
 * exact git tree, default inputs, full required job matrix, toolchain/OS parity,
 * verified tree.json artifact, aggregate success, freshness window <= 24h, zero
 * newer failed/cancelled vetoes (including failed push/PR runs on identical tree),
 * and revalidated live head/base.
 *
 * Authoritative cross-machine coordination:
 *   Default in --execute mode is Git remote atomic ref CAS
 *   (refs/gbrain-dedup-leases/<workflow>/<tree> using git push
 *   --force-with-lease=<ref>: for create-only, --force-with-lease=<ref>:<oldOid>
 *   for TTL-expired stale-owner takeover, and conditional delete on release),
 *   combined with live GitHub Actions API in-flight run discovery and bounded
 *   post-completion revalidation. --shadow mode is strictly read-only.
 *
 * Honest metrics:
 *   - reuse and join are strictly separated (decision + actual_compute_avoided.category).
 *   - Unsuccessful join -> fresh rerun records actual_compute_avoided.jobs = 0
 *     and sum_job_runner_seconds = 0 (zero avoided-compute credit).
 *   - Original shadow execution is NEVER counted as avoided compute.
 *   - source_run_wall_clock_seconds_proxy is explicitly labeled as a proxy only.
 *
 * NEVER substitutes for mandatory exact-head GitHub ruleset checks
 * (rust-addon-required, contributor-gate, pull_request cheap-tier
 * or stress-changed-tests) or PR exact-head full-suite/e2e-full-suite runs.
 * Fresh rerun on ANY doubt. Instant kill switch: GBRAIN_DISPATCH_DEDUP=0
 * (bypasses lease backend completely while preserving live head/base validation).
 *
 * Usage:
 *   bun scripts/ci-dispatch-dedup.ts --workflow rust-engine.yml --ref <branch> \
 *     --expected-sha <40-hex> [--expected-base <40-hex>] [--repo garrytan/gbrain] \
 *     [--input k=v ...] [--freshness-hours 24] [--lock-backend git-ref-cas|fs] \
 *     [--lock-remote origin] [--join-timeout-seconds 2700] [--shadow | --execute]
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptJobs } from './ci-reuse.ts';
import { fetchArtifactJson, inert, restClient, type GitHubClient } from './lib/gh-issue.ts';

export const SCHEMA_VERSION = 'gbrain-ci-dispatch-dedup/v1' as const;
export const LEASE_SCHEMA_VERSION = 'gbrain-ci-dispatch-dedup-lease/v1' as const;
export const DEFAULT_FRESHNESS_HOURS = 24;
export const MAX_FRESHNESS_HOURS = 24;
export const DEFAULT_LEASE_REF_PREFIX = 'refs/gbrain-dedup-leases';
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DEFAULT_LOCK_TTL_MS = 120_000;
const DEFAULT_LOCK_TIMEOUT_MS = 150_000;
const DEFAULT_FS_LOCK_POLL_MS = 150;
const DEFAULT_GIT_LOCK_POLL_MS = 1_500;
const LIVE_CLOCK_SKEW_TOLERANCE_MS = 60_000;
const DEFAULT_GIT_CMD_TIMEOUT_MS = 15_000;
const DEFAULT_JOIN_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_JOIN_POLL_MS = 15_000;
const DEFAULT_DISPATCH_VISIBILITY_WAIT_MS = 15_000;
const DEFAULT_DISPATCH_VISIBILITY_POLL_MS = 500;
const MAX_PHASE3_REJOINS = 1;
const MAX_CANDIDATES_TO_INSPECT = 60;
const COMMIT_LOOKUP_CONCURRENCY = 6;
const SHA_RE = /^[0-9a-f]{40}$/;
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const REF_PREFIX_RE = /^refs\/[A-Za-z0-9._/-]+$/;
const FORBIDDEN_REF_PREFIXES = ['refs/heads', 'refs/tags', 'refs/remotes'] as const;

/** Workflows governed by mandatory exact-head GitHub rulesets or pull_request gates: NEVER deduped or suppressed. */
export const EXACT_HEAD_PROTECTED_WORKFLOWS = [
  'rust-addon-required.yml',
  'full-ci.yml',
  'semgrep.yml',
  'fix-wave-gate.yml',
  'harness-check.yml',
  'readme-quickstart.yml',
  'scale-tier.yml',
] as const;

export const SELF_MOD_BLOCKLIST = [
  '.github/workflows/rust-engine.yml',
  '.github/workflows/test.yml',
  '.github/workflows/e2e.yml',
  '.github/workflows/rust-addon-required.yml',
  '.github/workflows/fix-wave-gate.yml',
  '.gstack/pregate.json',
  'scripts/ci-dispatch-dedup.ts',
  'scripts/ci-reuse.ts',
  'scripts/ci-full-suite-tree.sh',
  'scripts/ci-executed-counts.ts',
  'scripts/ci-manifest.ts',
  'scripts/ci-manifest-diff.sh',
  'scripts/pregate-remote-gate.sh',
  'scripts/lib/gh-issue.ts',
] as const;

export function isSelfModBlockedPath(path: string): boolean {
  return (SELF_MOD_BLOCKLIST as readonly string[]).includes(path) || path.startsWith('scripts/ci-rust-');
}

export const PR_SCOPE_SCHEMA_VERSION = 'gbrain-ci-pr-scope-dedup/v1' as const;

export interface DedupProfile {
  readonly file: string;
  readonly workflowName: string;
  readonly workflowPath: string;
  readonly artifact: string;
  readonly artifactFile: string;
  readonly treeProfile: string;
  readonly allowedEvents: readonly string[];
  readonly requiredOs: readonly string[];
  readonly requiredJobs: readonly string[];
  readonly requiredJobPatterns: readonly RegExp[];
  readonly diagnosticJobNames: readonly string[];
  readonly diagnosticJobPrefixes: readonly string[];
  readonly aggregateJob: string;
  readonly prStressJob?: string;
  readonly pregateProfileName?: string;
  readonly defaultInputs: Readonly<Record<string, string>>;
  readonly requiresExactHeadOnPr: boolean;
  readonly maxFreshnessHours: number;
}

export const DEDUP_PROFILES: Readonly<Record<string, DedupProfile>> = {
  'rust-engine.yml': {
    file: 'rust-engine.yml',
    workflowName: 'Rust engine',
    workflowPath: '.github/workflows/rust-engine.yml',
    artifact: 'rust-engine-tree',
    artifactFile: 'tree.json',
    treeProfile: 'rust-engine.yml/addon',
    allowedEvents: ['workflow_dispatch'],
    requiredOs: ['Linux'],
    requiredJobs: [
      'scope',
      'Format, clippy, unit tests, cargo-deny',
      'Build the Linux addon once',
      'Addon and Bun smoke / linux-x64-glibc',
      'Shadow seed and follow with the Rust addon and PGLite',
      'Shadow seed and follow with the Rust addon and PostgreSQL',
      'Keyword search goldens match PostgreSQL 18.6',
      'Builds and runs with no Rust installed',
      'rust-engine-tree',
    ],
    requiredJobPatterns: [],
    diagnosticJobNames: [],
    diagnosticJobPrefixes: [],
    aggregateJob: 'rust-engine-tree',
    pregateProfileName: 'rust-engine.yml/addon',
    defaultInputs: {},
    requiresExactHeadOnPr: false,
    maxFreshnessHours: 24,
  },
};

export interface DedupRun {
  id: number;
  run_attempt: number;
  path?: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  head_branch?: string | null;
  head_commit?: { tree_id?: string } | null;
  head_repository?: { full_name?: string } | null;
  created_at?: string | null;
  run_started_at?: string | null;
  updated_at?: string | null;
}

export interface DedupJob {
  name: string;
  status?: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface DedupDeps {
  branchHead(ref: string): Promise<string>;
  commit(sha: string): Promise<{ tree: string; parents: string[] }>;
  runsForHead(workflowFile: string, sha: string): Promise<DedupRun[]>;
  recentRuns(workflowFile: string): Promise<DedupRun[]>;
  runById(runId: number): Promise<DedupRun>;
  jobs(runId: number, attempt: number): Promise<DedupJob[]>;
  artifact(runId: number, name: string, file: string): Promise<{ value?: unknown; reason?: string }>;
  dispatch(workflowFile: string, ref: string, inputs: Record<string, string>): Promise<void>;
  fileBlobSha?(path: string, refSha: string): Promise<string | null>;
  prFiles?(prNumber: number): Promise<{ files: string[]; complete: boolean }>;
  prState?(prNumber: number): Promise<{ headSha: string; baseSha: string; baseRef: string; headRepo: string | null }>;
}

/** Canonical decision enum (DEDUP-284307 / #284365). */
export type DedupDecisionKind = 'reuse' | 'join' | 'rerun';

export type CoordinationOutcome =
  | 'reused_completed'
  | 'joined_inflight_verified'
  | 'joined_inflight_shadow'
  | 'joined_then_rerun'
  | 'fresh_rerun'
  | 'refused';

export type InvalidationReason =
  | 'kill_switch_disabled'
  | 'protected_workflow'
  | 'moved_head_or_base'
  | 'changed_inputs'
  | 'push_origin_not_eligible'
  | 'target_head_pr_failed'
  | 'newer_veto_run'
  | 'joined_run_failed_or_cancelled'
  | 'join_wait_timeout'
  | 'failed_aggregate'
  | 'skipped_required_job'
  | 'stale_over_24h'
  | 'exact_head_obligation_required'
  | 'toolchain_env_mismatch'
  | 'artifact_invalid_or_reused'
  | 'checkout_tree_mismatch'
  | 'workflow_definition_mismatch'
  | 'self_modification_blocklist'
  | 'fork_run_untrusted'
  | 'in_flight_not_completed'
  | 'runner_image_mismatch'
  | 'no_matching_run';

export interface ActualComputeAvoided {
  category: 'reuse' | 'join' | 'none';
  avoided_dispatch_count: 0 | 1;
  original_shadow_run_counted_as_avoided: false;
  jobs: number;
  sum_job_runner_seconds: number;
  source_run_id: number | null;
  source_run_attempt: number | null;
  source_run_url: string | null;
  source_head_sha: string | null;
  source_head_branch: string | null;
}

export interface RejectedCandidate {
  run_id: number;
  reason: InvalidationReason;
  detail: string;
}

export interface LeasePayload {
  schema: typeof LEASE_SCHEMA_VERSION;
  owner: string;
  worker_hash: string;
  thread_id: string;
  pid: number;
  acquired_at: number;
  ttl_ms: number;
  expires_at: number;
  repo: string;
  workflow: string;
  tree: string;
  head_sha: string;
  state: 'acquiring' | 'dispatched';
  run_id: number | null;
}

export interface LeaseHandle {
  readonly backend: 'git-ref-cas' | 'fs' | 'noop-shadow';
  readonly refOrPath: string;
  readonly owner: string;
  readonly tookOverStaleOwner: boolean;
  readonly expiresAt: number;
  release(): Promise<void>;
}

export interface LeaseAcquireArgs {
  repo: string;
  workflow: string;
  tree: string;
  headSha: string;
  timeoutMs: number;
  pollMs: number;
  ttlMs: number;
  workerHost: string;
  threadId: string;
  nowFn: () => number;
  sleepFn: (ms: number) => Promise<unknown>;
}

export interface LeaseStore {
  readonly backend: 'git-ref-cas' | 'fs' | 'noop-shadow';
  acquire(args: LeaseAcquireArgs): Promise<LeaseHandle>;
}

export interface DedupResult {
  schema: typeof SCHEMA_VERSION;
  decision: DedupDecisionKind;
  coordination_outcome: CoordinationOutcome;
  invalidation_reason: InvalidationReason | null;
  refused: boolean;
  detail: string;
  mode: 'shadow' | 'execute';
  dispatched: boolean;
  coordination_backend: 'git-ref-cas' | 'fs' | 'noop-shadow';
  stale_lease_reclaimed: boolean;
  workflow: string;
  repo: string;
  ref: string;
  tree: string | null;
  revalidated_head_sha: string | null;
  revalidated_master_sha: string | null;
  inputs: Record<string, string>;
  source_run_url: string | null;
  joined_run_id: number | null;
  joined_run_url: string | null;
  join_waited_ms: number | null;
  actual_compute_avoided: ActualComputeAvoided;
  source_run_wall_clock_seconds_proxy: number;
  wall_clock_proxy_note: string | null;
  pregate_clear_hint: string | null;
  rejected: RejectedCandidate[];
}

export interface DedupOptions {
  repo: string;
  workflow: string;
  ref: string;
  expectedSha?: string;
  expectedTree?: string;
  expectedBase?: string;
  baseBranch?: string;
  inputs?: Record<string, string>;
  freshnessHours?: number;
  mode: 'shadow' | 'execute';
  dedupDisabled?: boolean;
  asOfMs?: number;
  shadowHeadSha?: string;
  leaseStore?: LeaseStore;
  lockBackend?: 'git-ref-cas' | 'fs';
  lockRepoDir?: string;
  lockRemote?: string;
  lockRefPrefix?: string;
  lockDir?: string;
  lockTimeoutMs?: number;
  lockPollMs?: number;
  lockTtlMs?: number;
  workerHost?: string;
  threadId?: string;
  joinTimeoutMs?: number;
  joinPollMs?: number;
  dispatchVisibilityWaitMs?: number;
  dispatchVisibilityPollMs?: number;
  nowMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<unknown>;
}

export class DispatchLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispatchLockTimeoutError';
  }
}

export function isShadowRef(ref: string): boolean {
  return ref.startsWith('gbrain-train/');
}

export function validateGitRefName(ref: string, label: string): void {
  if (
    !ref
    || ref.startsWith('/')
    || ref.endsWith('/')
    || ref.startsWith('-')
    || ref.includes('..')
    || ref.includes('//')
    || /[\s~^:?*[\]\\@{}\x00-\x1f\x7f]/.test(ref)
  ) {
    throw new Error(`invalid ${label}: ${JSON.stringify(ref)}`);
  }
}

export function validateLockRemote(remote: string): void {
  if (!remote || remote.startsWith('-') || !REMOTE_NAME_RE.test(remote)) {
    throw new Error(`invalid lock remote ${JSON.stringify(remote)} (expected remote name matching /^[A-Za-z0-9._-]+$/)`);
  }
}

export function validateLockRefPrefix(refPrefix: string): string {
  const normalized = refPrefix.replace(/\/+$/, '');
  if (
    !REF_PREFIX_RE.test(normalized)
    || normalized.includes('..')
    || normalized.includes('//')
    || FORBIDDEN_REF_PREFIXES.some(p => normalized === p || normalized.startsWith(`${p}/`))
  ) {
    throw new Error(
      `invalid lock ref prefix ${JSON.stringify(refPrefix)} (must match refs/<namespace> and never target refs/heads, refs/tags, or refs/remotes)`,
    );
  }
  return normalized;
}

export function leaseRefFor(workflow: string, tree: string, refPrefix = DEFAULT_LEASE_REF_PREFIX): string {
  const safePrefix = validateLockRefPrefix(refPrefix);
  if (!SHA_RE.test(tree)) throw new Error(`invalid tree SHA for lease ref: ${tree}`);
  const slug = workflow.replace(/\.ya?ml$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-');
  return `${safePrefix}/${slug}/${tree}`;
}

function runUrl(repo: string, runId: number): string {
  return `https://github.com/${repo}/actions/runs/${runId}`;
}

function zeroComputeAvoided(): ActualComputeAvoided {
  return {
    category: 'none',
    avoided_dispatch_count: 0,
    original_shadow_run_counted_as_avoided: false,
    jobs: 0,
    sum_job_runner_seconds: 0,
    source_run_id: null,
    source_run_attempt: null,
    source_run_url: null,
    source_head_sha: null,
    source_head_branch: null,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

function isNotFoundCommitError(err: unknown): boolean {
  const status = (err as { status?: number; statusCode?: number } | null)?.status
    ?? (err as { status?: number; statusCode?: number } | null)?.statusCode;
  if (status === 404 || status === 422) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(404|422|Not Found|No commit found|unknown commit)\b/i.test(msg);
}

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = DEFAULT_GIT_CMD_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
    let timedOut = false;
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      resolve({
        code: timedOut ? 124 : code,
        stdout,
        stderr: timedOut ? `git timed out after ${timeoutMs}ms: ${stderr}` : stderr,
        timedOut,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited
          }
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(124);
    }, timeoutMs);
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      finish(code ?? 1);
    });
  });
}

function isCasContentionStderr(stderr: string): boolean {
  return /(stale info|fetch first|non-fast-forward|cannot lock ref|failed to lock|failed to update ref|incorrect old value|reference update failed|atomic push failed|reference already exists|lock file exists|remote ref does not exist)/i.test(stderr);
}

function isTransientPushError(r: { timedOut: boolean; stderr: string }): boolean {
  if (r.timedOut) return true;
  return /(returned error: 50[0234]|HTTP 50[0234]|connection reset|timed out|could not resolve host|temporary failure|unexpected disconnect|early EOF|RPC failed)/i.test(r.stderr);
}

function isPermanentPushErrorStderr(stderr: string): boolean {
  return /(authentication failed|permission denied|could not read username|repository not found|pre-push hook|pre-receive hook|hook declined|\bGH\d{3}\b|protected branch|ruleset|returned error: 40[13]|HTTP 40[13]|does not appear to be a git repository)/i.test(
    stderr,
  );
}

async function createLeaseCommit(cwd: string, payload: LeasePayload): Promise<string> {
  const publicPayload: LeasePayload = {
    ...payload,
    owner: createHash('sha256').update(payload.owner).digest('hex').slice(0, 24),
    thread_id: 'redacted',
    pid: 0,
  };
  const r = await runGit(cwd, ['commit-tree', EMPTY_TREE_OID, '-m', JSON.stringify(publicPayload)]);
  if (r.code !== 0 || !SHA_RE.test(r.stdout.trim())) {
    throw new Error(`failed to build Git lease commit in ${cwd}: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout.trim();
}

interface RemoteLeaseState {
  oid: string;
  status: 'parsed' | 'malformed' | 'fetch_race';
  payload: Partial<LeasePayload> | null;
  commitTimestampMs: number | null;
}

async function readRemoteLease(cwd: string, remote: string, ref: string): Promise<RemoteLeaseState | null> {
  const ls = await runGit(cwd, ['ls-remote', '--', remote, ref]);
  if (ls.code !== 0) {
    throw new Error(`git ls-remote ${remote} ${ref} failed: ${ls.stderr.trim()}`);
  }
  const exactLine = ls.stdout
    .trim()
    .split('\n')
    .map(l => l.trim().split(/\s+/))
    .find(parts => parts.length >= 2 && parts[1] === ref);
  if (!exactLine) return null;
  const oid = exactLine[0] ?? '';
  if (!SHA_RE.test(oid)) return null;

  let shown = await runGit(cwd, ['show', '-s', '--format=%ct%n%B', oid]);
  if (shown.code !== 0) {
    const fetched = await runGit(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', '--', remote, ref]);
    if (fetched.code !== 0) {
      if (/(couldn't find remote ref|no such ref|not our ref)/i.test(fetched.stderr)) {
        return { oid, status: 'fetch_race', payload: null, commitTimestampMs: null };
      }
      throw new Error(`git fetch ${remote} ${ref} failed: ${fetched.stderr.trim() || `exit ${fetched.code}`}`);
    }
    shown = await runGit(cwd, ['show', '-s', '--format=%ct%n%B', oid]);
    if (shown.code !== 0) {
      return { oid, status: 'fetch_race', payload: null, commitTimestampMs: null };
    }
  }
  const nl = shown.stdout.indexOf('\n');
  const ctSec = Number(nl >= 0 ? shown.stdout.slice(0, nl).trim() : '');
  const commitTimestampMs = Number.isFinite(ctSec) && ctSec > 0 ? ctSec * 1000 : null;
  const body = (nl >= 0 ? shown.stdout.slice(nl + 1) : shown.stdout).trim();
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { oid, status: 'malformed', payload: null, commitTimestampMs };
    }
    return { oid, status: 'parsed', payload: parsed as Partial<LeasePayload>, commitTimestampMs };
  } catch {
    return { oid, status: 'malformed', payload: null, commitTimestampMs };
  }
}

/**
 * Authoritative cross-machine coordination via Git remote atomic ref CAS.
 *
 * Protocol on refs/gbrain-dedup-leases/<workflow>/<tree>:
 *   - Create-only acquire:   git push --force-with-lease=<ref>: -- <remote> <oid>:<ref>
 *   - Stale-owner takeover:  git push --force-with-lease=<ref>:<staleOid> -- <remote> <oid>:<ref>
 *   - Conditional update:    git push --force-with-lease=<ref>:<currentOid> -- <remote> <nextOid>:<ref>
 *   - Conditional release:   git push --force-with-lease=<ref>:<currentOid> -- <remote> :<ref>
 *
 * Respects all configured pre-push hooks on every git push. Fails fast with stderr
 * on auth/hook/ruleset errors instead of retrying as CAS contention, and uses
 * commit timestamp (%ct) fallback to recover malformed lease refs after TTL expiry.
 */
export function gitRefCasLeaseStore(opts: {
  cwd?: string;
  remote?: string;
  refPrefix?: string;
} = {}): LeaseStore {
  const cwd = opts.cwd ?? process.cwd();
  const remote = opts.remote ?? 'origin';
  const refPrefix = opts.refPrefix ?? DEFAULT_LEASE_REF_PREFIX;
  validateLockRemote(remote);
  validateLockRefPrefix(refPrefix);

  const makeHandle = (
    ref: string,
    owner: string,
    tookOverStaleOwner: boolean,
    initialOid: string,
    initialPayload: LeasePayload,
  ): LeaseHandle => {
    const currentOid = initialOid;
    const expiresAt = initialPayload.expires_at;
    return {
      backend: 'git-ref-cas',
      refOrPath: ref,
      owner,
      tookOverStaleOwner,
      expiresAt,
      async release() {
        for (let attempt = 0; attempt < 3; attempt++) {
          const r = await runGit(cwd, [
            'push',
            `--force-with-lease=${ref}:${currentOid}`,
            '--',
            remote,
            `:${ref}`,
          ]);
          if (r.code === 0 || isCasContentionStderr(r.stderr) || isPermanentPushErrorStderr(r.stderr)) return;
          if (attempt < 2) await Bun.sleep(250 * (attempt + 1));
        }
      },
    };
  };

  return {
    backend: 'git-ref-cas',
    async acquire(args) {
      const ref = leaseRefFor(args.workflow, args.tree, refPrefix);
      const owner = randomUUID();
      const deadline = args.nowFn() + args.timeoutMs;
      let lastPushed: { oid: string; payload: LeasePayload; tookOver: boolean } | null = null;

      for (;;) {
        // diff-guard-ok: bounded CAS retry loop polls single lease ref until acquired or timeoutMs deadline
        let current: RemoteLeaseState | null;
        try {
          current = await readRemoteLease(cwd, remote, ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isPermanentPushErrorStderr(msg) || args.nowFn() >= deadline) throw err;
          await args.sleepFn(args.pollMs);
          continue;
        }
        const now = args.nowFn();
        if (current && lastPushed && current.oid === lastPushed.oid && now < lastPushed.payload.expires_at) {
          return makeHandle(ref, owner, lastPushed.tookOver, lastPushed.oid, lastPushed.payload);
        }

        if (!current) {
          const payload: LeasePayload = {
            schema: LEASE_SCHEMA_VERSION,
            owner,
            worker_hash: createHash('sha256').update(args.workerHost).digest('hex').slice(0, 12),
            thread_id: args.threadId,
            pid: process.pid,
            acquired_at: now,
            ttl_ms: args.ttlMs,
            expires_at: now + args.ttlMs,
            repo: args.repo,
            workflow: args.workflow,
            tree: args.tree,
            head_sha: args.headSha,
            state: 'acquiring',
            run_id: null,
          };
          const ourOid = await createLeaseCommit(cwd, payload);
          lastPushed = { oid: ourOid, payload, tookOver: false };
          const pushed = await runGit(cwd, [
            'push',
            `--force-with-lease=${ref}:`,
            '--',
            remote,
            `${ourOid}:${ref}`,
          ]);
          if (pushed.code === 0) {
            return makeHandle(ref, owner, false, ourOid, payload);
          }
          if (isPermanentPushErrorStderr(pushed.stderr) || (!isCasContentionStderr(pushed.stderr) && !isTransientPushError(pushed))) {
            throw new Error(`git push lease create failed on ${remote} ${ref}: ${pushed.stderr.trim() || `exit ${pushed.code}`}`);
          }
        } else if (current.status !== 'fetch_race') {
          let expired = false;
          if (current.status === 'parsed' && current.payload) {
            const holder = current.payload;
            const expiresAt = typeof holder.expires_at === 'number'
              ? holder.expires_at
              : typeof holder.acquired_at === 'number'
                ? holder.acquired_at + args.ttlMs
                : current.commitTimestampMs !== null
                  ? current.commitTimestampMs + args.ttlMs
                  : Number.NEGATIVE_INFINITY;
            expired = now > expiresAt;
          } else if (current.status === 'malformed') {
            const fallbackExpiry = current.commitTimestampMs !== null
              ? current.commitTimestampMs + args.ttlMs
              : Number.NEGATIVE_INFINITY;
            expired = now > fallbackExpiry;
          }

          if (expired) {
            const payload: LeasePayload = {
              schema: LEASE_SCHEMA_VERSION,
              owner,
              worker_hash: createHash('sha256').update(args.workerHost).digest('hex').slice(0, 12),
              thread_id: args.threadId,
              pid: process.pid,
              acquired_at: now,
              ttl_ms: args.ttlMs,
              expires_at: now + args.ttlMs,
              repo: args.repo,
              workflow: args.workflow,
              tree: args.tree,
              head_sha: args.headSha,
              state: 'acquiring',
              run_id: null,
            };
            const ourOid = await createLeaseCommit(cwd, payload);
            lastPushed = { oid: ourOid, payload, tookOver: true };
            const takeover = await runGit(cwd, [
              'push',
              `--force-with-lease=${ref}:${current.oid}`,
              '--',
              remote,
              `${ourOid}:${ref}`,
            ]);
            if (takeover.code === 0) {
              return makeHandle(ref, owner, true, ourOid, payload);
            }
            if (isPermanentPushErrorStderr(takeover.stderr) || (!isCasContentionStderr(takeover.stderr) && !isTransientPushError(takeover))) {
              throw new Error(`git push stale-lease takeover failed on ${remote} ${ref}: ${takeover.stderr.trim() || `exit ${takeover.code}`}`);
            }
          }
        }

        if (args.nowFn() >= deadline) {
          throw new DispatchLockTimeoutError(
            `timed out after ${args.timeoutMs}ms waiting for Git remote CAS lease ${ref} on ${remote}`,
          );
        }
        await args.sleepFn(args.pollMs);
      }
    },
  };
}

/**
 * Optional filesystem lock store (for single-host or shared-directory deployments).
 * Uses mode 0o700 lockDir, atomic rename-to-tombstone stale-lock reclamation
 * (preventing TOCTOU deletion of another worker's fresh lock), mtime fallback
 * for empty/corrupt lock files, and temp-file rename updates.
 */
function withFsGuard<T>(guardPath: string, nowFn: () => number, fn: () => T): { ran: true; value: T } | { ran: false } {
  try {
    const gfd = openSync(guardPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    closeSync(gfd);
  } catch (err) {
    if ((err as { code?: string }).code === 'EEXIST') {
      try {
        if (nowFn() - statSync(guardPath).mtimeMs > 2_000) unlinkSync(guardPath);
      } catch {
        // Guard vanished
      }
      return { ran: false };
    }
    throw err;
  }
  try {
    return { ran: true, value: fn() };
  } finally {
    try {
      unlinkSync(guardPath);
    } catch {
      // Guard already removed
    }
  }
}

export function fsLockLeaseStore(opts: { lockDir: string }): LeaseStore {
  return {
    backend: 'fs',
    async acquire(args) {
      mkdirSync(opts.lockDir, { recursive: true, mode: 0o700 });
      const digest = createHash('sha256').update([args.repo, args.workflow, args.tree].join('\0')).digest('hex').slice(0, 32);
      const lockPath = join(opts.lockDir, `dispatch-${digest}.lock`);
      const guardPath = `${lockPath}.guard`;
      const owner = randomUUID();
      const workerHash = createHash('sha256').update(args.workerHost).digest('hex').slice(0, 12);
      const deadline = args.nowFn() + args.timeoutMs;
      let tookOverStaleOwner = false;

      for (;;) {
        const now = args.nowFn();
        const payload: LeasePayload = {
          schema: LEASE_SCHEMA_VERSION,
          owner,
          worker_hash: workerHash,
          thread_id: args.threadId,
          pid: process.pid,
          acquired_at: now,
          ttl_ms: args.ttlMs,
          expires_at: now + args.ttlMs,
          repo: args.repo,
          workflow: args.workflow,
          tree: args.tree,
          head_sha: args.headSha,
          state: 'acquiring',
          run_id: null,
        };
        try {
          const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
          try {
            writeFileSync(fd, JSON.stringify(payload), 'utf8');
          } catch (writeErr) {
            try {
              unlinkSync(lockPath);
            } catch {
              // Best-effort cleanup
            }
            throw writeErr;
          } finally {
            closeSync(fd);
          }
          return {
            backend: 'fs',
            refOrPath: lockPath,
            owner,
            tookOverStaleOwner,
            expiresAt: payload.expires_at,
            async release() {
              const releaseDeadline = args.nowFn() + 3_000;
              for (;;) {
                const res = withFsGuard(guardPath, args.nowFn, () => {
                  try {
                    const cur = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LeasePayload>;
                    if (cur.owner === owner) unlinkSync(lockPath);
                  } catch {
                    // Already removed
                  }
                });
                if (res.ran || args.nowFn() >= releaseDeadline) break;
                await args.sleepFn(10);
              }
            },
          };
        } catch (err) {
          if ((err as { code?: string }).code !== 'EEXIST') throw err;
          const guarded = withFsGuard(guardPath, args.nowFn, () => {
            try {
              const checkNow = args.nowFn();
              let shouldReclaim = false;
              try {
                const holder = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LeasePayload>;
                const expiresAt = typeof holder.expires_at === 'number'
                  ? holder.expires_at
                  : typeof holder.acquired_at === 'number'
                    ? holder.acquired_at + args.ttlMs
                    : Number.NEGATIVE_INFINITY;
                const expired = checkNow > expiresAt;
                const sameHostDead = holder.worker_hash === workerHash && typeof holder.pid === 'number' && !isProcessAlive(holder.pid);
                shouldReclaim = expired || sameHostDead;
              } catch {
                const st = statSync(lockPath);
                shouldReclaim = checkNow > st.mtimeMs + args.ttlMs;
              }
              if (shouldReclaim) {
                unlinkSync(lockPath);
                return true;
              }
            } catch {
              // Lock vanished
            }
            return false;
          });
          if (guarded.ran && guarded.value) {
            tookOverStaleOwner = true;
            continue;
          }
          if (args.nowFn() >= deadline) {
            throw new DispatchLockTimeoutError(
              `timed out after ${args.timeoutMs}ms waiting for fs dispatch lock on ${args.repo} ${args.workflow} (${args.tree.slice(0, 12)})`,
            );
          }
          await args.sleepFn(args.pollMs);
        }
      }
    },
  };
}

function noopShadowLeaseStore(): LeaseStore {
  return {
    backend: 'noop-shadow',
    async acquire() {
      return {
        backend: 'noop-shadow',
        refOrPath: 'shadow-readonly',
        owner: 'shadow',
        tookOverStaleOwner: false,
        expiresAt: Number.POSITIVE_INFINITY,
        async release() {},
      };
    },
  };
}

function inputsMatchDefault(inputs: Record<string, string>, defaults: Readonly<Record<string, string>>): boolean {
  for (const k of Object.keys(inputs)) {
    if (!(k in defaults) || inputs[k] !== defaults[k]) return false;
  }
  for (const k of Object.keys(defaults)) {
    if (k in inputs && inputs[k] !== defaults[k]) return false;
  }
  return true;
}

function hasDiagnosticJob(profile: DedupProfile, jobs: DedupJob[]): boolean {
  const diagNames = new Set(profile.diagnosticJobNames);
  for (const j of jobs) {
    if (j.conclusion === 'skipped') continue;
    if (diagNames.has(j.name)) return true;
    if (profile.diagnosticJobPrefixes.some(p => j.name.startsWith(p))) return true;
  }
  return false;
}

function activeRunHasSkippedOrFailedRequiredJob(profile: DedupProfile, jobs: DedupJob[]): boolean {
  const req = new Set(profile.requiredJobs);
  return jobs.some(
    j => req.has(j.name) && (j.conclusion === 'skipped' || (j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) || j.conclusion === 'cancelled'),
  );
}

function computeAvoidedMetrics(
  category: 'reuse' | 'join',
  repo: string,
  run: DedupRun,
  jobs: DedupJob[],
): { actual: ActualComputeAvoided; sourceWallClockProxySeconds: number } {
  let sumSeconds = 0;
  let executedCount = 0;
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  for (const j of jobs) {
    if (j.conclusion === 'skipped') continue;
    executedCount += 1;
    const s = j.started_at ? Date.parse(j.started_at) : Number.NaN;
    const e = j.completed_at ? Date.parse(j.completed_at) : Number.NaN;
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
      sumSeconds += (e - s) / 1000;
      if (s < minStart) minStart = s;
      if (e > maxEnd) maxEnd = e;
    }
  }
  const wallSeconds = Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd >= minStart
    ? Math.round((maxEnd - minStart) / 1000)
    : 0;
  return {
    actual: {
      category,
      avoided_dispatch_count: 1,
      original_shadow_run_counted_as_avoided: false,
      jobs: executedCount,
      sum_job_runner_seconds: Math.round(sumSeconds),
      source_run_id: run.id,
      source_run_attempt: run.run_attempt,
      source_run_url: runUrl(repo, run.id),
      source_head_sha: run.head_sha,
      source_head_branch: run.head_branch ?? null,
    },
    sourceWallClockProxySeconds: wallSeconds,
  };
}

function candidateCompletionBounds(profile: DedupProfile, jobs: DedupJob[]): { earliestMs: number; latestMs: number } | null {
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const requiredName of profile.requiredJobs) {
    const job = jobs.find(j => j.name === requiredName);
    if (!job?.completed_at) return null;
    const ts = Date.parse(job.completed_at);
    if (!Number.isFinite(ts)) return null;
    if (ts < earliest) earliest = ts;
    if (ts > latest) latest = ts;
  }
  for (const pat of profile.requiredJobPatterns) {
    const matches = jobs.filter(j => pat.test(j.name) && j.status === 'completed' && j.conclusion === 'success');
    for (const m of matches) {
      if (!m.completed_at) return null;
      const ts = Date.parse(m.completed_at);
      if (!Number.isFinite(ts)) return null;
      if (ts < earliest) earliest = ts;
      if (ts > latest) latest = ts;
    }
  }
  return Number.isFinite(earliest) && Number.isFinite(latest) ? { earliestMs: earliest, latestMs: latest } : null;
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

function filterAsOf(runs: DedupRun[], asOfMs?: number): DedupRun[] {
  if (asOfMs === undefined) return runs;
  const out: DedupRun[] = [];
  for (const r of runs) {
    if (!r.created_at) continue;
    const created = Date.parse(r.created_at);
    if (!Number.isFinite(created) || created > asOfMs) continue;
    if (r.status === 'completed' && r.updated_at) {
      const updated = Date.parse(r.updated_at);
      if (Number.isFinite(updated) && updated > asOfMs) {
        out.push({ ...r, status: 'in_progress', conclusion: null });
        continue;
      }
    }
    out.push(r);
  }
  return out;
}

function runOrderMs(r: DedupRun): number {
  const raw = r.run_attempt > 1 ? (r.run_started_at ?? r.updated_at ?? r.created_at) : r.created_at;
  const ts = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ts) ? ts : 0;
}

function isNewerRun(a: DedupRun, b: DedupRun): boolean {
  const ta = runOrderMs(a);
  const tb = runOrderMs(b);
  return ta > tb || (ta === tb && a.id > b.id);
}

function baseResult(
  opts: DedupOptions,
  inputs: Record<string, string>,
  backend: 'git-ref-cas' | 'fs' | 'noop-shadow',
): DedupResult {
  return {
    schema: SCHEMA_VERSION,
    decision: 'rerun',
    coordination_outcome: 'fresh_rerun',
    invalidation_reason: 'no_matching_run',
    refused: false,
    detail: '',
    mode: opts.mode,
    dispatched: false,
    coordination_backend: backend,
    stale_lease_reclaimed: false,
    workflow: opts.workflow,
    repo: opts.repo,
    ref: opts.ref,
    tree: null,
    revalidated_head_sha: null,
    revalidated_master_sha: null,
    inputs,
    source_run_url: null,
    joined_run_id: null,
    joined_run_url: null,
    join_waited_ms: null,
    actual_compute_avoided: zeroComputeAvoided(),
    source_run_wall_clock_seconds_proxy: 0,
    wall_clock_proxy_note: null,
    pregate_clear_hint: null,
    rejected: [],
  };
}

async function verifyCandidate(
  deps: DedupDeps,
  profile: DedupProfile,
  run: DedupRun,
  repo: string,
  ref: string,
  liveHeadSha: string,
  liveTreeSha: string,
  freshnessMs: number,
  nowMs: number,
  isAsOfReplay: boolean,
): Promise<{ ok: true; jobs: DedupJob[]; artifactRecord: Record<string, unknown> } | { ok: false; reason: InvalidationReason; detail: string }> {
  const at = `run ${run.id} attempt ${run.run_attempt}`;
  if (run.head_repository?.full_name !== repo) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} ran for ${run.head_repository?.full_name ?? 'unknown'}, not ${repo}` };
  }
  if (run.path && run.path !== profile.workflowPath) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} ran ${run.path}, not ${profile.workflowPath}` };
  }
  if (!profile.allowedEvents.includes(run.event)) {
    return {
      ok: false,
      reason: run.event === 'push' ? 'push_origin_not_eligible' : 'no_matching_run',
      detail: `${at} event ${run.event} is not allowed in v1 ([${profile.allowedEvents.join(', ')}])`,
    };
  }
  if (run.status !== 'completed') {
    return { ok: false, reason: 'no_matching_run', detail: `${at} status is ${run.status}` };
  }
  if (run.conclusion === 'cancelled') {
    return { ok: false, reason: 'newer_veto_run', detail: `${at} was cancelled` };
  }
  if (run.conclusion !== 'success') {
    return { ok: false, reason: 'failed_aggregate', detail: `${at} aggregate conclusion is ${String(run.conclusion)}` };
  }
  if (!SHA_RE.test(run.head_sha)) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} has invalid head_sha` };
  }
  if (run.head_commit?.tree_id && run.head_commit.tree_id !== liveTreeSha) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} head_commit.tree_id ${run.head_commit.tree_id} != ${liveTreeSha}` };
  }
  let headCommit: { tree: string; parents: string[] } | null = null;
  let commitPruned = false;
  try {
    headCommit = await deps.commit(run.head_sha);
  } catch (err) {
    if (isNotFoundCommitError(err)) {
      commitPruned = true;
    } else {
      throw err;
    }
  }
  if (headCommit && headCommit.tree !== liveTreeSha) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} commit tree ${headCommit.tree} != ${liveTreeSha}` };
  }
  if (commitPruned && run.head_commit?.tree_id !== liveTreeSha) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} head commit ${run.head_sha.slice(0, 12)} is pruned without matching tree_id` };
  }

  // Inspect attempt jobs BEFORE non-veto early returns (exact_head_obligation_required,
  // pruned commit, diagnostic inputs) so a strictly newer same-tree failing/cancelled job
  // always vetoes older passing evidence.
  const jobs = await deps.jobs(run.id, run.run_attempt);
  const badJob = jobs.find(j => j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) ?? jobs.find(j => j.conclusion === 'cancelled');
  if (badJob) {
    return { ok: false, reason: 'failed_aggregate', detail: `${at} job ${inert(badJob.name, 120)} concluded ${String(badJob.conclusion)}` };
  }
  if (run.run_attempt > 1) {
    return { ok: false, reason: 'newer_veto_run', detail: `${at} is a partial re-run (run_attempt=${run.run_attempt}); failing closed in v1` };
  }
  if (profile.requiresExactHeadOnPr && !isShadowRef(ref) && run.head_sha !== liveHeadSha) {
    return {
      ok: false,
      reason: 'exact_head_obligation_required',
      detail: `${profile.file} on PR ref ${ref} requires exact head ${liveHeadSha.slice(0, 12)}, never shadow ${run.head_sha.slice(0, 12)}`,
    };
  }
  if (commitPruned) {
    return {
      ok: false,
      reason: 'artifact_invalid_or_reused',
      detail: `${at} head commit ${run.head_sha.slice(0, 12)} is unreachable (pruned); failing closed`,
    };
  }
  if (jobs.length === 0) {
    return { ok: false, reason: 'skipped_required_job', detail: `${at} reported zero jobs` };
  }
  if (hasDiagnosticJob(profile, jobs)) {
    return { ok: false, reason: 'changed_inputs', detail: `${at} executed a diagnostic/non-default job` };
  }
  for (const requiredName of profile.requiredJobs) {
    const hits = jobs.filter(j => j.name === requiredName);
    if (hits.length === 0) {
      return { ok: false, reason: 'skipped_required_job', detail: `${at} is missing required job ${requiredName}` };
    }
    if (hits.length > 1) {
      return { ok: false, reason: 'skipped_required_job', detail: `${at} has ${hits.length} jobs named ${requiredName}` };
    }
    if (hits[0]!.status !== 'completed' || hits[0]!.conclusion !== 'success') {
      return {
        ok: false,
        reason: 'skipped_required_job',
        detail: `${at} required job ${requiredName} is ${String(hits[0]!.status)}/${String(hits[0]!.conclusion)}`,
      };
    }
  }
  for (const pat of profile.requiredJobPatterns) {
    const matches = jobs.filter(j => pat.test(j.name));
    if (matches.length === 0 || !matches.every(j => j.status === 'completed' && j.conclusion === 'success')) {
      return {
        ok: false,
        reason: 'skipped_required_job',
        detail: `${at} is missing passing required matrix cell matching ${pat.toString()}`,
      };
    }
  }

  const bounds = candidateCompletionBounds(profile, jobs);
  if (!bounds) {
    return { ok: false, reason: 'stale_over_24h', detail: `${at} has a required job missing a valid completion timestamp` };
  }
  if (isAsOfReplay ? bounds.latestMs > nowMs : bounds.latestMs > nowMs + LIVE_CLOCK_SKEW_TOLERANCE_MS) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} completed after evaluation window` };
  }
  if (nowMs - bounds.earliestMs > freshnessMs) {
    return {
      ok: false,
      reason: 'stale_over_24h',
      detail: `${at} earliest required job completed ${Math.round((nowMs - bounds.earliestMs) / 60_000)}m ago, exceeding ${Math.round(freshnessMs / 3600_000)}h freshness window`,
    };
  }

  const got = await deps.artifact(run.id, profile.artifact, profile.artifactFile);
  if (got.reason) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at}: ${got.reason}` };
  }
  const rec = got.value as Record<string, unknown> | null;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} ${profile.artifact} ${profile.artifactFile} is not a JSON object` };
  }
  if (rec.reused === true || rec.reuse === true) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} is itself a reused run; never chain reuse` };
  }
  if (rec.sizing_experiment !== undefined) {
    return { ok: false, reason: 'changed_inputs', detail: `${at} records sizing_experiment=${String(rec.sizing_experiment)}` };
  }
  if (rec.profile !== profile.treeProfile) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} profile ${String(rec.profile)} != ${profile.treeProfile}` };
  }
  if (rec.run_id !== run.id || rec.sha !== run.head_sha || rec.event !== run.event || rec.workflow !== profile.workflowName) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} artifact metadata does not match run identity` };
  }
  if (rec.head_sha !== undefined && rec.head_sha !== run.head_sha) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} artifact head_sha ${String(rec.head_sha)} != ${run.head_sha}` };
  }
  if (rec.run_attempt !== run.run_attempt) {
    let carried = false;
    const agg = jobs.find(j => j.name === profile.aggregateJob);
    if (typeof rec.run_attempt === 'number' && Number.isSafeInteger(rec.run_attempt) && rec.run_attempt >= 1 && rec.run_attempt < run.run_attempt && agg?.started_at) {
      const prior = (await deps.jobs(run.id, rec.run_attempt)).filter(j => j.name === profile.aggregateJob);
      carried = prior.length === 1 && prior[0]!.conclusion === 'success' && prior[0]!.started_at === agg.started_at;
    }
    if (!carried) {
      return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} artifact run_attempt ${String(rec.run_attempt)} != ${run.run_attempt}` };
    }
  }
  if (rec.tree !== liveTreeSha) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} artifact tree ${String(rec.tree)} != ${liveTreeSha}` };
  }
  const osList = Array.isArray(rec.os) ? rec.os.filter((x): x is string => typeof x === 'string') : typeof rec.os === 'string' ? [rec.os] : [];
  for (const reqOs of profile.requiredOs) {
    if (!osList.includes(reqOs)) {
      return { ok: false, reason: 'toolchain_env_mismatch', detail: `${at} artifact os [${osList.join(', ')}] missing required OS ${reqOs}` };
    }
  }
  if (!Array.isArray(rec.files) || rec.files.length === 0 || rec.files.some(f => typeof f !== 'string' || f.length === 0)) {
    return { ok: false, reason: 'artifact_invalid_or_reused', detail: `${at} artifact records no executed test files` };
  }

  return { ok: true, jobs, artifactRecord: rec };
}

async function checkTargetPrHealth(
  deps: DedupDeps,
  profile: DedupProfile,
  repo: string,
  liveHeadSha: string,
  headRuns: DedupRun[],
): Promise<string | null> {
  const prRuns = headRuns
    .filter(
      r =>
        r.event === 'pull_request'
        && (r.status === 'completed' || r.run_attempt > 1)
        && r.head_sha === liveHeadSha
        && r.head_repository?.full_name === repo,
    )
    .sort((a, b) => runOrderMs(b) - runOrderMs(a) || b.id - a.id);
  if (prRuns.length === 0) return null;
  const latestPr = prRuns[0]!;
  if (latestPr.status !== 'completed' || latestPr.conclusion !== 'success' || latestPr.run_attempt > 1) {
    const newerHeadDispatch = headRuns.some(
      r => r.head_repository?.full_name === repo
        && (!r.path || r.path === profile.workflowPath)
        && profile.allowedEvents.includes(r.event)
        && r.run_attempt === 1
        && r.head_sha === liveHeadSha
        && isNewerRun(r, latestPr)
        && (ACTIVE_STATUSES.has(r.status) || (r.status === 'completed' && r.conclusion === 'success')),
    );
    if (newerHeadDispatch) return null;
    return `newest pull_request ${profile.file} run ${latestPr.id} attempt ${latestPr.run_attempt} on ${liveHeadSha.slice(0, 12)} is ${latestPr.status}/${String(latestPr.conclusion)}`;
  }
  if (profile.prStressJob) {
    const prJobs = await deps.jobs(latestPr.id, latestPr.run_attempt);
    const stressHits = prJobs.filter(j => j.name === profile.prStressJob);
    if (stressHits.length > 0 && stressHits.some(j => j.conclusion !== 'success')) {
      return `pull_request run ${latestPr.id} stress job ${profile.prStressJob} did not succeed`;
    }
  }
  return null;
}

async function resolveSameTreeMatch(
  deps: DedupDeps,
  run: DedupRun,
  liveTreeSha: string,
): Promise<boolean> {
  if (!SHA_RE.test(run.head_sha)) return false;
  if (run.head_commit?.tree_id && run.head_commit.tree_id !== liveTreeSha) return false;
  try {
    const c = await deps.commit(run.head_sha);
    return c.tree === liveTreeSha;
  } catch (err) {
    if (isNotFoundCommitError(err)) {
      return run.head_commit?.tree_id === liveTreeSha;
    }
    throw err;
  }
}

async function collectSameTreeRuns(
  deps: DedupDeps,
  profile: DedupProfile,
  repo: string,
  liveTreeSha: string,
  headRuns: DedupRun[],
  recentRuns: DedupRun[],
  rejected: RejectedCandidate[],
): Promise<{ dispatchRuns: DedupRun[]; vetoRuns: DedupRun[] }> {
  const byId = new Map<number, DedupRun>();
  const seenRejected = new Set(rejected.map(r => `${r.run_id}:${r.reason}`));
  const pushRej = (run_id: number, reason: InvalidationReason, detail: string) => {
    const k = `${run_id}:${reason}`;
    if (!seenRejected.has(k)) {
      seenRejected.add(k);
      rejected.push({ run_id, reason, detail });
    }
  };

  for (const r of [...headRuns, ...recentRuns]) {
    if (r.path && r.path !== profile.workflowPath) continue;
    if (r.head_repository?.full_name !== repo) {
      if (profile.allowedEvents.includes(r.event)) {
        pushRej(r.id, 'artifact_invalid_or_reused', `run ${r.id} is from ${r.head_repository?.full_name ?? 'unknown'}`);
      }
      continue;
    }
    if (!byId.has(r.id)) byId.set(r.id, r);
  }

  const sorted = [...byId.values()]
    .filter(r => !r.head_commit?.tree_id || r.head_commit.tree_id === liveTreeSha)
    .sort((a, b) => runOrderMs(b) - runOrderMs(a) || b.id - a.id)
    .slice(0, MAX_CANDIDATES_TO_INSPECT);

  const dispatchRuns: DedupRun[] = [];
  const vetoRuns: DedupRun[] = [];

  const matches = new Array<boolean>(sorted.length).fill(false);
  let nextIdx = 0;
  const workerCount = Math.min(COMMIT_LOOKUP_CONCURRENCY, sorted.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= sorted.length) return;
        matches[idx] = await resolveSameTreeMatch(deps, sorted[idx]!, liveTreeSha);
      }
    }),
  );

  for (let idx = 0; idx < sorted.length; idx++) {
    if (!matches[idx]) continue;
    const r = sorted[idx]!;
    if (profile.allowedEvents.includes(r.event)) {
      dispatchRuns.push(r);
    } else if (r.event === 'push') {
      pushRej(r.id, 'push_origin_not_eligible', `run ${r.id} event push is not eligible in v1 (workflow_dispatch only)`);
      if ((r.status === 'completed' && r.conclusion !== 'success') || r.run_attempt > 1) {
        vetoRuns.push(r);
      }
    } else if ((r.status === 'completed' && r.conclusion !== 'success') || r.run_attempt > 1) {
      vetoRuns.push(r);
    }
  }
  return { dispatchRuns, vetoRuns };
}

function resolveLeaseStore(opts: DedupOptions): LeaseStore {
  if (opts.mode === 'shadow' || opts.dedupDisabled) return noopShadowLeaseStore();
  if (opts.leaseStore) return opts.leaseStore;
  const backend = opts.lockBackend ?? (opts.lockDir ? 'fs' : 'git-ref-cas');
  if (backend === 'fs') {
    const lockDir = opts.lockDir ?? process.env.GBRAIN_DISPATCH_DEDUP_LOCK_DIR ?? join(tmpdir(), 'gbrain-ci-dispatch-dedup-locks');
    return fsLockLeaseStore({ lockDir });
  }
  return gitRefCasLeaseStore({
    cwd: opts.lockRepoDir ?? process.cwd(),
    remote: opts.lockRemote ?? process.env.GBRAIN_DISPATCH_DEDUP_REMOTE ?? 'origin',
    refPrefix: opts.lockRefPrefix ?? process.env.GBRAIN_DISPATCH_DEDUP_REF_PREFIX ?? DEFAULT_LEASE_REF_PREFIX,
  });
}

async function isActiveRunEligibleToJoin(
  deps: DedupDeps,
  profile: DedupProfile,
  run: DedupRun,
  ref: string,
  liveHeadSha: string,
  rejected: RejectedCandidate[],
): Promise<{ eligible: true } | { eligible: false; veto: boolean; reason: InvalidationReason; detail: string }> {
  const eligibleScope = !profile.requiresExactHeadOnPr || isShadowRef(ref) || run.head_sha === liveHeadSha;
  // Fail closed on jobs API errors: never skip or blindly join an unreadable newer active run.
  const activeJobs = await deps.jobs(run.id, run.run_attempt);

  const failingActiveJob = activeJobs.find(
    j => (j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) || j.conclusion === 'cancelled',
  );
  if (failingActiveJob) {
    const detail = `active run ${run.id} job ${inert(failingActiveJob.name, 120)} already concluded ${String(failingActiveJob.conclusion)}`;
    rejected.push({ run_id: run.id, reason: 'failed_aggregate', detail });
    return { eligible: false, veto: true, reason: 'failed_aggregate', detail };
  }

  if (!eligibleScope) {
    return {
      eligible: false,
      veto: false,
      reason: 'exact_head_obligation_required',
      detail: `active run ${run.id} head ${run.head_sha.slice(0, 12)} != ${liveHeadSha.slice(0, 12)}`,
    };
  }

  if (run.run_attempt > 1) {
    const detail = `active run ${run.id} is a partial re-run (run_attempt=${run.run_attempt}); vetoing reuse/join in v1`;
    rejected.push({ run_id: run.id, reason: 'newer_veto_run', detail });
    return { eligible: false, veto: true, reason: 'newer_veto_run', detail };
  }

  if (hasDiagnosticJob(profile, activeJobs)) {
    const detail = `active run ${run.id} is diagnostic`;
    rejected.push({ run_id: run.id, reason: 'changed_inputs', detail });
    return { eligible: false, veto: false, reason: 'changed_inputs', detail };
  }
  if (activeRunHasSkippedOrFailedRequiredJob(profile, activeJobs)) {
    const detail = `active run ${run.id} already has a skipped required job`;
    rejected.push({ run_id: run.id, reason: 'skipped_required_job', detail });
    return { eligible: false, veto: false, reason: 'skipped_required_job', detail };
  }
  if (profile.requiredJobPatterns.length > 0) {
    for (const pat of profile.requiredJobPatterns) {
      const cellMatches = activeJobs.filter(j => pat.test(j.name));
      if (cellMatches.some(j => j.conclusion === 'skipped')) {
        const detail = `active run ${run.id} skipped required matrix cell matching ${pat.toString()}`;
        rejected.push({ run_id: run.id, reason: 'skipped_required_job', detail });
        return { eligible: false, veto: false, reason: 'skipped_required_job', detail };
      }
    }
  }
  return { eligible: true };
}

/**
 * Evaluate dispatch deduplication (reuse / join / rerun) and execute dispatch when required.
 * Fail-closed on every doubt: unknown/protected workflow refuses; moved head/base refuses;
 * any equivalence doubt, negative control, or failed/cancelled joined run triggers fresh rerun
 * with actual_compute_avoided.jobs = 0 and sum_job_runner_seconds = 0.
 */
export async function decideAndDispatch(deps: DedupDeps, opts: DedupOptions): Promise<DedupResult> {
  const dedupDisabled = opts.dedupDisabled ?? (process.env.GBRAIN_DISPATCH_DEDUP === '0');
  const inputs: Record<string, string> = { ...(opts.inputs ?? {}) };
  const leaseStore = resolveLeaseStore({ ...opts, dedupDisabled });
  const result = baseResult(opts, inputs, leaseStore.backend);
  const clock = opts.nowFn ?? Date.now;
  const sleep = opts.sleepFn ?? Bun.sleep;

  validateGitRefName(opts.ref, '--ref');
  const baseBranch = opts.baseBranch ?? 'master';
  validateGitRefName(baseBranch, '--base-branch');

  if (opts.mode === 'execute' && (opts.asOfMs !== undefined || opts.shadowHeadSha !== undefined)) {
    throw new Error('--as-of and --shadow-head-sha are strictly forbidden in --execute mode');
  }

  const profile = Object.hasOwn(DEDUP_PROFILES, opts.workflow) ? DEDUP_PROFILES[opts.workflow] : undefined;
  if (!profile || (EXACT_HEAD_PROTECTED_WORKFLOWS as readonly string[]).includes(opts.workflow)) {
    result.decision = 'rerun';
    result.coordination_outcome = 'refused';
    result.invalidation_reason = 'protected_workflow';
    result.refused = true;
    result.detail = `workflow ${opts.workflow} is protected or unsupported for dispatch dedup; never suppress mandatory exact-head checks`;
    return result;
  }

  if (opts.freshnessHours !== undefined && !(Number.isFinite(opts.freshnessHours) && opts.freshnessHours > 0 && opts.freshnessHours <= MAX_FRESHNESS_HOURS)) {
    throw new Error(`freshnessHours must be finite and in (0, ${MAX_FRESHNESS_HOURS}]`);
  }
  const freshnessHours = Math.min(opts.freshnessHours ?? profile.maxFreshnessHours, MAX_FRESHNESS_HOURS);
  const freshnessMs = freshnessHours * 3600_000;
  const isAsOfReplay = opts.asOfMs !== undefined;
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const lockPollMs = opts.lockPollMs ?? (leaseStore.backend === 'git-ref-cas' ? DEFAULT_GIT_LOCK_POLL_MS : DEFAULT_FS_LOCK_POLL_MS);
  const lockTtlMs = opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  const joinTimeoutMs = opts.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  const joinPollMs = opts.joinPollMs ?? DEFAULT_JOIN_POLL_MS;
  const visibilityWaitMs = opts.dispatchVisibilityWaitMs ?? DEFAULT_DISPATCH_VISIBILITY_WAIT_MS;
  const visibilityPollMs = opts.dispatchVisibilityPollMs ?? DEFAULT_DISPATCH_VISIBILITY_POLL_MS;
  const workerHost = opts.workerHost ?? process.env.GBRAIN_WORKER_HOST ?? osHostname();
  const threadId = opts.threadId ?? process.env.GBRAIN_THREAD_ID ?? process.env.CAPY_THREAD_CODE ?? `pid-${process.pid}`;
  const getNowMs = () => opts.nowMs ?? clock();

  const resolveTargetHead = () => (opts.mode === 'shadow' && opts.shadowHeadSha ? Promise.resolve(opts.shadowHeadSha) : deps.branchHead(opts.ref));

  const preHeadSha = await resolveTargetHead();
  const preTreeSha = (await deps.commit(preHeadSha)).tree;

  const revalidateLive = async (): Promise<{ ok: true; liveHeadSha: string; liveMasterSha: string; liveTreeSha: string } | { ok: false; result: DedupResult }> => {
    const liveHeadSha = await resolveTargetHead();
    const liveMasterSha = await deps.branchHead(baseBranch);
    const liveTreeSha = (await deps.commit(liveHeadSha)).tree;
    result.revalidated_head_sha = liveHeadSha;
    result.revalidated_master_sha = liveMasterSha;
    result.tree = liveTreeSha;

    const failMoved = (detail: string) => {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.source_run_url = null;
      result.pregate_clear_hint = null;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = detail;
      return { ok: false as const, result };
    };

    if (liveTreeSha !== preTreeSha) return failMoved(`${opts.ref} tree changed from ${preTreeSha} to ${liveTreeSha} while acquiring lease`);
    if (opts.expectedSha !== undefined && liveHeadSha !== opts.expectedSha) return failMoved(`${opts.ref} head moved to ${liveHeadSha}, expected ${opts.expectedSha}`);
    if (opts.expectedTree !== undefined && liveTreeSha !== opts.expectedTree) return failMoved(`${opts.ref} tree is ${liveTreeSha}, expected ${opts.expectedTree}`);
    if (opts.expectedBase !== undefined && liveMasterSha !== opts.expectedBase) return failMoved(`${baseBranch} moved to ${liveMasterSha}, expected ${opts.expectedBase}`);
    return { ok: true, liveHeadSha, liveMasterSha, liveTreeSha };
  };

  const revalidateBeforeAccept = async (
    expectedHead: string,
    stage: string,
  ): Promise<{ ok: true } | { ok: false; result: DedupResult }> => {
    const revFinal = await revalidateLive();
    if (!revFinal.ok) return revFinal;
    if (revFinal.liveHeadSha !== expectedHead) {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.source_run_url = null;
      result.pregate_clear_hint = null;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${opts.ref} head moved from ${expectedHead} to ${revFinal.liveHeadSha} during ${stage}`;
      return { ok: false, result };
    }
    return { ok: true };
  };

  if (dedupDisabled) {
    const rev = await revalidateLive();
    if (!rev.ok) return rev.result;
    result.decision = 'rerun';
    result.coordination_outcome = 'fresh_rerun';
    result.invalidation_reason = 'kill_switch_disabled';
    result.refused = false;
    result.detail = 'GBRAIN_DISPATCH_DEDUP=0 or --force-fresh rollback switch active';
    result.actual_compute_avoided = zeroComputeAvoided();
    result.source_run_wall_clock_seconds_proxy = 0;
    result.wall_clock_proxy_note = null;
    if (opts.mode === 'execute') {
      await deps.dispatch(profile.file, opts.ref, inputs);
      result.dispatched = true;
    }
    return result;
  }

  const acquireLease = () =>
    leaseStore.acquire({
      repo: opts.repo,
      workflow: profile.file,
      tree: preTreeSha,
      headSha: preHeadSha,
      timeoutMs: lockTimeoutMs,
      pollMs: lockPollMs,
      ttlMs: lockTtlMs,
      workerHost,
      threadId,
      nowFn: clock,
      sleepFn: sleep,
    });

  const executeFreshRerun = async (
    leaseExpiresAt: number,
    outcome: 'fresh_rerun' | 'joined_then_rerun',
    reason: InvalidationReason,
    detail: string,
    expectedHead: string,
    knownRunIdsBeforeDispatch: Set<number>,
  ): Promise<DedupResult> => {
    result.decision = 'rerun';
    result.coordination_outcome = outcome;
    result.invalidation_reason = reason;
    result.refused = false;
    result.source_run_url = null;
    result.detail = detail;
    result.actual_compute_avoided = zeroComputeAvoided();
    result.source_run_wall_clock_seconds_proxy = 0;
    result.wall_clock_proxy_note = null;
    result.pregate_clear_hint = null;
    if (outcome === 'fresh_rerun') result.source_run_url = null;

    if (opts.mode === 'execute') {
      const finalHead = await deps.branchHead(opts.ref);
      const finalMaster = await deps.branchHead(baseBranch);
      result.revalidated_head_sha = finalHead;
      result.revalidated_master_sha = finalMaster;
      if (finalHead !== expectedHead) {
        result.coordination_outcome = 'refused';
        result.invalidation_reason = 'moved_head_or_base';
        result.refused = true;
        result.detail = `${opts.ref} moved to ${finalHead} right before dispatch`;
        return result;
      }
      if (opts.expectedBase !== undefined && finalMaster !== opts.expectedBase) {
        result.coordination_outcome = 'refused';
        result.invalidation_reason = 'moved_head_or_base';
        result.refused = true;
        result.detail = `${baseBranch} moved to ${finalMaster} right before dispatch`;
        return result;
      }
      if (clock() >= leaseExpiresAt) {
        throw new DispatchLockTimeoutError(
          `lease expired before dispatch on ${opts.repo} ${profile.file} (${preTreeSha.slice(0, 12)}); refusing un-fenced dispatch`,
        );
      }
      await deps.dispatch(profile.file, opts.ref, inputs);
      result.dispatched = true;

      if (visibilityWaitMs > 0) {
        const visDeadline = clock() + visibilityWaitMs;
        for (;;) {
          const postHeadRuns = await deps.runsForHead(profile.file, finalHead).catch(() => [] as DedupRun[]);
          const created = postHeadRuns.find(
            r => r.event === 'workflow_dispatch' && !knownRunIdsBeforeDispatch.has(r.id),
          );
          if (created) {
            break;
          }
          if (clock() >= visDeadline) break;
          await sleep(visibilityPollMs);
        }
      }
    }
    return result;
  };

  let inFlightToJoin: DedupRun | null = null;
  let initialLiveHead = preHeadSha;

  const lease1 = await acquireLease();
  if (lease1.tookOverStaleOwner) result.stale_lease_reclaimed = true;
  try {
    const rev = await revalidateLive();
    if (!rev.ok) return rev.result;
    const { liveHeadSha, liveTreeSha } = rev;
    initialLiveHead = liveHeadSha;

    const [headRunsRaw, recentRunsRaw] = await Promise.all([
      deps.runsForHead(profile.file, liveHeadSha),
      deps.recentRuns(profile.file),
    ]);
    const headRuns = filterAsOf(headRunsRaw, opts.asOfMs);
    const recentRuns = filterAsOf(recentRunsRaw, opts.asOfMs);
    const knownHeadIds = new Set(headRuns.map(r => r.id));

    if (!inputsMatchDefault(inputs, profile.defaultInputs)) {
      return await executeFreshRerun(
        lease1.expiresAt,
        'fresh_rerun',
        'changed_inputs',
        `non-default workflow inputs passed (${Object.keys(inputs).sort().join(', ')}); fresh rerun required`,
        liveHeadSha,
        knownHeadIds,
      );
    }
    // A release branch also runs the macOS cell (docs/ci-event-parity.md#macos-runners), which another run's receipt may not cover.
    if (/^(refs\/heads\/)?release\//.test(opts.ref)) {
      return await executeFreshRerun(lease1.expiresAt, 'fresh_rerun', 'changed_inputs', 'a release branch runs more jobs than other branches; fresh rerun required', liveHeadSha, knownHeadIds);
    }

    const prFailure = await checkTargetPrHealth(deps, profile, opts.repo, liveHeadSha, headRuns);
    if (prFailure) {
      return await executeFreshRerun(lease1.expiresAt, 'fresh_rerun', 'target_head_pr_failed', prFailure, liveHeadSha, knownHeadIds);
    }

    const { dispatchRuns, vetoRuns } = await collectSameTreeRuns(deps, profile, opts.repo, liveTreeSha, headRuns, recentRuns, result.rejected);
    const newestExternalVeto = vetoRuns[0] ?? null;

    for (const run of dispatchRuns) {
      if (newestExternalVeto && isNewerRun(newestExternalVeto, run)) {
        result.rejected.push({
          run_id: newestExternalVeto.id,
          reason: 'newer_veto_run',
          detail: `newer ${newestExternalVeto.event} run ${newestExternalVeto.id} (${String(newestExternalVeto.conclusion)}) on tree ${liveTreeSha.slice(0, 12)} vetoes older run ${run.id}`,
        });
        return await executeFreshRerun(
          lease1.expiresAt,
          'fresh_rerun',
          'newer_veto_run',
          `newer ${newestExternalVeto.event} run ${newestExternalVeto.id} (${String(newestExternalVeto.conclusion)}) on tree ${liveTreeSha.slice(0, 12)} vetoed reuse/join`,
          liveHeadSha,
          knownHeadIds,
        );
      }

      if (ACTIVE_STATUSES.has(run.status)) {
        const activeVerdict = await isActiveRunEligibleToJoin(deps, profile, run, opts.ref, liveHeadSha, result.rejected);
        if (activeVerdict.eligible) {
          inFlightToJoin = run;
          break;
        }
        if (activeVerdict.veto) {
          return await executeFreshRerun(lease1.expiresAt, 'fresh_rerun', activeVerdict.reason, activeVerdict.detail, liveHeadSha, knownHeadIds);
        }
        continue;
      }

      if (run.status !== 'completed') {
        result.rejected.push({ run_id: run.id, reason: 'no_matching_run', detail: `run ${run.id} status ${run.status}` });
        continue;
      }

      if (run.conclusion === 'cancelled') {
        result.rejected.push({ run_id: run.id, reason: 'newer_veto_run', detail: `run ${run.id} was cancelled on tree ${liveTreeSha.slice(0, 12)}` });
        return await executeFreshRerun(
          lease1.expiresAt,
          'fresh_rerun',
          'newer_veto_run',
          `newer ${profile.file} run ${run.id} on tree ${liveTreeSha.slice(0, 12)} was cancelled; refusing to reuse older evidence`,
          liveHeadSha,
          knownHeadIds,
        );
      }

      if (run.conclusion !== 'success') {
        result.rejected.push({
          run_id: run.id,
          reason: 'failed_aggregate',
          detail: `run ${run.id} aggregate conclusion is ${String(run.conclusion)}`,
        });
        return await executeFreshRerun(
          lease1.expiresAt,
          'fresh_rerun',
          'failed_aggregate',
          `newest ${profile.file} run ${run.id} on tree ${liveTreeSha.slice(0, 12)} concluded ${String(run.conclusion)}; fresh rerun required`,
          liveHeadSha,
          knownHeadIds,
        );
      }

      const verdict = await verifyCandidate(deps, profile, run, opts.repo, opts.ref, liveHeadSha, liveTreeSha, freshnessMs, getNowMs(), isAsOfReplay);
      if (!verdict.ok) {
        result.rejected.push({ run_id: run.id, reason: verdict.reason, detail: verdict.detail });
        if (verdict.reason === 'failed_aggregate' || verdict.reason === 'newer_veto_run') {
          return await executeFreshRerun(lease1.expiresAt, 'fresh_rerun', verdict.reason, verdict.detail, liveHeadSha, knownHeadIds);
        }
        continue;
      }

      const accepted = await revalidateBeforeAccept(liveHeadSha, 'candidate verification');
      if (!accepted.ok) return accepted.result;
      const metrics = computeAvoidedMetrics('reuse', opts.repo, run, verdict.jobs);
      result.decision = 'reuse';
      result.coordination_outcome = 'reused_completed';
      result.invalidation_reason = null;
      result.detail = `reusing verified ${profile.file} run ${run.id} attempt ${run.run_attempt} on identical tree ${liveTreeSha}`;
      result.source_run_url = metrics.actual.source_run_url;
      result.actual_compute_avoided = metrics.actual;
      result.source_run_wall_clock_seconds_proxy = metrics.sourceWallClockProxySeconds;
      result.wall_clock_proxy_note = 'proxy only: matched source run wall-clock span; does not prove realized end-to-end landing acceleration';
      result.pregate_clear_hint = profile.pregateProfileName
        ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run ${metrics.actual.source_run_url}`
        : null;
      return result;
    }

    if (!inFlightToJoin) {
      const primaryReason: InvalidationReason = result.rejected[0]?.reason ?? 'no_matching_run';
      const detail = result.rejected[0]?.detail
        ?? `no verified equivalent ${profile.file} workflow_dispatch run found on tree ${liveTreeSha.slice(0, 12)}`;
      return await executeFreshRerun(lease1.expiresAt, 'fresh_rerun', primaryReason, detail, liveHeadSha, knownHeadIds);
    }
  } finally {
    await lease1.release();
  }

  result.joined_run_id = inFlightToJoin.id;
  result.joined_run_url = runUrl(opts.repo, inFlightToJoin.id);
  result.source_run_url = result.joined_run_url;

  if (opts.mode === 'shadow') {
    result.decision = 'join';
    result.coordination_outcome = 'joined_inflight_shadow';
    result.invalidation_reason = null;
    result.join_waited_ms = 0;
    result.actual_compute_avoided = {
      ...zeroComputeAvoided(),
      category: 'join',
      source_run_id: inFlightToJoin.id,
      source_run_attempt: inFlightToJoin.run_attempt,
      source_run_url: result.joined_run_url,
      source_head_sha: inFlightToJoin.head_sha,
      source_head_branch: inFlightToJoin.head_branch ?? null,
    };
    result.source_run_wall_clock_seconds_proxy = 0;
    result.wall_clock_proxy_note = null;
    result.detail = `shadow join: eligible in-flight ${profile.file} run ${inFlightToJoin.id} (${inFlightToJoin.status}) already running on tree ${preTreeSha.slice(0, 12)}`;
    result.pregate_clear_hint = profile.pregateProfileName
      ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run ${result.joined_run_url}`
      : null;
    return result;
  }

  const waitStart = clock();
  const waitDeadline = waitStart + joinTimeoutMs;
  let currentJoinTarget: DedupRun = inFlightToJoin;
  let rejoinsUsed = 0;

  for (;;) {
    result.joined_run_id = currentJoinTarget.id;
    result.joined_run_url = runUrl(opts.repo, currentJoinTarget.id);
    result.source_run_url = result.joined_run_url;

    let joinedFinal: DedupRun = currentJoinTarget;
    let timedOut = false;

    while (joinedFinal.status !== 'completed') {
      if (clock() >= waitDeadline) {
        timedOut = true;
        break;
      }
      await sleep(joinPollMs);
      joinedFinal = await deps.runById(currentJoinTarget.id);
    }
    result.join_waited_ms = Math.max(0, clock() - waitStart);

    let nextJoinTarget: DedupRun | null = null;
    const lease2 = await acquireLease();
    if (lease2.tookOverStaleOwner) result.stale_lease_reclaimed = true;
    try {
      const rev2 = await revalidateLive();
      if (!rev2.ok) return rev2.result;
      const { liveHeadSha, liveTreeSha } = rev2;
      if (liveHeadSha !== initialLiveHead) {
        result.decision = 'rerun';
        result.coordination_outcome = 'refused';
        result.invalidation_reason = 'moved_head_or_base';
        result.refused = true;
        result.source_run_url = null;
        result.actual_compute_avoided = zeroComputeAvoided();
        result.source_run_wall_clock_seconds_proxy = 0;
        result.wall_clock_proxy_note = null;
        result.detail = `${opts.ref} moved from ${initialLiveHead} to ${liveHeadSha} while waiting for joined run ${currentJoinTarget.id}`;
        return result;
      }

      const [headRunsPost, recentRunsPost] = await Promise.all([
        deps.runsForHead(profile.file, liveHeadSha),
        deps.recentRuns(profile.file),
      ]);
      const knownPostIds = new Set(headRunsPost.map(r => r.id));

      const prFailurePost = await checkTargetPrHealth(deps, profile, opts.repo, liveHeadSha, headRunsPost);
      if (prFailurePost) {
        return await executeFreshRerun(lease2.expiresAt, 'joined_then_rerun', 'target_head_pr_failed', prFailurePost, liveHeadSha, knownPostIds);
      }

      const { dispatchRuns: sameTreePost, vetoRuns: postVetoes } = await collectSameTreeRuns(
        deps,
        profile,
        opts.repo,
        liveTreeSha,
        headRunsPost,
        recentRunsPost,
        result.rejected,
      );

      // Refresh joinedFinal from the authoritative post-lease snapshot so a re-run into attempt 2
      // (failing, cancelled, or in-progress) or a completion right at timeout is never masked.
      const refreshedJoined = sameTreePost.find(r => r.id === joinedFinal.id);
      if (refreshedJoined) {
        joinedFinal = refreshedJoined;
      } else {
        joinedFinal = await deps.runById(joinedFinal.id);
      }
      if (joinedFinal.status === 'completed') {
        timedOut = false;
      }
      const newerSameTreePost = sameTreePost.filter(r => r.id !== joinedFinal.id && isNewerRun(r, joinedFinal));
      const cachedActiveVerdicts = new Map<number, Awaited<ReturnType<typeof isActiveRunEligibleToJoin>>>();
      const allPostVetoes: DedupRun[] = [
        ...newerSameTreePost.filter(r => r.status === 'completed' && r.conclusion !== 'success'),
        ...postVetoes.filter(r => isNewerRun(r, joinedFinal)),
      ];
      // Compute unified job-level vetoes once before timedOut / findSiblingReplacement so
      // newestPostVeto enforces strict veto monotonicity across all veto sources.
      for (const newerRun of newerSameTreePost) {
        if (ACTIVE_STATUSES.has(newerRun.status)) {
          const av = await isActiveRunEligibleToJoin(deps, profile, newerRun, opts.ref, liveHeadSha, result.rejected);
          cachedActiveVerdicts.set(newerRun.id, av);
          if (!av.eligible && av.veto) {
            allPostVetoes.push({ ...newerRun, conclusion: 'failure' });
          }
        } else if (newerRun.run_attempt > 1) {
          allPostVetoes.push({ ...newerRun, conclusion: 'failure' });
        } else if (newerRun.status === 'completed' && newerRun.conclusion === 'success') {
          const newerJobs = await deps.jobs(newerRun.id, newerRun.run_attempt);
          const bad = newerJobs.find(j => (j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) || j.conclusion === 'cancelled');
          if (bad) {
            allPostVetoes.push({ ...newerRun, conclusion: bad.conclusion });
          }
        }
      }
      allPostVetoes.sort((a, b) => runOrderMs(b) - runOrderMs(a) || b.id - a.id);
      const newestPostVeto = allPostVetoes[0] ?? null;

      const findSiblingReplacement = async (): Promise<{ reused?: DedupResult; active?: DedupRun } | null> => {
        for (const cand of newerSameTreePost) {
          if (newestPostVeto && !isNewerRun(cand, newestPostVeto)) {
            return null;
          }
          if (ACTIVE_STATUSES.has(cand.status)) {
            const activeVerdict = cachedActiveVerdicts.get(cand.id)
              ?? await isActiveRunEligibleToJoin(deps, profile, cand, opts.ref, liveHeadSha, result.rejected);
            if (!activeVerdict.eligible && activeVerdict.veto) return null;
            if (activeVerdict.eligible && rejoinsUsed < MAX_PHASE3_REJOINS && clock() < waitDeadline) {
              return { active: cand };
            }
          } else if (cand.status === 'completed') {
            if (cand.conclusion !== 'success') {
              return null;
            }
            const v = await verifyCandidate(deps, profile, cand, opts.repo, opts.ref, liveHeadSha, liveTreeSha, freshnessMs, getNowMs(), isAsOfReplay);
            if (v.ok) {
              const accepted = await revalidateBeforeAccept(liveHeadSha, 'sibling recovery verification');
              if (!accepted.ok) return { reused: accepted.result };
              const metrics = computeAvoidedMetrics('join', opts.repo, cand, v.jobs);
              result.decision = 'join';
              result.coordination_outcome = 'joined_inflight_verified';
              result.invalidation_reason = null;
              result.joined_run_id = cand.id;
              result.joined_run_url = metrics.actual.source_run_url;
              result.source_run_url = metrics.actual.source_run_url;
              result.detail = `joined sibling recovery run ${cand.id} attempt ${cand.run_attempt} after prior run ${joinedFinal.id} did not pass`;
              result.actual_compute_avoided = metrics.actual;
              result.source_run_wall_clock_seconds_proxy = metrics.sourceWallClockProxySeconds;
              result.wall_clock_proxy_note = 'proxy only: matched source run wall-clock span; does not prove realized end-to-end landing acceleration';
              result.pregate_clear_hint = profile.pregateProfileName
                ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run ${metrics.actual.source_run_url}`
                : null;
              return { reused: result };
            }
            if (v.reason === 'failed_aggregate' || v.reason === 'newer_veto_run') return null;
          }
        }
        return null;
      };

      const activeHealthySameRefRun = async (): Promise<DedupRun | null> => {
        const seen = new Set<number>();
        const candidates: DedupRun[] = [];
        for (const r of [joinedFinal, ...sameTreePost]) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          if (!ACTIVE_STATUSES.has(r.status) || r.head_branch !== opts.ref) continue;
          if (newestPostVeto && !isNewerRun(r, newestPostVeto)) continue;
          if (joinedFinal.status === 'completed' && joinedFinal.conclusion !== 'success' && !isNewerRun(r, joinedFinal)) continue;
          candidates.push(r);
        }
        for (const r of candidates) {
          const av = cachedActiveVerdicts.get(r.id)
            ?? await isActiveRunEligibleToJoin(deps, profile, r, opts.ref, liveHeadSha, result.rejected);
          cachedActiveVerdicts.set(r.id, av);
          if (av.eligible) return r;
        }
        return null;
      };

      const executePhase3RerunOrRefuseSameRef = async (
        reason: InvalidationReason,
        detail: string,
      ): Promise<DedupResult> => {
        // Never dispatch a duplicate on opts.ref while any healthy same-tree run is already active
        // on opts.ref (workflows set concurrency cancel-in-progress: true keyed on github.ref).
        const activeSameRef = await activeHealthySameRefRun();
        if (activeSameRef) {
          result.decision = 'rerun';
          result.coordination_outcome = 'refused';
          result.invalidation_reason = reason;
          result.refused = true;
          result.dispatched = false;
          result.source_run_url = null;
          result.actual_compute_avoided = zeroComputeAvoided();
          result.source_run_wall_clock_seconds_proxy = 0;
          result.wall_clock_proxy_note = null;
          result.detail = `active healthy run ${activeSameRef.id} (${activeSameRef.status}) already running on same ref ${opts.ref}; refusing duplicate dispatch to avoid cancelling active run`;
          return result;
        }
        return await executeFreshRerun(lease2.expiresAt, 'joined_then_rerun', reason, detail, liveHeadSha, knownPostIds);
      };

      if (timedOut) {
        result.rejected.push({
          run_id: currentJoinTarget.id,
          reason: 'join_wait_timeout',
          detail: `joined run ${currentJoinTarget.id} did not complete within ${Math.round(joinTimeoutMs / 1000)}s`,
        });
        const sibling = await findSiblingReplacement();
        if (sibling?.reused) return sibling.reused;
        return await executePhase3RerunOrRefuseSameRef(
          'join_wait_timeout',
          `joined run ${currentJoinTarget.id} still ${joinedFinal.status} after ${Math.round(joinTimeoutMs / 1000)}s; dispatching fresh`,
        );
      }
      if (allPostVetoes.length > 0) {
        const veto = allPostVetoes[0]!;
        result.rejected.push({
          run_id: veto.id,
          reason: 'newer_veto_run',
          detail: `newer ${veto.event} run ${veto.id} concluded ${String(veto.conclusion)} while waiting on joined run ${joinedFinal.id}`,
        });
        const sibling = await findSiblingReplacement();
        if (sibling?.reused) return sibling.reused;
        if (sibling?.active) {
          nextJoinTarget = sibling.active;
        } else {
          return await executePhase3RerunOrRefuseSameRef(
            'newer_veto_run',
            `newer ${veto.event} run ${veto.id} (${String(veto.conclusion)}) vetoed joined run ${joinedFinal.id}; dispatching fresh`,
          );
        }
      } else if (ACTIVE_STATUSES.has(joinedFinal.status)) {
        const av = cachedActiveVerdicts.get(joinedFinal.id)
          ?? await isActiveRunEligibleToJoin(deps, profile, joinedFinal, opts.ref, liveHeadSha, result.rejected);
        cachedActiveVerdicts.set(joinedFinal.id, av);
        if (av.eligible && rejoinsUsed < MAX_PHASE3_REJOINS && clock() < waitDeadline) {
          nextJoinTarget = joinedFinal;
        } else {
          const sibling = await findSiblingReplacement();
          if (sibling?.reused) return sibling.reused;
          if (sibling?.active) {
            nextJoinTarget = sibling.active;
          } else {
            return await executePhase3RerunOrRefuseSameRef(
              'joined_run_failed_or_cancelled',
              `joined run ${joinedFinal.id} re-entered ${joinedFinal.status}; failing closed with zero avoided compute`,
            );
          }
        }
      } else if (joinedFinal.status !== 'completed' || joinedFinal.conclusion !== 'success') {
        result.rejected.push({
          run_id: joinedFinal.id,
          reason: 'joined_run_failed_or_cancelled',
          detail: `joined run ${joinedFinal.id} concluded ${String(joinedFinal.conclusion)}`,
        });
        const sibling = await findSiblingReplacement();
        if (sibling?.reused) return sibling.reused;
        if (sibling?.active) {
          nextJoinTarget = sibling.active;
        } else {
          return await executePhase3RerunOrRefuseSameRef(
            'joined_run_failed_or_cancelled',
            `joined run ${joinedFinal.id} concluded ${String(joinedFinal.conclusion)}; failing closed to fresh rerun with zero avoided compute`,
          );
        }
      } else {
        const postVerdict = await verifyCandidate(deps, profile, joinedFinal, opts.repo, opts.ref, liveHeadSha, liveTreeSha, freshnessMs, getNowMs(), isAsOfReplay);
        if (!postVerdict.ok) {
          result.rejected.push({ run_id: joinedFinal.id, reason: postVerdict.reason, detail: postVerdict.detail });
          const sibling = await findSiblingReplacement();
          if (sibling?.reused) return sibling.reused;
          if (sibling?.active) {
            nextJoinTarget = sibling.active;
          } else {
            return await executePhase3RerunOrRefuseSameRef(
              postVerdict.reason,
              `joined run ${joinedFinal.id} failed post-completion revalidation: ${postVerdict.detail}`,
            );
          }
        } else {
          const accepted = await revalidateBeforeAccept(liveHeadSha, 'post-join verification');
          if (!accepted.ok) return accepted.result;
          const metrics = computeAvoidedMetrics('join', opts.repo, joinedFinal, postVerdict.jobs);
          result.decision = 'join';
          result.coordination_outcome = 'joined_inflight_verified';
          result.invalidation_reason = null;
          result.detail = `joined and revalidated completed ${profile.file} run ${joinedFinal.id} attempt ${joinedFinal.run_attempt} on identical tree ${liveTreeSha}`;
          result.source_run_url = metrics.actual.source_run_url;
          result.actual_compute_avoided = metrics.actual;
          result.source_run_wall_clock_seconds_proxy = metrics.sourceWallClockProxySeconds;
          result.wall_clock_proxy_note = 'proxy only: matched source run wall-clock span; does not prove realized end-to-end landing acceleration';
          result.pregate_clear_hint = profile.pregateProfileName
            ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run ${metrics.actual.source_run_url}`
            : null;
          return result;
        }
      }
    } finally {
      await lease2.release();
    }

    if (nextJoinTarget) {
      rejoinsUsed += 1;
      currentJoinTarget = nextJoinTarget;
      continue;
    }
    break;
  }

  return result;
}

export type PrScopeDedupMode = 'off' | 'shadow' | 'skip-only' | 'join';

export interface PrScopeDedupOptions {
  repo: string;
  workflow: string;
  prNumber: number;
  ref: string;
  headRepo: string;
  expectedSha: string;
  expectedBase: string;
  baseBranch?: string;
  checkoutTree: string;
  workflowBlobSha: string;
  sccache?: string;
  linuxImageVersion?: string;
  macosImageVersion?: string;
  scopeMacos?: boolean;
  prDedupMode: PrScopeDedupMode;
  dedupDisabled?: boolean;
  freshnessHours?: number;
  joinTimeoutMs?: number;
  joinPollMs?: number;
  asOfMs?: number;
  nowMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<unknown>;
}

export interface PrScopeDedupResult {
  schema: typeof PR_SCOPE_SCHEMA_VERSION;
  decision: DedupDecisionKind;
  coordination_outcome: CoordinationOutcome;
  invalidation_reason: InvalidationReason | null;
  refused: boolean;
  detail: string;
  pr_dedup_mode: PrScopeDedupMode;
  reused_linux: boolean;
  reused_macos: boolean;
  would_reuse_linux: boolean;
  would_reuse_macos: boolean;
  effective_targets: string;
  action_key_sha: string;
  workflow: string;
  repo: string;
  pr_number: number;
  ref: string;
  tree: string | null;
  checkout_tree: string;
  workflow_blob_sha: string;
  source_run_id: number | null;
  source_run_url: string | null;
  joined_run_id: number | null;
  join_waited_ms: number;
  failed_join_latency_penalty_ms: number;
  source_linux_image_version: string | null;
  source_macos_image_version: string | null;
  rejected: RejectedCandidate[];
}

function computePrActionKeySha(opts: {
  repo: string;
  workflow: string;
  workflowBlobSha: string;
  checkoutTree: string;
  prHeadTree: string;
  expectedBase: string;
  sccache: string;
  linuxImageVersion: string;
  macosImageVersion: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        repo: opts.repo,
        workflow: opts.workflow,
        workflow_blob_sha: opts.workflowBlobSha,
        checkout_tree: opts.checkoutTree,
        pr_head_tree: opts.prHeadTree,
        expected_base: opts.expectedBase,
        sccache: opts.sccache,
        linux_image_version: opts.linuxImageVersion,
        macos_image_version: opts.macosImageVersion,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

function isKnownImageVersion(v: unknown): v is string {
  return typeof v === 'string' && !/[\r\n]/.test(v) && v.trim().length > 0 && v.trim().toLowerCase() !== 'unknown';
}

async function resolveCandidateWorkflowBlobSha(
  deps: DedupDeps,
  profile: DedupProfile,
  run: DedupRun,
  artifactRecord?: Record<string, unknown>,
): Promise<string | null> {
  const fromArtifact = artifactRecord?.workflow_blob_sha;
  if (typeof fromArtifact === 'string' && SHA_RE.test(fromArtifact)) return fromArtifact;
  if (!deps.fileBlobSha) return null;
  try {
    const fetched = await deps.fileBlobSha(profile.workflowPath, run.head_sha);
    return fetched && SHA_RE.test(fetched) ? fetched : null;
  } catch {
    return null;
  }
}

export async function evaluatePrScopeDedup(deps: DedupDeps, opts: PrScopeDedupOptions): Promise<PrScopeDedupResult> {
  const baseBranch = opts.baseBranch ?? 'master';
  const sccache = opts.sccache ?? 'on';
  const linuxImg = opts.linuxImageVersion?.trim() || 'unknown';
  const macosImg = opts.macosImageVersion?.trim() || 'unknown';
  const dedupDisabled = opts.dedupDisabled ?? (process.env.GBRAIN_DISPATCH_DEDUP === '0');
  const effectiveMode: PrScopeDedupMode = dedupDisabled ? 'off' : opts.prDedupMode;
  const clock = opts.nowFn ?? Date.now;
  const sleep = opts.sleepFn ?? Bun.sleep;
  const getNowMs = () => opts.nowMs ?? clock();
  const isAsOfReplay = opts.asOfMs !== undefined;
  const freshnessHours = opts.freshnessHours ?? DEFAULT_FRESHNESS_HOURS;
  const freshnessValid = Number.isFinite(freshnessHours) && freshnessHours > 0 && freshnessHours <= MAX_FRESHNESS_HOURS;
  const freshnessMs = (freshnessValid ? freshnessHours : DEFAULT_FRESHNESS_HOURS) * 3600_000;
  const joinTimeoutMs = opts.joinTimeoutMs ?? 35 * 60_000;
  const joinPollMs = opts.joinPollMs ?? 45_000;

  const base: PrScopeDedupResult = {
    schema: PR_SCOPE_SCHEMA_VERSION,
    decision: 'rerun',
    coordination_outcome: 'fresh_rerun',
    invalidation_reason: null,
    refused: false,
    detail: '',
    pr_dedup_mode: effectiveMode,
    reused_linux: false,
    reused_macos: false,
    would_reuse_linux: false,
    would_reuse_macos: false,
    effective_targets: '',
    action_key_sha: computePrActionKeySha({
      repo: opts.repo,
      workflow: opts.workflow,
      workflowBlobSha: opts.workflowBlobSha,
      checkoutTree: opts.checkoutTree,
      prHeadTree: '',
      expectedBase: opts.expectedBase,
      sccache,
      linuxImageVersion: linuxImg,
      macosImageVersion: macosImg,
    }),
    workflow: opts.workflow,
    repo: opts.repo,
    pr_number: opts.prNumber,
    ref: opts.ref,
    tree: null,
    checkout_tree: opts.checkoutTree,
    workflow_blob_sha: opts.workflowBlobSha,
    source_run_id: null,
    source_run_url: null,
    joined_run_id: null,
    join_waited_ms: 0,
    failed_join_latency_penalty_ms: 0,
    source_linux_image_version: null,
    source_macos_image_version: null,
    rejected: [],
  };

  if (effectiveMode === 'off') {
    base.invalidation_reason = 'kill_switch_disabled';
    base.detail = 'PR rust-engine dedup disabled (GBRAIN_PR_RUST_DEDUP_MODE=off or GBRAIN_DISPATCH_DEDUP=0)';
    return base;
  }

  if (!freshnessValid) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'artifact_invalid_or_reused';
    base.refused = true;
    base.detail = `freshnessHours must be in (0, ${MAX_FRESHNESS_HOURS}], got ${String(opts.freshnessHours)}`;
    return base;
  }

  if (isAsOfReplay && (effectiveMode === 'skip-only' || effectiveMode === 'join')) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'artifact_invalid_or_reused';
    base.refused = true;
    base.detail = 'asOfMs replay override is forbidden in active PR dedup modes';
    return base;
  }

  const profile = Object.hasOwn(DEDUP_PROFILES, opts.workflow) ? DEDUP_PROFILES[opts.workflow] : undefined;
  if (!profile || (EXACT_HEAD_PROTECTED_WORKFLOWS as readonly string[]).includes(opts.workflow)) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'protected_workflow';
    base.refused = true;
    base.detail = `workflow ${opts.workflow} is protected or outside narrow PR scope dedup`;
    return base;
  }

  if (opts.headRepo !== opts.repo) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'fork_run_untrusted';
    base.refused = true;
    base.detail = `fork PR (${opts.headRepo} != ${opts.repo}) is never eligible for cross-run reuse`;
    return base;
  }

  if (!SHA_RE.test(opts.expectedSha) || !SHA_RE.test(opts.expectedBase) || !SHA_RE.test(opts.checkoutTree) || !SHA_RE.test(opts.workflowBlobSha)) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'artifact_invalid_or_reused';
    base.refused = true;
    base.detail = 'invalid 40-hex SHA input; failing closed';
    return base;
  }

  if (!deps.prFiles) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'self_modification_blocklist';
    base.refused = true;
    base.detail = 'prFiles dependency unavailable; cannot verify self-modification blocklist';
    return base;
  }
  const changed = await deps.prFiles(opts.prNumber);
  if (!changed.complete) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'self_modification_blocklist';
    base.refused = true;
    base.detail = 'PR changed-file list incomplete; failing closed on self-modification blocklist';
    return base;
  }
  const blockedFile = changed.files.find(f => isSelfModBlockedPath(f));
  if (blockedFile) {
    base.coordination_outcome = 'refused';
    base.invalidation_reason = 'self_modification_blocklist';
    base.refused = true;
    base.detail = `PR modifies ${blockedFile}; never reuse own CI or dedup changes`;
    return base;
  }

  const prCommit = await deps.commit(opts.expectedSha);
  base.tree = prCommit.tree;
  base.action_key_sha = computePrActionKeySha({
    repo: opts.repo,
    workflow: opts.workflow,
    workflowBlobSha: opts.workflowBlobSha,
    checkoutTree: opts.checkoutTree,
    prHeadTree: prCommit.tree,
    expectedBase: opts.expectedBase,
    sccache,
    linuxImageVersion: linuxImg,
    macosImageVersion: macosImg,
  });

  if (opts.checkoutTree !== prCommit.tree) {
    base.invalidation_reason = 'checkout_tree_mismatch';
    base.detail = `checked-out merge tree ${opts.checkoutTree.slice(0, 12)} != PR head tree ${prCommit.tree.slice(0, 12)} (base moved; fail fresh)`;
    return base;
  }

  const revalidateLivePr = async (): Promise<string | null> => {
    const liveBase = await deps.branchHead(baseBranch);
    if (liveBase !== opts.expectedBase) {
      return `${baseBranch} moved from ${opts.expectedBase.slice(0, 12)} to ${liveBase.slice(0, 12)}`;
    }
    if (deps.prState) {
      const st = await deps.prState(opts.prNumber);
      if (st.headRepo !== opts.repo) return `PR head repo changed to ${String(st.headRepo)}`;
      if (st.headSha !== opts.expectedSha) return `PR head moved from ${opts.expectedSha.slice(0, 12)} to ${st.headSha.slice(0, 12)}`;
      if (st.baseSha !== opts.expectedBase) return `PR base moved from ${opts.expectedBase.slice(0, 12)} to ${st.baseSha.slice(0, 12)}`;
    }
    return null;
  };

  const preDrift = await revalidateLivePr();
  if (preDrift) {
    base.invalidation_reason = 'moved_head_or_base';
    base.detail = preDrift;
    return base;
  }

  const [headRunsRaw, recentRunsRaw] = await Promise.all([
    deps.runsForHead(profile.file, opts.expectedSha),
    deps.recentRuns(profile.file),
  ]);
  const headRuns = filterAsOf(headRunsRaw, opts.asOfMs);
  const recentRuns = filterAsOf(recentRunsRaw, opts.asOfMs);

  const prFailure = await checkTargetPrHealth(deps, profile, opts.repo, opts.expectedSha, headRuns);
  if (prFailure) {
    base.invalidation_reason = 'target_head_pr_failed';
    base.detail = prFailure;
    return base;
  }

  const { dispatchRuns, vetoRuns } = await collectSameTreeRuns(
    deps,
    profile,
    opts.repo,
    opts.checkoutTree,
    headRuns,
    recentRuns,
    base.rejected,
  );
  const newestExternalVeto = vetoRuns[0] ?? null;

  const verifyExtraActionKey = async (
    run: DedupRun,
    artifactRecord: Record<string, unknown>,
  ): Promise<
    | { ok: true; sourceLinuxImg: string | null; sourceMacosImg: string | null; macosExactMatch: boolean }
    | { ok: false; reason: InvalidationReason; detail: string }
  > => {
    const candWfSha = await resolveCandidateWorkflowBlobSha(deps, profile, run, artifactRecord);
    if (!candWfSha || candWfSha !== opts.workflowBlobSha) {
      return {
        ok: false,
        reason: 'workflow_definition_mismatch',
        detail: `run ${run.id} workflow_blob_sha ${candWfSha?.slice(0, 12) ?? 'missing'} != ${opts.workflowBlobSha.slice(0, 12)}`,
      };
    }
    if (typeof artifactRecord.sccache !== 'string' || artifactRecord.sccache !== sccache) {
      return {
        ok: false,
        reason: 'toolchain_env_mismatch',
        detail: `run ${run.id} sccache=${String(artifactRecord.sccache ?? 'missing')} != ${sccache}`,
      };
    }
    const sourceLinuxImg = isKnownImageVersion(artifactRecord.linux_image_version) ? artifactRecord.linux_image_version.trim() : null;
    const sourceMacosImg = isKnownImageVersion(artifactRecord.macos_image_version) ? artifactRecord.macos_image_version.trim() : null;
    if (!sourceLinuxImg || !isKnownImageVersion(linuxImg) || sourceLinuxImg !== linuxImg) {
      return {
        ok: false,
        reason: 'runner_image_mismatch',
        detail: `run ${run.id} linux_image_version ${sourceLinuxImg ?? 'missing'} != target ${linuxImg}`,
      };
    }
    const macosExactMatch = Boolean(sourceMacosImg && isKnownImageVersion(macosImg) && sourceMacosImg === macosImg);
    return { ok: true, sourceLinuxImg, sourceMacosImg, macosExactMatch };
  };

  const applyVerifiedAcceptance = (
    decision: 'reuse' | 'join',
    outcome: 'reused_completed' | 'joined_inflight_verified',
    run: DedupRun,
    extra: { sourceLinuxImg: string | null; sourceMacosImg: string | null; macosExactMatch: boolean },
    detail: string,
  ): PrScopeDedupResult => {
    const willSkipLinux = effectiveMode === 'skip-only' || effectiveMode === 'join';
    const willSkipMacos = willSkipLinux && extra.macosExactMatch;
    base.decision = decision;
    base.coordination_outcome = outcome;
    base.invalidation_reason = null;
    base.source_run_id = run.id;
    base.source_run_url = runUrl(opts.repo, run.id);
    base.source_linux_image_version = extra.sourceLinuxImg;
    base.source_macos_image_version = extra.sourceMacosImg;
    base.would_reuse_linux = true;
    base.would_reuse_macos = extra.macosExactMatch;
    base.reused_linux = willSkipLinux;
    base.reused_macos = willSkipMacos;
    if (willSkipLinux && !willSkipMacos && opts.scopeMacos !== false) {
      base.effective_targets = JSON.stringify([{ target: 'darwin-arm64' }]);
    }
    base.detail = detail;
    return base;
  };

  let inFlightToJoin: DedupRun | null = null;

  for (const run of dispatchRuns) {
    if (newestExternalVeto && isNewerRun(newestExternalVeto, run)) {
      base.rejected.push({
        run_id: newestExternalVeto.id,
        reason: 'newer_veto_run',
        detail: `newer ${newestExternalVeto.event} run ${newestExternalVeto.id} (${String(newestExternalVeto.conclusion)}) vetoes older run ${run.id}`,
      });
      base.invalidation_reason = 'newer_veto_run';
      base.detail = `newer ${newestExternalVeto.event} run ${newestExternalVeto.id} vetoed reuse/join`;
      return base;
    }

    if (ACTIVE_STATUSES.has(run.status)) {
      const activeVerdict = await isActiveRunEligibleToJoin(deps, profile, run, opts.ref, opts.expectedSha, base.rejected);
      if (activeVerdict.eligible) {
        const candWfSha = await resolveCandidateWorkflowBlobSha(deps, profile, run);
        if (!candWfSha || candWfSha !== opts.workflowBlobSha) {
          base.rejected.push({
            run_id: run.id,
            reason: 'workflow_definition_mismatch',
            detail: `in-flight run ${run.id} workflow_blob_sha ${candWfSha?.slice(0, 12) ?? 'missing'} != ${opts.workflowBlobSha.slice(0, 12)}`,
          });
          continue;
        }
        inFlightToJoin = run;
        break;
      }
      if (activeVerdict.veto) {
        base.invalidation_reason = activeVerdict.reason;
        base.detail = activeVerdict.detail;
        return base;
      }
      continue;
    }

    if (run.status !== 'completed') continue;
    if (run.conclusion === 'cancelled') {
      base.rejected.push({ run_id: run.id, reason: 'newer_veto_run', detail: `run ${run.id} was cancelled` });
      base.invalidation_reason = 'newer_veto_run';
      base.detail = `newest same-tree run ${run.id} was cancelled; refusing to reuse older evidence`;
      return base;
    }
    if (run.conclusion !== 'success') {
      base.rejected.push({ run_id: run.id, reason: 'failed_aggregate', detail: `run ${run.id} concluded ${String(run.conclusion)}` });
      base.invalidation_reason = 'failed_aggregate';
      base.detail = `newest same-tree run ${run.id} concluded ${String(run.conclusion)}; fresh rerun required`;
      return base;
    }

    const verdict = await verifyCandidate(
      deps,
      profile,
      run,
      opts.repo,
      opts.ref,
      opts.expectedSha,
      opts.checkoutTree,
      freshnessMs,
      getNowMs(),
      isAsOfReplay,
    );
    if (!verdict.ok) {
      base.rejected.push({ run_id: run.id, reason: verdict.reason, detail: verdict.detail });
      if (verdict.reason === 'failed_aggregate' || verdict.reason === 'newer_veto_run') {
        base.invalidation_reason = verdict.reason;
        base.detail = verdict.detail;
        return base;
      }
      continue;
    }

    const extra = await verifyExtraActionKey(run, verdict.artifactRecord);
    if (!extra.ok) {
      base.rejected.push({ run_id: run.id, reason: extra.reason, detail: extra.detail });
      continue;
    }

    const postDrift = await revalidateLivePr();
    if (postDrift) {
      base.invalidation_reason = 'moved_head_or_base';
      base.detail = postDrift;
      return base;
    }

    return applyVerifiedAcceptance(
      'reuse',
      'reused_completed',
      run,
      extra,
      `${effectiveMode === 'shadow' ? 'shadow ' : ''}reused completed ${profile.file} run ${run.id} on tree ${opts.checkoutTree.slice(0, 12)} (linux_img=${extra.sourceLinuxImg}, macos_reuse=${extra.macosExactMatch})`,
    );
  }

  if (!inFlightToJoin) {
    base.invalidation_reason = base.rejected[0]?.reason ?? 'no_matching_run';
    base.detail = base.rejected[0]?.detail ?? `no eligible completed or in-flight ${profile.file} run on tree ${opts.checkoutTree.slice(0, 12)}`;
    return base;
  }

  base.joined_run_id = inFlightToJoin.id;
  base.source_run_id = inFlightToJoin.id;
  base.source_run_url = runUrl(opts.repo, inFlightToJoin.id);

  if (effectiveMode === 'skip-only') {
    base.invalidation_reason = 'in_flight_not_completed';
    base.detail = `matching run ${inFlightToJoin.id} is still in progress; skip-only mode runs fresh`;
    return base;
  }

  if (effectiveMode === 'shadow') {
    base.decision = 'join';
    base.coordination_outcome = 'joined_inflight_shadow';
    base.invalidation_reason = null;
    base.would_reuse_linux = true;
    base.detail = `shadow join: eligible in-flight ${profile.file} run ${inFlightToJoin.id} on tree ${opts.checkoutTree.slice(0, 12)} (no wait, 0 jobs skipped)`;
    return base;
  }

  // effectiveMode === 'join': bounded wait + post-completion verification
  const waitStart = clock();
  let joinedFinal = inFlightToJoin;
  while (ACTIVE_STATUSES.has(joinedFinal.status)) {
    const elapsed = Math.max(0, clock() - waitStart);
    if (elapsed >= joinTimeoutMs) {
      base.coordination_outcome = 'joined_then_rerun';
      base.invalidation_reason = 'join_wait_timeout';
      base.join_waited_ms = elapsed;
      base.failed_join_latency_penalty_ms = elapsed;
      base.detail = `join wait on run ${joinedFinal.id} exceeded ${Math.round(joinTimeoutMs / 1000)}s; falling back to fresh run`;
      return base;
    }
    await sleep(Math.min(joinPollMs, joinTimeoutMs - elapsed));
    joinedFinal = await deps.runById(joinedFinal.id);
    const pollWaitedMs = Math.max(0, clock() - waitStart);
    if ((joinedFinal.run_attempt ?? 1) > 1) {
      base.rejected.push({
        run_id: joinedFinal.id,
        reason: 'newer_veto_run',
        detail: `joined run ${joinedFinal.id} entered attempt ${joinedFinal.run_attempt} during join wait`,
      });
      base.coordination_outcome = 'joined_then_rerun';
      base.invalidation_reason = 'newer_veto_run';
      base.join_waited_ms = pollWaitedMs;
      base.failed_join_latency_penalty_ms = pollWaitedMs;
      base.detail = `joined run ${joinedFinal.id} transitioned to attempt ${joinedFinal.run_attempt}; falling back to fresh run`;
      return base;
    }
    if (ACTIVE_STATUSES.has(joinedFinal.status)) {
      const midWaitDrift = await revalidateLivePr();
      if (midWaitDrift) {
        base.coordination_outcome = 'joined_then_rerun';
        base.invalidation_reason = 'moved_head_or_base';
        base.join_waited_ms = pollWaitedMs;
        base.failed_join_latency_penalty_ms = pollWaitedMs;
        base.detail = `${midWaitDrift} during join wait; falling back to fresh run`;
        return base;
      }
    }
  }

  const waitedMs = Math.max(0, clock() - waitStart);
  base.join_waited_ms = waitedMs;

  const postWaitDrift = await revalidateLivePr();
  if (postWaitDrift) {
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'moved_head_or_base';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `${postWaitDrift} after join wait; falling back to fresh run`;
    return base;
  }

  if (joinedFinal.status !== 'completed' || joinedFinal.conclusion !== 'success') {
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'joined_run_failed_or_cancelled';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `joined run ${joinedFinal.id} concluded ${String(joinedFinal.conclusion)}; falling back to fresh run (penalty=${Math.round(waitedMs / 1000)}s)`;
    return base;
  }

  // Post-wait veto and PR-health rechecks (parity with decideAndDispatch):
  // refuse reuse if ANY newer same-tree failure/cancellation/active-failing-job or PR failure appeared during wait.
  const [postHeadRunsRaw, postRecentRunsRaw] = await Promise.all([
    deps.runsForHead(profile.file, opts.expectedSha),
    deps.recentRuns(profile.file),
  ]);
  const postHeadRuns = filterAsOf(postHeadRunsRaw, opts.asOfMs);
  const postRecentRuns = filterAsOf(postRecentRunsRaw, opts.asOfMs);

  const postPrFailure = await checkTargetPrHealth(deps, profile, opts.repo, opts.expectedSha, postHeadRuns);
  if (postPrFailure) {
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'target_head_pr_failed';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `${postPrFailure} during join wait; falling back to fresh run`;
    return base;
  }

  const postSameTree = await collectSameTreeRuns(
    deps,
    profile,
    opts.repo,
    opts.checkoutTree,
    postHeadRuns,
    postRecentRuns,
    base.rejected,
  );
  const postExternalVeto = postSameTree.vetoRuns[0] ?? null;
  if (postExternalVeto && isNewerRun(postExternalVeto, joinedFinal)) {
    base.rejected.push({
      run_id: postExternalVeto.id,
      reason: 'newer_veto_run',
      detail: `newer ${postExternalVeto.event} run ${postExternalVeto.id} (${String(postExternalVeto.conclusion)}) appeared during join wait`,
    });
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'newer_veto_run';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `newer ${postExternalVeto.event} run ${postExternalVeto.id} vetoed joined run ${joinedFinal.id}`;
    return base;
  }
  const refreshedJoined = postSameTree.dispatchRuns.find(r => r.id === joinedFinal.id) ?? await deps.runById(joinedFinal.id);
  const refreshedAttempt = refreshedJoined.run_attempt ?? 1;
  if (refreshedAttempt !== 1 || refreshedJoined.status !== 'completed' || refreshedJoined.conclusion !== 'success') {
    base.rejected.push({
      run_id: joinedFinal.id,
      reason: 'newer_veto_run',
      detail: `joined run ${joinedFinal.id} changed attempt/status during post-wait recheck (attempt=${refreshedAttempt}, status=${refreshedJoined.status}, conclusion=${String(refreshedJoined.conclusion)})`,
    });
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'newer_veto_run';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `joined run ${joinedFinal.id} was rerun or not green during post-wait recheck; falling back to fresh run`;
    return base;
  }
  joinedFinal = refreshedJoined;

  for (const newer of postSameTree.dispatchRuns) {
    if (newer.id === joinedFinal.id || !isNewerRun(newer, joinedFinal)) continue;
    if (ACTIVE_STATUSES.has(newer.status)) {
      const actVeto = await isActiveRunEligibleToJoin(deps, profile, newer, opts.ref, opts.expectedSha, base.rejected);
      if (!actVeto.eligible && actVeto.veto) {
        base.coordination_outcome = 'joined_then_rerun';
        base.invalidation_reason = actVeto.reason;
        base.failed_join_latency_penalty_ms = waitedMs;
        base.detail = actVeto.detail;
        return base;
      }
    } else if (newer.status === 'completed' && newer.conclusion !== 'success') {
      base.rejected.push({
        run_id: newer.id,
        reason: 'newer_veto_run',
        detail: `newer dispatch run ${newer.id} concluded ${String(newer.conclusion)} during join wait`,
      });
      base.coordination_outcome = 'joined_then_rerun';
      base.invalidation_reason = 'newer_veto_run';
      base.failed_join_latency_penalty_ms = waitedMs;
      base.detail = `newer dispatch run ${newer.id} (${String(newer.conclusion)}) vetoed joined run ${joinedFinal.id}`;
      return base;
    } else if ((newer.run_attempt ?? 1) > 1) {
      base.rejected.push({
        run_id: newer.id,
        reason: 'newer_veto_run',
        detail: `newer dispatch run ${newer.id} ran on attempt ${newer.run_attempt} during join wait`,
      });
      base.coordination_outcome = 'joined_then_rerun';
      base.invalidation_reason = 'newer_veto_run';
      base.failed_join_latency_penalty_ms = waitedMs;
      base.detail = `newer dispatch run ${newer.id} (attempt ${newer.run_attempt}) vetoed joined run ${joinedFinal.id}`;
      return base;
    } else if (newer.status === 'completed' && newer.conclusion === 'success') {
      const newerJobs = await deps.jobs(newer.id, newer.run_attempt ?? 1);
      const badJob = newerJobs.find(j => (j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) || j.conclusion === 'cancelled');
      if (badJob) {
        base.rejected.push({
          run_id: newer.id,
          reason: 'failed_aggregate',
          detail: `newer dispatch run ${newer.id} had job "${badJob.name}" conclude ${String(badJob.conclusion)} during join wait`,
        });
        base.coordination_outcome = 'joined_then_rerun';
        base.invalidation_reason = 'failed_aggregate';
        base.failed_join_latency_penalty_ms = waitedMs;
        base.detail = `newer dispatch run ${newer.id} job "${badJob.name}" (${String(badJob.conclusion)}) vetoed joined run ${joinedFinal.id}`;
        return base;
      }
    }
  }

  const postVerdict = await verifyCandidate(
    deps,
    profile,
    joinedFinal,
    opts.repo,
    opts.ref,
    opts.expectedSha,
    opts.checkoutTree,
    freshnessMs,
    getNowMs(),
    isAsOfReplay,
  );
  if (!postVerdict.ok) {
    base.rejected.push({ run_id: joinedFinal.id, reason: postVerdict.reason, detail: postVerdict.detail });
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = postVerdict.reason;
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `joined run ${joinedFinal.id} failed post-completion verification: ${postVerdict.detail}`;
    return base;
  }

  const postExtra = await verifyExtraActionKey(joinedFinal, postVerdict.artifactRecord);
  if (!postExtra.ok) {
    base.rejected.push({ run_id: joinedFinal.id, reason: postExtra.reason, detail: postExtra.detail });
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = postExtra.reason;
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `joined run ${joinedFinal.id} failed action-key check: ${postExtra.detail}`;
    return base;
  }

  const finalJoinDrift = await revalidateLivePr();
  if (finalJoinDrift) {
    base.coordination_outcome = 'joined_then_rerun';
    base.invalidation_reason = 'moved_head_or_base';
    base.failed_join_latency_penalty_ms = waitedMs;
    base.detail = `${finalJoinDrift} before accepting joined run; falling back to fresh run`;
    return base;
  }

  return applyVerifiedAcceptance(
    'join',
    'joined_inflight_verified',
    joinedFinal,
    postExtra,
    `joined and verified ${profile.file} run ${joinedFinal.id} after ${Math.round(waitedMs / 1000)}s (linux_img=${postExtra.sourceLinuxImg}, macos_reuse=${postExtra.macosExactMatch})`,
  );
}

export function writePrScopeOutputs(res: PrScopeDedupResult, opts: { githubOutput?: string; summary?: string }): void {
  if (opts.githubOutput) {
    const lines = [
      `reused_linux=${res.reused_linux ? 'true' : 'false'}`,
      `reused_macos=${res.reused_macos ? 'true' : 'false'}`,
      `decision=${res.decision}`,
      `coordination_outcome=${res.coordination_outcome}`,
      `invalidation_reason=${res.invalidation_reason ?? ''}`,
      `source_run_id=${res.source_run_id ?? ''}`,
      `source_run_url=${(res.source_run_url ?? '').replace(/[\r\n]/g, '')}`,
      `source_macos_image_version=${inert(res.source_macos_image_version ?? '', 120)}`,
      `action_key_sha=${inert(res.action_key_sha, 64)}`,
      `effective_targets=${res.effective_targets}`,
      `failed_join_latency_penalty_ms=${res.failed_join_latency_penalty_ms}`,
    ];
    appendFileSync(opts.githubOutput, `${lines.join('\n')}\n`);
  }
  if (opts.summary) {
    const summaryLine = [
      '### PR Rust Engine Deduplication (' + res.pr_dedup_mode + ')',
      '- **Decision:** ' + res.decision + ' (' + res.coordination_outcome + ')',
      '- **Reused Linux / macOS:** ' + res.reused_linux + ' / ' + res.reused_macos + ' (would reuse: ' + res.would_reuse_linux + ' / ' + res.would_reuse_macos + ')',
      '- **Action Key SHA:** ' + res.action_key_sha + ' (tree ' + res.checkout_tree.slice(0, 12) + ', wf ' + res.workflow_blob_sha.slice(0, 12) + ')',
      res.source_run_url ? '- **Source Run:** ' + res.source_run_url : '- **Source Run:** none',
      res.failed_join_latency_penalty_ms > 0 ? '- **Failed-Join Latency Penalty:** ' + Math.round(res.failed_join_latency_penalty_ms / 1000) + 's' : null,
      '- **Detail:** ' + inert(res.detail, 300),
      '',
    ]
      .filter((x): x is string => x !== null)
      .join('\n');
    appendFileSync(opts.summary, `${summaryLine}\n`);
  }
}

export function apiDedupDeps(client: GitHubClient): DedupDeps {
  const commits = new Map<string, Promise<{ tree: string; parents: string[] }>>();
  return {
    async branchHead(ref) {
      validateGitRefName(ref, 'ref');
      const encoded = ref.split('/').map(encodeURIComponent).join('/');
      const r = await client.request<{ sha: string }>('GET', `repos/{repo}/commits/heads/${encoded}`);
      if (!SHA_RE.test(r.sha)) throw new Error(`invalid SHA for ref ${ref}: ${String(r.sha)}`);
      return r.sha;
    },
    commit(sha) {
      const cached = commits.get(sha);
      if (cached) return cached;
      const pending = client
        .request<{ tree: { sha: string }; parents: Array<{ sha: string }> }>('GET', `repos/{repo}/git/commits/${sha}`)
        .then(c => ({ tree: c.tree.sha, parents: c.parents.map(p => p.sha) }))
        .catch(err => {
          commits.delete(sha);
          throw err;
        });
      commits.set(sha, pending);
      return pending;
    },
    async runsForHead(workflowFile, sha) {
      return (
        await client.request<{ workflow_runs: DedupRun[] }>(
          'GET',
          `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${sha}&per_page=100`,
        )
      ).workflow_runs;
    },
    async recentRuns(workflowFile) {
      const [dispatches, pushes, prs] = await Promise.all([
        client.request<{ workflow_runs: DedupRun[] }>(
          'GET',
          `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=100`,
        ),
        client.request<{ workflow_runs: DedupRun[] }>(
          'GET',
          `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=push&per_page=100`,
        ),
        client.request<{ workflow_runs: DedupRun[] }>(
          'GET',
          `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=pull_request&per_page=50`,
        ),
      ]);
      return [...dispatches.workflow_runs, ...pushes.workflow_runs, ...prs.workflow_runs];
    },
    async runById(runId) {
      return await client.request<DedupRun>('GET', `repos/{repo}/actions/runs/${runId}`);
    },
    async jobs(runId, attempt) {
      return (await attemptJobs(client, runId, attempt)) as DedupJob[];
    },
    artifact: (runId, name, file) => fetchArtifactJson(client, runId, name, file),
    async dispatch(workflowFile, ref, inputs) {
      const body = Object.keys(inputs).length > 0 ? { ref, inputs } : { ref };
      await client.request('POST', `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`, body);
    },
    async fileBlobSha(path, refSha) {
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const r = await client.request<{ sha?: string }>('GET', `repos/{repo}/contents/${encoded}?ref=${encodeURIComponent(refSha)}`);
      return typeof r.sha === 'string' && SHA_RE.test(r.sha) ? r.sha : null;
    },
    async prFiles(prNumber) {
      const pr = await client.request<{ changed_files?: number }>('GET', `repos/{repo}/pulls/${prNumber}`);
      const expected = pr.changed_files ?? 0;
      if (!(expected > 0 && expected < 3000)) return { files: [], complete: false };
      const files: string[] = [];
      let seenItems = 0;
      for (let page = 1; page <= 30; page += 1) {
        const batch = await client.request<Array<{ filename: string; previous_filename?: string }>>(
          'GET',
          `repos/{repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        );
        seenItems += batch.length;
        for (const item of batch) {
          files.push(item.filename);
          if (item.previous_filename) files.push(item.previous_filename);
        }
        if (batch.length < 100) break;
      }
      return { files, complete: seenItems === expected };
    },
    async prState(prNumber) {
      const pr = await client.request<{
        head: { sha: string; repo?: { full_name?: string } | null };
        base: { sha: string; ref: string };
      }>('GET', `repos/{repo}/pulls/${prNumber}`);
      return {
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        baseRef: pr.base.ref,
        headRepo: pr.head.repo?.full_name ?? null,
      };
    },
  };
}

export function parseCliArgs(argv: string[]) {
  const inputs: Record<string, string> = {};
  let repo = 'garrytan/gbrain';
  let workflow = '';
  let ref = '';
  let expectedSha: string | undefined;
  let expectedTree: string | undefined;
  let expectedBase: string | undefined;
  let baseBranch = 'master';
  let freshnessHours: number | undefined;
  let mode: 'shadow' | 'execute' = 'shadow';
  let forceFresh = false;
  let asOfIso: string | undefined;
  let shadowHeadSha: string | undefined;
  let lockBackend: 'git-ref-cas' | 'fs' | undefined;
  let lockRepoDir: string | undefined;
  let lockRemote: string | undefined;
  let lockRefPrefix: string | undefined;
  let lockDir: string | undefined;
  let lockTtlSeconds: number | undefined;
  let joinTimeoutSeconds: number | undefined;
  let joinPollSeconds: number | undefined;
  let threadId: string | undefined;
  let prScopeCheck = false;
  let prNumber: number | undefined;
  let headRepo: string | undefined;
  let checkoutTree: string | undefined;
  let workflowBlobSha: string | undefined;
  let sccache: string | undefined;
  let linuxImageVersion: string | undefined;
  let macosImageVersion: string | undefined;
  let scopeMacos: boolean | undefined;
  let prDedupMode: PrScopeDedupMode = 'shadow';
  let githubOutput: string | undefined;
  let summaryPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--repo') repo = next();
    else if (a === '--workflow') workflow = next();
    else if (a === '--ref') ref = next();
    else if (a === '--expected-sha') expectedSha = next();
    else if (a === '--expected-tree') expectedTree = next();
    else if (a === '--expected-base') expectedBase = next();
    else if (a === '--base-branch') baseBranch = next();
    else if (a === '--freshness-hours') freshnessHours = Number(next());
    else if (a === '--shadow' || a === '--dry-run') mode = 'shadow';
    else if (a === '--execute') mode = 'execute';
    else if (a === '--force-fresh') forceFresh = true;
    else if (a === '--as-of') asOfIso = next();
    else if (a === '--shadow-head-sha') shadowHeadSha = next();
    else if (a === '--lock-backend') {
      const v = next();
      if (v !== 'git-ref-cas' && v !== 'fs') throw new Error(`invalid --lock-backend: ${v} (expected git-ref-cas or fs)`);
      lockBackend = v;
    } else if (a === '--lock-repo-dir') lockRepoDir = next();
    else if (a === '--lock-remote') lockRemote = next();
    else if (a === '--lock-ref-prefix') lockRefPrefix = next();
    else if (a === '--lock-dir') lockDir = next();
    else if (a === '--lock-ttl-seconds') lockTtlSeconds = Number(next());
    else if (a === '--join-timeout-seconds') joinTimeoutSeconds = Number(next());
    else if (a === '--join-poll-seconds') joinPollSeconds = Number(next());
    else if (a === '--thread-id') threadId = next();
    else if (a === '--pr-scope-check') prScopeCheck = true;
    else if (a === '--pr') prNumber = Number(next());
    else if (a === '--head-repo') headRepo = next();
    else if (a === '--checkout-tree') checkoutTree = next();
    else if (a === '--workflow-blob-sha') workflowBlobSha = next();
    else if (a === '--sccache') sccache = next();
    else if (a === '--linux-image-version') linuxImageVersion = next();
    else if (a === '--macos-image-version') macosImageVersion = next();
    else if (a === '--scope-macos') scopeMacos = next() !== 'false';
    else if (a === '--pr-dedup-mode') {
      const v = next();
      if (v !== 'off' && v !== 'shadow' && v !== 'skip-only' && v !== 'join') {
        throw new Error(`invalid --pr-dedup-mode: ${v} (expected off|shadow|skip-only|join)`);
      }
      prDedupMode = v;
    } else if (a === '--github-output') githubOutput = next();
    else if (a === '--summary') summaryPath = next();
    else if (a === '--json') continue;
    else if (a === '--input' || a === '-f') {
      const kv = next();
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --input ${kv} (expected key=value)`);
      inputs[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: bun scripts/ci-dispatch-dedup.ts --workflow <file> --ref <branch> [--expected-sha <40-hex>] [--expected-base <40-hex>] [--repo owner/name] [--input k=v] [--freshness-hours 24] [--lock-backend git-ref-cas|fs] [--lock-remote origin] [--lock-ttl-seconds 120] [--join-timeout-seconds 2700] [--join-poll-seconds 15] [--shadow|--execute] [--force-fresh] [--as-of ISO]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }

  if (!workflow || !ref) throw new Error('both --workflow and --ref are required');
  validateGitRefName(ref, '--ref');
  validateGitRefName(baseBranch, '--base-branch');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(seg => seg === '.' || seg === '..')) throw new Error(`invalid --repo: ${repo}`);
  if (expectedSha !== undefined && !SHA_RE.test(expectedSha)) throw new Error(`invalid --expected-sha: ${JSON.stringify(expectedSha)}`);
  if (expectedTree !== undefined && !SHA_RE.test(expectedTree)) throw new Error(`invalid --expected-tree: ${JSON.stringify(expectedTree)}`);
  if (expectedBase !== undefined && !SHA_RE.test(expectedBase)) throw new Error(`invalid --expected-base: ${JSON.stringify(expectedBase)}`);
  if (shadowHeadSha !== undefined && !SHA_RE.test(shadowHeadSha)) throw new Error(`invalid --shadow-head-sha: ${JSON.stringify(shadowHeadSha)}`);
  if (lockRemote !== undefined) validateLockRemote(lockRemote);
  if (lockRefPrefix !== undefined) validateLockRefPrefix(lockRefPrefix);
  if (freshnessHours !== undefined && !(Number.isFinite(freshnessHours) && freshnessHours > 0 && freshnessHours <= MAX_FRESHNESS_HOURS)) {
    throw new Error(`--freshness-hours must be in (0, ${MAX_FRESHNESS_HOURS}]`);
  }
  if (lockTtlSeconds !== undefined && !(Number.isFinite(lockTtlSeconds) && lockTtlSeconds > 0)) throw new Error('--lock-ttl-seconds must be positive');
  if (joinTimeoutSeconds !== undefined && !(Number.isFinite(joinTimeoutSeconds) && joinTimeoutSeconds >= 0)) throw new Error('--join-timeout-seconds must be >= 0');
  if (joinPollSeconds !== undefined && !(Number.isFinite(joinPollSeconds) && joinPollSeconds > 0)) throw new Error('--join-poll-seconds must be positive');
  const asOfMs = asOfIso !== undefined ? Date.parse(asOfIso) : undefined;
  if (asOfIso !== undefined && !Number.isFinite(asOfMs)) throw new Error(`invalid --as-of timestamp: ${JSON.stringify(asOfIso)}`);
  if (mode === 'execute' && (asOfMs !== undefined || shadowHeadSha !== undefined)) {
    throw new Error('--as-of and --shadow-head-sha are only permitted in --shadow mode');
  }

  if (prScopeCheck) {
    if (!(typeof prNumber === 'number' && Number.isSafeInteger(prNumber) && prNumber > 0)) {
      throw new Error('--pr <positive integer> is required with --pr-scope-check');
    }
    if (!headRepo) {
      throw new Error('--head-repo <owner/repo> is required with --pr-scope-check');
    }
    if (!expectedSha || !expectedBase || !checkoutTree || !workflowBlobSha) {
      throw new Error('--expected-sha, --expected-base, --checkout-tree, and --workflow-blob-sha are required with --pr-scope-check');
    }
    if (!SHA_RE.test(checkoutTree)) throw new Error(`invalid --checkout-tree: ${JSON.stringify(checkoutTree)}`);
    if (!SHA_RE.test(workflowBlobSha)) throw new Error(`invalid --workflow-blob-sha: ${JSON.stringify(workflowBlobSha)}`);
    if ((prDedupMode === 'skip-only' || prDedupMode === 'join') && (asOfMs !== undefined || shadowHeadSha !== undefined)) {
      throw new Error('--as-of and --shadow-head-sha are forbidden in active --pr-dedup-mode (skip-only|join)');
    }
  }

  return {
    prScopeCheck,
    prNumber,
    headRepo: headRepo ?? repo,
    checkoutTree,
    workflowBlobSha,
    sccache,
    linuxImageVersion,
    macosImageVersion,
    scopeMacos,
    prDedupMode,
    githubOutput,
    summaryPath,
    repo,
    workflow,
    ref,
    expectedSha,
    expectedTree,
    expectedBase,
    baseBranch,
    inputs,
    freshnessHours,
    mode,
    dedupDisabled: forceFresh || process.env.GBRAIN_DISPATCH_DEDUP === '0',
    asOfMs,
    shadowHeadSha,
    nowMs: asOfMs,
    lockBackend,
    lockRepoDir,
    lockRemote,
    lockRefPrefix,
    lockDir,
    lockTtlMs: lockTtlSeconds ? lockTtlSeconds * 1000 : undefined,
    joinTimeoutMs: joinTimeoutSeconds !== undefined ? joinTimeoutSeconds * 1000 : undefined,
    joinPollMs: joinPollSeconds ? joinPollSeconds * 1000 : undefined,
    threadId,
  };
}

if (import.meta.main) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const deps = apiDedupDeps(restClient(cli.repo));
    if (cli.prScopeCheck) {
      const res = await evaluatePrScopeDedup(deps, {
        repo: cli.repo,
        workflow: cli.workflow,
        prNumber: cli.prNumber!,
        ref: cli.ref,
        headRepo: cli.headRepo,
        expectedSha: cli.expectedSha!,
        expectedBase: cli.expectedBase!,
        baseBranch: cli.baseBranch,
        checkoutTree: cli.checkoutTree!,
        workflowBlobSha: cli.workflowBlobSha!,
        sccache: cli.sccache,
        linuxImageVersion: cli.linuxImageVersion,
        macosImageVersion: cli.macosImageVersion,
        scopeMacos: cli.scopeMacos,
        prDedupMode: cli.prDedupMode,
        dedupDisabled: cli.dedupDisabled,
        freshnessHours: cli.freshnessHours,
        joinTimeoutMs: cli.joinTimeoutMs,
        joinPollMs: cli.joinPollMs,
        asOfMs: cli.asOfMs,
        nowMs: cli.nowMs,
      });
      writePrScopeOutputs(res, { githubOutput: cli.githubOutput, summary: cli.summaryPath });
      console.log(JSON.stringify(res));
      process.exit(0);
    }
    const res = await decideAndDispatch(deps, cli);
    console.log(JSON.stringify(res));
    if (res.refused) {
      process.exit(res.invalidation_reason === 'protected_workflow' ? 2 : 3);
    }
    process.exit(0);
  } catch (err) {
    console.error(`[ci-dispatch-dedup] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err instanceof DispatchLockTimeoutError ? 4 : 2);
  }
}
