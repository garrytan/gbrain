import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  'continue-on-error'?: boolean;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
  run?: string;
};
type Job = {
  'runs-on'?: string;
  strategy?: { matrix: { os?: string[]; target?: string[] } };
  steps?: Step[];
};
const root = join(import.meta.dir, '../..');
const load = (name: string) => loadYaml(readFileSync(join(root, '.github/workflows', name), 'utf8')) as {
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
};
const normal = 'ubicloud-standard-16-ubuntu-2404';
const heavy = 'ubicloud-standard-30-ubuntu-2404';
const small = 'ubicloud-standard-2-ubuntu-2404';
const report = 'ubicloud-standard-4-ubuntu-2404';
const single = report;
const pooled = 'ubicloud-standard-8-ubuntu-2404';
const arm = 'ubicloud-standard-4-arm-ubuntu-2404';
const targetRunners = (job: Job) =>
  JSON.parse(/fromJSON\('([^']+)'\)\[matrix\.target\]/.exec(job['runs-on']!)![1]!) as Record<string, string>;

describe('CI runner routing', () => {
  test('high-concurrency validation suites stay on Ubicloud Standard while low-concurrency workflows run on free ubuntu-latest (R148)', () => {
    for (const file of ['test.yml', 'e2e.yml', 'heavy-tests.yml', 'persistence-validation.yml', 'native-locks.yml', 'sync-freshness-gate.yml']) {
      for (const job of Object.values(load(file).jobs)) {
        const runner = job['runs-on'];
        if (!runner || runner.startsWith('${{')) continue;
        expect(runner, file).toMatch(/^ubicloud-standard-(2|4|8|16|30)-ubuntu-2404$/);
      }
    }
    const freeWorkflows = [
      'upgrade-matrix.yml',
      'tla-spec.yml',
      'semgrep.yml',
      'convergence-nightly.yml',
      'vorflux-notify.yml',
      'nightly-watch.yml',
      'fix-wave-gate.yml',
      'fix-wave-closeout.yml',
      'ci-health.yml',
      'actionlint.yml',
      'full-ci.yml',
      'harness-check.yml',
      'skill-resolver-bench.yml',
      'openclaw-skill-resolver-bench.yml',
      'production-soak-schedule.yml',
    ];
    for (const file of freeWorkflows) {
      // The jobs that move to Ubicloud for this repository's own pull requests have an expression, checked below.
      for (const [name, job] of Object.entries(load(file).jobs)) {
        const runner = job['runs-on'];
        if (!runner || runner.startsWith('${{')) continue;
        expect(runner, `${file}:${name}`).toBe('ubuntu-latest');
      }
    }
    // Mixed workflows: planning/helper jobs run on ubuntu-latest while scale/soak/macOS jobs keep their dedicated runners.
    expect(load('scale-tier.yml').jobs['dynamic-ci']).toBeUndefined();
    expect(load('scale-tier.yml').jobs.scale!['runs-on']).toBe(pooled);
    expect(load('production-soak.yml').jobs.soak!['runs-on']).toBe(normal);
    // Push-triggered workflows with cancel-in-progress: true let a newer push to master take over from an older one, but never from a release commit, which is keyed by github.sha.
    for (const file of ['tla-spec.yml', 'rust-engine.yml', 'actionlint.yml']) {
      expect(load(file).concurrency).toEqual({
        group: "${{ github.workflow }}-${{ github.event.pull_request.number || (github.event_name == 'push' && (startsWith(github.event.head_commit.message, 'v') && contains(github.event.head_commit.message, ' release (#') && github.sha || 'master')) || github.ref }}",
        'cancel-in-progress': true,
      });
    }
    const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
    expect(release).not.toContain('ubicloud');
    expect(load('osv-scanner.yml').jobs['osv-scan']!['runs-on']).toBeUndefined();
  });

  test('a newer push to master takes over from an older one, never from a release commit or another event', () => {
    for (const file of ['test.yml', 'e2e.yml', 'rust-engine.yml', 'tla-spec.yml', 'readme-quickstart.yml', 'actionlint.yml']) {
      const { group, 'cancel-in-progress': cancel } = load(file).concurrency!;
      const key = (event_name: string, sha: string, message: string | null, number: number | null = null) =>
        group!.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(runInNewContext(expression
          .replaceAll('github.event.head_commit.message', 'message').replaceAll('github.event.pull_request.number', 'number'), {
          github: { workflow: file, event_name, sha, ref: 'refs/heads/master', run_id: sha }, inputs: {}, message: message ?? '', number,
          startsWith: (a: string, b: string) => a.toLowerCase().startsWith(b.toLowerCase()),
          contains: (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase()),
          format: (text: string, value: string) => text.replace('{0}', value),
        }, { timeout: 100 })));
      const push = key('push', 'a', 'Fix one thing (#1)');
      expect(key('push', 'b', 'Fix another thing (#2)\n\nIt was broken since the v0.1.0.0 release (#3).'), file).toBe(push);
      const release = key('push', 'c', 'v0.1.0.0 release (#4)\n\nNotes');
      expect(new Set([push, release, key('push', 'd', 'v0.1.1.0 release (#5)'), key('schedule', 'a', null), key('pull_request', 'a', null, 7)]).size, file).toBe(5);
      expect(cancel, file).toBe(true);
    }
  });

  test('single-process lanes use 4 vCPUs, persistence soak and reconciliation 2, pooled lanes 8, and the label-gated heavy suite keeps 30', () => {
    // Measured: a unit shard is one bun process (1.1-1.5 busy cores on average)
    // and took the same time on 4, 8 and 16 vCPUs; verify matches 16 vCPUs at 8.
    for (const name of ['slow-brainbench-e2e', 'brainbench', 'slow-entity-resolve-perf', 'admin-browser', 'shared-skills-compatibility']) {
      expect(load('test.yml').jobs[name]!['runs-on'], name).toBe(single);
    }
    expect(load('test.yml').jobs.verify!['runs-on']).toBe(pooled);
    // E2E files run one bun process at a time against the job's Postgres:
    // full-corpus shard 1 took 668s on 4 vCPUs, 704s on 8 and 741s on 16.
    for (const name of ['jsonb-parity', 'tier2', 'tier1-backend-matrix', 'coverage-full-unit', 'coverage-full-slow', 'coverage-full-e2e']) {
      expect(load('e2e.yml').jobs[name]!['runs-on'], name).toBe(single);
    }
    expect(load('e2e.yml').jobs.tier1!['runs-on']).toBe(normal);
    expect(load('e2e.yml').jobs['coverage-full-serial']!['runs-on']).toBe(pooled);
    // Graduation files run one at a time: 712-958 s whole on 8 vCPUs vs 751-770 s on 16 (GBRA-135 pilot).
    expect(load('e2e.yml').jobs['tier1-graduation']!['runs-on']).toBe(pooled);
    expect(load('persistence-validation.yml').jobs['read-performance']!['runs-on']).toBe(single);
    // Three paired runs (GST-3002): on 2 vCPUs the soak and reconciliation lanes peaked under 25% of
    // 8 GB and stayed shorter than convergence; PgBouncer/RLS on 4 vCPUs peaked at 18% of 16 GB.
    expect(load('persistence-validation.yml').jobs.invariants!['runs-on']).toBe(small);
    expect(load('persistence-validation.yml').jobs.reconciliation!['runs-on']).toBe(small);
    expect(load('persistence-validation.yml').jobs.convergence!['runs-on']).toBe(single);
    expect(load('persistence-validation.yml').jobs['deployment-matrix']!['runs-on']).toBe(single);
    expect(load('heavy-tests.yml').jobs.heavy!['runs-on']).toBe(heavy);
  });

  test('Selected E2E shards run on 2 vCPUs; unit shards and the serial pool on 4 (C1, C8; C4 reverted)', () => {
    // A 25-file E2E sample took 442s on 2 cores vs 455s on 4. Unit shards stay on
    // 4: on PR #6013 the 2-vCPU cell raised the unit shard mean from 542s to 608s
    // and made Test the critical path (V-2 revert). The serial shards finish far
    // off the critical path on 4.
    expect(load('test.yml').jobs.test!['runs-on']).toBe(single);
    expect(load('e2e.yml').jobs['selected-e2e']!['runs-on']).toBe(small);
    expect(load('test.yml').jobs['serial-tests']!['runs-on']).toBe(single);
  });

  test('security matrix labels and native platform coverage retain their identities', () => {
    const security = load('test.yml').jobs['security-regressions']!;
    expect(security.strategy!.matrix.os).toEqual(['ubuntu-latest', 'macos-26', 'windows-latest']);
    for (const os of security.strategy!.matrix.os!) {
      const expression = security['runs-on']!.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
      expect(runInNewContext(expression, { matrix: { os } }, { timeout: 100 })).toBe(os === 'ubuntu-latest' ? small : os);
    }
    const native = load('native-locks.yml');
    expect(targetRunners(native.jobs.native!)).toEqual({
      'linux-x64-glibc': single,
      'linux-arm64-glibc': arm,
      'darwin-arm64': 'macos-26',
      'darwin-x64': 'macos-26-intel',
      'win32-x64': 'windows-2022',
      'win32-arm64': 'windows-11-arm',
    });
    expect(native.jobs.native!.strategy!.matrix.target).toEqual(Object.keys(targetRunners(native.jobs.native!)));
    expect(targetRunners(native.jobs.musl!)).toEqual({ 'linux-x64-musl': single, 'linux-arm64-musl': arm });
    expect(native.jobs.musl!.strategy!.matrix.target).toEqual(['linux-x64-musl', 'linux-arm64-musl']);
  });

  test('macOS 26 validation is pinned, time-boxed, label-gated on pull requests and uses no secrets', () => {
    const text = readFileSync(join(root, '.github/workflows/macos-validation.yml'), 'utf8');
    const workflow = loadYaml(text) as { on: Record<string, unknown>; jobs: Record<string, Job & { 'timeout-minutes'?: number; if?: string }> };
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'schedule', 'workflow_dispatch']);
    const job = workflow.jobs['macos-26']!;
    expect(job['runs-on']).toBe('macos-26');
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    expect(job.if).toContain("contains(github.event.pull_request.labels.*.name, 'macos-validation')");
    expect(text).not.toMatch(/\$\{\{[^}]*secrets\./);
  });

  test('status and planning jobs stay small while coverage reports retain memory headroom', () => {
    for (const name of ['changes', 'gitleaks', 'dependency-audit', 'test-status', 'native-only-status']) {
      expect(load('test.yml').jobs[name]!['runs-on'], name).toBe(small);
    }
    for (const name of ['prepare-e2e', 'e2e-status']) expect(load('e2e.yml').jobs[name]!['runs-on'], name).toBe(small);
    expect(load('test.yml').jobs['coverage-report']!['runs-on']).toBe(report);
    expect(load('e2e.yml').jobs['coverage-full-report']!['runs-on']).toBe(report);
  });

  test('small pull request checks use Ubicloud only for this repository\'s own branches, and one repository variable sends them back', () => {
    const moved = { 'semgrep.yml': 'semgrep', 'scale-tier.yml': 'plan', 'fix-wave-gate.yml': 'contributor-gate', 'fix-wave-closeout.yml': 'close-superseded', 'harness-check.yml': 'keyless' };
    // These may hold more than a read-only token. Each one's own workflow test pins what it checks out.
    const elevated: Record<string, { trigger?: true; write?: string[]; secrets?: string[] }> = {
      'fix-wave-gate.yml': { trigger: true },
      'fix-wave-closeout.yml': { write: ['pull-requests'] },
      'harness-check.yml': { secrets: ['HARNESS_EVALS_READ_TOKEN'] },
    };
    const own = 'garrytan/gbrain';
    const runner = (expression: string, repository: string, head: string | undefined, vars: Record<string, string>) =>
      runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace('github.event.pull_request.head.repo.full_name', 'head'), { github: { repository }, head, vars }, { timeout: 100 });
    for (const [file, name] of Object.entries(moved)) {
      const workflow = loadYaml(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job & { permissions?: Record<string, string> }> };
      const job = workflow.jobs[name]!;
      const expression = job['runs-on']!;
      expect(runner(expression, own, own, {}), file).toBe(small);
      expect(runner(expression, own, own, { LINUX_JOBS_ON_GITHUB: 'true' }), file).toBe('ubuntu-latest');
      expect(runner(expression, own, 'outside-example/gbrain', {}), file).toBe('ubuntu-latest');
      expect(runner(expression, 'outside-example/gbrain', 'outside-example/gbrain', {}), file).toBe('ubuntu-latest');
      expect(runner(expression, own, undefined, {}), `${file} without a pull request`).toBe('ubuntu-latest');
      const { trigger = false, write = [], secrets = [] } = elevated[file] ?? {};
      expect(Object.keys(workflow.on).includes('pull_request_target'), file).toBe(trigger);
      expect(Object.entries(job.permissions ?? workflow.permissions).filter(([, access]) => access !== 'read').map(([scope]) => scope), file).toEqual(write);
      const text = JSON.stringify(job);
      for (const secret of secrets) expect(text, file).toContain(`secrets.${secret} }}`);
      expect(secrets.reduce((rest, secret) => rest.replaceAll(`secrets.${secret} }}`, ''), text), file).not.toMatch(/\bsecrets\b/);
    }
    // These two run only master's code, so their bun never comes from a cache a pull request's own runs can write.
    for (const [file, name] of [['fix-wave-gate.yml', 'contributor-gate'], ['fix-wave-closeout.yml', 'close-superseded']] as const) {
      const workflow = loadYaml(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown> }> }> };
      const steps = workflow.jobs[name]!.steps;
      expect(steps.filter(step => step.uses?.startsWith('oven-sh/setup-bun@')).map(step => step.with?.['no-cache']), file).toEqual([true]);
      expect(steps.some(step => step.uses?.startsWith('actions/cache')), file).toBe(false);
    }
    // Only an outside pull request gets the welcome comment, so it stays on GitHub.
    expect(load('fix-wave-gate.yml').jobs['welcome-comment']!['runs-on']).toBe('ubuntu-latest');
  });

  test('read-only Linux jobs use Ubicloud on this repository, never for forks, and stay on GitHub where a later job has write access', () => {
    const moved: Array<[file: string, job: string, runner: string]> = [
      ['tla-spec.yml', 'tla', single],
      ['tla-spec.yml', 'tla-nightly', single],
      ['convergence-nightly.yml', 'convergence', single],
      ['convergence-nightly.yml', 'busy-agent', single],
      ['rust-next.yml', 'linux-x86_64', single],
      ['readme-quickstart.yml', 'readme-quickstart', small],
      ['actionlint.yml', 'actionlint', small],
    ];
    const own = 'garrytan/gbrain';
    const outside = 'outside-example/gbrain';
    for (const [file, name, expected] of moved) {
      const workflow = loadYaml(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job & { permissions?: Record<string, string> }> };
      const job = workflow.jobs[name]!;
      const on = (event_name: string, repository = own, head: string | null = null, vars: Record<string, string> = {}) =>
        runInNewContext(job['runs-on']!.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace('github.event.pull_request.head.repo.full_name', 'head'), { github: { repository, event_name }, head, vars }, { timeout: 100 });
      const label = `${file}:${name}`;
      expect(on('pull_request', own, own), label).toBe(expected);
      expect(on('push'), label).toBe(expected);
      expect(on('workflow_dispatch'), label).toBe(expected);
      expect(on('schedule'), label).toBe(expected);
      expect(on('pull_request', own, outside), label).toBe('ubuntu-latest');
      expect(on('pull_request', own, null), label).toBe('ubuntu-latest');
      expect(on('push', outside), label).toBe('ubuntu-latest');
      expect(on('push', own, null, { LINUX_JOBS_ON_GITHUB: 'true' }), label).toBe('ubuntu-latest');
      expect(Object.keys(workflow.on), label).not.toContain('pull_request_target');
      expect(Object.values(job.permissions ?? workflow.permissions).every(access => access === 'read'), label).toBe(true);
      expect(JSON.stringify(job), label).not.toContain('secrets.');
    }
    // The nightly issue job checks out the commit the plan job names and can write issues; the TLA+ planner holds a token.
    for (const [file, name] of [['upgrade-matrix.yml', 'summary'], ['upgrade-matrix.yml', 'issue'], ['tla-spec.yml', 'dynamic-ci']] as const) {
      expect(load(file).jobs[name]!['runs-on'], `${file}:${name}`).toBe('ubuntu-latest');
    }
  });

  test('rust-engine.yml routes its Linux jobs to Ubicloud on trusted garrytan/gbrain runs and fails closed to ubuntu-latest on forks', () => {
    const rustJobs = load('rust-engine.yml').jobs;
    const ghaNullSafe = (expr: string, ctx: Record<string, unknown>) => {
      const jsExpr = expr
        .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
        .replace(/github\.event\.pull_request\.head\.repo\.full_name/g, '(github.event?.pull_request?.head?.repo?.full_name ?? null)');
      return runInNewContext(jsExpr, ctx, { timeout: 100 });
    };

    const trustedContexts = [
      { label: 'trusted push', github: { repository: 'garrytan/gbrain', event_name: 'push', event: {} } },
      { label: 'trusted workflow_dispatch', github: { repository: 'garrytan/gbrain', event_name: 'workflow_dispatch', event: {} } },
      {
        label: 'trusted same-repo PR',
        github: {
          repository: 'garrytan/gbrain',
          event_name: 'pull_request',
          event: { pull_request: { head: { repo: { full_name: 'garrytan/gbrain' } } } },
        },
      },
    ];
    const untrustedContexts = [
      {
        label: 'external fork PR',
        github: {
          repository: 'garrytan/gbrain',
          event_name: 'pull_request',
          event: { pull_request: { head: { repo: { full_name: 'contributor/gbrain' } } } },
        },
      },
      {
        label: 'deleted fork PR (head.repo null)',
        github: {
          repository: 'garrytan/gbrain',
          event_name: 'pull_request',
          event: { pull_request: { head: { repo: null } } },
        },
      },
      {
        label: 'empty fork full_name',
        github: {
          repository: 'garrytan/gbrain',
          event_name: 'pull_request',
          event: { pull_request: { head: { repo: { full_name: '' } } } },
        },
      },
      { label: 'fork repo push', github: { repository: 'contributor/gbrain', event_name: 'push', event: {} } },
      { label: 'fork repo workflow_dispatch', github: { repository: 'contributor/gbrain', event_name: 'workflow_dispatch', event: {} } },
      {
        label: 'fork repo same-fork PR',
        github: {
          repository: 'contributor/gbrain',
          event_name: 'pull_request',
          event: { pull_request: { head: { repo: { full_name: 'contributor/gbrain' } } } },
        },
      },
      { label: 'schedule event', github: { repository: 'garrytan/gbrain', event_name: 'schedule', event: {} } },
      { label: 'pull_request_target event', github: { repository: 'garrytan/gbrain', event_name: 'pull_request_target', event: {} } },
    ];

    const routed = { checks: pooled, 'shadow-follow': pooled, 'shadow-follow-pg': pooled, scope: small, 'reuse-join': small, 'rust-engine-tree': small, 'linux-addon': single, 'keyword-goldens': small, 'without-rust': small, 'rust-engine-reused': small };
    // linux-addon falls back to ubuntu-24.04: its dynamically linked .node file must match the glibc of the Ubicloud jobs that load it.
    const onGitHub = (jobName: string) => jobName === 'linux-addon' ? 'ubuntu-24.04' : 'ubuntu-latest';
    for (const [jobName, runner] of Object.entries(routed)) {
      const expr = rustJobs[jobName]!['runs-on']!;
      expect(expr.startsWith('${{'), jobName).toBe(true);
      for (const tc of trustedContexts) {
        expect(ghaNullSafe(expr, { github: tc.github, vars: {} }), `${jobName}: ${tc.label}`).toBe(runner);
        if (!jobName.startsWith('shadow-')) expect(ghaNullSafe(expr, { github: tc.github, vars: { LINUX_JOBS_ON_GITHUB: 'true' } }), `${jobName}: switched back`).toBe(onGitHub(jobName));
      }
      for (const tc of untrustedContexts) {
        expect(ghaNullSafe(expr, { github: tc.github, vars: {} }), `${jobName}: ${tc.label}`).toBe(onGitHub(jobName));
      }
    }

    const addonExpr = rustJobs.addon!['runs-on']!;
    expect(addonExpr.startsWith('${{'), 'addon').toBe(true);
    for (const tc of trustedContexts) {
      expect(
        ghaNullSafe(addonExpr, { github: tc.github, matrix: { target: 'linux-x64-glibc' } }),
        `addon linux: ${tc.label}`,
      ).toBe(pooled);
      expect(
        ghaNullSafe(addonExpr, { github: tc.github, matrix: { target: 'darwin-arm64' } }),
        `addon darwin: ${tc.label}`,
      ).toBe('macos-26');
    }
    for (const tc of untrustedContexts) {
      expect(
        ghaNullSafe(addonExpr, { github: tc.github, matrix: { target: 'linux-x64-glibc' } }),
        `addon linux untrusted: ${tc.label}`,
      ).toBe('ubuntu-latest');
      expect(
        ghaNullSafe(addonExpr, { github: tc.github, matrix: { target: 'darwin-arm64' } }),
        `addon darwin: ${tc.label}`,
      ).toBe('macos-26');
    }

    // scope emits only target identities (no dead runner field); addon's inline runs-on is the single source of truth.
    const scopeStep = rustJobs.scope!.steps!.find(s => s.id === 'scope')!;
    expect(scopeStep.env?.HEAD_REPO).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-scope-'));
    try {
      writeFileSync(join(dir, 'gh'), '#!/usr/bin/env bash\nexit 1\n');
      chmodSync(join(dir, 'gh'), 0o755);
      const output = join(dir, 'out');
      writeFileSync(output, '');
      const res = spawnSync('bash', ['-c', scopeStep.run!], {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          EVENT: 'push',
          REPO: 'garrytan/gbrain',
          PR: '1',
          HEAD_SHA: 'a'.repeat(40),
          BASE_SHA: 'b'.repeat(40),
          BASE_REF: 'master',
          CHANGED_FILES: '1',
          MACOS: 'false',
          GITHUB_OUTPUT: output,
        },
      });
      expect(res.status, res.stderr).toBe(0);
      const targetsLine = readFileSync(output, 'utf8').trim().split('\n').find(l => l.startsWith('targets='))!;
      expect(JSON.parse(targetsLine.slice('targets='.length))).toEqual([
        { target: 'linux-x64-glibc' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // linux-addon stays on pinned ubuntu-24.04 (GitHub Actions cache backend) while trusted addon / linux-x64-glibc
    // runs on Ubicloud (separate cache backend): linux-addon smoke-tests and saves to GitHub's cache, and addon checks
    // its own backend with lookup-only before saving so Ubicloud backfills on miss and forks avoid duplicate saves.
    const linuxAddonSteps = rustJobs['linux-addon']!.steps!;
    const smokeStep = linuxAddonSteps.find(s => s.id === 'smokecheck');
    expect(smokeStep?.['continue-on-error']).toBe(true);
    expect(smokeStep?.if).toContain("steps.addoncache.outputs.cache-hit != 'true'");
    expect(smokeStep?.run).toContain('bun rust/smoke/run.ts');
    const saveStep = linuxAddonSteps.find(s => s.uses?.startsWith('actions/cache/save@') && s.with?.key === '${{ steps.addonkey.outputs.value }}');
    expect(saveStep?.if).toContain("steps.addoncache.outputs.cache-hit != 'true'");
    expect(saveStep?.if).toContain("steps.smokecheck.outcome == 'success'");
    expect(saveStep?.with?.path).toBe('rust/target/addon/gbrain_engine.linux-x64-glibc.node');

    const addonSteps = rustJobs.addon!.steps!;
    const lookupStep = addonSteps.find(s => s.id === 'linuxcachecheck');
    expect(lookupStep?.uses?.startsWith('actions/cache/restore@')).toBe(true);
    expect(lookupStep?.if).toBe("matrix.target == 'linux-x64-glibc'");
    expect(lookupStep?.['continue-on-error']).toBe(true);
    expect(lookupStep?.with?.key).toBe('${{ needs.linux-addon.outputs.key }}');
    expect(lookupStep?.with?.['lookup-only']).toBe(true);
    const addonSaveStep = addonSteps.find(s => s.uses?.startsWith('actions/cache/save@') && s.with?.path === 'rust/target/addon/gbrain_engine.${{ matrix.target }}.node');
    expect(addonSaveStep?.if).toContain("steps.linuxcachecheck.outputs.cache-hit != 'true'");
    expect(addonSaveStep?.if).not.toContain('needs.linux-addon.outputs.reused');
  });

  test('actionlint recognizes every configured custom label and watches its configuration', () => {
    const config = loadYaml(readFileSync(join(root, '.github/actionlint.yaml'), 'utf8')) as { 'self-hosted-runner': { labels: string[] } };
    expect(config['self-hosted-runner'].labels.sort()).toEqual([small, report, pooled, normal, heavy, arm].sort());
    const workflow = loadYaml(readFileSync(join(root, '.github/workflows/actionlint.yml'), 'utf8')) as { on: Record<string, { paths: string[] }> };
    for (const event of ['push', 'pull_request']) expect(workflow.on[event]!.paths).toContain('.github/actionlint.yaml');
  });
});
