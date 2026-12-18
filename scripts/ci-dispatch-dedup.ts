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
 * newer failed/cancelled vetoes, and revalidated live head/base.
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
 *
 * NEVER substitutes for mandatory exact-head GitHub ruleset checks
 * (rust-addon-required, Rust master preserved (base), pull_request cheap-tier
 * or stress-changed-tests) or PR exact-head full-suite/e2e-full-suite runs.
 * Fresh rerun on ANY doubt. Instant kill switch: GBRAIN_DISPATCH_DEDUP=0.
 *
 * Usage:
 *   bun scripts/ci-dispatch-dedup.ts --workflow rust-engine.yml --ref <branch> \
 *     --expected-sha <40-hex> [--expected-base <40-hex>] [--repo garrytan/gbrain] \
 *     [--input k=v ...] [--freshness-hours 24] [--lock-backend git-ref-cas|fs] \
 *     [--lock-remote origin] [--join-timeout-seconds 1800] [--shadow | --execute]
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 150;
const DEFAULT_LOCK_TTL_MS = 120_000;
const DEFAULT_JOIN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_JOIN_POLL_MS = 15_000;
const DEFAULT_DISPATCH_VISIBILITY_WAIT_MS = 5_000;
const DEFAULT_DISPATCH_VISIBILITY_POLL_MS = 500;
const MAX_CANDIDATES_TO_INSPECT = 60;
const SHA_RE = /^[0-9a-f]{40}$/;

/** Workflows governed by mandatory exact-head GitHub rulesets or pull_request gates: NEVER deduped or suppressed. */
export const EXACT_HEAD_PROTECTED_WORKFLOWS = [
  'rust-addon-required.yml',
  'rust-master-preserved-base.yml',
  'full-ci.yml',
  'semgrep.yml',
  'doc-deletion-guard.yml',
  'fix-wave-gate.yml',
  'harness-check.yml',
  'readme-quickstart.yml',
  'scale-tier.yml',
] as const;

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
  readonly diagnosticJobs: readonly string[];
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
    requiredOs: ['Linux', 'macOS'],
    requiredJobs: [
      'scope',
      'Format, clippy, unit tests, cargo-deny',
      'Build the Linux addon once',
      'Addon and Bun smoke / linux-x64-glibc',
      'Addon and Bun smoke / darwin-arm64',
      'Shadow seed and follow with the Rust addon and PGLite',
      'Shadow seed and follow with the Rust addon and PostgreSQL',
      'Keyword search goldens match PostgreSQL 18.6',
      'Builds and runs with no Rust installed',
      'rust-engine-tree',
    ],
    diagnosticJobs: [],
    aggregateJob: 'rust-engine-tree',
    pregateProfileName: 'rust-engine.yml/addon',
    defaultInputs: {},
    requiresExactHeadOnPr: false,
    maxFreshnessHours: 24,
  },
  'test.yml': {
    file: 'test.yml',
    workflowName: 'Test',
    workflowPath: '.github/workflows/test.yml',
    artifact: 'full-suite-tree',
    artifactFile: 'tree.json',
    treeProfile: 'full',
    allowedEvents: ['workflow_dispatch'],
    requiredOs: ['Linux'],
    requiredJobs: [
      'changes',
      'typecheck',
      'verify',
      'gitleaks',
      'dependency-audit',
      'executed-receipts',
      'full-suite',
    ],
    diagnosticJobs: [
      'full-suite-not-run',
      'Native-only result (full CI not run)',
      'unit-suite-not-run',
      'race-hunt',
    ],
    aggregateJob: 'full-suite',
    prStressJob: 'stress-changed-tests / stress-changed-tests result',
    defaultInputs: {},
    requiresExactHeadOnPr: true,
    maxFreshnessHours: 24,
  },
  'e2e.yml': {
    file: 'e2e.yml',
    workflowName: 'E2E Tests',
    workflowPath: '.github/workflows/e2e.yml',
    artifact: 'e2e-full-suite-tree',
    artifactFile: 'tree.json',
    treeProfile: 'full',
    allowedEvents: ['workflow_dispatch'],
    requiredOs: ['Linux'],
    requiredJobs: [
      'prepare-e2e',
      'JSONB parity (#2339 regression guard)',
      'Tier 1 (Mechanical)',
      'e2e-full-suite',
    ],
    diagnosticJobs: [
      'full-suite-not-run',
      'e2e-full-suite-not-run',
    ],
    aggregateJob: 'e2e-full-suite',
    defaultInputs: {},
    requiresExactHeadOnPr: true,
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
  hostname: string;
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
  update(patch: Partial<Pick<LeasePayload, 'state' | 'run_id'>>): Promise<void>;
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

export function leaseRefFor(workflow: string, tree: string, refPrefix = DEFAULT_LEASE_REF_PREFIX): string {
  const slug = workflow.replace(/.ya?ml$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-');
  return `${refPrefix.replace(/\/+$/, '')}/${slug}/${tree}`;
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

async function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['git', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function createLeaseCommit(cwd: string, payload: LeasePayload): Promise<string> {
  const r = await runGit(cwd, ['commit-tree', EMPTY_TREE_OID, '-m', JSON.stringify(payload)]);
  if (r.code !== 0 || !SHA_RE.test(r.stdout.trim())) {
    throw new Error(`failed to build Git lease commit in ${cwd}: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout.trim();
}

async function readRemoteLease(cwd: string, remote: string, ref: string): Promise<{ oid: string; payload: Partial<LeasePayload> | null } | null> {
  const ls = await runGit(cwd, ['ls-remote', remote, ref]);
  if (ls.code !== 0) {
    throw new Error(`git ls-remote ${remote} ${ref} failed: ${ls.stderr.trim()}`);
  }
  const firstLine = ls.stdout.trim().split('\n').find(Boolean);
  if (!firstLine) return null;
  const oid = firstLine.split(/\s+/)[0] ?? '';
  if (!SHA_RE.test(oid)) return null;

  const fetched = await runGit(cwd, ['fetch', '--no-tags', '--quiet', remote, ref]);
  if (fetched.code !== 0) {
    // Ref may have just been deleted or raced; let caller retry.
    return { oid, payload: null };
  }
  const shown = await runGit(cwd, ['show', '-s', '--format=%B', oid]);
  if (shown.code !== 0) return { oid, payload: null };
  try {
    return { oid, payload: JSON.parse(shown.stdout.trim()) as Partial<LeasePayload> };
  } catch {
    return { oid, payload: null };
  }
}

/**
 * Authoritative cross-machine coordination via Git remote atomic ref CAS.
 *
 * Protocol on refs/gbrain-dedup-leases/<workflow>/<tree>:
 *   - Create-only acquire:   git push <remote> <oid>:<ref> --force-with-lease=<ref>:
 *   - Stale-owner takeover:  git push <remote> <oid>:<ref> --force-with-lease=<ref>:<staleOid>
 *   - Conditional update:    git push <remote> <nextOid>:<ref> --force-with-lease=<ref>:<currentOid>
 *   - Conditional release:   git push <remote> :<ref> --force-with-lease=<ref>:<currentOid>
 *
 * Works identically across completely separate machines pointing at the same Git
 * remote, without touching the working tree, index, or any branch ref.
 */
export function gitRefCasLeaseStore(opts: {
  cwd?: string;
  remote?: string;
  refPrefix?: string;
} = {}): LeaseStore {
  const cwd = opts.cwd ?? process.cwd();
  const remote = opts.remote ?? 'origin';
  const refPrefix = opts.refPrefix ?? DEFAULT_LEASE_REF_PREFIX;

  return {
    backend: 'git-ref-cas',
    async acquire(args) {
      const ref = leaseRefFor(args.workflow, args.tree, refPrefix);
      const owner = randomUUID();
      const deadline = args.nowFn() + args.timeoutMs;

      for (;;) {
        // diff-guard-ok: bounded CAS retry loop polls single lease ref until acquired or timeoutMs deadline
        const current = await readRemoteLease(cwd, remote, ref);
        const now = args.nowFn();

        if (!current) {
          const payload: LeasePayload = {
            schema: LEASE_SCHEMA_VERSION,
            owner,
            hostname: args.workerHost,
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
          let currentOid = await createLeaseCommit(cwd, payload);
          const pushed = await runGit(cwd, [
            'push',
            remote,
            `${currentOid}:${ref}`,
            `--force-with-lease=${ref}:`,
          ]);
          if (pushed.code === 0) {
            let currentPayload = payload;
            return {
              backend: 'git-ref-cas',
              refOrPath: ref,
              owner,
              tookOverStaleOwner: false,
              async update(patch) {
                const nextPayload: LeasePayload = { ...currentPayload, ...patch };
                const nextOid = await createLeaseCommit(cwd, nextPayload);
                const upd = await runGit(cwd, [
                  'push',
                        remote,
                  `${nextOid}:${ref}`,
                  `--force-with-lease=${ref}:${currentOid}`,
                ]);
                if (upd.code === 0) {
                  currentOid = nextOid;
                  currentPayload = nextPayload;
                }
              },
              async release() {
                // Conditional delete: only removes ref if our exact OID still owns it.
                await runGit(cwd, [
                  'push',
                        remote,
                  `:${ref}`,
                  `--force-with-lease=${ref}:${currentOid}`,
                ]);
              },
            };
          }
          // Atomic create lost to another machine; loop to inspect holder or wait.
        } else {
          const holder = current.payload;
          const expiresAt = typeof holder?.expires_at === 'number'
            ? holder.expires_at
            : typeof holder?.acquired_at === 'number'
              ? holder.acquired_at + args.ttlMs
              : Number.NEGATIVE_INFINITY;
          const expired = holder !== null && now > expiresAt;
          if (expired) {
            const payload: LeasePayload = {
              schema: LEASE_SCHEMA_VERSION,
              owner,
              hostname: args.workerHost,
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
            let currentOid = await createLeaseCommit(cwd, payload);
            const takeover = await runGit(cwd, [
              'push',
                remote,
              `${currentOid}:${ref}`,
              `--force-with-lease=${ref}:${current.oid}`,
            ]);
            if (takeover.code === 0) {
              let currentPayload = payload;
              return {
                backend: 'git-ref-cas',
                refOrPath: ref,
                owner,
                tookOverStaleOwner: true,
                async update(patch) {
                  const nextPayload: LeasePayload = { ...currentPayload, ...patch };
                  const nextOid = await createLeaseCommit(cwd, nextPayload);
                  const upd = await runGit(cwd, [
                    'push',
                            remote,
                    `${nextOid}:${ref}`,
                    `--force-with-lease=${ref}:${currentOid}`,
                  ]);
                  if (upd.code === 0) {
                    currentOid = nextOid;
                    currentPayload = nextPayload;
                  }
                },
                async release() {
                  await runGit(cwd, [
                    'push',
                            remote,
                    `:${ref}`,
                    `--force-with-lease=${ref}:${currentOid}`,
                  ]);
                },
              };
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
 * PID liveness is only checked when holder.hostname === local hostname; remote
 * host locks are reclaimed strictly on TTL expiry.
 */
export function fsLockLeaseStore(opts: { lockDir: string }): LeaseStore {
  return {
    backend: 'fs',
    async acquire(args) {
      mkdirSync(opts.lockDir, { recursive: true });
      const digest = createHash('sha256').update([args.repo, args.workflow, args.tree].join('\0')).digest('hex').slice(0, 32);
      const lockPath = join(opts.lockDir, `dispatch-${digest}.lock`);
      const owner = randomUUID();
      const deadline = args.nowFn() + args.timeoutMs;
      let tookOverStaleOwner = false;

      for (;;) {
        const now = args.nowFn();
        const payload: LeasePayload = {
          schema: LEASE_SCHEMA_VERSION,
          owner,
          hostname: args.workerHost,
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
          } finally {
            closeSync(fd);
          }
          let currentPayload = payload;
          return {
            backend: 'fs',
            refOrPath: lockPath,
            owner,
            tookOverStaleOwner,
            async update(patch) {
              try {
                const cur = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LeasePayload>;
                if (cur.owner === owner) {
                  currentPayload = { ...currentPayload, ...patch };
                  writeFileSync(lockPath, JSON.stringify(currentPayload), 'utf8');
                }
              } catch {
                // Ignore if already removed
              }
            },
            async release() {
              try {
                const cur = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LeasePayload>;
                if (cur.owner === owner) unlinkSync(lockPath);
              } catch {
                // Already removed
              }
            },
          };
        } catch (err) {
          if ((err as { code?: string }).code !== 'EEXIST') throw err;
          let reclaimed = false;
          try {
            const holder = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LeasePayload>;
            const checkNow = args.nowFn();
            const expiresAt = typeof holder.expires_at === 'number'
              ? holder.expires_at
              : typeof holder.acquired_at === 'number'
                ? holder.acquired_at + args.ttlMs
                : Number.NEGATIVE_INFINITY;
            const expired = checkNow > expiresAt;
            const sameHostDead = holder.hostname === args.workerHost && typeof holder.pid === 'number' && !isProcessAlive(holder.pid);
            if (expired || sameHostDead) {
              unlinkSync(lockPath);
              tookOverStaleOwner = true;
              reclaimed = true;
            }
          } catch {
            // Lock vanished or mid-write
          }
          if (reclaimed) continue;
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
        async update() {},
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
  if (profile.diagnosticJobs.length === 0) return false;
  const diagSet = new Set(profile.diagnosticJobs);
  return jobs.some(j => diagSet.has(j.name) && j.conclusion !== 'skipped');
}

function computeAvoidedMetrics(
  category: 'reuse' | 'join',
  repo: string,
  run: DedupRun,
  jobs: DedupJob[],
): { actual: ActualComputeAvoided; estimatedWallSeconds: number } {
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
    estimatedWallSeconds: wallSeconds,
  };
}

function candidateCompletionMs(profile: DedupProfile, run: DedupRun, jobs: DedupJob[]): number {
  const req = new Set(profile.requiredJobs);
  let latest = Number.NEGATIVE_INFINITY;
  for (const j of jobs) {
    if (!req.has(j.name) || !j.completed_at) continue;
    const ts = Date.parse(j.completed_at);
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  if (Number.isFinite(latest)) return latest;
  const updated = run.updated_at ? Date.parse(run.updated_at) : Number.NaN;
  return Number.isFinite(updated) ? updated : Number.NaN;
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

function filterAsOf(runs: DedupRun[], asOfMs?: number): DedupRun[] {
  if (asOfMs === undefined) return runs;
  return runs.filter(r => {
    if (!r.created_at) return false;
    const ts = Date.parse(r.created_at);
    return Number.isFinite(ts) && ts <= asOfMs;
  });
}

function runOrderMs(r: DedupRun): number {
  const ts = r.created_at ? Date.parse(r.created_at) : Number.NaN;
  return Number.isFinite(ts) ? ts : 0;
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
): Promise<{ ok: true; jobs: DedupJob[] } | { ok: false; reason: InvalidationReason; detail: string }> {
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
  if (profile.requiresExactHeadOnPr && !isShadowRef(ref) && run.head_sha !== liveHeadSha) {
    return {
      ok: false,
      reason: 'exact_head_obligation_required',
      detail: `${profile.file} on PR ref ${ref} requires exact head ${liveHeadSha.slice(0, 12)}, never shadow ${run.head_sha.slice(0, 12)}`,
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
  const headCommit = await deps.commit(run.head_sha);
  if (headCommit.tree !== liveTreeSha) {
    return { ok: false, reason: 'no_matching_run', detail: `${at} commit tree ${headCommit.tree} != ${liveTreeSha}` };
  }

  const jobs = await deps.jobs(run.id, run.run_attempt);
  if (jobs.length === 0) {
    return { ok: false, reason: 'skipped_required_job', detail: `${at} reported zero jobs` };
  }
  if (hasDiagnosticJob(profile, jobs)) {
    return { ok: false, reason: 'changed_inputs', detail: `${at} executed a diagnostic/non-default job` };
  }
  const badJob = jobs.find(j => j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion)) ?? jobs.find(j => j.conclusion === 'cancelled');
  if (badJob) {
    return { ok: false, reason: 'failed_aggregate', detail: `${at} job ${inert(badJob.name, 120)} concluded ${String(badJob.conclusion)}` };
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

  const completedMs = candidateCompletionMs(profile, run, jobs);
  if (!Number.isFinite(completedMs)) {
    return { ok: false, reason: 'stale_over_24h', detail: `${at} has no valid completion timestamp` };
  }
  if (nowMs - completedMs > freshnessMs) {
    return {
      ok: false,
      reason: 'stale_over_24h',
      detail: `${at} completed ${Math.round((nowMs - completedMs) / 60_000)}m ago, exceeding ${Math.round(freshnessMs / 3600_000)}h freshness window`,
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

  return { ok: true, jobs };
}

async function checkTargetPrHealth(
  deps: DedupDeps,
  profile: DedupProfile,
  repo: string,
  liveHeadSha: string,
  headRuns: DedupRun[],
): Promise<string | null> {
  const completedPrRuns = headRuns
    .filter(r => r.event === 'pull_request' && r.status === 'completed' && r.head_repository?.full_name === repo)
    .sort((a, b) => runOrderMs(b) - runOrderMs(a) || b.id - a.id);
  if (completedPrRuns.length === 0) return null;
  const latestPr = completedPrRuns[0]!;
  if (latestPr.conclusion !== null && FAILING_CONCLUSIONS.has(latestPr.conclusion)) {
    return `newest pull_request ${profile.file} run ${latestPr.id} on ${liveHeadSha.slice(0, 12)} concluded ${latestPr.conclusion}`;
  }
  if (profile.prStressJob && latestPr.conclusion === 'success') {
    const prJobs = await deps.jobs(latestPr.id, latestPr.run_attempt);
    const stressHits = prJobs.filter(j => j.name === profile.prStressJob);
    if (stressHits.length > 0 && stressHits.some(j => j.conclusion !== 'success')) {
      return `pull_request run ${latestPr.id} stress job ${profile.prStressJob} did not succeed`;
    }
  }
  return null;
}

async function collectSameTreeRuns(
  deps: DedupDeps,
  profile: DedupProfile,
  repo: string,
  liveTreeSha: string,
  headRuns: DedupRun[],
  recentRuns: DedupRun[],
  rejected: RejectedCandidate[],
): Promise<DedupRun[]> {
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
    if (!profile.allowedEvents.includes(r.event)) {
      if (r.event === 'push' && r.head_repository?.full_name === repo) {
        if (!r.head_commit?.tree_id || r.head_commit.tree_id === liveTreeSha) {
          try {
            const c = SHA_RE.test(r.head_sha) ? await deps.commit(r.head_sha) : null;
            if (c?.tree === liveTreeSha) {
              pushRej(r.id, 'push_origin_not_eligible', `run ${r.id} event push is not eligible in v1 (workflow_dispatch only)`);
            }
          } catch {
            // Ignore unreachable commit
          }
        }
      }
      continue;
    }
    if (r.head_repository?.full_name !== repo) {
      pushRej(r.id, 'artifact_invalid_or_reused', `run ${r.id} is from ${r.head_repository?.full_name ?? 'unknown'}`);
      continue;
    }
    if (!byId.has(r.id)) byId.set(r.id, r);
  }

  const sorted = [...byId.values()]
    .sort((a, b) => runOrderMs(b) - runOrderMs(a) || b.id - a.id)
    .slice(0, MAX_CANDIDATES_TO_INSPECT);

  const sameTree: DedupRun[] = [];
  for (const r of sorted) {
    if (!SHA_RE.test(r.head_sha)) continue;
    if (r.head_commit?.tree_id && r.head_commit.tree_id !== liveTreeSha) continue;
    try {
      const c = await deps.commit(r.head_sha);
      if (c.tree === liveTreeSha) sameTree.push(r);
    } catch {
      // Ignore unreachable commits on unrelated runs
    }
  }
  return sameTree;
}

function resolveLeaseStore(opts: DedupOptions): LeaseStore {
  if (opts.mode === 'shadow') return noopShadowLeaseStore();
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

/**
 * Evaluate dispatch deduplication (reuse / join / rerun) and execute dispatch when required.
 * Fail-closed on every doubt: unknown/protected workflow refuses; moved head/base refuses;
 * any equivalence doubt, negative control, or failed/cancelled joined run triggers fresh rerun
 * with actual_compute_avoided.jobs = 0 and sum_job_runner_seconds = 0.
 */
export async function decideAndDispatch(deps: DedupDeps, opts: DedupOptions): Promise<DedupResult> {
  const inputs: Record<string, string> = { ...(opts.inputs ?? {}) };
  const leaseStore = resolveLeaseStore(opts);
  const result = baseResult(opts, inputs, leaseStore.backend);
  const clock = opts.nowFn ?? Date.now;
  const sleep = opts.sleepFn ?? Bun.sleep;

  if (opts.mode === 'execute' && (opts.asOfMs !== undefined || opts.shadowHeadSha !== undefined)) {
    throw new Error('--as-of and --shadow-head-sha are strictly forbidden in --execute mode');
  }

  const profile = DEDUP_PROFILES[opts.workflow];
  if (!profile || (EXACT_HEAD_PROTECTED_WORKFLOWS as readonly string[]).includes(opts.workflow)) {
    result.decision = 'rerun';
    result.coordination_outcome = 'refused';
    result.invalidation_reason = 'protected_workflow';
    result.refused = true;
    result.detail = `workflow ${opts.workflow} is protected or unsupported for dispatch dedup; never suppress mandatory exact-head checks`;
    return result;
  }

  const baseBranch = opts.baseBranch ?? 'master';
  const freshnessHours = Math.min(opts.freshnessHours ?? profile.maxFreshnessHours, MAX_FRESHNESS_HOURS);
  const freshnessMs = freshnessHours * 3600_000;
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const lockPollMs = opts.lockPollMs ?? DEFAULT_LOCK_POLL_MS;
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

  const revalidateLive = async (): Promise<{ ok: true; liveHeadSha: string; liveMasterSha: string; liveTreeSha: string } | { ok: false; result: DedupResult }> => {
    const liveHeadSha = await resolveTargetHead();
    const liveMasterSha = await deps.branchHead(baseBranch);
    const liveTreeSha = (await deps.commit(liveHeadSha)).tree;
    result.revalidated_head_sha = liveHeadSha;
    result.revalidated_master_sha = liveMasterSha;
    result.tree = liveTreeSha;

    if (liveTreeSha !== preTreeSha) {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${opts.ref} tree changed from ${preTreeSha} to ${liveTreeSha} while acquiring lease`;
      return { ok: false, result };
    }
    if (opts.expectedSha && liveHeadSha !== opts.expectedSha) {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${opts.ref} head moved to ${liveHeadSha}, expected ${opts.expectedSha}`;
      return { ok: false, result };
    }
    if (opts.expectedTree && liveTreeSha !== opts.expectedTree) {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${opts.ref} tree is ${liveTreeSha}, expected ${opts.expectedTree}`;
      return { ok: false, result };
    }
    if (opts.expectedBase && liveMasterSha !== opts.expectedBase) {
      result.decision = 'rerun';
      result.coordination_outcome = 'refused';
      result.invalidation_reason = 'moved_head_or_base';
      result.refused = true;
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${baseBranch} moved to ${liveMasterSha}, expected ${opts.expectedBase}`;
      return { ok: false, result };
    }
    return { ok: true, liveHeadSha, liveMasterSha, liveTreeSha };
  };

  const executeFreshRerun = async (
    lease: LeaseHandle,
    outcome: 'fresh_rerun' | 'joined_then_rerun',
    reason: InvalidationReason,
    detail: string,
    expectedHead: string,
    knownRunIdsBeforeDispatch?: Set<number>,
  ): Promise<DedupResult> => {
    result.decision = 'rerun';
    result.coordination_outcome = outcome;
    result.invalidation_reason = reason;
    result.refused = false;
    result.detail = detail;
    // Honest metric guarantee: ANY rerun (including unsuccessful join -> rerun) records ZERO avoided compute.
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
      if (opts.expectedBase && finalMaster !== opts.expectedBase) {
        result.coordination_outcome = 'refused';
        result.invalidation_reason = 'moved_head_or_base';
        result.refused = true;
        result.detail = `${baseBranch} moved to ${finalMaster} right before dispatch`;
        return result;
      }
      await deps.dispatch(profile.file, opts.ref, inputs);
      result.dispatched = true;

      // Hold the authoritative remote CAS lease briefly until the newly dispatched run
      // becomes visible on GitHub Actions API (up to visibilityWaitMs) so the next waiting
      // worker immediately discovers and joins it instead of double-dispatching.
      if (visibilityWaitMs > 0) {
        const visDeadline = clock() + visibilityWaitMs;
        for (;;) {
          const postHeadRuns = await deps.runsForHead(profile.file, finalHead).catch(() => [] as DedupRun[]);
          const created = postHeadRuns.find(
            r => r.event === 'workflow_dispatch' && (!knownRunIdsBeforeDispatch || !knownRunIdsBeforeDispatch.has(r.id)),
          );
          if (created) {
            await lease.update({ state: 'dispatched', run_id: created.id });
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

  // Phase 1: Under authoritative cross-machine lease, revalidate head/base, check completed reuse,
  // or identify an active in-flight run to join.
  const lease1 = await acquireLease();
  if (lease1.tookOverStaleOwner) result.stale_lease_reclaimed = true;
  try {
    const rev = await revalidateLive();
    if (!rev.ok) return rev.result;
    const { liveHeadSha, liveTreeSha } = rev;
    initialLiveHead = liveHeadSha;

    if (opts.dedupDisabled) {
      return await executeFreshRerun(
        lease1,
        'fresh_rerun',
        'kill_switch_disabled',
        'GBRAIN_DISPATCH_DEDUP=0 or --force-fresh rollback switch active',
        liveHeadSha,
      );
    }

    if (!inputsMatchDefault(inputs, profile.defaultInputs)) {
      return await executeFreshRerun(
        lease1,
        'fresh_rerun',
        'changed_inputs',
        `non-default workflow inputs passed (${Object.keys(inputs).sort().join(', ')}); fresh rerun required`,
        liveHeadSha,
      );
    }

    const [headRunsRaw, recentRunsRaw] = await Promise.all([
      deps.runsForHead(profile.file, liveHeadSha),
      deps.recentRuns(profile.file),
    ]);
    const headRuns = filterAsOf(headRunsRaw, opts.asOfMs);
    const recentRuns = filterAsOf(recentRunsRaw, opts.asOfMs);
    const knownHeadIds = new Set(headRuns.map(r => r.id));

    const prFailure = await checkTargetPrHealth(deps, profile, opts.repo, liveHeadSha, headRuns);
    if (prFailure) {
      return await executeFreshRerun(lease1, 'fresh_rerun', 'target_head_pr_failed', prFailure, liveHeadSha, knownHeadIds);
    }

    const sameTreeRuns = await collectSameTreeRuns(deps, profile, opts.repo, liveTreeSha, headRuns, recentRuns, result.rejected);

    for (const run of sameTreeRuns) {
      const eligibleScope = !profile.requiresExactHeadOnPr || isShadowRef(opts.ref) || run.head_sha === liveHeadSha;

      if (ACTIVE_STATUSES.has(run.status)) {
        if (!eligibleScope) continue;
        const activeJobs = await deps.jobs(run.id, run.run_attempt).catch(() => [] as DedupJob[]);
        if (hasDiagnosticJob(profile, activeJobs)) {
          result.rejected.push({ run_id: run.id, reason: 'changed_inputs', detail: `active run ${run.id} is diagnostic` });
          continue;
        }
        inFlightToJoin = run;
        break;
      }

      if (run.status !== 'completed') {
        result.rejected.push({ run_id: run.id, reason: 'no_matching_run', detail: `run ${run.id} status ${run.status}` });
        continue;
      }

      if (run.conclusion === 'cancelled') {
        result.rejected.push({ run_id: run.id, reason: 'newer_veto_run', detail: `run ${run.id} was cancelled on tree ${liveTreeSha.slice(0, 12)}` });
        return await executeFreshRerun(
          lease1,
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
          lease1,
          'fresh_rerun',
          'failed_aggregate',
          `newest ${profile.file} run ${run.id} on tree ${liveTreeSha.slice(0, 12)} concluded ${String(run.conclusion)}; fresh rerun required`,
          liveHeadSha,
          knownHeadIds,
        );
      }

      const verdict = await verifyCandidate(deps, profile, run, opts.repo, opts.ref, liveHeadSha, liveTreeSha, freshnessMs, getNowMs());
      if (!verdict.ok) {
        result.rejected.push({ run_id: run.id, reason: verdict.reason, detail: verdict.detail });
        continue;
      }

      const metrics = computeAvoidedMetrics('reuse', opts.repo, run, verdict.jobs);
      result.decision = 'reuse';
      result.coordination_outcome = 'reused_completed';
      result.invalidation_reason = null;
      result.detail = `reusing verified ${profile.file} run ${run.id} attempt ${run.run_attempt} on identical tree ${liveTreeSha}`;
      result.source_run_url = metrics.actual.source_run_url;
      result.actual_compute_avoided = metrics.actual;
      result.source_run_wall_clock_seconds_proxy = metrics.estimatedWallSeconds;
      result.wall_clock_proxy_note = 'proxy only: matched source run wall-clock span; does not prove realized end-to-end landing acceleration';
      result.pregate_clear_hint = profile.pregateProfileName
        ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run-url ${metrics.actual.source_run_url}`
        : null;
      return result;
    }

    if (!inFlightToJoin) {
      const primaryReason: InvalidationReason = result.rejected[0]?.reason ?? 'no_matching_run';
      const detail = result.rejected[0]?.detail
        ?? `no verified equivalent ${profile.file} workflow_dispatch run found on tree ${liveTreeSha.slice(0, 12)}`;
      return await executeFreshRerun(lease1, 'fresh_rerun', primaryReason, detail, liveHeadSha, knownHeadIds);
    }
  } finally {
    await lease1.release();
  }

  // Phase 2: In-flight run discovered. Release lease during long poll so we never hold a short TTL lock
  // while GitHub Actions runs; in --shadow mode report join without blocking and with 0 avoided compute.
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
      ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run-url ${result.joined_run_url}`
      : null;
    return result;
  }

  const waitStart = clock();
  const waitDeadline = waitStart + joinTimeoutMs;
  let joinedFinal: DedupRun = inFlightToJoin;
  let timedOut = false;

  while (joinedFinal.status !== 'completed') {
    if (clock() >= waitDeadline) {
      timedOut = true;
      break;
    }
    await sleep(joinPollMs);
    joinedFinal = await deps.runById(inFlightToJoin.id);
  }
  result.join_waited_ms = Math.max(0, clock() - waitStart);

  // Phase 3: Re-acquire authoritative lease for post-completion revalidation and serialized fallback rerun.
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
      result.actual_compute_avoided = zeroComputeAvoided();
      result.source_run_wall_clock_seconds_proxy = 0;
      result.wall_clock_proxy_note = null;
      result.detail = `${opts.ref} moved from ${initialLiveHead} to ${liveHeadSha} while waiting for joined run ${inFlightToJoin.id}`;
      return result;
    }

    const [headRunsPost, recentRunsPost] = await Promise.all([
      deps.runsForHead(profile.file, liveHeadSha),
      deps.recentRuns(profile.file),
    ]);
    const knownPostIds = new Set(headRunsPost.map(r => r.id));

    if (timedOut) {
      result.rejected.push({
        run_id: inFlightToJoin.id,
        reason: 'join_wait_timeout',
        detail: `joined run ${inFlightToJoin.id} did not complete within ${Math.round(joinTimeoutMs / 1000)}s`,
      });
      return await executeFreshRerun(
        lease2,
        'joined_then_rerun',
        'join_wait_timeout',
        `joined run ${inFlightToJoin.id} still ${joinedFinal.status} after ${Math.round(joinTimeoutMs / 1000)}s; dispatching fresh`,
        liveHeadSha,
        knownPostIds,
      );
    }

    const prFailurePost = await checkTargetPrHealth(deps, profile, opts.repo, liveHeadSha, headRunsPost);
    if (prFailurePost) {
      return await executeFreshRerun(lease2, 'joined_then_rerun', 'target_head_pr_failed', prFailurePost, liveHeadSha, knownPostIds);
    }

    const sameTreePost = await collectSameTreeRuns(deps, profile, opts.repo, liveTreeSha, headRunsPost, recentRunsPost, result.rejected);
    const newerVeto = sameTreePost.find(
      r => r.id !== joinedFinal.id && (runOrderMs(r) > runOrderMs(joinedFinal) || (runOrderMs(r) === runOrderMs(joinedFinal) && r.id > joinedFinal.id)) && r.status === 'completed' && r.conclusion !== 'success',
    );
    if (newerVeto) {
      result.rejected.push({
        run_id: newerVeto.id,
        reason: 'newer_veto_run',
        detail: `newer run ${newerVeto.id} concluded ${String(newerVeto.conclusion)} while waiting on joined run ${joinedFinal.id}`,
      });
      return await executeFreshRerun(
        lease2,
        'joined_then_rerun',
        'newer_veto_run',
        `newer run ${newerVeto.id} (${String(newerVeto.conclusion)}) vetoed joined run ${joinedFinal.id}; dispatching fresh`,
        liveHeadSha,
        knownPostIds,
      );
    }

    if (joinedFinal.conclusion !== 'success') {
      result.rejected.push({
        run_id: joinedFinal.id,
        reason: 'joined_run_failed_or_cancelled',
        detail: `joined run ${joinedFinal.id} concluded ${String(joinedFinal.conclusion)}`,
      });
      return await executeFreshRerun(
        lease2,
        'joined_then_rerun',
        'joined_run_failed_or_cancelled',
        `joined run ${joinedFinal.id} concluded ${String(joinedFinal.conclusion)}; failing closed to fresh rerun with zero avoided compute`,
        liveHeadSha,
        knownPostIds,
      );
    }

    const postVerdict = await verifyCandidate(deps, profile, joinedFinal, opts.repo, opts.ref, liveHeadSha, liveTreeSha, freshnessMs, getNowMs());
    if (!postVerdict.ok) {
      result.rejected.push({ run_id: joinedFinal.id, reason: postVerdict.reason, detail: postVerdict.detail });
      return await executeFreshRerun(
        lease2,
        'joined_then_rerun',
        postVerdict.reason,
        `joined run ${joinedFinal.id} failed post-completion revalidation: ${postVerdict.detail}`,
        liveHeadSha,
        knownPostIds,
      );
    }

    const metrics = computeAvoidedMetrics('join', opts.repo, joinedFinal, postVerdict.jobs);
    result.decision = 'join';
    result.coordination_outcome = 'joined_inflight_verified';
    result.invalidation_reason = null;
    result.detail = `joined and revalidated completed ${profile.file} run ${joinedFinal.id} attempt ${joinedFinal.run_attempt} on identical tree ${liveTreeSha}`;
    result.source_run_url = metrics.actual.source_run_url;
    result.actual_compute_avoided = metrics.actual;
    result.source_run_wall_clock_seconds_proxy = metrics.estimatedWallSeconds;
    result.wall_clock_proxy_note = 'proxy only: matched source run wall-clock span; does not prove realized end-to-end landing acceleration';
    result.pregate_clear_hint = profile.pregateProfileName
      ? `gstack-pregate clear --remote ${profile.pregateProfileName} --run-url ${metrics.actual.source_run_url}`
      : null;
    return result;
  } finally {
    await lease2.release();
  }
}

export function apiDedupDeps(client: GitHubClient): DedupDeps {
  const commits = new Map<string, Promise<{ tree: string; parents: string[] }>>();
  return {
    async branchHead(ref) {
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
      return (
        await client.request<{ workflow_runs: DedupRun[] }>(
          'GET',
          `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=100`,
        )
      ).workflow_runs;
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
  };
}

function parseCliArgs(argv: string[]) {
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
    else if (a === '--json') continue;
    else if (a === '--input' || a === '-f') {
      const kv = next();
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --input ${kv} (expected key=value)`);
      inputs[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: bun scripts/ci-dispatch-dedup.ts --workflow <file> --ref <branch> [--expected-sha <40-hex>] [--expected-base <40-hex>] [--repo owner/name] [--input k=v] [--freshness-hours 24] [--lock-backend git-ref-cas|fs] [--lock-remote origin] [--lock-ttl-seconds 120] [--join-timeout-seconds 1800] [--join-poll-seconds 15] [--shadow|--execute] [--force-fresh] [--as-of ISO]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }

  if (!workflow || !ref) throw new Error('both --workflow and --ref are required');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`invalid --repo: ${repo}`);
  if (expectedSha && !SHA_RE.test(expectedSha)) throw new Error(`invalid --expected-sha: ${expectedSha}`);
  if (expectedTree && !SHA_RE.test(expectedTree)) throw new Error(`invalid --expected-tree: ${expectedTree}`);
  if (expectedBase && !SHA_RE.test(expectedBase)) throw new Error(`invalid --expected-base: ${expectedBase}`);
  if (shadowHeadSha && !SHA_RE.test(shadowHeadSha)) throw new Error(`invalid --shadow-head-sha: ${shadowHeadSha}`);
  if (freshnessHours !== undefined && !(freshnessHours > 0 && freshnessHours <= MAX_FRESHNESS_HOURS)) {
    throw new Error(`--freshness-hours must be in (0, ${MAX_FRESHNESS_HOURS}]`);
  }
  if (lockTtlSeconds !== undefined && !(lockTtlSeconds > 0)) throw new Error('--lock-ttl-seconds must be positive');
  if (joinTimeoutSeconds !== undefined && !(joinTimeoutSeconds >= 0)) throw new Error('--join-timeout-seconds must be >= 0');
  if (joinPollSeconds !== undefined && !(joinPollSeconds > 0)) throw new Error('--join-poll-seconds must be positive');
  const asOfMs = asOfIso ? Date.parse(asOfIso) : undefined;
  if (asOfIso && !Number.isFinite(asOfMs)) throw new Error(`invalid --as-of timestamp: ${asOfIso}`);
  if (mode === 'execute' && (asOfMs !== undefined || shadowHeadSha !== undefined)) {
    throw new Error('--as-of and --shadow-head-sha are only permitted in --shadow mode');
  }

  return {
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
    const res = await decideAndDispatch(deps, cli);
    // Emit one canonical machine-readable JSON trace line (DEDUP-284307 / #284365)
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
