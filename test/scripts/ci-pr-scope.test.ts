import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';
import { MINIMUM_BUN_VERSION, SECURE_BUN_VERSION } from '../../src/core/runtime-version.ts';

type Matrix = Record<string, unknown> & { exclude?: string };
type Job = { if?: string; 'runs-on'?: string; strategy?: { matrix: Matrix }; steps?: Array<{ id?: string; run?: string; env?: Record<string, string> }> };
const root = join(import.meta.dir, '../..');
const load = (name: string) => loadYaml(readFileSync(join(root, '.github/workflows', name), 'utf8')) as { jobs: Record<string, Job> };
// A job gated by Trunk Dynamic CI reads needs['dynamic-ci']: no verdict (the filter skipped off pull requests) runs it.
const evaluate = (expression: string, context: Record<string, unknown>) =>
  runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/needs\.dynamic-ci\.outputs\.([\w-]+)/g, "needs['dynamic-ci'].outputs['$1']").replace(/needs\.macos-scope\./g, "needs['macos-scope']."),
    { fromJSON: JSON.parse, cancelled: () => false, needs: { 'dynamic-ci': { outputs: {} }, changes: { result: 'success', outputs: {} } }, ...context }, { timeout: 100 });

function cells(job: Job, context: Record<string, unknown>): string[] {
  if (job.if && !evaluate(job.if, context)) return [];
  const { exclude, ...axes } = job.strategy!.matrix;
  const excluded = (exclude ? evaluate(exclude, context) : []) as Array<Record<string, string>>;
  let combos: Array<Record<string, string>> = [{}];
  for (const [key, values] of Object.entries(axes)) combos = combos.flatMap(combo => (values as string[]).map(value => ({ ...combo, [key]: value })));
  return combos.filter(combo => !excluded.some(rule => Object.entries(rule).every(([key, value]) => combo[key] === value)))
    .map(combo => Object.values(combo).join('/'));
}

const native = load('native-locks.yml').jobs;
/** The primary (pinned) Bun and the oldest supported one: matrices run every supported version (one cell today: the floor is the primary). */
const PRIMARY_BUN = '1.4.4';
const SUPPORTED_BUN = [...new Set([MINIMUM_BUN_VERSION, PRIMARY_BUN])];
/** The native cells whose job runs this Windows probe step. */
const probeCells = (name: string, nativeTargets: string[]) => {
  const step = (native.native as unknown as { steps: Array<{ name?: string; if?: string }> }).steps.find(entry => entry.name === name)!;
  expect(step.if).toContain("startsWith(matrix.target, 'win32-')");
  return nativeTargets.filter(cell => cell.includes('win32-'));
};
const nativeCells = (scope: string, event_name = 'push') => {
  const context = { github: { event_name }, inputs: { scope, darwin: event_name === 'schedule' ? 'run' : 'skip', windows: 'run' } };
  const targets = cells(native.native, context);
  return {
    native: targets,
    musl: cells(native.musl, context),
    console: probeCells('Compare native hidden-window launch behavior', targets),
    dotnet: probeCells('Compare cmdlet and direct dotnet ACL programs', targets),
    openclaw: evaluate(native.openclaw.if!, context),
  };
};

function classify(files: string): string {
  const result = spawnSync('bash', [join(root, 'scripts/ci-native-scope.sh')], { input: files, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe('pull-request CI scope', () => {
  // macOS cells run nightly (docs/ci-event-parity.md#macos-runners); test/scripts/macos-runner-events.test.ts checks what else starts them.
  test('pushes, schedules and manual runs keep every Bun version on every native target, macOS nightly', () => {
    for (const event_name of ['push', 'schedule', 'workflow_dispatch', 'merge_group']) {
      const full = nativeCells('full', event_name);
      expect(full.native).toHaveLength((event_name === 'schedule' ? 6 : 4) * SUPPORTED_BUN.length);
      expect(full.musl).toHaveLength(2 * SUPPORTED_BUN.length);
      expect(full.console).toHaveLength(2 * SUPPORTED_BUN.length);
      expect(full.dotnet).toHaveLength(2 * SUPPORTED_BUN.length);
      expect(full.openclaw).toBe(true);
    }
  });

  test('a pull request touching native paths runs every non-macOS target on the primary Bun version', () => {
    const primary = nativeCells('primary', 'pull_request');
    expect(primary.native.sort()).toEqual(['linux-arm64-glibc', 'linux-x64-glibc', 'win32-arm64', 'win32-x64'].map(target => `1.4.4/${target}`));
    expect(primary.musl).toEqual(['1.4.4/linux-x64-musl', '1.4.4/linux-arm64-musl']);
    expect(primary.console).toEqual(['1.4.4/win32-x64', '1.4.4/win32-arm64']);
    expect(primary.dotnet).toEqual(['1.4.4/win32-x64', '1.4.4/win32-arm64']);
    expect(primary.openclaw).toBe(true);
  });

  test('other pull requests keep one Linux smoke cell that runs the whole native step list', () => {
    const smoke = nativeCells('smoke', 'pull_request');
    expect(smoke).toEqual({ native: ['1.4.4/linux-x64-glibc'], musl: [], console: [], dotnet: [], openclaw: false });
  });

  test('native path changes, an empty list and docs-only diffs classify as expected', () => {
    expect(classify('docs/guides/example.md\nsrc/commands/doctor.ts\n')).toBe('smoke');
    for (const path of ['native/locks/lock.c', 'scripts/native/build.ts', 'src/core/pglite-lock.ts', 'src/core/persistence/journal.ts',
      'src/core/context/ipc-path.ts', 'src/commands/backup.ts', 'src/core/export-stage.ts', 'test/native-lock.test.ts',
      'bun.lock', 'package.json', '.github/workflows/native-locks.yml', 'openclaw.plugin.json']) {
      expect(classify(`README.md\n${path}\n`), path).toBe('primary');
    }
    expect(classify('')).toBe('primary');
    const large = Array.from({ length: 8000 }, (_, i) => `docs/guides/fixture-${i}-${'x'.repeat(72)}.md`);
    expect(Buffer.byteLength(large.join('\n'))).toBeGreaterThan(64 * 1024);
    expect(classify(large.join('\n'))).toBe('smoke');
    for (const at of [0, large.length >> 1, large.length]) {
      const files = [...large];
      files.splice(at, 0, 'src/core/pglite-lock.ts');
      expect(classify(files.join('\n')), `native marker at ${at}`).toBe('primary');
    }
  });

  test('the planning job runs the full matrix off pull requests and never narrows on an unreadable diff', () => {
    const step = load('test.yml').jobs.changes.steps!.find(entry => entry.id === 'scope')!;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-scope-'));
    try {
      const run = (event: string, gh: string, changedFiles = '1') => {
        writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\n${gh}\n`);
        chmodSync(join(dir, 'gh'), 0o755);
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const result = spawnSync('bash', ['-c', step.run!], { cwd: root, encoding: 'utf8',
          env: { PATH: `${dir}:${process.env.PATH}`, EVENT: event, PR: '7', REPO: 'example/repo', CHANGED_FILES: changedFiles, GITHUB_OUTPUT: output } });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf8').trim();
      };
      expect(run('push', 'exit 1')).toBe('native=full');
      expect(run('schedule', 'exit 1')).toBe('native=full');
      expect(run('workflow_dispatch', 'exit 1')).toBe('native=full');
      expect(run('pull_request', 'exit 1')).toBe('native=primary');
      expect(run('merge_group', 'exit 1')).toBe('native=primary');
      expect(run('pull_request', "printf 'docs/a.md\\n'")).toBe('native=smoke');
      expect(run('pull_request', "printf 'src/core/pglite-lock.ts\\n'")).toBe('native=primary');
      for (const count of ['', 'invalid', '3000', '4230', '99999']) {
        expect(run('pull_request', "printf 'docs/a.md\\n'", count), count).toBe('native=primary');
      }
      // Even below the API cap, an incomplete or overlong successful response
      // is unknown. A complete large docs-only response can still use smoke.
      expect(run('pull_request', "printf 'docs/a.md\\n'", '2')).toBe('native=primary');
      expect(run('pull_request', "printf 'docs/a.md\\ndocs/b.md\\n'", '1')).toBe('native=primary');
      const fixture = join(dir, 'paths');
      const docs = Array.from({ length: 2999 }, (_, i) => `docs/guides/fixture-${i}-${'x'.repeat(72)}.md`);
      writeFileSync(fixture, docs.join('\n'));
      expect(run('pull_request', `cat '${fixture}'`, '2999')).toBe('native=smoke');
      docs[0] = 'src/core/pglite-lock.ts';
      writeFileSync(fixture, docs.join('\n'));
      expect(run('pull_request', `cat '${fixture}'`, '2999')).toBe('native=primary');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a release-style version-only package.json diff does not widen the native scope (C11)', () => {
    const step = load('test.yml').jobs.changes.steps!.find(entry => entry.id === 'scope')!;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-scope-c11-'));
    try {
      const run = (files: string[], headPkg: Record<string, unknown>) => {
        writeFileSync(join(dir, 'files'), files.join('\n') + '\n');
        writeFileSync(join(dir, 'base.json'), JSON.stringify({ name: 'gbrain', version: '1', scripts: { a: 'x' } }));
        writeFileSync(join(dir, 'head.json'), JSON.stringify(headPkg));
        writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash
case "$*" in
  *pulls/*/files*) cat '${join(dir, 'files')}' ;;
  *ref=base*) cat '${join(dir, 'base.json')}' ;;
  *ref=head*) cat '${join(dir, 'head.json')}' ;;
  *) exit 1 ;;
esac
`);
        chmodSync(join(dir, 'gh'), 0o755);
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const result = spawnSync('bash', ['-c', step.run!], { cwd: root, encoding: 'utf8',
          env: { PATH: `${dir}:${process.env.PATH}`, EVENT: 'pull_request', PR: '7', REPO: 'example/repo', CHANGED_FILES: String(files.length),
            BASE_SHA: 'base', HEAD_SHA: 'head', GITHUB_OUTPUT: output } });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf8').trim();
      };
      expect(run(['CHANGELOG.md', 'package.json'], { name: 'gbrain', version: '2', scripts: { a: 'x' } })).toBe('native=smoke');
      expect(run(['package.json'], { name: 'gbrain', version: '2', scripts: { a: 'x' } })).toBe('native=smoke');
      expect(run(['CHANGELOG.md', 'package.json'], { name: 'gbrain', version: '2', scripts: { a: 'y' } })).toBe('native=primary');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Pull requests run the cheap tier (docs/ci-event-parity.md#full-ci-on-pull-requests):
  // of the persistence lanes only the crash robot and convergence; the rest run
  // in the full-ci dispatch, on every push, in the merge queue and nightly.
  test('security and persistence matrices run every supported Bun version on every event that runs them; pull requests run only the crash robot and convergence', () => {
    // The macOS decision: 'run' on the nightly, and on a dispatch only when macos-scope says so.
    const on = (event_name: string, macos = event_name === 'schedule' ? 'run' : 'skip') =>
      ({ github: { event_name }, inputs: {}, needs: { 'dynamic-ci': { outputs: {} }, changes: { result: 'success', outputs: { macos: event_name === 'schedule' ? 'run' : 'skip' } },
        'macos-scope': { result: event_name === 'workflow_dispatch' ? 'success' : 'skipped', outputs: { macos: event_name === 'workflow_dispatch' ? macos : '' } } } });
    const security = load('test.yml').jobs['security-regressions'];
    const persistence = load('persistence-validation.yml').jobs;
    const cheap = [security, persistence['crash-robot']!, persistence.convergence!];
    const fullOnly = ['read-performance', 'deployment-matrix', 'unit-postgres-arms', 'invariants', 'reconciliation'].map(name => persistence[name]!);
    for (const job of [...cheap, ...fullOnly]) {
      if (job !== security) expect(job.strategy!.matrix.exclude).toBeUndefined();
      const push = cells(job, on('push'));
      expect(push.length).toBeGreaterThan(0);
      for (const event_name of ['merge_group', 'workflow_dispatch']) expect(cells(job, on(event_name))).toEqual(push);
      const nightly = cells(job, on('schedule'));
      expect(nightly.filter(cell => !cell.startsWith('macos-26/'))).toEqual(push);
      expect(nightly.length - push.length).toBe(job === security ? SUPPORTED_BUN.length : 0);
      expect(cells(job, on('workflow_dispatch', 'run'))).toEqual(nightly);
      expect(cells(job, on('pull_request'))).toEqual(cheap.includes(job) ? push : []);
      for (const bun of SUPPORTED_BUN) expect(push.filter(cell => cell.split('/').includes(bun)).length).toBe(push.length / SUPPORTED_BUN.length);
    }
    expect(cells(security, on('schedule'))).toHaveLength(3 * SUPPORTED_BUN.length);
    expect(cells(security, on('pull_request'))).toHaveLength(2 * SUPPORTED_BUN.length);
  });

  // Every event-conditional behavior in a test workflow is classified beside
  // the condition: parity, or a named exception naming its covering scheduled
  // run (docs/TESTING.md#event-parity). Manual dispatch modes are documented
  // at test.yml's inputs and stripped before scanning.
  test('every event-conditional job or block in a test workflow carries its event-parity classification', () => {
    const conditional = /github\.event_name|github\.event\.(?:pull_request|merge_group|action)|inputs\.scope|"\$EVENT"|\$EVENT\b/;
    const dispatchMode = /github\.event_name\s*(?:!=|==)\s*'workflow_dispatch'/g;
    const unclassified: string[] = [];
    for (const name of ['test', 'stress', 'persistence-validation', 'convergence-nightly', 'native-locks', 'e2e', 'heavy-tests', 'macos-validation', 'scale-tier', 'semgrep', 'harness-check']) {
      const lines = readFileSync(join(root, '.github/workflows', `${name}.yml`), 'utf8').split('\n');
      // Blocks: each job (from the comments directly above its key to the next job) and the top-level preamble.
      const starts = lines.flatMap((line, i) => (/^  [\w-]+:\s*$/.test(line) && lines.slice(0, i).some(l => l === 'jobs:') ? [i] : []));
      const blocks: Array<{ label: string; from: number; to: number }> = [];
      const commentTop = (i: number) => { let j = i; while (j > 0 && /^\s*#/.test(lines[j - 1]!)) j--; return j; };
      const jobsLine = lines.indexOf('jobs:');
      blocks.push({ label: 'top level', from: 0, to: jobsLine });
      starts.forEach((start, k) => blocks.push({ label: lines[start]!.trim(), from: commentTop(start), to: k + 1 < starts.length ? commentTop(starts[k + 1]!) : lines.length }));
      for (const block of blocks) {
        const text = lines.slice(block.from, block.to);
        const code = text.filter(l => !/^\s*#/.test(l)).join('\n').replace(dispatchMode, '');
        if (!conditional.test(code)) continue;
        if (!text.some(l => /^\s*#.*docs\/(?:TESTING\.md#event-parity|ci-event-parity\.md#dependency-audit-rule)/.test(l) || /^\s*#\s*Event parity/.test(l))) unclassified.push(`${name}.yml › ${block.label}`);
      }
    }
    expect(unclassified).toEqual([]);
  });

  test('the event-parity table lists every classified workflow', () => {
    expect(readFileSync(join(root, 'docs/TESTING.md'), 'utf8')).toContain('### Event parity');
    const docs = readFileSync(join(root, 'docs/ci-event-parity.md'), 'utf8');
    const section = docs.slice(docs.indexOf('## Classification'), docs.indexOf('## Dependency-audit rule'));
    for (const name of ['test', 'stress', 'persistence-validation', 'convergence-nightly', 'native-locks', 'e2e', 'heavy-tests', 'macos-validation', 'scale-tier', 'semgrep', 'osv-scanner', 'nightly-watch', 'harness-check']) {
      expect(section, name).toContain(`${name}.yml`);
    }
    expect(docs).toContain('## Dependency-audit rule');
  });

  function convergenceScope(files: string): string {
    const result = spawnSync('bash', [join(root, 'scripts/ci-convergence-scope.sh')], { input: files, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  // #6712 PR 0: the convergence gate's own selector, not the native one: package.json is not a selector, so a
  // release-stamp PR does not run the gate.
  test('the convergence gate selects persistence, sync, projection, storage, driver and harness paths, never package.json alone', () => {
    for (const path of ['src/core/persistence/sync-run.ts', 'src/core/persistence/fault-points.ts', 'src/commands/sync/run.ts', 'src/commands/sync.ts',
      'src/core/sync-holds.ts', 'src/core/page-state/projections.ts', 'src/core/engine-sql/links.ts', 'src/core/storage/local.ts', 'src/core/storage-config.ts',
      'src/core/import-file.ts', 'src/core/markdown.ts', 'src/core/write-through.ts', 'src/core/postgres-engine.ts',
      'test/sync-convergence.serial.test.ts', 'test/fixtures/convergence-fault-kill.ts', 'test/helpers/convergence-brain.ts', 'scripts/ci-convergence-scope.sh', '.github/workflows/persistence-validation.yml',
      '.github/workflows/convergence-nightly.yml', 'bun.lock', 'vendor/postgres/src/connection.js']) {
      expect(convergenceScope(`README.md\n${path}\n`), path).toBe('run');
    }
    for (const path of ['package.json', 'VERSION', 'CHANGELOG.md', 'vendor/README.md', 'docs/guides/example.md', 'src/commands/doctor.ts', 'test/scripts/ci-pr-scope.test.ts', '.github/workflows/test.yml']) {
      expect(convergenceScope(`README.md\n${path}\n`), path).toBe('skip');
    }
    expect(convergenceScope('')).toBe('run');
    const large = Array.from({ length: 8000 }, (_, i) => `docs/guides/fixture-${i}-${'x'.repeat(72)}.md`);
    expect(convergenceScope(large.join('\n'))).toBe('skip');
    large.splice(large.length >> 1, 0, 'src/core/persistence/journal.ts');
    expect(convergenceScope(large.join('\n'))).toBe('run');
  });

  test('the planning job runs the convergence gate off pull requests and on any unreadable pull-request diff', () => {
    const step = load('test.yml').jobs.changes.steps!.find(entry => entry.id === 'convergence')!;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-convergence-'));
    try {
      const run = (event: string, gh: string, changedFiles = '1') => {
        writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\n${gh}\n`);
        chmodSync(join(dir, 'gh'), 0o755);
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const result = spawnSync('bash', ['-c', step.run!], { cwd: root, encoding: 'utf8',
          env: { PATH: `${dir}:${process.env.PATH}`, EVENT: event, PR: '7', REPO: 'example/repo', CHANGED_FILES: changedFiles, GITHUB_OUTPUT: output } });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf8').trim();
      };
      for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group']) expect(run(event, "printf 'docs/a.md\\n'"), event).toBe('convergence=run');
      expect(run('pull_request', "printf 'docs/a.md\\n'")).toBe('convergence=skip');
      expect(run('pull_request', "printf 'package.json\\n'")).toBe('convergence=skip');
      expect(run('pull_request', "printf 'src/core/persistence/journal.ts\\n'")).toBe('convergence=run');
      expect(run('pull_request', 'exit 1')).toBe('convergence=run');
      for (const count of ['', 'invalid', '3000', '99999']) expect(run('pull_request', "printf 'docs/a.md\\n'", count), count).toBe('convergence=run');
      expect(run('pull_request', "printf 'docs/a.md\\n'", '2')).toBe('convergence=run');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('the convergence job runs the PR cell on every event and skips only on the selector; the nightly cell runs only in its own workflow', () => {
    const job = load('persistence-validation.yml').jobs.convergence!;
    expect(evaluate(job.if!, { inputs: { convergence: 'skip' } })).toBe(false);
    for (const convergence of ['run', undefined]) expect(evaluate(job.if!, { inputs: { convergence } })).toBe(true);
    const cell = (workflow: Job) => {
      const step = workflow.steps!.find(entry => entry.env?.GBRAIN_TEST_CONVERGENCE === '1')!;
      return Object.fromEntries(['NOTES', 'LATENCY_MS', 'KILLS', 'SEED'].map(key => [key, step.env![`GBRAIN_TEST_CONVERGENCE_${key}`]]));
    };
    expect(cell(job)).toEqual({ NOTES: '200', LATENCY_MS: '10', KILLS: '6', SEED: '6650' });
    const raw = loadYaml(readFileSync(join(root, '.github/workflows/convergence-nightly.yml'), 'utf8')) as {
      on: Record<string, unknown>; concurrency: { group: string; 'cancel-in-progress': boolean }; jobs: Record<string, Job & { name?: string }> };
    expect(Object.keys(raw.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(raw.concurrency).toEqual({ group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': false });
    const nightly = raw.jobs.convergence!;
    expect(nightly.strategy!.matrix.bun).toEqual(SUPPORTED_BUN);
    expect(nightly.name).toContain('seed ${{ inputs.seed || github.run_id }}');
    expect(cell(nightly)).toEqual({ NOTES: '2000', LATENCY_MS: '50', KILLS: '20', SEED: '${{ inputs.seed || github.run_id }}' });
    // Outside test-status: no workflow calls it, and test.yml's aggregator never names it.
    expect(readFileSync(join(root, '.github/workflows/test.yml'), 'utf8')).not.toContain('convergence-nightly');
  });

  test('export scale runs 10,001 pages on pull requests and 100,001 everywhere else', () => {
    const step = load('test.yml').jobs['slow-entity-resolve-perf'].steps!.find(entry => entry.run?.includes('test/export-scale.slow.test.ts'))!;
    const expression = step.env!.GBRAIN_TEST_EXPORT_SCALE_PAGES!;
    expect(evaluate(expression, { github: { event_name: 'pull_request' } })).toBe('10001');
    expect(evaluate(expression, { github: { event_name: 'merge_group' } })).toBe('10001');
    for (const event_name of ['push', 'schedule', 'workflow_dispatch']) expect(evaluate(expression, { github: { event_name } })).toBe('100001');
  });

  // The shadow seed suites compare text folding against the database, so a
  // floating image tag on a gate VM or the local gate changes their result.
  test('the VM gate and the local gate run the Postgres image digest that CI shadow jobs pin', () => {
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    const pinned = (load('rust-addon-required.yml').jobs['rust-addon-shard'] as any).services.postgres.image as string;
    expect(pinned).toMatch(/^pgvector\/pgvector:pg16@sha256:[0-9a-f]{64}$/);
    expect(/PG_IMAGE="\$\{PG_IMAGE:-([^}]+)\}"/.exec(read('scripts/ubicloud/setup-ci-vm.sh'))?.[1]).toBe(pinned);
    const compose = loadYaml(read('docker-compose.ci.yml')) as { services: Record<string, { image?: string }> };
    const servers = Object.entries(compose.services).filter(([name]) => /^postgres-\d+$/.test(name));
    expect(servers).toHaveLength(4);
    for (const [, service] of servers) expect(service.image).toBe(pinned);
  });

  // #4479: a local gate or VM on a different Bun than CI produced
  // runtime-only skew, so every single-version pin moves together.
  test('every single-version Bun pin matches the primary, and matrices run every supported version', () => {
    const primary = PRIMARY_BUN;
    // #7373: release binaries embed this Bun, so it never drops below the first release with the CVE-2026-111497 fix.
    expect(Bun.semver.order(primary, SECURE_BUN_VERSION)).toBeGreaterThanOrEqual(0);
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    const workflows = ['test', 'e2e', 'heavy-tests', 'macos-validation', 'persistence-validation', 'release', 'native-locks']
      .map(name => read(`.github/workflows/${name}.yml`)).join('\n');
    const pinned = [...workflows.matchAll(/bun-version:\s*(\S+)/g)].map(match => match[1]).filter(value => !value.startsWith('$'));
    expect(pinned.length).toBeGreaterThan(30);
    expect([...new Set(pinned)]).toEqual([primary]);
    expect(/oven\/bun:\$\{GBRAIN_CI_BUN_TAG:-([^}]+)\}/.exec(read('docker-compose.ci.yml'))?.[1]).toBe(primary);
    expect(/BUN_VERSION="\$\{BUN_VERSION:-([^}]+)\}"/.exec(read('scripts/ubicloud/setup-ci-vm.sh'))?.[1]).toBe(primary);
    // A gate VM's Node is CI's pinned Node: apt's Node 18 cannot import the .ts file the packaging test imports.
    expect(/NODE_VERSION="\$\{NODE_VERSION:-([^}]+)\}"/.exec(read('scripts/ubicloud/setup-ci-vm.sh'))?.[1]).toBe(/node-version:\s*(\S+)/.exec(read('.github/workflows/native-locks.yml'))?.[1]);
    expect(/\?\? "([\d.]+)";/.exec(read('scripts/ci-ubicloud.ts'))?.[1]).toBe(primary);
    expect(/^gbrain_bun_version=(\S+)$/m.exec(read('scripts/setup-in-agent.sh'))?.[1]).toBe(primary);
    expect(/ARG BUN_IMAGE=oven\/bun:(\S+)/.exec(read('tests/docker/Dockerfile'))?.[1]).toBe(primary);
    expect(/GBRAIN_E2E_BUN_IMAGE:-oven\/bun:([^}]+)\}/.exec(read('tests/docker/bootstrap-e2e.sh'))?.[1]).toBe(primary);
    const matrices = [load('test.yml').jobs['security-regressions'], ...Object.values(load('persistence-validation.yml').jobs)]
      .map(job => job.strategy?.matrix.bun).filter(Boolean);
    expect(matrices).toHaveLength(8);
    for (const bun of matrices) expect(bun).toEqual(SUPPORTED_BUN);
    for (const job of ['native', 'musl']) {
      expect(native[job].strategy!.matrix.bun).toEqual(SUPPORTED_BUN);
    }
  });
});
