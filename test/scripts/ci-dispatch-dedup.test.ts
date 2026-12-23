import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';
import {
  DEDUP_PROFILES,
  EXACT_HEAD_PROTECTED_WORKFLOWS,
  PR_SCOPE_SCHEMA_VERSION,
  SELF_MOD_BLOCKLIST,
  apiDedupDeps,
  decideAndDispatch,
  evaluatePrScopeDedup,
  fsLockLeaseStore,
  isSelfModBlockedPath,
  parseCliArgs,
  gitRefCasLeaseStore,
  leaseRefFor,
  writePrScopeOutputs,
  type DedupDeps,
  type DedupJob,
  type DedupRun,
} from '../../scripts/ci-dispatch-dedup.ts';

const REPO = 'garrytan/gbrain';
const MASTER_SHA = '197ca98b6bbe2c8fe81c0ba5496a71dd3b5286d8';

// Ground-truth positive pair (identical tree e3587703c2af7834b106eb3d3ecbdfab49d8839f)
const TREE_E358 = 'e3587703c2af7834b106eb3d3ecbdfab49d8839f';
const SHADOW_SHA_E358 = '8fa5e5ec4c955dd497a65f61d7cf8ae7f0f898cb';
const PR_12200_SHA = '89da8409e781ee2a47a15dfd1fcbff50f25ac279';
const PR_12200_BRANCH = 'fix/transcripts-archive-max-bytes-10853';

// Ground-truth negative control tree (f496f98ca11da309ce8bc4bda455e570ef16bc82)
const TREE_F496 = 'f496f98ca11da309ce8bc4bda455e570ef16bc82';
const SHADOW_SHA_F496 = '48f299f544b2e3de6629219902ff7126eb041ad6';
const PR_OREGON_SHA = '83168e64287d5be6bab9580c6b79943880947209';
const PR_OREGON_BRANCH = 'chore/oregon-pr-f-topology-regression-health';

const RUN_RUST_SHADOW = 50_167_547_617;
const RUN_TEST_SHADOW = 50_096_160_455;
const RUN_TEST_PR_FAIL = 50_099_307_597;
const RUN_TEST_CANCELLED = 50_099_710_067;
const RUN_RACE_DISPATCH = 99_000_000_010;
const RUN_JOIN_CANCELLED = 99_000_000_020;
const RUN_JOIN_BAD_POST = 99_000_000_021;

function makeRustEngineJobs(runBaseIso = '2026-12-17T21:58:36Z'): DedupJob[] {
  const base = Date.parse(runBaseIso);
  const spec: Array<[string, number, number]> = [
    ['scope', 0, 3],
    ['Build the Linux addon once', 49, 69],
    ['Keyword search goldens match PostgreSQL 18.6', 10, 45],
    ['Format, clippy, unit tests, cargo-deny', 18, 1142],
    ['Builds and runs with no Rust installed', 6, 35],
    ['Shadow seed and follow with the Rust addon and PostgreSQL', 129, 1142],
    ['Shadow seed and follow with the Rust addon and PGLite', 103, 642],
    ['Addon and Bun smoke / darwin-arm64', 874, 1871],
    ['Addon and Bun smoke / linux-x64-glibc', 133, 382],
    ['rust-engine-tree', 1885, 1899],
  ];
  return spec.map(([name, startOff, endOff]) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    started_at: new Date(base + startOff * 1000).toISOString(),
    completed_at: new Date(base + endOff * 1000).toISOString(),
  }));
}

function makeTestFullJobs(baseIso = '2026-12-17T16:06:26Z', includeStressResult = false): DedupJob[] {
  const base = Date.parse(baseIso);
  const names = [
    'changes',
    'typecheck',
    'verify',
    'gitleaks',
    'dependency-audit',
    'executed-receipts',
    'full-suite',
    'security-regressions (macos-26, full)',
    'native-locks / darwin-arm64 / bun-1.4.4',
    'native-locks / darwin-x64 / bun-1.4.4',
    'stress-changed-tests / Stress plan',
    ...(includeStressResult ? ['stress-changed-tests / stress-changed-tests result'] : []),
  ];
  return names.map((name, i) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    started_at: new Date(base + i * 10_000).toISOString(),
    completed_at: new Date(base + (i + 1) * 60_000).toISOString(),
  }));
}

function makeRustTreeArtifact(runId: number, sha: string, tree: string, overrides: Record<string, unknown> = {}) {
  return {
    profile: 'rust-engine.yml/addon',
    run_id: runId,
    run_attempt: 1,
    sha,
    head_sha: sha,
    tree,
    event: 'workflow_dispatch',
    workflow: 'Rust engine',
    os: ['Linux', 'macOS'],
    files: ['test/rust-engine-store.test.ts', 'test/engine-parity/pages.test.ts'],
    ...overrides,
  };
}

function makeTestTreeArtifact(runId: number, sha: string, tree: string, overrides: Record<string, unknown> = {}) {
  return {
    profile: 'full',
    run_id: runId,
    run_attempt: 1,
    sha,
    head_sha: sha,
    tree,
    event: 'workflow_dispatch',
    workflow: 'Test',
    os: 'Linux',
    files: ['test/smoke.test.ts'],
    tests: 94383,
    ...overrides,
  };
}

interface FakeState {
  refs: Record<string, string>;
  commits: Record<string, { tree: string; parents: string[] }>;
  runsByWorkflow: Record<string, DedupRun[]>;
  jobsByRun: Record<string, DedupJob[]>;
  artifactsByRun: Record<string, { value?: unknown; reason?: string }>;
  dispatches: Array<{ workflow: string; ref: string; inputs: Record<string, string> }>;
  onDispatch?: (workflow: string, ref: string, inputs: Record<string, string>) => Promise<void> | void;
  onRunById?: (runId: number) => Promise<void> | void;
  onArtifact?: (runId: number, name: string) => Promise<void> | void;
}

function makeDeps(state: FakeState): DedupDeps {
  return {
    async branchHead(ref) {
      const sha = state.refs[ref];
      if (!sha) throw new Error(`unknown ref ${ref}`);
      return sha;
    },
    async commit(sha) {
      const c = state.commits[sha];
      if (!c) throw new Error(`unknown commit ${sha}`);
      return c;
    },
    async runsForHead(workflowFile, sha) {
      return (state.runsByWorkflow[workflowFile] ?? []).filter(r => r.head_sha === sha);
    },
    async recentRuns(workflowFile) {
      return (state.runsByWorkflow[workflowFile] ?? []).filter(r => r.event === 'workflow_dispatch' || r.event === 'push' || r.event === 'pull_request');
    },
    async runById(runId) {
      if (state.onRunById) await state.onRunById(runId);
      for (const runs of Object.values(state.runsByWorkflow)) {
        const hit = runs.find(r => r.id === runId);
        if (hit) return { ...hit };
      }
      throw new Error(`unknown run ${runId}`);
    },
    async jobs(runId, attempt) {
      return state.jobsByRun[`${runId}:${attempt}`] ?? [];
    },
    async artifact(runId, name) {
      if (state.onArtifact) await state.onArtifact(runId, name);
      return state.artifactsByRun[`${runId}:${name}`] ?? { reason: `missing artifact ${name}` };
    },
    async dispatch(workflowFile, ref, inputs) {
      state.dispatches.push({ workflow: workflowFile, ref, inputs });
      if (state.onDispatch) await state.onDispatch(workflowFile, ref, inputs);
    },
  };
}

function makePositiveRustState(): FakeState {
  return {
    refs: {
      master: MASTER_SHA,
      [PR_12200_BRANCH]: PR_12200_SHA,
    },
    commits: {
      [MASTER_SHA]: { tree: '0cb6ac19ce653aa216aa8cebc0ea89d336225d4f', parents: [] },
      [SHADOW_SHA_E358]: { tree: TREE_E358, parents: [] },
      [PR_12200_SHA]: { tree: TREE_E358, parents: [MASTER_SHA] },
    },
    runsByWorkflow: {
      'rust-engine.yml': [
        {
          id: RUN_RUST_SHADOW,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T21:58:27Z',
          updated_at: '2026-12-17T22:30:15Z',
        },
      ],
    },
    jobsByRun: {
      [`${RUN_RUST_SHADOW}:1`]: makeRustEngineJobs('2026-12-17T21:58:36Z'),
    },
    artifactsByRun: {
      [`${RUN_RUST_SHADOW}:rust-engine-tree`]: { value: makeRustTreeArtifact(RUN_RUST_SHADOW, SHADOW_SHA_E358, TREE_E358) },
    },
    dispatches: [],
  };
}

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

/** Creates a real bare remote plus two isolated worker clones simulating two separate machines. */
function withBareRemoteTwoWorkers<T>(
  fn: (ctx: { bare: string; workerA: string; workerB: string }) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-dedup-git-cas-'));
  const bare = join(root, 'origin.git');
  const workerA = join(root, 'machine-a');
  const workerB = join(root, 'machine-b');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  for (const dir of [workerA, workerB]) {
    execFileSync('git', ['init', '-q', dir]);
    gitIn(dir, 'config', 'user.name', 'dedup-test');
    gitIn(dir, 'config', 'user.email', 'dedup-test@example.invalid');
    gitIn(dir, 'config', 'commit.gpgsign', 'false');
    gitIn(dir, 'remote', 'add', 'origin', bare);
  }
  return fn({ bare, workerA, workerB }).finally(() => rmSync(root, { recursive: true, force: true }));
}

function withTempLockDir<T>(fn: (lockDir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-dedup-fs-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('ci-dispatch-dedup controller (DEDUP-284307 v1 + #284365 + Git remote CAS)', () => {
  test('1. Positive replay (50_167_547_617 -> 50_176_503_415): reuses verified rust-engine.yml dispatch on identical tree e3587703c2af with separate reuse category and honest compute vs wall-clock receipt', async () => {
    await withBareRemoteTwoWorkers(async ({ workerA }) => {
      const state = makePositiveRustState();
      const res = await decideAndDispatch(makeDeps(state), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        inputs: {},
        mode: 'execute',
        leaseStore: gitRefCasLeaseStore({ cwd: workerA }),
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });

      expect(res.decision).toBe('reuse');
      expect(res.coordination_outcome).toBe('reused_completed');
      expect(res.coordination_backend).toBe('git-ref-cas');
      expect(res.invalidation_reason).toBeNull();
      expect(res.refused).toBe(false);
      expect(res.dispatched).toBe(false);
      expect(state.dispatches).toHaveLength(0);
      expect(res.tree).toBe(TREE_E358);
      expect(res.revalidated_head_sha).toBe(PR_12200_SHA);
      expect(res.revalidated_master_sha).toBe(MASTER_SHA);
      expect(res.source_run_url).toBe(`https://github.com/garrytan/gbrain/actions/runs/${RUN_RUST_SHADOW}`);
      expect(res.actual_compute_avoided).toEqual({
        category: 'reuse',
        avoided_dispatch_count: 1,
        original_shadow_run_counted_as_avoided: false,
        jobs: 10,
        sum_job_runner_seconds: 4023,
        source_run_id: RUN_RUST_SHADOW,
        source_run_attempt: 1,
        source_run_url: `https://github.com/garrytan/gbrain/actions/runs/${RUN_RUST_SHADOW}`,
        source_head_sha: SHADOW_SHA_E358,
        source_head_branch: 'gbrain-train/d3-12140-12200-e3587703',
      });
      expect(res.source_run_wall_clock_seconds_proxy).toBe(1899);
      expect(res.wall_clock_proxy_note).toContain('proxy only');
      expect(res.pregate_clear_hint).toContain(`gstack-pregate clear --remote rust-engine.yml/addon --run https://github.com/garrytan/gbrain/actions/runs/${RUN_RUST_SHADOW}`);

      // Lease ref cleanly deleted after decision
      const remaining = gitIn(workerA, 'ls-remote', 'origin', leaseRefFor('rust-engine.yml', TREE_E358));
      expect(remaining).toBe('');
    });
  });

  test('2. Cross-machine Git remote atomic ref CAS (a) simultaneous-discovery race + (c) post-completion revalidation: two isolated clones race concurrently at t=0, dispatch EXACTLY ONCE, loser joins, waits, revalidates, and reports category="join" separately from reuse', async () => {
    await withBareRemoteTwoWorkers(async ({ workerA, workerB }) => {
      const state: FakeState = {
        refs: {
          master: MASTER_SHA,
          'gbrain-train/d3-12140-12200-e3587703': SHADOW_SHA_E358,
          [PR_12200_BRANCH]: PR_12200_SHA,
        },
        commits: {
          [MASTER_SHA]: { tree: '0cb6ac19ce653aa216aa8cebc0ea89d336225d4f', parents: [] },
          [SHADOW_SHA_E358]: { tree: TREE_E358, parents: [] },
          [PR_12200_SHA]: { tree: TREE_E358, parents: [MASTER_SHA] },
        },
        runsByWorkflow: { 'rust-engine.yml': [] },
        jobsByRun: {},
        artifactsByRun: {},
        dispatches: [],
        async onDispatch(_wf, ref) {
          // Simulate brief dispatch propagation latency while holding remote CAS lease
          await Bun.sleep(40);
          const sha = state.refs[ref]!;
          state.runsByWorkflow['rust-engine.yml']!.unshift({
            id: RUN_RACE_DISPATCH,
            run_attempt: 1,
            path: '.github/workflows/rust-engine.yml',
            event: 'workflow_dispatch',
            status: 'in_progress',
            conclusion: null,
            head_sha: sha,
            head_branch: ref,
            head_commit: { tree_id: TREE_E358 },
            head_repository: { full_name: REPO },
            created_at: '2026-12-17T22:40:00Z',
            updated_at: '2026-12-17T22:40:05Z',
          });
        },
      };

      let pollCount = 0;
      state.onRunById = async runId => {
        pollCount += 1;
        if (pollCount >= 2) {
          const r = state.runsByWorkflow['rust-engine.yml']!.find(x => x.id === runId)!;
          r.status = 'completed';
          r.conclusion = 'success';
          r.updated_at = '2026-12-17T22:47:30Z';
          state.jobsByRun[`${runId}:1`] = makeRustEngineJobs('2026-12-17T22:15:51Z');
          state.artifactsByRun[`${runId}:rust-engine-tree`] = {
            value: makeRustTreeArtifact(runId, r.head_sha, TREE_E358),
          };
        }
      };

      const deps = makeDeps(state);

      // True simultaneous race: machine-a and machine-b have NO shared filesystem lock,
      // ONLY the shared bare Git remote (origin.git) atomic ref CAS!
      const [rA, rB] = await Promise.all([
        decideAndDispatch(deps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: 'gbrain-train/d3-12140-12200-e3587703',
          expectedSha: SHADOW_SHA_E358,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: gitRefCasLeaseStore({ cwd: workerA }),
          workerHost: 'machine-a',
          threadId: 'GBRA-1712',
          lockPollMs: 25,
          lockTimeoutMs: 10_000,
          joinPollMs: 15,
          joinTimeoutMs: 20_000,
          dispatchVisibilityWaitMs: 500,
          dispatchVisibilityPollMs: 20,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
        decideAndDispatch(deps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: gitRefCasLeaseStore({ cwd: workerB }),
          workerHost: 'machine-b',
          threadId: 'GBRA-1741',
          lockPollMs: 25,
          lockTimeoutMs: 10_000,
          joinPollMs: 15,
          joinTimeoutMs: 20_000,
          dispatchVisibilityWaitMs: 500,
          dispatchVisibilityPollMs: 20,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
      ]);

      // Exactly 1 dispatch across both competing machines!
      expect(state.dispatches).toHaveLength(1);
      const [dispatcher, joiner] = rA.dispatched ? [rA, rB] : [rB, rA];

      // Dispatcher records fresh_rerun with 0 avoided compute (original run NEVER counted as avoided!)
      expect(dispatcher.decision).toBe('rerun');
      expect(dispatcher.coordination_outcome).toBe('fresh_rerun');
      expect(dispatcher.dispatched).toBe(true);
      expect(dispatcher.actual_compute_avoided.category).toBe('none');
      expect(dispatcher.actual_compute_avoided.jobs).toBe(0);
      expect(dispatcher.actual_compute_avoided.sum_job_runner_seconds).toBe(0);

      // Loser joined in-flight run, polled until completion, revalidated jobs + tree.json, and reported category="join"
      expect(joiner.decision).toBe('join');
      expect(joiner.coordination_outcome).toBe('joined_inflight_verified');
      expect(joiner.invalidation_reason).toBeNull();
      expect(joiner.dispatched).toBe(false);
      expect(joiner.joined_run_id).toBe(RUN_RACE_DISPATCH);
      expect(joiner.actual_compute_avoided.category).toBe('join');
      expect(joiner.actual_compute_avoided.avoided_dispatch_count).toBe(1);
      expect(joiner.actual_compute_avoided.jobs).toBe(10);
      expect(joiner.actual_compute_avoided.sum_job_runner_seconds).toBe(4023);
      expect(joiner.actual_compute_avoided.original_shadow_run_counted_as_avoided).toBe(false);
      expect(pollCount).toBeGreaterThanOrEqual(2);

      // Lease ref cleanly deleted from bare remote after both finish
      expect(gitIn(workerA, 'ls-remote', 'origin', leaseRefFor('rust-engine.yml', TREE_E358))).toBe('');
    });
  });

  test('3. Cross-machine Git remote atomic ref CAS (b) stale-owner recovery: expired remote lease is atomically reclaimed via CAS, and zombie original owner cannot clobber the new owner lease', async () => {
    await withBareRemoteTwoWorkers(async ({ bare, workerA, workerB }) => {
      const storeA = gitRefCasLeaseStore({ cwd: workerA });
      const storeB = gitRefCasLeaseStore({ cwd: workerB });
      let fakeNow = 1_700_000_000_000;
      const clock = () => fakeNow;

      // Machine A acquires lease with 1_000ms TTL and "crashes" (never releases)
      const leaseA = await storeA.acquire({
        repo: REPO,
        workflow: 'rust-engine.yml',
        tree: TREE_E358,
        headSha: SHADOW_SHA_E358,
        timeoutMs: 2_000,
        pollMs: 20,
        ttlMs: 1_000,
        workerHost: 'machine-a',
        threadId: 'GBRA-1712',
        nowFn: clock,
        sleepFn: ms => Bun.sleep(ms),
      });
      expect(leaseA.tookOverStaleOwner).toBe(false);
      const commitBody = Bun.spawnSync(['git', '--git-dir', bare, 'show', '-s', '--format=%B', leaseA.refOrPath], { stdout: 'pipe' }).stdout.toString();
      const parsedBody = JSON.parse(commitBody);
      expect(parsedBody.thread_id).toBe('redacted');
      expect(parsedBody.pid).toBe(0);
      expect(commitBody).not.toContain('GBRA-1712');
      expect(commitBody).not.toContain('machine-a');
      expect(commitBody).not.toContain(leaseA.owner);

      // While TTL is active (fakeNow + 500ms), Machine B MUST NOT steal the lease
      fakeNow += 500;
      await expect(
        storeB.acquire({
          repo: REPO,
          workflow: 'rust-engine.yml',
          tree: TREE_E358,
          headSha: PR_12200_SHA,
          timeoutMs: 80,
          pollMs: 20,
          ttlMs: 1_000,
          workerHost: 'machine-b',
          threadId: 'GBRA-1741',
          nowFn: clock,
          sleepFn: async ms => {
            fakeNow += ms;
          },
        }),
      ).rejects.toThrow(/timed out/);

      // Advance clock past TTL expiry (fakeNow + 1_000ms > expires_at) -> Machine B atomically takes over!
      fakeNow += 1_000;
      const leaseB = await storeB.acquire({
        repo: REPO,
        workflow: 'rust-engine.yml',
        tree: TREE_E358,
        headSha: PR_12200_SHA,
        timeoutMs: 2_000,
        pollMs: 20,
        ttlMs: 5_000,
        workerHost: 'machine-b',
        threadId: 'GBRA-1741',
        nowFn: clock,
        sleepFn: async ms => {
          fakeNow += ms;
        },
      });
      expect(leaseB.tookOverStaleOwner).toBe(true);

      // Zombie Machine A wakes up and calls release() — conditional delete MUST NOT delete Machine B's lease!
      await leaseA.release();
      const ref = leaseRefFor('rust-engine.yml', TREE_E358);
      const afterZombieRelease = gitIn(workerB, 'ls-remote', 'origin', ref);
      expect(afterZombieRelease).not.toBe('');

      // Machine B cleanly releases its own lease
      await leaseB.release();
      expect(gitIn(workerB, 'ls-remote', 'origin', ref)).toBe('');
    });
  });

  test('4. Unsuccessful join -> fresh rerun (cancelled / failed / post-completion revalidation failure) MUST record actual_compute_avoided.jobs = 0 and sum_job_runner_seconds = 0', async () => {
    await withBareRemoteTwoWorkers(async ({ workerB }) => {
      // 4a. Joined in-flight run concludes cancelled -> rerun with 0 avoided compute
      const stateCancelled = makePositiveRustState();
      stateCancelled.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_JOIN_CANCELLED,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      stateCancelled.onRunById = async () => {
        const r = stateCancelled.runsByWorkflow['rust-engine.yml']![0]!;
        r.status = 'completed';
        r.conclusion = 'cancelled';
      };

      const resCancel = await decideAndDispatch(makeDeps(stateCancelled), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: gitRefCasLeaseStore({ cwd: workerB }),
        joinPollMs: 5,
        joinTimeoutMs: 2_000,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(resCancel.decision).toBe('rerun');
      expect(resCancel.coordination_outcome).toBe('joined_then_rerun');
      expect(resCancel.invalidation_reason).toBe('joined_run_failed_or_cancelled');
      expect(resCancel.joined_run_id).toBe(RUN_JOIN_CANCELLED);
      expect(resCancel.dispatched).toBe(true);
      expect(resCancel.actual_compute_avoided.category).toBe('none');
      expect(resCancel.actual_compute_avoided.avoided_dispatch_count).toBe(0);
      expect(resCancel.actual_compute_avoided.jobs).toBe(0);
      expect(resCancel.actual_compute_avoided.sum_job_runner_seconds).toBe(0);
      expect(resCancel.source_run_wall_clock_seconds_proxy).toBe(0);

      // 4b. Joined in-flight run concludes "success" BUT fails post-completion revalidation (missing darwin-arm64 job)
      // -> fails closed to rerun with ZERO avoided compute!
      const stateBadPost = makePositiveRustState();
      stateBadPost.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_JOIN_BAD_POST,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      stateBadPost.onRunById = async () => {
        const r = stateBadPost.runsByWorkflow['rust-engine.yml']![0]!;
        r.status = 'completed';
        r.conclusion = 'success';
        const jobs = makeRustEngineJobs('2026-12-17T22:15:51Z');
        jobs.find(j => j.name === 'Addon and Bun smoke / linux-x64-glibc')!.conclusion = 'skipped';
        stateBadPost.jobsByRun[`${RUN_JOIN_BAD_POST}:1`] = jobs;
        stateBadPost.artifactsByRun[`${RUN_JOIN_BAD_POST}:rust-engine-tree`] = {
          value: makeRustTreeArtifact(RUN_JOIN_BAD_POST, SHADOW_SHA_E358, TREE_E358),
        };
      };

      const resBadPost = await decideAndDispatch(makeDeps(stateBadPost), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: gitRefCasLeaseStore({ cwd: workerB }),
        joinPollMs: 5,
        joinTimeoutMs: 2_000,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(resBadPost.decision).toBe('rerun');
      expect(resBadPost.coordination_outcome).toBe('joined_then_rerun');
      expect(resBadPost.invalidation_reason).toBe('skipped_required_job');
      expect(resBadPost.dispatched).toBe(true);
      expect(resBadPost.actual_compute_avoided.category).toBe('none');
      expect(resBadPost.actual_compute_avoided.jobs).toBe(0);
      expect(resBadPost.actual_compute_avoided.sum_job_runner_seconds).toBe(0);
      expect(resBadPost.source_run_wall_clock_seconds_proxy).toBe(0);
    });
  });

  test('5. Negative control #1 (50_096_160_455 vs 50_099_307_597, tree f496f98ca11d): PR failure / missing stress coverage forces rerun with zero avoided compute', async () => {
    await withTempLockDir(async lockDir => {
      const state: FakeState = {
        refs: { master: MASTER_SHA, [PR_OREGON_BRANCH]: PR_OREGON_SHA },
        commits: {
          [MASTER_SHA]: { tree: '0cb6ac19ce653aa216aa8cebc0ea89d336225d4f', parents: [] },
          [SHADOW_SHA_F496]: { tree: TREE_F496, parents: [] },
          [PR_OREGON_SHA]: { tree: TREE_F496, parents: [MASTER_SHA] },
        },
        runsByWorkflow: {
          'test.yml': [
            {
              id: RUN_TEST_SHADOW,
              run_attempt: 1,
              path: '.github/workflows/test.yml',
              event: 'workflow_dispatch',
              status: 'completed',
              conclusion: 'success',
              head_sha: SHADOW_SHA_F496,
              head_branch: 'gbrain-train/d3-12132-12140-f496f98c',
              head_commit: { tree_id: TREE_F496 },
              head_repository: { full_name: REPO },
              created_at: '2026-12-17T16:06:07Z',
              updated_at: '2026-12-17T16:20:42Z',
            },
            {
              id: RUN_TEST_PR_FAIL,
              run_attempt: 1,
              path: '.github/workflows/test.yml',
              event: 'pull_request',
              status: 'completed',
              conclusion: 'failure',
              head_sha: PR_OREGON_SHA,
              head_branch: PR_OREGON_BRANCH,
              head_commit: { tree_id: TREE_F496 },
              head_repository: { full_name: REPO },
              created_at: '2026-12-17T16:19:26Z',
              updated_at: '2026-12-17T16:28:12Z',
            },
          ],
        },
        jobsByRun: {
          [`${RUN_TEST_SHADOW}:1`]: makeTestFullJobs('2026-12-17T16:06:26Z', false),
          [`${RUN_TEST_PR_FAIL}:1`]: [
            { name: 'stress-changed-tests / stress-changed-tests result', status: 'completed', conclusion: 'failure' },
            { name: 'cheap-tier (full suite not run)', status: 'completed', conclusion: 'failure' },
          ],
        },
        artifactsByRun: {
          [`${RUN_TEST_SHADOW}:full-suite-tree`]: { value: makeTestTreeArtifact(RUN_TEST_SHADOW, SHADOW_SHA_F496, TREE_F496) },
        },
        dispatches: [],
      };

      const res = await decideAndDispatch(makeDeps(state), {
        repo: REPO,
        workflow: 'test.yml',
        ref: PR_OREGON_BRANCH,
        expectedSha: PR_OREGON_SHA,
        expectedBase: MASTER_SHA,
        inputs: {},
        mode: 'execute',
        leaseStore: fsLockLeaseStore({ lockDir }),
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T16:29:00Z'),
      });

      expect(res.decision).toBe('rerun');
      expect(res.refused).toBe(true);
      expect(res.invalidation_reason).toBe('protected_workflow');
      expect(res.dispatched).toBe(false);
      expect(res.actual_compute_avoided.jobs).toBe(0);
      expect(res.actual_compute_avoided.sum_job_runner_seconds).toBe(0);

      const resE2e = await decideAndDispatch(makeDeps(state), {
        repo: REPO,
        workflow: 'e2e.yml',
        ref: PR_OREGON_BRANCH,
        expectedSha: PR_OREGON_SHA,
        expectedBase: MASTER_SHA,
        inputs: {},
        mode: 'execute',
        leaseStore: fsLockLeaseStore({ lockDir }),
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T16:29:00Z'),
      });
      expect(resE2e.refused).toBe(true);
      expect(resE2e.invalidation_reason).toBe('protected_workflow');
      expect(resE2e.dispatched).toBe(false);

      // And target-head PR failure on supported rust-engine.yml forces fresh rerun with zero avoided compute
      const statePrFail = makePositiveRustState();
      statePrFail.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_TEST_PR_FAIL,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'failure',
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:45:00Z',
        updated_at: '2026-12-17T22:46:00Z',
      });
      const resPrFail = await decideAndDispatch(makeDeps(statePrFail), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        inputs: {},
        mode: 'execute',
        leaseStore: fsLockLeaseStore({ lockDir }),
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(resPrFail.decision).toBe('rerun');
      expect(resPrFail.invalidation_reason).toBe('target_head_pr_failed');
      expect(resPrFail.dispatched).toBe(true);
      expect(resPrFail.actual_compute_avoided.jobs).toBe(0);
      expect(resPrFail.actual_compute_avoided.sum_job_runner_seconds).toBe(0);
    });
  });

  test('6. Negative controls #2/#3/#5: later cancellation (50_099_710_067), changed inputs, sizing_experiment, and green shards with failed aggregate all force rerun', async () => {
    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      // 6a. Newer cancelled run vetoes earlier pass
      const stateCancel = makePositiveRustState();
      stateCancel.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_TEST_CANCELLED,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'cancelled',
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:35:00Z',
        updated_at: '2026-12-17T22:39:00Z',
      });
      const rCancel = await decideAndDispatch(makeDeps(stateCancel), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rCancel.decision).toBe('rerun');
      expect(rCancel.invalidation_reason).toBe('newer_veto_run');
      expect(rCancel.dispatched).toBe(true);

      // 6b. Non-default workflow input
      const stateInput = makePositiveRustState();
      const rInput = await decideAndDispatch(makeDeps(stateInput), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        inputs: { force_rebuild: 'true' },
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rInput.decision).toBe('rerun');
      expect(rInput.invalidation_reason).toBe('changed_inputs');
      expect(rInput.dispatched).toBe(true);

      // A release branch also runs the macOS cell, so the same tree's run from another branch is never reused.
      const onBranch = async (ref: string) => {
        const state = makePositiveRustState();
        state.refs[ref] = PR_12200_SHA;
        return decideAndDispatch(makeDeps(state), {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: store,
          dispatchVisibilityWaitMs: 0,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        });
      };
      expect((await onBranch('feature/same-tree')).decision).toBe('reuse');
      expect(await onBranch('release/0.60.900.0')).toMatchObject({ decision: 'rerun', invalidation_reason: 'changed_inputs', dispatched: true });

      // 6c. Candidate artifact records sizing_experiment
      const stateSizing = makePositiveRustState();
      stateSizing.artifactsByRun[`${RUN_RUST_SHADOW}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_RUST_SHADOW, SHADOW_SHA_E358, TREE_E358, { sizing_experiment: '4x' }),
      };
      const rSizing = await decideAndDispatch(makeDeps(stateSizing), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rSizing.decision).toBe('rerun');
      expect(rSizing.invalidation_reason).toBe('changed_inputs');

      // 6d. Green shards with failed aggregate conclusion
      const stateAggFail = makePositiveRustState();
      stateAggFail.runsByWorkflow['rust-engine.yml']![0]!.conclusion = 'failure';
      const rAgg = await decideAndDispatch(makeDeps(stateAggFail), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rAgg.decision).toBe('rerun');
      expect(rAgg.invalidation_reason).toBe('failed_aggregate');
    });
  });

  test('7. Hard fail-closed invariants: push-origin refused, moved head/base, stale >24h, missing OS, protected workflows, reuse-of-reuse, GBRAIN_DISPATCH_DEDUP=0 rollback, and CLI single-line JSON contract', async () => {
    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      // 7a. v1 workflow_dispatch-origin ONLY: push-origin run refused
      const statePush = makePositiveRustState();
      statePush.runsByWorkflow['rust-engine.yml']![0]!.event = 'push';
      statePush.artifactsByRun[`${RUN_RUST_SHADOW}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_RUST_SHADOW, SHADOW_SHA_E358, TREE_E358, { event: 'push' }),
      };
      const rPush = await decideAndDispatch(makeDeps(statePush), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rPush.decision).toBe('rerun');
      expect(rPush.invalidation_reason).toBe('push_origin_not_eligible');
      expect(rPush.dispatched).toBe(true);

      // 7b. Moved head SHA -> refused (never dispatches)
      const stateMovedHead = makePositiveRustState();
      stateMovedHead.refs[PR_12200_BRANCH] = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      stateMovedHead.commits['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] = { tree: TREE_E358, parents: [] };
      const rHead = await decideAndDispatch(makeDeps(stateMovedHead), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rHead.refused).toBe(true);
      expect(rHead.invalidation_reason).toBe('moved_head_or_base');
      expect(rHead.dispatched).toBe(false);

      // 7c. Moved master base -> refused
      const stateMovedBase = makePositiveRustState();
      stateMovedBase.refs.master = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const rBase = await decideAndDispatch(makeDeps(stateMovedBase), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rBase.refused).toBe(true);
      expect(rBase.invalidation_reason).toBe('moved_head_or_base');
      expect(rBase.dispatched).toBe(false);

      // 7d. Stale candidate (>24h old)
      const rStale = await decideAndDispatch(makeDeps(makePositiveRustState()), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-18T22:31:00Z'),
      });
      expect(rStale.decision).toBe('rerun');
      expect(rStale.invalidation_reason).toBe('stale_over_24h');

      // 7e. Missing OS coverage (Linux dropped)
      const stateOs = makePositiveRustState();
      stateOs.artifactsByRun[`${RUN_RUST_SHADOW}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_RUST_SHADOW, SHADOW_SHA_E358, TREE_E358, { os: ['macOS'] }),
      };
      const rOs = await decideAndDispatch(makeDeps(stateOs), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rOs.decision).toBe('rerun');
      expect(rOs.invalidation_reason).toBe('toolchain_env_mismatch');

      // 7f. Protected exact-head workflows -> refused
      for (const wf of ['rust-addon-required.yml', 'fix-wave-gate.yml'] as const) {
        expect(EXACT_HEAD_PROTECTED_WORKFLOWS).toContain(wf);
        const rProt = await decideAndDispatch(makeDeps(makePositiveRustState()), {
          repo: REPO,
          workflow: wf,
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: store,
          dispatchVisibilityWaitMs: 0,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        });
        expect(rProt.refused).toBe(true);
        expect(rProt.invalidation_reason).toBe('protected_workflow');
        expect(rProt.dispatched).toBe(false);
      }

      // 7g. Instant rollback switch (GBRAIN_DISPATCH_DEDUP=0)
      const rRollback = await decideAndDispatch(makeDeps(makePositiveRustState()), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        dedupDisabled: true,
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rRollback.decision).toBe('rerun');
      expect(rRollback.invalidation_reason).toBe('kill_switch_disabled');
      expect(rRollback.dispatched).toBe(true);

      // 7h. Never chain reuse-of-reuse
      const stateReused = makePositiveRustState();
      stateReused.artifactsByRun[`${RUN_RUST_SHADOW}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_RUST_SHADOW, SHADOW_SHA_E358, TREE_E358, { reused: true }),
      };
      const rReused = await decideAndDispatch(makeDeps(stateReused), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rReused.decision).toBe('rerun');
      expect(rReused.invalidation_reason).toBe('artifact_invalid_or_reused');

      // 7i. Profile lockstep with .gstack/pregate.json rust-engine.yml/addon
      const pregate = JSON.parse(readFileSync(join(import.meta.dir, '../../.gstack/pregate.json'), 'utf8')) as {
        run_profiles: Record<string, { jobs: string[]; artifact: string }>;
      };
      expect(DEDUP_PROFILES['rust-engine.yml']!.requiredJobs).toEqual(pregate.run_profiles['rust-engine.yml/addon']!.jobs);
      expect(DEDUP_PROFILES['rust-engine.yml']!.artifact).toBe(pregate.run_profiles['rust-engine.yml/addon']!.artifact);
      expect(DEDUP_PROFILES['rust-engine.yml']!.allowedEvents).toEqual(['workflow_dispatch']);

      // 7i2. Controller never passes --no-verify on git push (never bypasses pre-push hooks)
      const controllerSrc = readFileSync(join(import.meta.dir, '../../scripts/ci-dispatch-dedup.ts'), 'utf8');
      expect(controllerSrc).not.toContain('--no-verify');

      // 7j. CLI emits single-line canonical JSON trace (read-only shadow mode never pushes git refs)
      const proc = Bun.spawnSync(
        ['bun', 'scripts/ci-dispatch-dedup.ts', '--workflow', 'rust-addon-required.yml', '--ref', PR_12200_BRANCH, '--shadow'],
        { cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' },
      );
      expect(proc.exitCode).toBe(2);
      const lines = proc.stdout.toString().trim().split('\n');
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as {
        decision: string;
        coordination_outcome: string;
        invalidation_reason: string;
        refused: boolean;
        dispatched: boolean;
        actual_compute_avoided: { category: string; jobs: number; sum_job_runner_seconds: number };
      };
      expect(parsed.decision).toBe('rerun');
      expect(parsed.coordination_outcome).toBe('refused');
      expect(parsed.invalidation_reason).toBe('protected_workflow');
      expect(parsed.refused).toBe(true);
      expect(parsed.dispatched).toBe(false);
      expect(parsed.actual_compute_avoided.category).toBe('none');
      expect(parsed.actual_compute_avoided.jobs).toBe(0);
      expect(parsed.actual_compute_avoided.sum_job_runner_seconds).toBe(0);
    });
  });

  test('8. Phase 3 N-way join fallback prevents thundering-herd cancellation cascade: two joiners on a cancelled run dispatch ONLY ONE replacement and the second re-joins it', async () => {
    await withBareRemoteTwoWorkers(async ({ workerA, workerB }) => {
      const RUN_INITIAL_CANCEL = 99_000_000_030;
      const RUN_RECOVERY = 99_000_000_031;
      const state: FakeState = {
        refs: { master: MASTER_SHA, [PR_12200_BRANCH]: PR_12200_SHA },
        commits: {
          [MASTER_SHA]: { tree: '0cb6ac19ce653aa216aa8cebc0ea89d336225d4f', parents: [] },
          [SHADOW_SHA_E358]: { tree: TREE_E358, parents: [] },
          [PR_12200_SHA]: { tree: TREE_E358, parents: [MASTER_SHA] },
        },
        runsByWorkflow: {
          'rust-engine.yml': [
            {
              id: RUN_INITIAL_CANCEL,
              run_attempt: 1,
              path: '.github/workflows/rust-engine.yml',
              event: 'workflow_dispatch',
              status: 'in_progress',
              conclusion: null,
              head_sha: SHADOW_SHA_E358,
              head_branch: 'gbrain-train/d3-12140-12200-e3587703',
              head_commit: { tree_id: TREE_E358 },
              head_repository: { full_name: REPO },
              created_at: '2026-12-17T22:40:00Z',
              updated_at: '2026-12-17T22:40:05Z',
            },
          ],
        },
        jobsByRun: {},
        artifactsByRun: {},
        dispatches: [],
        async onDispatch(_wf, ref) {
          state.runsByWorkflow['rust-engine.yml']!.unshift({
            id: RUN_RECOVERY,
            run_attempt: 1,
            path: '.github/workflows/rust-engine.yml',
            event: 'workflow_dispatch',
            status: 'in_progress',
            conclusion: null,
            head_sha: state.refs[ref]!,
            head_branch: ref,
            head_commit: { tree_id: TREE_E358 },
            head_repository: { full_name: REPO },
            created_at: '2026-12-17T22:42:00Z',
            updated_at: '2026-12-17T22:42:05Z',
          });
        },
      };

      // Ensure BOTH workers observe RUN_INITIAL_CANCEL in_progress and enter Phase 2 before it cancels
      let seenInitialJobs = 0;
      let recoveryPolls = 0;
      const baseDeps = makeDeps(state);
      const deps: DedupDeps = {
        ...baseDeps,
        async jobs(runId, attempt) {
          if (runId === RUN_INITIAL_CANCEL) seenInitialJobs += 1;
          return baseDeps.jobs(runId, attempt);
        },
      };
      state.onRunById = async runId => {
        if (runId === RUN_INITIAL_CANCEL) {
          if (seenInitialJobs < 2) return;
          const r = state.runsByWorkflow['rust-engine.yml']!.find(x => x.id === RUN_INITIAL_CANCEL)!;
          r.status = 'completed';
          r.conclusion = 'cancelled';
        } else if (runId === RUN_RECOVERY) {
          recoveryPolls += 1;
          if (recoveryPolls >= 2) {
            const r = state.runsByWorkflow['rust-engine.yml']!.find(x => x.id === RUN_RECOVERY)!;
            r.status = 'completed';
            r.conclusion = 'success';
            r.updated_at = '2026-12-17T22:47:30Z';
            state.jobsByRun[`${RUN_RECOVERY}:1`] = makeRustEngineJobs('2026-12-17T22:15:51Z');
            state.artifactsByRun[`${RUN_RECOVERY}:rust-engine-tree`] = {
              value: makeRustTreeArtifact(RUN_RECOVERY, PR_12200_SHA, TREE_E358),
            };
          }
        }
      };

      const [rA, rB] = await Promise.all([
        decideAndDispatch(deps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: gitRefCasLeaseStore({ cwd: workerA }),
          lockPollMs: 20,
          joinPollMs: 15,
          joinTimeoutMs: 20_000,
          dispatchVisibilityWaitMs: 500,
          dispatchVisibilityPollMs: 20,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
        decideAndDispatch(deps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: gitRefCasLeaseStore({ cwd: workerB }),
          lockPollMs: 20,
          joinPollMs: 15,
          joinTimeoutMs: 20_000,
          dispatchVisibilityWaitMs: 500,
          dispatchVisibilityPollMs: 20,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
      ]);

      expect(state.dispatches).toHaveLength(1);
      const [fallbackRunner, siblingRejoiner] = rA.dispatched ? [rA, rB] : [rB, rA];
      expect(fallbackRunner.decision).toBe('rerun');
      expect(fallbackRunner.coordination_outcome).toBe('joined_then_rerun');
      expect(fallbackRunner.actual_compute_avoided.jobs).toBe(0);
      expect(fallbackRunner.actual_compute_avoided.sum_job_runner_seconds).toBe(0);
      expect(siblingRejoiner.decision).toBe('join');
      expect(siblingRejoiner.joined_run_id).toBe(RUN_RECOVERY);
      expect(siblingRejoiner.dispatched).toBe(false);
    });
  });

  test('9. Security & fail-closed hardening: kill switch bypasses broken lease, commit() 404 veto retained / 5xx rethrown, empty CLI --expected-sha fails exit 2, cancelled PR run cannot mask prior PR failure, corrupt Git lease recovers via %ct, remote/prefix injection rejected, requiresExactHeadOnPr + diagnostic race-hunt + join timeout', async () => {
    let leaseCalls = 0;
    const brokenLease = {
      backend: 'git-ref-cas' as const,
      async acquire(): Promise<never> {
        leaseCalls += 1;
        throw new Error('remote git down');
      },
    };
    const stateKill = makePositiveRustState();
    const rKill = await decideAndDispatch(makeDeps(stateKill), {
      repo: REPO,
      workflow: 'rust-engine.yml',
      ref: PR_12200_BRANCH,
      expectedSha: PR_12200_SHA,
      expectedBase: MASTER_SHA,
      mode: 'execute',
      dedupDisabled: true,
      leaseStore: brokenLease,
      nowMs: Date.parse('2026-12-17T22:47:35Z'),
    });
    expect(leaseCalls).toBe(0);
    expect(rKill.decision).toBe('rerun');
    expect(rKill.invalidation_reason).toBe('kill_switch_disabled');
    expect(rKill.dispatched).toBe(true);

    const emptyPin = Bun.spawnSync(
      ['bun', 'scripts/ci-dispatch-dedup.ts', '--workflow', 'rust-engine.yml', '--ref', PR_12200_BRANCH, '--expected-sha', '', '--shadow'],
      { cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' },
    );
    expect(emptyPin.exitCode).toBe(2);
    expect(emptyPin.stderr.toString()).toContain('invalid --expected-sha');

    expect(() => gitRefCasLeaseStore({ remote: '--upload-pack=sh' })).toThrow(/invalid lock remote/);
    expect(() => gitRefCasLeaseStore({ refPrefix: 'refs/heads' })).toThrow(/invalid lock ref prefix/);
    expect(() => gitRefCasLeaseStore({ refPrefix: 'refs/gbrain-dedup/../heads' })).toThrow(/invalid lock ref prefix/);

    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      const statePrunedVeto = makePositiveRustState();
      const PRUNED_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
      statePrunedVeto.runsByWorkflow['rust-engine.yml']!.unshift({
        id: 99_000_000_040,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'failure',
        head_sha: PRUNED_SHA,
        head_branch: 'gbrain-train/pruned',
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:35:00Z',
        updated_at: '2026-12-17T22:39:00Z',
      });
      const rPruned = await decideAndDispatch(makeDeps(statePrunedVeto), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rPruned.decision).toBe('rerun');
      expect(rPruned.invalidation_reason).toBe('failed_aggregate');

      const state500 = makePositiveRustState();
      const deps500 = makeDeps(state500);
      const origCommit = deps500.commit;
      deps500.commit = async sha => {
        if (sha === SHADOW_SHA_E358) throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        return origCommit(sha);
      };
      await expect(
        decideAndDispatch(deps500, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: store,
          dispatchVisibilityWaitMs: 0,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
      ).rejects.toThrow(/503/);

      const stateCancelPr = makePositiveRustState();
      stateCancelPr.runsByWorkflow['rust-engine.yml']!.unshift(
        {
          id: 99_000_000_042,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'pull_request',
          status: 'completed',
          conclusion: 'cancelled',
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:41:00Z',
        },
        {
          id: 99_000_000_041,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'pull_request',
          status: 'completed',
          conclusion: 'failure',
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:35:00Z',
          updated_at: '2026-12-17T22:38:00Z',
        },
      );
      const rCancelPr = await decideAndDispatch(makeDeps(stateCancelPr), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rCancelPr.decision).toBe('rerun');
      expect(rCancelPr.invalidation_reason).toBe('target_head_pr_failed');

      const stateTimeout = makePositiveRustState();
      stateTimeout.runsByWorkflow['rust-engine.yml'] = [
        {
          id: 99_000_000_046,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      const rTimeout = await decideAndDispatch(makeDeps(stateTimeout), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        joinTimeoutMs: 0,
        joinPollMs: 5,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rTimeout.decision).toBe('rerun');
      expect(rTimeout.coordination_outcome).toBe('joined_then_rerun');
      expect(rTimeout.invalidation_reason).toBe('join_wait_timeout');
      expect(rTimeout.actual_compute_avoided.jobs).toBe(0);
      expect(rTimeout.actual_compute_avoided.sum_job_runner_seconds).toBe(0);

      await expect(
        decideAndDispatch(makeDeps(makePositiveRustState()), {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          mode: 'execute',
          asOfMs: Date.parse('2026-12-17T22:47:35Z'),
          leaseStore: store,
        }),
      ).rejects.toThrow(/strictly forbidden/);
    });

    await withBareRemoteTwoWorkers(async ({ workerA, workerB }) => {
      const ref = leaseRefFor('rust-engine.yml', TREE_E358);
      const corruptOid = gitIn(workerA, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'NOT-VALID-JSON');
      gitIn(workerA, 'push', 'origin', `${corruptOid}:${ref}`);
      const storeB = gitRefCasLeaseStore({ cwd: workerB });
      const futureClock = () => Date.now() + 600_000;
      const lease = await storeB.acquire({
        repo: REPO,
        workflow: 'rust-engine.yml',
        tree: TREE_E358,
        headSha: PR_12200_SHA,
        timeoutMs: 2_000,
        pollMs: 20,
        ttlMs: 1_000,
        workerHost: 'machine-b',
        threadId: 'GBRA-1741',
        nowFn: futureClock,
        sleepFn: ms => Bun.sleep(ms),
      });
      expect(lease.tookOverStaleOwner).toBe(true);
      await lease.release();
    });
  });

  test('10. Pruned passing shadow commit fails closed to fresh rerun (never crashes 404) and Phase 3 findSiblingReplacement enforces strict veto monotonicity', async () => {
    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      const statePrunedPass = makePositiveRustState();
      delete statePrunedPass.commits[SHADOW_SHA_E358];
      const rPrunedPass = await decideAndDispatch(makeDeps(statePrunedPass), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rPrunedPass.decision).toBe('rerun');
      expect(rPrunedPass.invalidation_reason).toBe('artifact_invalid_or_reused');
      expect(rPrunedPass.dispatched).toBe(true);
      expect(rPrunedPass.actual_compute_avoided.jobs).toBe(0);

      const RUN_JOIN_INIT = 99_000_000_050;
      const RUN_SIBLING_PASS = 99_000_000_051;
      const RUN_NEWER_VETO = 99_000_000_052;
      const stateVetoMono = makePositiveRustState();
      stateVetoMono.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_JOIN_INIT,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      stateVetoMono.jobsByRun[`${RUN_SIBLING_PASS}:1`] = makeRustEngineJobs('2026-12-17T22:15:00Z');
      stateVetoMono.artifactsByRun[`${RUN_SIBLING_PASS}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_SIBLING_PASS, PR_12200_SHA, TREE_E358),
      };
      stateVetoMono.onRunById = async () => {
        const init = stateVetoMono.runsByWorkflow['rust-engine.yml']!.find(r => r.id === RUN_JOIN_INIT)!;
        init.status = 'completed';
        init.conclusion = 'cancelled';
        stateVetoMono.runsByWorkflow['rust-engine.yml']!.unshift(
          {
            id: RUN_NEWER_VETO,
            run_attempt: 1,
            path: '.github/workflows/rust-engine.yml',
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'failure',
            head_sha: PR_12200_SHA,
            head_branch: PR_12200_BRANCH,
            head_commit: { tree_id: TREE_E358 },
            head_repository: { full_name: REPO },
            created_at: '2026-12-17T22:45:00Z',
            updated_at: '2026-12-17T22:46:00Z',
          },
          {
            id: RUN_SIBLING_PASS,
            run_attempt: 1,
            path: '.github/workflows/rust-engine.yml',
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
            head_sha: PR_12200_SHA,
            head_branch: PR_12200_BRANCH,
            head_commit: { tree_id: TREE_E358 },
            head_repository: { full_name: REPO },
            created_at: '2026-12-17T22:42:00Z',
            updated_at: '2026-12-17T22:44:00Z',
          },
        );
      };
      const rVetoMono = await decideAndDispatch(makeDeps(stateVetoMono), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        joinPollMs: 5,
        joinTimeoutMs: 2_000,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rVetoMono.decision).toBe('rerun');
      expect(rVetoMono.coordination_outcome).toBe('joined_then_rerun');
      expect(rVetoMono.invalidation_reason).toBe('newer_veto_run');
      expect(rVetoMono.dispatched).toBe(true);
      expect(rVetoMono.actual_compute_avoided.jobs).toBe(0);
    });
  });

  test('11. Pass 1 review hardening: active failing job vetoes reuse, NTP clock skew tolerated in live mode, partial rerun >24h carried job fails freshness, test.yml macOS cells required, cross-head PR failure vetoes shadow reuse, and permanent pre-push hook error fails fast', async () => {
    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      const RUN_ACTIVE_FAIL = 99_000_000_060;
      const stateActiveFail = makePositiveRustState();
      stateActiveFail.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_ACTIVE_FAIL,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'in_progress',
        conclusion: null,
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:40:00Z',
        updated_at: '2026-12-17T22:42:00Z',
      });
      stateActiveFail.jobsByRun[`${RUN_ACTIVE_FAIL}:1`] = [
        { name: 'Format, clippy, unit tests, cargo-deny', status: 'completed', conclusion: 'failure' },
        { name: 'Addon and Bun smoke / darwin-arm64', status: 'in_progress', conclusion: null },
      ];
      const rActiveFail = await decideAndDispatch(makeDeps(stateActiveFail), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rActiveFail.decision).toBe('rerun');
      expect(rActiveFail.invalidation_reason).toBe('failed_aggregate');
      expect(rActiveFail.dispatched).toBe(true);

      const stateSkew = makePositiveRustState();
      const rSkew = await decideAndDispatch(makeDeps(stateSkew), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:30:13Z'),
      });
      expect(rSkew.decision).toBe('reuse');

      const statePartialStale = makePositiveRustState();
      const staleJobs = makeRustEngineJobs('2026-12-17T21:58:36Z');
      staleJobs.find(j => j.name === 'Format, clippy, unit tests, cargo-deny')!.completed_at = '2026-12-16T20:00:00Z';
      statePartialStale.jobsByRun[`${RUN_RUST_SHADOW}:1`] = staleJobs;
      const rPartialStale = await decideAndDispatch(makeDeps(statePartialStale), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rPartialStale.decision).toBe('rerun');
      expect(rPartialStale.invalidation_reason).toBe('stale_over_24h');

      const stateCrossPrVeto = makePositiveRustState();
      stateCrossPrVeto.refs['gbrain-train/d3-next-shadow'] = SHADOW_SHA_E358;
      stateCrossPrVeto.runsByWorkflow['rust-engine.yml']!.unshift({
        id: 99_000_000_065,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'failure',
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:40:00Z',
        updated_at: '2026-12-17T22:45:00Z',
      });
      const rCrossPr = await decideAndDispatch(makeDeps(stateCrossPrVeto), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: 'gbrain-train/d3-next-shadow',
        expectedSha: SHADOW_SHA_E358,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rCrossPr.decision).toBe('rerun');
      expect(rCrossPr.invalidation_reason).toBe('newer_veto_run');
    });

    await withBareRemoteTwoWorkers(async ({ workerA }) => {
      const hookPath = join(workerA, '.git/hooks/pre-push');
      const { writeFileSync, chmodSync } = await import('node:fs');
      writeFileSync(hookPath, '#!/bin/sh\necho "custom policy blocked" >&2\nexit 1\n', 'utf8');
      chmodSync(hookPath, 0o755);
      const storeA = gitRefCasLeaseStore({ cwd: workerA });
      let sleepCalls = 0;
      await expect(
        storeA.acquire({
          repo: REPO,
          workflow: 'rust-engine.yml',
          tree: TREE_E358,
          headSha: SHADOW_SHA_E358,
          timeoutMs: 10_000,
          pollMs: 50,
          ttlMs: 5_000,
          workerHost: 'machine-a',
          threadId: 'GBRA-1741',
          nowFn: Date.now,
          sleepFn: async ms => {
            sleepCalls += 1;
            await Bun.sleep(ms);
          },
        }),
      ).rejects.toThrow(/custom policy blocked/);
      expect(sleepCalls).toBe(0);
    });

    // 11g. fsLockLeaseStore.release retries cleanly when guardPath is briefly contended
    await withTempLockDir(async lockDir => {
      const { existsSync, writeFileSync } = await import('node:fs');
      const store = fsLockLeaseStore({ lockDir });
      const lease = await store.acquire({
        repo: REPO,
        workflow: 'rust-engine.yml',
        tree: TREE_E358,
        headSha: PR_12200_SHA,
        timeoutMs: 1_000,
        pollMs: 10,
        ttlMs: 60_000,
        workerHost: 'host-a',
        threadId: 't1',
        nowFn: Date.now,
        sleepFn: ms => Bun.sleep(ms),
      });
      const guardPath = `${lease.refOrPath}.guard`;
      writeFileSync(guardPath, '', 'utf8');
      let releasePolls = 0;
      const origSleep = Bun.sleep;
      const leaseContended = await (async () => {
        setTimeout(() => rmSync(guardPath, { force: true }), 15);
        await lease.release();
        releasePolls += 1;
        return origSleep;
      })();
      void leaseContended;
      expect(releasePolls).toBe(1);
      expect(existsSync(lease.refOrPath)).toBe(false);
    });
  });

  test('12. Final gate hardening: re-run attempt>=2 veto ordering, Phase 3 newer active failing job veto, jobs() API error fail-closed, lease expiry fencing before dispatch, and --repo path traversal rejection', async () => {
    await withTempLockDir(async lockDir => {
      const store = fsLockLeaseStore({ lockDir });

      // 12a. Re-run attempt 2 failure on older created_at run vetoes newer passing run (run_started_at ordering)
      const RUN_RERUN_FAIL = 50_100_000_001;
      const stateRerun = makePositiveRustState();
      stateRerun.runsByWorkflow['rust-engine.yml']!.push({
        id: RUN_RERUN_FAIL,
        run_attempt: 2,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'failure',
        head_sha: SHADOW_SHA_E358,
        head_branch: 'gbrain-train/d3-12140-12200-e3587703',
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T21:00:00Z',
        run_started_at: '2026-12-17T22:40:00Z',
        updated_at: '2026-12-17T22:45:00Z',
      });
      const rRerun = await decideAndDispatch(makeDeps(stateRerun), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rRerun.decision).toBe('rerun');
      expect(rRerun.invalidation_reason).toBe('failed_aggregate');

      // 12b. Phase 3 vetoes green joinedFinal if a strictly newer active run on same tree already has a failed job
      const RUN_JOIN_GREEN = 99_000_000_070;
      const RUN_NEWER_ACT_FAIL = 99_000_000_071;
      const stateP3ActVeto = makePositiveRustState();
      stateP3ActVeto.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_JOIN_GREEN,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      stateP3ActVeto.onRunById = async () => {
        const jg = stateP3ActVeto.runsByWorkflow['rust-engine.yml']!.find(r => r.id === RUN_JOIN_GREEN)!;
        jg.status = 'completed';
        jg.conclusion = 'success';
        stateP3ActVeto.jobsByRun[`${RUN_JOIN_GREEN}:1`] = makeRustEngineJobs('2026-12-17T22:15:00Z');
        stateP3ActVeto.artifactsByRun[`${RUN_JOIN_GREEN}:rust-engine-tree`] = {
          value: makeRustTreeArtifact(RUN_JOIN_GREEN, SHADOW_SHA_E358, TREE_E358),
        };
        stateP3ActVeto.runsByWorkflow['rust-engine.yml']!.unshift({
          id: RUN_NEWER_ACT_FAIL,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:45:00Z',
          updated_at: '2026-12-17T22:46:00Z',
        });
        stateP3ActVeto.jobsByRun[`${RUN_NEWER_ACT_FAIL}:1`] = [
          { name: 'Format, clippy, unit tests, cargo-deny', status: 'completed', conclusion: 'failure' },
          { name: 'Addon and Bun smoke / darwin-arm64', status: 'in_progress', conclusion: null },
        ];
      };
      const rP3Act = await decideAndDispatch(makeDeps(stateP3ActVeto), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        joinPollMs: 5,
        joinTimeoutMs: 2_000,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rP3Act.decision).toBe('rerun');
      expect(rP3Act.coordination_outcome).toBe('joined_then_rerun');
      expect(rP3Act.invalidation_reason).toBe('newer_veto_run');
      expect(rP3Act.actual_compute_avoided.jobs).toBe(0);

      // 12c. Lease expiry fencing before deps.dispatch() refuses un-fenced dispatch
      let fakeNow = Date.parse('2026-12-17T22:47:35Z');
      const stateFence = makePositiveRustState();
      stateFence.runsByWorkflow['rust-engine.yml'] = [];
      const baseDeps = makeDeps(stateFence);
      const slowDeps: DedupDeps = {
        ...baseDeps,
        async recentRuns(wf) {
          fakeNow += 5_000;
          return baseDeps.recentRuns(wf);
        },
      };
      await expect(
        decideAndDispatch(slowDeps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: store,
          lockTtlMs: 1_000,
          nowFn: () => fakeNow,
          dispatchVisibilityWaitMs: 0,
        }),
      ).rejects.toThrow(/lease expired before dispatch/);
      expect(stateFence.dispatches).toHaveLength(0);

      // 12d. CLI rejects '..' path traversal in --repo
      const badRepo = Bun.spawnSync(
        ['bun', 'scripts/ci-dispatch-dedup.ts', '--repo', '../..', '--workflow', 'rust-engine.yml', '--ref', PR_12200_BRANCH, '--shadow'],
        { cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' },
      );
      expect(badRepo.exitCode).toBe(2);
      expect(badRepo.stderr.toString()).toContain('invalid --repo');

      // 12e. deps.jobs() API error in isActiveRunEligibleToJoin fails closed (propagates, dispatches 0 times)
      const RUN_ACT_ERR = 99_000_000_072;
      const stateActErr = makePositiveRustState();
      stateActErr.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_ACT_ERR,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'in_progress',
        conclusion: null,
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:45:00Z',
        updated_at: '2026-12-17T22:46:00Z',
      });
      const baseActDeps = makeDeps(stateActErr);
      const errActDeps: DedupDeps = {
        ...baseActDeps,
        async jobs(runId, attempt) {
          if (runId === RUN_ACT_ERR) throw new Error('HTTP 503 Service Unavailable');
          return baseActDeps.jobs(runId, attempt);
        },
      };
      await expect(
        decideAndDispatch(errActDeps, {
          repo: REPO,
          workflow: 'rust-engine.yml',
          ref: PR_12200_BRANCH,
          expectedSha: PR_12200_SHA,
          expectedBase: MASTER_SHA,
          mode: 'execute',
          leaseStore: store,
          dispatchVisibilityWaitMs: 0,
          nowMs: Date.parse('2026-12-17T22:47:35Z'),
        }),
      ).rejects.toThrow(/503/);
      expect(stateActErr.dispatches).toHaveLength(0);

      // 12f. Newer pruned-commit completed/success run with a failing job on rust-engine.yml MUST veto older passing run (Phase 1)
      const RUN_PRUNED_FAIL = 99_000_000_076;
      const PRUNED_SHADOW_SHA = 'deadbeef00000000000000000000000000000001';
      const stateVetoMono = makePositiveRustState();
      stateVetoMono.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_PRUNED_FAIL,
        run_attempt: 1,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
        head_sha: PRUNED_SHADOW_SHA,
        head_branch: 'gbrain-train/d3-pruned-shadow',
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:40:00Z',
        updated_at: '2026-12-17T22:45:00Z',
      });
      stateVetoMono.jobsByRun[`${RUN_PRUNED_FAIL}:1`] = [
        { name: 'rust-engine-tree', status: 'completed', conclusion: 'success' },
        { name: 'optional-continue-on-error', status: 'completed', conclusion: 'failure' },
      ];
      const rVetoMono = await decideAndDispatch(makeDeps(stateVetoMono), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'shadow',
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rVetoMono.decision).toBe('rerun');
      expect(rVetoMono.invalidation_reason).toBe('failed_aggregate');

      // 12i. Phase 3 refreshes joinedFinal inside lease2 so attempt-1 success superseded by failed attempt 2 fails closed
      const RUN_JOIN_ATTEMPT2 = 99_000_000_077;
      const stateAtt2 = makePositiveRustState();
      stateAtt2.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_JOIN_ATTEMPT2,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:40:05Z',
        },
      ];
      stateAtt2.jobsByRun[`${RUN_JOIN_ATTEMPT2}:1`] = makeRustEngineJobs('2026-12-17T22:15:00Z');
      stateAtt2.artifactsByRun[`${RUN_JOIN_ATTEMPT2}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_JOIN_ATTEMPT2, SHADOW_SHA_E358, TREE_E358),
      };
      let phase2Done = false;
      stateAtt2.onRunById = async () => {
        const r = stateAtt2.runsByWorkflow['rust-engine.yml']![0]!;
        r.status = 'completed';
        r.conclusion = 'success';
        phase2Done = true;
      };
      const baseAtt2 = makeDeps(stateAtt2);
      const depsAtt2: DedupDeps = {
        ...baseAtt2,
        async recentRuns(wf) {
          if (phase2Done) {
            const r = stateAtt2.runsByWorkflow['rust-engine.yml']![0]!;
            r.run_attempt = 2;
            r.status = 'completed';
            r.conclusion = 'failure';
            r.run_started_at = '2026-12-17T22:46:30Z';
          }
          return baseAtt2.recentRuns(wf);
        },
      };
      const rAtt2 = await decideAndDispatch(depsAtt2, {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        joinPollMs: 5,
        joinTimeoutMs: 2_000,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rAtt2.decision).toBe('rerun');
      expect(rAtt2.coordination_outcome).toBe('joined_then_rerun');
      expect(rAtt2.invalidation_reason).toBe('joined_run_failed_or_cancelled');
      expect(rAtt2.actual_compute_avoided.jobs).toBe(0);

      // 12j. Same-ref join timeout refuses duplicate dispatch so cancel-in-progress never cancels active run
      const RUN_SAME_REF_SLOW = 99_000_000_078;
      const stateSameRefTimeout = makePositiveRustState();
      stateSameRefTimeout.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_SAME_REF_SLOW,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:45:00Z',
        },
      ];
      stateSameRefTimeout.jobsByRun[`${RUN_SAME_REF_SLOW}:1`] = [
        { name: 'Format, clippy, unit tests, cargo-deny', status: 'in_progress', conclusion: null },
      ];
      let fakeToNow = Date.parse('2026-12-17T22:47:35Z');
      const rSameRefTo = await decideAndDispatch(makeDeps(stateSameRefTimeout), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        joinPollMs: 5,
        joinTimeoutMs: 10,
        nowFn: () => fakeToNow,
        sleepFn: async ms => {
          fakeToNow += ms;
        },
        dispatchVisibilityWaitMs: 0,
      });
      expect(rSameRefTo.refused).toBe(true);
      expect(rSameRefTo.dispatched).toBe(false);
      expect(rSameRefTo.invalidation_reason).toBe('join_wait_timeout');
      expect(stateSameRefTimeout.dispatches).toHaveLength(0);

      // 12k. leaseRefFor rejects non-SHA tree traversal
      expect(() => leaseRefFor('rust-engine.yml', '../../heads/master')).toThrow(/invalid tree SHA/i);

      // 12l. Newer same-head workflow_dispatch recovery on liveHeadSha is NOT blocked/cancelled by older failed PR run
      const RUN_RECOVERY_DISP = 99_000_000_079;
      const stateRecovery = makePositiveRustState();
      stateRecovery.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_RECOVERY_DISP,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'in_progress',
          conclusion: null,
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:46:00Z',
          updated_at: '2026-12-17T22:46:10Z',
        },
        {
          id: RUN_TEST_PR_FAIL,
          run_attempt: 1,
          path: '.github/workflows/rust-engine.yml',
          event: 'pull_request',
          status: 'completed',
          conclusion: 'failure',
          head_sha: PR_12200_SHA,
          head_branch: PR_12200_BRANCH,
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T22:40:00Z',
          updated_at: '2026-12-17T22:42:00Z',
        },
      ];
      stateRecovery.jobsByRun[`${RUN_RECOVERY_DISP}:1`] = [
        { name: 'Format, clippy, unit tests, cargo-deny', status: 'in_progress', conclusion: null },
      ];
      const rRec = await decideAndDispatch(makeDeps(stateRecovery), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'shadow',
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rRec.decision).toBe('join');
      expect(rRec.joined_run_id).toBe(RUN_RECOVERY_DISP);

      // 12m. Partial re-run (run_attempt=2) passing run with carried-over shards is NEVER reused in v1
      const RUN_PARTIAL_RERUN = 99_000_000_080;
      const statePartial = makePositiveRustState();
      statePartial.runsByWorkflow['rust-engine.yml'] = [
        {
          id: RUN_PARTIAL_RERUN,
          run_attempt: 2,
          path: '.github/workflows/rust-engine.yml',
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
          head_sha: SHADOW_SHA_E358,
          head_branch: 'gbrain-train/d3-12140-12200-e3587703',
          head_commit: { tree_id: TREE_E358 },
          head_repository: { full_name: REPO },
          created_at: '2026-12-17T21:00:00Z',
          run_started_at: '2026-12-17T22:30:00Z',
          updated_at: '2026-12-17T22:34:00Z',
        },
      ];
      statePartial.jobsByRun[`${RUN_PARTIAL_RERUN}:2`] = makeRustEngineJobs('2026-12-17T22:15:00Z');
      statePartial.artifactsByRun[`${RUN_PARTIAL_RERUN}:rust-engine-tree`] = {
        value: makeRustTreeArtifact(RUN_PARTIAL_RERUN, SHADOW_SHA_E358, TREE_E358),
      };
      const rPartial = await decideAndDispatch(makeDeps(statePartial), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'shadow',
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rPartial.decision).toBe('rerun');
      expect(rPartial.invalidation_reason).toBe('newer_veto_run');

      // 12n. Active partial re-run (run_attempt=2, in_progress) MUST veto older passing run on same tree
      const RUN_ACT_ATT2 = 99_000_000_081;
      const stateActAtt2 = makePositiveRustState();
      stateActAtt2.runsByWorkflow['rust-engine.yml']!.unshift({
        id: RUN_ACT_ATT2,
        run_attempt: 2,
        path: '.github/workflows/rust-engine.yml',
        event: 'workflow_dispatch',
        status: 'in_progress',
        conclusion: null,
        head_sha: PR_12200_SHA,
        head_branch: PR_12200_BRANCH,
        head_commit: { tree_id: TREE_E358 },
        head_repository: { full_name: REPO },
        created_at: '2026-12-17T22:10:00Z',
        run_started_at: '2026-12-17T22:40:00Z',
        updated_at: '2026-12-17T22:41:00Z',
      });
      stateActAtt2.jobsByRun[`${RUN_ACT_ATT2}:2`] = [
        { name: 'Format, clippy, unit tests, cargo-deny', status: 'in_progress', conclusion: null },
      ];
      const rActAtt2 = await decideAndDispatch(makeDeps(stateActAtt2), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'shadow',
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rActAtt2.decision).toBe('rerun');
      expect(rActAtt2.invalidation_reason).toBe('newer_veto_run');

      // 12o. Target branch head advancing during artifact download MUST fail closed (refused, moved_head_or_base)
      const MOVED_HEAD_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      const MOVED_TREE_SHA = 'beefdeadbeefdeadbeefdeadbeefdeadbeefdead';
      const stateMovedHead = makePositiveRustState();
      stateMovedHead.commits[MOVED_HEAD_SHA] = { tree: MOVED_TREE_SHA, parents: [PR_12200_SHA] };
      stateMovedHead.onArtifact = () => {
        stateMovedHead.refs[PR_12200_BRANCH] = MOVED_HEAD_SHA;
      };
      const rMovedHead = await decideAndDispatch(makeDeps(stateMovedHead), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rMovedHead.refused).toBe(true);
      expect(rMovedHead.decision).toBe('rerun');
      expect(rMovedHead.coordination_outcome).toBe('refused');
      expect(rMovedHead.invalidation_reason).toBe('moved_head_or_base');
      expect(rMovedHead.source_run_url).toBeNull();
      expect(rMovedHead.pregate_clear_hint).toBeNull();
      expect(rMovedHead.actual_compute_avoided.jobs).toBe(0);
      expect(rMovedHead.dispatched).toBe(false);
      expect(stateMovedHead.dispatches).toHaveLength(0);

      // 12p. Expected base branch advancing during artifact download MUST fail closed (refused, moved_head_or_base)
      const MOVED_BASE_SHA = 'cafebabecafebabecafebabecafebabecafebabe';
      const stateMovedBase = makePositiveRustState();
      stateMovedBase.onArtifact = () => {
        stateMovedBase.refs.master = MOVED_BASE_SHA;
      };
      const rMovedBase = await decideAndDispatch(makeDeps(stateMovedBase), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        expectedSha: PR_12200_SHA,
        expectedBase: MASTER_SHA,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rMovedBase.refused).toBe(true);
      expect(rMovedBase.decision).toBe('rerun');
      expect(rMovedBase.coordination_outcome).toBe('refused');
      expect(rMovedBase.invalidation_reason).toBe('moved_head_or_base');
      expect(rMovedBase.source_run_url).toBeNull();
      expect(rMovedBase.pregate_clear_hint).toBeNull();
      expect(rMovedBase.actual_compute_avoided.jobs).toBe(0);
      expect(rMovedBase.dispatched).toBe(false);
      expect(stateMovedBase.dispatches).toHaveLength(0);

      // 12q. Same-tree head move during artifact download without expectedSha MUST also refuse fail-closed
      const SAME_TREE_MOVED_SHA = '1122334455667788990011223344556677889900';
      const stateSameTreeMove = makePositiveRustState();
      stateSameTreeMove.commits[SAME_TREE_MOVED_SHA] = { tree: TREE_E358, parents: [PR_12200_SHA] };
      stateSameTreeMove.onArtifact = () => {
        stateSameTreeMove.refs[PR_12200_BRANCH] = SAME_TREE_MOVED_SHA;
      };
      const rSameTreeMove = await decideAndDispatch(makeDeps(stateSameTreeMove), {
        repo: REPO,
        workflow: 'rust-engine.yml',
        ref: PR_12200_BRANCH,
        mode: 'execute',
        leaseStore: store,
        dispatchVisibilityWaitMs: 0,
        nowMs: Date.parse('2026-12-17T22:47:35Z'),
      });
      expect(rSameTreeMove.refused).toBe(true);
      expect(rSameTreeMove.decision).toBe('rerun');
      expect(rSameTreeMove.coordination_outcome).toBe('refused');
      expect(rSameTreeMove.invalidation_reason).toBe('moved_head_or_base');
      expect(rSameTreeMove.source_run_url).toBeNull();
      expect(rSameTreeMove.pregate_clear_hint).toBeNull();
      expect(rSameTreeMove.actual_compute_avoided.jobs).toBe(0);
      expect(rSameTreeMove.dispatched).toBe(false);
      expect(stateSameTreeMove.dispatches).toHaveLength(0);
    });
  });
});

describe('PR scope rust-engine dedup (evaluatePrScopeDedup + rust-engine.yml graph)', () => {
  const TREE_4C17 = '4c17a16a0e04d6bc7f74cb541662b9edc6cef2ec';
  const WF_BLOB_492A = '492a92008c56e07638e0ffb1a62404d92b505df6';
  const FORECAST_SHA = '9ab6c20ebab53f3e4cf7c6f753dfd33a22fbdd01';
  const PR_SHA = '205df7a264c8a674f0231c15858700897ea7d2a2';
  const BASE_SHA = 'ba945cfd5e5971b1c2c7a557fea8933ba17d39be';
  const RUN_FORECAST_12352 = 50_307_289_984;

  function makePrScopeDeps(overrides: {
    runs?: DedupRun[];
    headRuns?: DedupRun[];
    jobsByRun?: Record<number, DedupJob[]>;
    artifact?: Record<string, unknown> | null;
    prFiles?: { files: string[]; complete: boolean };
    prState?: { headSha: string; baseSha: string; baseRef: string; headRepo: string | null };
    branchHead?: string;
    wfBlobBySha?: Record<string, string | null>;
    onRunById?: (runId: number, call: number) => DedupRun;
  } = {}): DedupDeps {
    const defaultRun: DedupRun = {
      id: RUN_FORECAST_12352,
      run_attempt: 1,
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      head_sha: FORECAST_SHA,
      head_branch: 'gbrain-train/d1-12352-4c17a16a',
      path: '.github/workflows/rust-engine.yml',
      created_at: '2026-12-18T13:41:21Z',
      updated_at: '2026-12-18T14:06:31Z',
      head_repository: { full_name: REPO },
    };
    const runs = overrides.runs ?? [defaultRun];
    const headRuns = overrides.headRuns ?? [];
    const jobsByRun: Record<number, DedupJob[]> = overrides.jobsByRun ?? {
      [RUN_FORECAST_12352]: makeRustEngineJobs('2026-12-18T13:41:21Z'),
    };
    const defaultArtifact: Record<string, unknown> = {
      ...makeRustTreeArtifact(RUN_FORECAST_12352, FORECAST_SHA, TREE_4C17),
      workflow_blob_sha: WF_BLOB_492A,
      sccache: 'on',
      linux_image_version: '20261214.36.1',
      macos_image_version: '20261215.0569.1',
    };
    const artifactVal = overrides.artifact === undefined ? defaultArtifact : overrides.artifact;
    const commits: Record<string, { tree: string; parents: string[] }> = {
      [FORECAST_SHA]: { tree: TREE_4C17, parents: [BASE_SHA] },
      [PR_SHA]: { tree: TREE_4C17, parents: [BASE_SHA] },
    };
    let runByIdCalls = 0;

    return {
      async branchHead() {
        return overrides.branchHead ?? BASE_SHA;
      },
      async commit(sha) {
        const c = commits[sha];
        if (!c) throw new Error(`unknown commit ${sha}`);
        return c;
      },
      async runsForHead() {
        return headRuns;
      },
      async recentRuns() {
        return runs;
      },
      async runById(runId) {
        runByIdCalls += 1;
        if (overrides.onRunById) return overrides.onRunById(runId, runByIdCalls);
        const found = runs.find(r => r.id === runId);
        if (!found) throw new Error(`unknown run ${runId}`);
        return found;
      },
      async jobs(runId) {
        return jobsByRun[runId] ?? [];
      },
      async artifact() {
        return artifactVal ? { value: artifactVal } : { reason: 'missing' };
      },
      async dispatch() {
        throw new Error('evaluatePrScopeDedup must never dispatch');
      },
      async fileBlobSha(_path, refSha) {
        if (overrides.wfBlobBySha && Object.hasOwn(overrides.wfBlobBySha, refSha)) {
          return overrides.wfBlobBySha[refSha] ?? null;
        }
        return WF_BLOB_492A;
      },
      async prFiles() {
        return overrides.prFiles ?? { files: ['src/core/decide-proposals.ts', 'test/decide-proposals.test.ts'], complete: true };
      },
      async prState() {
        return overrides.prState ?? { headSha: PR_SHA, baseSha: BASE_SHA, baseRef: 'master', headRepo: REPO };
      },
    };
  }

  test('1. Shadow default skips 0 jobs, active mode skips Linux while keeping macOS fresh on unverified/mismatched ImageVersion', async () => {
    const deps = makePrScopeDeps();
    const baseOpts = {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      sccache: 'on',
      linuxImageVersion: '20261214.36.1',
      scopeMacos: true,
      nowMs: Date.parse('2026-12-18T14:20:00Z'),
    };

    // Shadow mode: observes reuse hit, skips 0 jobs
    const shadow = await evaluatePrScopeDedup(deps, { ...baseOpts, prDedupMode: 'shadow' });
    expect(shadow.schema).toBe(PR_SCOPE_SCHEMA_VERSION);
    expect(shadow.decision).toBe('reuse');
    expect(shadow.coordination_outcome).toBe('reused_completed');
    expect(shadow.reused_linux).toBe(false);
    expect(shadow.reused_macos).toBe(false);
    expect(shadow.would_reuse_linux).toBe(true);
    expect(shadow.would_reuse_macos).toBe(false);
    expect(shadow.effective_targets).toBe('');
    expect(shadow.source_run_id).toBe(RUN_FORECAST_12352);
    expect(shadow.source_macos_image_version).toBe('20261215.0569.1');

    // Active skip-only mode from ubuntu-latest (no macOS ImageVersion known): reuses Linux only, runs darwin-arm64 fresh
    const activeLinuxOnly = await evaluatePrScopeDedup(deps, { ...baseOpts, prDedupMode: 'skip-only' });
    expect(activeLinuxOnly.decision).toBe('reuse');
    expect(activeLinuxOnly.reused_linux).toBe(true);
    expect(activeLinuxOnly.reused_macos).toBe(false);
    expect(activeLinuxOnly.effective_targets).toBe('[{"target":"darwin-arm64"}]');

    // macOS runner image patch drift (20261215.0569.1 vs 20261207.0551.1): MUST NOT reuse macOS despite <24h TTL
    const macDrift = await evaluatePrScopeDedup(deps, {
      ...baseOpts,
      prDedupMode: 'skip-only',
      macosImageVersion: '20261207.0551.1',
    });
    expect(macDrift.reused_linux).toBe(true);
    expect(macDrift.reused_macos).toBe(false);
    expect(macDrift.effective_targets).toBe('[{"target":"darwin-arm64"}]');

    // Exact macOS ImageVersion match: reuses both platforms
    const macExact = await evaluatePrScopeDedup(deps, {
      ...baseOpts,
      prDedupMode: 'skip-only',
      macosImageVersion: '20261215.0569.1',
    });
    expect(macExact.reused_linux).toBe(true);
    expect(macExact.reused_macos).toBe(true);
    expect(macExact.effective_targets).toBe('');

    // Linux runner image mismatch: fails closed completely (0 jobs skipped)
    const linuxDrift = await evaluatePrScopeDedup(deps, {
      ...baseOpts,
      prDedupMode: 'skip-only',
      linuxImageVersion: '20261216.01.1',
    });
    expect(linuxDrift.decision).toBe('rerun');
    expect(linuxDrift.reused_linux).toBe(false);
    expect(linuxDrift.reused_macos).toBe(false);
    expect(linuxDrift.rejected.some(r => r.reason === 'runner_image_mismatch')).toBe(true);
  });

  test('2. In-flight join handles shadow, skip-only, verified join, and records exact failed_join_latency_penalty_ms on failure/cancel/timeout/drift', async () => {
    const inFlightRun: DedupRun = {
      id: RUN_FORECAST_12352,
      run_attempt: 1,
      event: 'workflow_dispatch',
      status: 'in_progress',
      conclusion: null,
      head_sha: FORECAST_SHA,
      head_branch: 'gbrain-train/d1-12352-4c17a16a',
      path: '.github/workflows/rust-engine.yml',
      created_at: '2026-12-18T13:41:21Z',
      updated_at: '2026-12-18T13:42:00Z',
      head_repository: { full_name: REPO },
    };
    const baseOpts = {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      linuxImageVersion: '20261214.36.1',
      joinPollMs: 1_000,
      joinTimeoutMs: 5_000,
    };

    // Shadow mode detects join without waiting and skips 0 jobs
    const shadowJoin = await evaluatePrScopeDedup(makePrScopeDeps({ runs: [inFlightRun] }), {
      ...baseOpts,
      prDedupMode: 'shadow',
    });
    expect(shadowJoin.decision).toBe('join');
    expect(shadowJoin.coordination_outcome).toBe('joined_inflight_shadow');
    expect(shadowJoin.join_waited_ms).toBe(0);
    expect(shadowJoin.reused_linux).toBe(false);

    // skip-only mode does not wait on in-flight run
    const skipOnly = await evaluatePrScopeDedup(makePrScopeDeps({ runs: [inFlightRun] }), {
      ...baseOpts,
      prDedupMode: 'skip-only',
    });
    expect(skipOnly.decision).toBe('rerun');
    expect(skipOnly.invalidation_reason).toBe('in_flight_not_completed');
    expect(skipOnly.join_waited_ms).toBe(0);

    // join mode: completes green and passes post-completion verification -> 0 failed-join penalty
    let tOk = Date.parse('2026-12-18T14:14:00Z');
    const runsOk: DedupRun[] = [{ ...inFlightRun }];
    const depsOk = makePrScopeDeps({
      runs: runsOk,
      onRunById: (_id, call) => {
        if (call >= 2) {
          runsOk[0] = { ...inFlightRun, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
          return runsOk[0];
        }
        return inFlightRun;
      },
    });
    const joinOk = await evaluatePrScopeDedup(depsOk, {
      ...baseOpts,
      prDedupMode: 'join',
      nowFn: () => tOk,
      sleepFn: async ms => { tOk += ms; },
    });
    expect(joinOk.decision).toBe('join');
    expect(joinOk.coordination_outcome).toBe('joined_inflight_verified');
    expect(joinOk.reused_linux).toBe(true);
    expect(joinOk.reused_macos).toBe(false);
    expect(joinOk.join_waited_ms).toBe(2_000);
    expect(joinOk.failed_join_latency_penalty_ms).toBe(0);

    // join mode: forecast fails after 3s wait -> joined_then_rerun with failed_join_latency_penalty_ms === 3000
    let tFail = Date.parse('2026-12-18T14:14:00Z');
    const depsFail = makePrScopeDeps({
      runs: [inFlightRun],
      onRunById: (_id, call) =>
        call >= 3 ? { ...inFlightRun, status: 'completed', conclusion: 'failure' } : inFlightRun,
    });
    const joinFail = await evaluatePrScopeDedup(depsFail, {
      ...baseOpts,
      prDedupMode: 'join',
      nowFn: () => tFail,
      sleepFn: async ms => { tFail += ms; },
    });
    expect(joinFail.decision).toBe('rerun');
    expect(joinFail.coordination_outcome).toBe('joined_then_rerun');
    expect(joinFail.invalidation_reason).toBe('joined_run_failed_or_cancelled');
    expect(joinFail.reused_linux).toBe(false);
    expect(joinFail.join_waited_ms).toBe(3_000);
    expect(joinFail.failed_join_latency_penalty_ms).toBe(3_000);

    // join mode: timeout -> joined_then_rerun with failed_join_latency_penalty_ms === joinTimeoutMs
    let tTo = Date.parse('2026-12-18T14:14:00Z');
    const joinTimeout = await evaluatePrScopeDedup(makePrScopeDeps({ runs: [inFlightRun] }), {
      ...baseOpts,
      prDedupMode: 'join',
      nowFn: () => tTo,
      sleepFn: async ms => { tTo += ms; },
    });
    expect(joinTimeout.decision).toBe('rerun');
    expect(joinTimeout.coordination_outcome).toBe('joined_then_rerun');
    expect(joinTimeout.invalidation_reason).toBe('join_wait_timeout');
    expect(joinTimeout.failed_join_latency_penalty_ms).toBe(5_000);
  });

  test('3. Hard fail-closed negative controls: kill switch, protected workflows, forks, self-mod blocklist, master drift, workflow blob drift, and outputs writer', async () => {
    const baseOpts = {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      linuxImageVersion: '20261214.36.1',
      prDedupMode: 'skip-only' as const,
      nowMs: Date.parse('2026-12-18T14:20:00Z'),
    };

    const off = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, prDedupMode: 'off' });
    expect(off.invalidation_reason).toBe('kill_switch_disabled');
    expect(off.reused_linux).toBe(false);

    const killed = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, dedupDisabled: true });
    expect(killed.invalidation_reason).toBe('kill_switch_disabled');
    expect(killed.reused_linux).toBe(false);

    for (const wf of ['test.yml', 'e2e.yml', 'rust-addon-required.yml', 'fix-wave-gate.yml']) {
      const prot = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, workflow: wf });
      expect(prot.refused, wf).toBe(true);
      expect(prot.invalidation_reason, wf).toBe('protected_workflow');
    }

    const fork = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, headRepo: 'contributor/gbrain' });
    expect(fork.refused).toBe(true);
    expect(fork.invalidation_reason).toBe('fork_run_untrusted');

    for (const blocked of ['.github/workflows/rust-engine.yml', 'scripts/ci-dispatch-dedup.ts', '.gstack/pregate.json']) {
      expect((SELF_MOD_BLOCKLIST as readonly string[]).includes(blocked)).toBe(true);
      const sm = await evaluatePrScopeDedup(makePrScopeDeps({ prFiles: { files: ['src/foo.ts', blocked], complete: true } }), baseOpts);
      expect(sm.refused, blocked).toBe(true);
      expect(sm.invalidation_reason, blocked).toBe('self_modification_blocklist');
    }

    const incompleteFiles = await evaluatePrScopeDedup(makePrScopeDeps({ prFiles: { files: [], complete: false } }), baseOpts);
    expect(incompleteFiles.refused).toBe(true);
    expect(incompleteFiles.invalidation_reason).toBe('self_modification_blocklist');

    const treeDrift = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, checkoutTree: 'f'.repeat(40) });
    expect(treeDrift.invalidation_reason).toBe('checkout_tree_mismatch');
    expect(treeDrift.reused_linux).toBe(false);

    const wfDrift = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, workflowBlobSha: 'a'.repeat(40) });
    expect(wfDrift.decision).toBe('rerun');
    expect(wfDrift.rejected.some(r => r.reason === 'workflow_definition_mismatch')).toBe(true);

    const sccacheDrift = await evaluatePrScopeDedup(makePrScopeDeps(), { ...baseOpts, sccache: 'off' });
    expect(sccacheDrift.decision).toBe('rerun');
    expect(sccacheDrift.rejected.some(r => r.reason === 'toolchain_env_mismatch')).toBe(true);

    const movedBase = await evaluatePrScopeDedup(makePrScopeDeps({ branchHead: '9'.repeat(40) }), baseOpts);
    expect(movedBase.invalidation_reason).toBe('moved_head_or_base');

    // writePrScopeOutputs emits valid GitHub Actions outputs + summary
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-pr-dedup-out-'));
    try {
      const ghOut = join(tmp, 'github_output');
      const ghSum = join(tmp, 'summary.md');
      const res = await evaluatePrScopeDedup(makePrScopeDeps(), baseOpts);
      writePrScopeOutputs(res, { githubOutput: ghOut, summary: ghSum });
      const outText = readFileSync(ghOut, 'utf8');
      expect(outText).toContain('reused_linux=true');
      expect(outText).toContain('reused_macos=false');
      expect(outText).toContain('effective_targets=[{"target":"darwin-arm64"}]');
      expect(outText).toContain('failed_join_latency_penalty_ms=0');
      expect(readFileSync(ghSum, 'utf8')).toContain('PR Rust Engine Deduplication (skip-only)');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('4. rust-engine.yml workflow graph defaults to shadow, preserves workflow_dispatch/push/fail-closed execution, and never lets rust-engine-reused upload rust-engine-tree', () => {
    const wfPath = join(import.meta.dir, '../../.github/workflows/rust-engine.yml');
    const wf = loadYaml(readFileSync(wfPath, 'utf8')) as {
      jobs: Record<string, { if?: string; needs?: string | string[]; steps?: Array<{ name?: string; uses?: string; env?: Record<string, string>; with?: Record<string, unknown> }> }>;
    };

    const evalIf = (expr: string, ctx: Record<string, unknown>) => {
      const jsExpr = expr
        .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
        .replace(/needs\.([\w-]+)\./g, (_, j: string) => `needs[${JSON.stringify(j)}].`)
        .replace(/github\.event\.pull_request\.head\.repo\.full_name/g, '(github.event?.pull_request?.head?.repo?.full_name ?? null)');
      return Boolean(runInNewContext(jsExpr, { cancelled: () => false, ...ctx }, { timeout: 100 }));
    };

    // Default mode in reuse-join must be 'shadow'
    const dedupStep = wf.jobs['reuse-join']!.steps!.find(s => s.name === 'Evaluate PR rust-engine dedup')!;
    expect(dedupStep.env?.PR_DEDUP_MODE).toBe("${{ vars.GBRAIN_PR_RUST_DEDUP_MODE || 'shadow' }}");

    // reuse-join runs ONLY on same-repo pull_request with dedup_eligible=true and mode!=off
    const rjIf = wf.jobs['reuse-join']!.if!;
    const okScope = { result: 'success', outputs: { run: 'true', rust: 'true', macos: 'true', checks: 'true', dedup_eligible: 'true' } };
    expect(evalIf(rjIf, { github: { event_name: 'pull_request', repository: REPO, event: { pull_request: { head: { repo: { full_name: REPO } } } } }, needs: { scope: okScope }, vars: {} })).toBe(true);
    expect(evalIf(rjIf, { github: { event_name: 'pull_request', repository: REPO, event: { pull_request: { head: { repo: { full_name: 'fork/gbrain' } } } } }, needs: { scope: okScope }, vars: {} })).toBe(false);
    expect(evalIf(rjIf, { github: { event_name: 'workflow_dispatch', repository: REPO, event: {} }, needs: { scope: okScope }, vars: {} })).toBe(false);
    expect(evalIf(rjIf, { github: { event_name: 'pull_request', repository: REPO, event: { pull_request: { head: { repo: { full_name: REPO } } } } }, needs: { scope: okScope }, vars: { GBRAIN_PR_RUST_DEDUP_MODE: 'off' } })).toBe(false);
    expect(evalIf(rjIf, { github: { event_name: 'pull_request', repository: REPO, event: { pull_request: { head: { repo: { full_name: REPO } } } } }, needs: { scope: okScope }, vars: { GBRAIN_DISPATCH_DEDUP: '0' } })).toBe(false);
    expect(evalIf(rjIf, { github: { event_name: 'pull_request', repository: REPO, event: { pull_request: { head: { repo: { full_name: REPO } } } } }, needs: { scope: { ...okScope, outputs: { ...okScope.outputs, dedup_eligible: 'false' } } }, vars: {} })).toBe(false);

    // Every downstream job MUST run on workflow_dispatch (when reuse-join is skipped), on PR in shadow mode, and fail-closed when reuse-join failed
    const downstream = ['checks', 'linux-addon', 'addon', 'shadow-follow', 'shadow-follow-pg', 'keyword-goldens', 'without-rust'] as const;
    for (const j of downstream) {
      const expr = wf.jobs[j]!.if!;
      const dispatchNeeds = { scope: okScope, 'linux-addon': { result: 'success' }, 'reuse-join': { result: 'skipped', outputs: { reused_linux: '', reused_macos: '' } } };
      expect(evalIf(expr, { github: { event_name: 'workflow_dispatch' }, needs: dispatchNeeds }), `${j} workflow_dispatch`).toBe(true);
      const shadowNeeds = { scope: okScope, 'linux-addon': { result: 'success' }, 'reuse-join': { result: 'success', outputs: { reused_linux: 'false', reused_macos: 'false' } } };
      expect(evalIf(expr, { github: { event_name: 'pull_request' }, needs: shadowNeeds }), `${j} shadow PR`).toBe(true);
      const failedRjNeeds = { scope: okScope, 'linux-addon': { result: 'success' }, 'reuse-join': { result: 'failure', outputs: { reused_linux: '', reused_macos: '' } } };
      expect(evalIf(expr, { github: { event_name: 'pull_request' }, needs: failedRjNeeds }), `${j} failed reuse-join`).toBe(true);

      // Active Linux-only reuse skips Linux jobs, but addon MUST still run for darwin-arm64 when scope.macos=true & reused_macos=false
      const activeLinuxOnlyNeeds = { scope: okScope, 'linux-addon': { result: 'skipped' }, 'reuse-join': { result: 'success', outputs: { reused_linux: 'true', reused_macos: 'false' } } };
      expect(evalIf(expr, { github: { event_name: 'pull_request' }, needs: activeLinuxOnlyNeeds }), `${j} active linux-only reuse`).toBe(j === 'addon');
    }

    // rust-engine-reused NEVER uploads rust-engine-tree
    const reusedJob = wf.jobs['rust-engine-reused']!;
    const uploads = reusedJob.steps!.filter(s => s.uses?.startsWith('actions/upload-artifact@'));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.with?.name).toBe('rust-engine-reuse-receipt');
    expect(uploads[0]!.with?.name).not.toBe('rust-engine-tree');
  });

  test('5. Review hardening: post-wait veto rechecks in join mode, prFiles rename completeness, non-.ts ci-rust-* blocklist, missing sccache fail-closed, CR/LF image guard, and --as-of/--head-repo CLI guards', async () => {
    // (a) apiDedupDeps.prFiles MUST NOT let renamed files double-count past truncated pagination
    const fakeClient = {
      async request(_m: string, p: string) {
        if (p.endsWith('/pulls/123')) return { changed_files: 3 };
        return [
          { filename: 'src/b.ts', previous_filename: 'src/a.ts' },
          { filename: 'src/c.ts' },
        ];
      },
    };
    const prFilesRes = await apiDedupDeps(fakeClient as any).prFiles!(123);
    expect(prFilesRes.complete).toBe(false);

    // (b) Non-.ts scripts/ci-rust-* evidence files are self-modification blocklisted
    expect(isSelfModBlockedPath('scripts/ci-rust-test-runner.py')).toBe(true);
    expect(isSelfModBlockedPath('scripts/ci-rust-source-classes.json')).toBe(true);
    const smPy = await evaluatePrScopeDedup(
      makePrScopeDeps({ prFiles: { files: ['scripts/ci-rust-test-runner.py'], complete: true } }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'skip-only',
        nowMs: Date.parse('2026-12-18T14:20:00Z'),
      },
    );
    expect(smPy.refused).toBe(true);
    expect(smPy.invalidation_reason).toBe('self_modification_blocklist');

    // (c) Post-wait veto in join mode: a newer failed run appearing during join wait MUST reject reuse with joined_then_rerun
    const inFlightRun: DedupRun = {
      id: RUN_FORECAST_12352,
      run_attempt: 1,
      event: 'workflow_dispatch',
      status: 'in_progress',
      conclusion: null,
      head_sha: FORECAST_SHA,
      head_branch: 'gbrain-train/d1-12352-4c17a16a',
      path: '.github/workflows/rust-engine.yml',
      created_at: '2026-12-18T13:41:21Z',
      updated_at: '2026-12-18T13:42:00Z',
      head_repository: { full_name: REPO },
    };
    const newerFailedRun: DedupRun = {
      ...inFlightRun,
      id: RUN_FORECAST_12352 + 99,
      status: 'completed',
      conclusion: 'failure',
      created_at: '2026-12-18T14:05:00Z',
      updated_at: '2026-12-18T14:06:00Z',
    };
    let tVeto = Date.parse('2026-12-18T14:14:00Z');
    const runsDynamic: DedupRun[] = [{ ...inFlightRun }];
    const vetoDeps = makePrScopeDeps({
      runs: runsDynamic,
      onRunById: (_id, call) => {
        if (call >= 2) {
          runsDynamic[0] = { ...inFlightRun, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
          runsDynamic.unshift(newerFailedRun);
          return runsDynamic[1]!;
        }
        return inFlightRun;
      },
    });
    const joinVetoed = await evaluatePrScopeDedup(vetoDeps, {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      linuxImageVersion: '20261214.36.1',
      prDedupMode: 'join',
      joinPollMs: 1_000,
      joinTimeoutMs: 5_000,
      nowFn: () => tVeto,
      sleepFn: async ms => { tVeto += ms; },
    });
    expect(joinVetoed.decision).toBe('rerun');
    expect(joinVetoed.coordination_outcome).toBe('joined_then_rerun');
    expect(joinVetoed.invalidation_reason).toBe('newer_veto_run');
    expect(joinVetoed.reused_linux).toBe(false);
    expect(joinVetoed.failed_join_latency_penalty_ms).toBe(2_000);
    expect(joinVetoed.rejected.some(r => r.run_id === newerFailedRun.id && r.reason === 'newer_veto_run')).toBe(true);

    // (c2) Same-ID rerun (attempt 2 active/failed) appearing in post-wait snapshot MUST reject joined attempt 1
    let tAtt2 = Date.parse('2026-12-18T14:14:00Z');
    const runsAtt2: DedupRun[] = [{ ...inFlightRun }];
    const att2Deps = makePrScopeDeps({
      runs: runsAtt2,
      onRunById: (_id, call) => {
        if (call >= 2) {
          runsAtt2[0] = { ...inFlightRun, run_attempt: 2, status: 'in_progress', conclusion: null };
          return { ...inFlightRun, run_attempt: 1, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
        }
        return inFlightRun;
      },
    });
    const joinAtt2 = await evaluatePrScopeDedup(att2Deps, {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      linuxImageVersion: '20261214.36.1',
      prDedupMode: 'join',
      joinPollMs: 1_000,
      joinTimeoutMs: 5_000,
      nowFn: () => tAtt2,
      sleepFn: async ms => { tAtt2 += ms; },
    });
    expect(joinAtt2.decision).toBe('rerun');
    expect(joinAtt2.coordination_outcome).toBe('joined_then_rerun');
    expect(joinAtt2.invalidation_reason).toBe('newer_veto_run');
    expect(joinAtt2.reused_linux).toBe(false);

    // (d) Missing sccache in artifact fails closed
    const missingSccache = await evaluatePrScopeDedup(
      makePrScopeDeps({
        artifact: {
          ...makeRustTreeArtifact(RUN_FORECAST_12352, FORECAST_SHA, TREE_4C17),
          workflow_blob_sha: WF_BLOB_492A,
          linux_image_version: '20261214.36.1',
        },
      }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'skip-only',
        nowMs: Date.parse('2026-12-18T14:20:00Z'),
      },
    );
    expect(missingSccache.decision).toBe('rerun');
    expect(missingSccache.invalidation_reason).toBe('toolchain_env_mismatch');

    // (e) CR/LF injection in image versions rejected with valid sccache + NaN freshnessHours refused
    const crlfLinux = await evaluatePrScopeDedup(
      makePrScopeDeps({
        artifact: {
          ...makeRustTreeArtifact(RUN_FORECAST_12352, FORECAST_SHA, TREE_4C17),
          workflow_blob_sha: WF_BLOB_492A,
          sccache: 'on',
          linux_image_version: '20261214.36.1\nreused_linux=true',
        },
      }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'skip-only',
        nowMs: Date.parse('2026-12-18T14:20:00Z'),
      },
    );
    expect(crlfLinux.decision).toBe('rerun');
    expect(crlfLinux.invalidation_reason).toBe('runner_image_mismatch');

    const crlfMacos = await evaluatePrScopeDedup(
      makePrScopeDeps({
        artifact: {
          ...makeRustTreeArtifact(RUN_FORECAST_12352, FORECAST_SHA, TREE_4C17),
          workflow_blob_sha: WF_BLOB_492A,
          sccache: 'on',
          linux_image_version: '20261214.36.1',
          macos_image_version: '20261215.0569.1\nreused_macos=true',
        },
      }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        macosImageVersion: '20261215.0569.1',
        prDedupMode: 'skip-only',
        nowMs: Date.parse('2026-12-18T14:20:00Z'),
      },
    );
    expect(crlfMacos.reused_linux).toBe(true);
    expect(crlfMacos.reused_macos).toBe(false);
    expect(crlfMacos.source_macos_image_version).toBeNull();

    const nanFreshness = await evaluatePrScopeDedup(makePrScopeDeps(), {
      repo: REPO,
      workflow: 'rust-engine.yml',
      prNumber: 12352,
      ref: 'fix/example-12352',
      headRepo: REPO,
      expectedSha: PR_SHA,
      expectedBase: BASE_SHA,
      checkoutTree: TREE_4C17,
      workflowBlobSha: WF_BLOB_492A,
      linuxImageVersion: '20261214.36.1',
      prDedupMode: 'skip-only',
      freshnessHours: Number.NaN,
      nowMs: Date.parse('2026-12-18T14:20:00Z'),
    });
    expect(nanFreshness.refused).toBe(true);
    expect(nanFreshness.coordination_outcome).toBe('refused');

    // (f) Post-wait join vetoes: newer run_attempt=2, newer completed/success with failing job, displaced joinedFinal runById fallback, and mid-wait drift
    const newerAtt2Run: DedupRun = {
      ...inFlightRun,
      id: RUN_FORECAST_12352 + 100,
      run_attempt: 2,
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-18T14:06:35Z',
      updated_at: '2026-12-18T14:06:36Z',
    };
    let tVeto1 = Date.parse('2026-12-18T14:06:30Z');
    const runsNewerAtt2: DedupRun[] = [{ ...inFlightRun }];
    const vetoAtt2Res = await evaluatePrScopeDedup(
      makePrScopeDeps({
        runs: runsNewerAtt2,
        onRunById: (_id, call) => {
          if (call >= 2) {
            runsNewerAtt2[0] = { ...inFlightRun, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
            runsNewerAtt2.unshift(newerAtt2Run);
            return runsNewerAtt2[1];
          }
          return inFlightRun;
        },
      }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'join',
        joinPollMs: 1_000,
        joinTimeoutMs: 5_000,
        nowFn: () => tVeto1,
        sleepFn: async ms => { tVeto1 += ms; },
      },
    );
    expect(vetoAtt2Res.decision).toBe('rerun');
    expect(vetoAtt2Res.coordination_outcome).toBe('joined_then_rerun');
    expect(vetoAtt2Res.invalidation_reason).toBe('newer_veto_run');
    expect(vetoAtt2Res.reused_linux).toBe(false);

    // Newer completed/success run with a failing job
    const newerBadJobRun: DedupRun = {
      ...inFlightRun,
      id: RUN_FORECAST_12352 + 101,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-18T14:06:35Z',
      updated_at: '2026-12-18T14:06:36Z',
    };
    let tVeto2 = Date.parse('2026-12-18T14:06:30Z');
    const runsBadJob: DedupRun[] = [{ ...inFlightRun }];
    const baseBadJobDeps = makePrScopeDeps({
      runs: runsBadJob,
      onRunById: (_id, call) => {
        if (call >= 2) {
          runsBadJob[0] = { ...inFlightRun, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
          runsBadJob.unshift(newerBadJobRun);
          return runsBadJob[1];
        }
        return inFlightRun;
      },
    });
    const vetoBadJobRes = await evaluatePrScopeDedup(
      {
        ...baseBadJobDeps,
        jobs: async (runId, attempt) => {
          if (runId === newerBadJobRun.id) {
            return [{ id: 99, name: 'checks', status: 'completed', conclusion: 'failure', started_at: '2026-12-18T14:06:35Z', completed_at: '2026-12-18T14:06:36Z' }];
          }
          return baseBadJobDeps.jobs(runId, attempt);
        },
      },
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'join',
        joinPollMs: 1_000,
        joinTimeoutMs: 5_000,
        nowFn: () => tVeto2,
        sleepFn: async ms => { tVeto2 += ms; },
      },
    );
    expect(vetoBadJobRes.decision).toBe('rerun');
    expect(vetoBadJobRes.coordination_outcome).toBe('joined_then_rerun');
    expect(vetoBadJobRes.invalidation_reason).toBe('failed_aggregate');
    expect(vetoBadJobRes.reused_linux).toBe(false);

    // Displaced joinedFinal absent from postSameTree.dispatchRuns refreshed via runById into attempt 2
    let tVeto3 = Date.parse('2026-12-18T14:06:30Z');
    const runsDisplaced: DedupRun[] = [{ ...inFlightRun }];
    const vetoDisplacedRes = await evaluatePrScopeDedup(
      makePrScopeDeps({
        runs: runsDisplaced,
        onRunById: (_id, call) => {
          if (call === 2) {
            runsDisplaced.length = 0; // displaced from recentRuns page
            return { ...inFlightRun, run_attempt: 1, status: 'completed', conclusion: 'success', updated_at: '2026-12-18T14:06:31Z' };
          }
          if (call >= 3) {
            return { ...inFlightRun, run_attempt: 2, status: 'in_progress', conclusion: null, updated_at: '2026-12-18T14:06:32Z' };
          }
          return inFlightRun;
        },
      }),
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'join',
        joinPollMs: 1_000,
        joinTimeoutMs: 5_000,
        nowFn: () => tVeto3,
        sleepFn: async ms => { tVeto3 += ms; },
      },
    );
    expect(vetoDisplacedRes.decision).toBe('rerun');
    expect(vetoDisplacedRes.coordination_outcome).toBe('joined_then_rerun');
    expect(vetoDisplacedRes.invalidation_reason).toBe('newer_veto_run');
    expect(vetoDisplacedRes.reused_linux).toBe(false);

    // Mid-wait base drift exits immediately with exact failed_join_latency_penalty_ms
    let tDrift = Date.parse('2026-12-18T14:06:30Z');
    let liveMasterSha = BASE_SHA;
    const baseDriftDeps = makePrScopeDeps({
      runs: [{ ...inFlightRun }],
      onRunById: (_id, call) => {
        if (call >= 2) liveMasterSha = 'deadbeef'.repeat(5);
        return inFlightRun;
      },
    });
    const midDriftRes = await evaluatePrScopeDedup(
      {
        ...baseDriftDeps,
        branchHead: async ref => (ref === 'master' ? liveMasterSha : PR_SHA),
      },
      {
        repo: REPO,
        workflow: 'rust-engine.yml',
        prNumber: 12352,
        ref: 'fix/example-12352',
        headRepo: REPO,
        expectedSha: PR_SHA,
        expectedBase: BASE_SHA,
        checkoutTree: TREE_4C17,
        workflowBlobSha: WF_BLOB_492A,
        linuxImageVersion: '20261214.36.1',
        prDedupMode: 'join',
        joinPollMs: 1_000,
        joinTimeoutMs: 10_000,
        nowFn: () => tDrift,
        sleepFn: async ms => { tDrift += ms; },
      },
    );
    expect(midDriftRes.decision).toBe('rerun');
    expect(midDriftRes.coordination_outcome).toBe('joined_then_rerun');
    expect(midDriftRes.invalidation_reason).toBe('moved_head_or_base');
    expect(midDriftRes.failed_join_latency_penalty_ms).toBe(2_000);
    expect(midDriftRes.reused_linux).toBe(false);

    // (g) Workflow self_mod_paths regex matches every SELF_MOD_BLOCKLIST entry & nested scripts/ci-rust-* paths, and reuse-join checkout_retry/setup_bun are fail-safe
    const wfText = readFileSync(join(process.cwd(), '.github/workflows/rust-engine.yml'), 'utf8');
    const selfModMatch = wfText.match(/self_mod_paths='([^']+)'/);
    expect(selfModMatch).not.toBeNull();
    const selfModRe = new RegExp(selfModMatch![1]);
    for (const blocked of SELF_MOD_BLOCKLIST) {
      expect(selfModRe.test(blocked)).toBe(true);
    }
    expect(selfModRe.test('scripts/ci-rust-evidence.ts')).toBe(true);
    expect(selfModRe.test('scripts/ci-rust-helpers/foo.ts')).toBe(true);
    expect(selfModRe.test('src/core/engine.ts')).toBe(false);
    expect(wfText).toContain('id: checkout_retry');
    expect(wfText).toContain('id: setup_bun');

    // (h) CLI forbids --as-of in active PR modes and requires --head-repo
    expect(() =>
      parseCliArgs([
        '--pr-scope-check', '--pr', '12352', '--workflow', 'rust-engine.yml', '--ref', 'fix/x',
        '--expected-sha', PR_SHA, '--expected-base', BASE_SHA, '--checkout-tree', TREE_4C17, '--workflow-blob-sha', WF_BLOB_492A,
      ]),
    ).toThrow(/--head-repo/);
    expect(() =>
      parseCliArgs([
        '--pr-scope-check', '--pr', '12352', '--workflow', 'rust-engine.yml', '--ref', 'fix/x', '--head-repo', REPO,
        '--expected-sha', PR_SHA, '--expected-base', BASE_SHA, '--checkout-tree', TREE_4C17, '--workflow-blob-sha', WF_BLOB_492A,
        '--pr-dedup-mode', 'join', '--as-of', '2026-12-18T14:00:00Z',
      ]),
    ).toThrow(/--as-of/);
  });
});
