import { describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Step = { id?: string; name?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; 'continue-on-error'?: boolean; 'timeout-minutes'?: number };
type Job = { name?: string; needs?: string | string[]; if?: string; 'runs-on'?: string; 'timeout-minutes'?: number; outputs?: Record<string, string>; steps?: Step[] };
type Workflow = {
  name?: string;
  on: {
    pull_request?: { paths?: string[] };
    push?: { branches?: string[]; paths?: string[] };
    workflow_dispatch?: unknown;
    schedule?: unknown;
  };
  jobs: Record<string, Job>;
};
type RunProfile = {
  workflow: string;
  events: string[];
  jobs: string[];
  artifact: string;
  os?: string;
  skippable?: unknown;
  max_age_hours?: number;
};

const root = join(import.meta.dir, '../..');
const loadRustWorkflow = () => loadYaml(readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8')) as Workflow;
const loadPregate = () => JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, RunProfile> };

function evalGhaExpr(expr: string, ctx: Record<string, unknown>): unknown {
  const jsExpr = expr
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/needs\.([\w-]+)\./g, (_, job: string) => `needs[${JSON.stringify(job)}].`);
  return runInNewContext(jsExpr, { cancelled: () => false, ...ctx }, { timeout: 100 });
}

function globToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length;) {
    if (pattern.startsWith('/**/', i)) { out += '/(?:.*/)?'; i += 4; }
    else if (pattern.startsWith('**/', i)) { out += '(?:.*/)?'; i += 3; }
    else if (pattern.startsWith('/**', i)) { out += '/.*'; i += 3; }
    else if (pattern.startsWith('**', i)) { out += '.*'; i += 2; }
    else if (pattern[i] === '*') { out += '[^/]*'; i += 1; }
    else { out += pattern[i]!.replace(/[.+^$()|\\]/g, '\\$&'); i += 1; }
  }
  return new RegExp(`${out}$`);
}

function matchesAnyPath(patterns: string[], file: string): boolean {
  return patterns.some(p => globToRegex(p).test(file));
}

function parseOutputs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.trim().split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

describe('rust-engine.yml/addon run_profile and rust-engine-tree artifact', () => {
  test('.gstack/pregate.json declares a strict tree+workflow+jobs-verified rust-engine.yml/addon profile', () => {
    const pregate = loadPregate();
    const profile = pregate.run_profiles['rust-engine.yml/addon'];
    expect(profile).toBeDefined();
    expect(profile!.workflow).toBe('rust-engine.yml');
    expect(profile!.events).toEqual(['workflow_dispatch', 'push']);
    expect(profile!.artifact).toBe('rust-engine-tree');
    // The run also covers macOS on a release; leaving os unset matches native-locks.yml/native and avoids single-OS auto-carry mismatches.
    expect(profile!.os).toBeUndefined();
    // Never accept skipped/partial runs for rust-engine.yml/addon.
    expect(profile!.skippable).toBeUndefined();

    const wf = loadRustWorkflow();
    const expectedJobs = [
      wf.jobs.scope!.name ?? 'scope',
      wf.jobs.checks!.name!,
      wf.jobs['linux-addon']!.name!,
      'Addon and Bun smoke / linux-x64-glibc',
      wf.jobs['shadow-follow']!.name!,
      wf.jobs['shadow-follow-pg']!.name!,
      wf.jobs['keyword-goldens']!.name!,
      wf.jobs['without-rust']!.name!,
      wf.jobs['rust-engine-tree']!.name!,
    ];
    expect(profile!.jobs).toEqual(expectedJobs);
  });

  test('rust-engine-tree job is fail-closed on event, scope, cancellation, and every upstream job result', () => {
    const wf = loadRustWorkflow();
    const job = wf.jobs['rust-engine-tree'];
    expect(job).toBeDefined();
    expect(job!.name).toBe('rust-engine-tree');
    // test/scripts/ci-runner-routing.test.ts evaluates the runner expression for each event.
    expect(job!['runs-on']).toBe(wf.jobs.scope!['runs-on']);
    expect(job!['timeout-minutes']).toBe(8);
    expect(wf.jobs.scope!['timeout-minutes']).toBe(8);
    for (const [jName, jSpec] of [['scope', wf.jobs.scope!], ['rust-engine-tree', job!]] as const) {
      const first = jSpec.steps!.find(s => s.id === 'checkout');
      const retry = jSpec.steps!.find(s => s.name === 'Check out again after a stalled first attempt');
      expect(first?.['continue-on-error'], `${jName} checkout continue-on-error`).toBe(true);
      expect(retry?.uses, `${jName} checkout retry uses`).toBe(first?.uses);
      expect(retry?.if, `${jName} checkout retry if`).toContain("steps.checkout.outcome == 'failure'");
      expect(retry?.with, `${jName} checkout retry with`).toEqual(first?.with);
    }

    const needed = Array.isArray(job!.needs) ? job!.needs : job!.needs ? [job!.needs] : [];
    expect([...needed].sort()).toEqual([
      'addon',
      'checks',
      'keyword-goldens',
      'linux-addon',
      'scope',
      'shadow-follow',
      'shadow-follow-pg',
      'without-rust',
    ]);

    const upload = job!.steps!.find(s => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.name).toBe('rust-engine-tree');
    expect(String(upload?.with?.path ?? '')).toMatch(/tree\.json$/);
    expect(upload?.with?.['if-no-files-found']).toBe('error');
    expect(upload?.with?.overwrite).toBe(true);

    const allSuccessNeeds = (overrides: Record<string, unknown> = {}) => ({
      scope: { result: 'success', outputs: { run: 'true', rust: 'true', macos: 'true', checks: 'true' } },
      checks: { result: 'success' },
      'linux-addon': { result: 'success' },
      addon: { result: 'success' },
      'shadow-follow': { result: 'success' },
      'shadow-follow-pg': { result: 'success' },
      'keyword-goldens': { result: 'success' },
      'without-rust': { result: 'success' },
      ...overrides,
    });

    for (const event_name of ['workflow_dispatch', 'push']) {
      expect(evalGhaExpr(job!.if!, { github: { event_name }, needs: allSuccessNeeds() }), event_name).toBe(true);
    }
    for (const event_name of ['pull_request', 'schedule', 'merge_group']) {
      expect(evalGhaExpr(job!.if!, { github: { event_name }, needs: allSuccessNeeds() }), event_name).toBe(false);
    }
    expect(evalGhaExpr(job!.if!, { github: { event_name: 'workflow_dispatch' }, cancelled: () => true, needs: allSuccessNeeds() })).toBe(false);

    for (const badJob of ['scope', 'checks', 'linux-addon', 'addon', 'shadow-follow', 'shadow-follow-pg', 'keyword-goldens', 'without-rust']) {
      for (const result of ['failure', 'skipped', 'cancelled']) {
        const needs = allSuccessNeeds({
          [badJob]: badJob === 'scope'
            ? { result, outputs: { run: 'true', rust: 'true', macos: 'true', checks: 'true' } }
            : { result },
        });
        expect(evalGhaExpr(job!.if!, { github: { event_name: 'workflow_dispatch' }, needs }), `${badJob}=${result}`).toBe(false);
      }
    }

    // The macOS cell runs nightly, so the receipt doesn't wait for it.
    expect(evalGhaExpr(job!.if!, { github: { event_name: 'push' }, needs: allSuccessNeeds({ scope: { result: 'success', outputs: { run: 'true', rust: 'true', macos: 'false', checks: 'true' } } }) })).toBe(true);
    for (const flag of ['run', 'rust', 'checks'] as const) {
      const outputs = { run: 'true', rust: 'true', macos: 'true', checks: 'true', [flag]: 'false' };
      expect(
        evalGhaExpr(job!.if!, { github: { event_name: 'push' }, needs: allSuccessNeeds({ scope: { result: 'success', outputs } }) }),
        `scope.${flag}=false`,
      ).toBe(false);
    }
  });

  test('Record rust-engine-tree writes exact gstack tree.json covering every addon test file and refuses mismatched HEAD_SHA or targets', () => {
    const wf = loadRustWorkflow();
    const recordStep = wf.jobs['rust-engine-tree']!.steps!.find(s => s.name === 'Record rust-engine-tree');
    expect(recordStep?.run).toBeDefined();

    const addonPoolStep = wf.jobs.addon!.steps!.find(s => s.name?.startsWith('Engine tests against the built addon'));
    expect(addonPoolStep?.run).toBeDefined();
    const explicitAddonTests = [...new Set([...addonPoolStep!.run!.matchAll(/test\/[A-Za-z0-9_./-]+\.test\.ts/g)].map(m => m[0]))];
    const parityTests = readdirSync(join(root, 'test/engine-parity'))
      .filter(f => f.endsWith('.test.ts'))
      .map(f => `test/engine-parity/${f}`);
    const expectedFiles = [...new Set([...explicitAddonTests, ...parityTests])].sort();
    expect(explicitAddonTests.length).toBeGreaterThanOrEqual(18);
    expect(parityTests.length).toBeGreaterThan(0);

    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const headTree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const wfBlobSha = spawnSync('git', ['rev-parse', 'HEAD:.github/workflows/rust-engine.yml'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const fullTargets = '[{"target":"linux-x64-glibc"},{"target":"darwin-arm64"}]';

    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-rust-tree-'));
    try {
      mkdirSync(join(tmp, 'rust-engine-macos-image'), { recursive: true });
      writeFileSync(join(tmp, 'rust-engine-macos-image/macos-image.json'), JSON.stringify({ macos_image_version: '20261215.0569.1' }));
      const ok = spawnSync('bash', ['-c', recordStep!.run!], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: tmp,
          RUN_ID: '123456789',
          RUN_ATTEMPT: '2',
          EVENT: 'workflow_dispatch',
          WORKFLOW: 'Rust engine',
          HEAD_SHA: headSha,
          TARGETS: fullTargets,
          SCCACHE: 'on',
          LINUX_IMAGE_VERSION: '20261214.36.1',
        },
      });
      expect(ok.status, ok.stderr).toBe(0);
      const rec = JSON.parse(readFileSync(join(tmp, 'rust-engine-tree/tree.json'), 'utf8')) as Record<string, unknown>;
      expect(rec).toEqual({
        profile: 'rust-engine.yml/addon',
        run_id: 123456789,
        run_attempt: 2,
        sha: headSha,
        head_sha: headSha,
        tree: headTree,
        workflow_blob_sha: wfBlobSha,
        sccache: 'on',
        linux_image_version: '20261214.36.1',
        macos_image_version: '20261215.0569.1',
        event: 'workflow_dispatch',
        workflow: 'Rust engine',
        os: ['Linux', 'macOS'],
        files: expectedFiles,
      });
      expect(rec.reused).toBeUndefined();
      expect(rec.reuse).toBeUndefined();

      // Every negative Record rust-engine-tree case runs in a fresh temp dir and writes NO tree.json.
      const badCases: Array<[string, Record<string, string>]> = [
        ['mismatched HEAD_SHA', { HEAD_SHA: '0'.repeat(40) }],
        ['targets omitting linux-x64-glibc', { TARGETS: '[{"target":"darwin-arm64"}]' }],
        ['RUN_ID=0', { RUN_ID: '0' }],
        ['RUN_ID=01 (leading zero)', { RUN_ID: '01' }],
        ['RUN_ID=abc', { RUN_ID: 'abc' }],
        ['RUN_ATTEMPT=0', { RUN_ATTEMPT: '0' }],
        ['RUN_ATTEMPT=abc', { RUN_ATTEMPT: 'abc' }],
      ];
      for (const [label, overrides] of badCases) {
        const caseTmp = mkdtempSync(join(tmpdir(), 'gbrain-rust-tree-bad-'));
        try {
          const bad = spawnSync('bash', ['-c', recordStep!.run!], {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              RUNNER_TEMP: caseTmp,
              RUN_ID: '123456789',
              RUN_ATTEMPT: '1',
              EVENT: 'push',
              WORKFLOW: 'Rust engine',
              HEAD_SHA: headSha,
              TARGETS: fullTargets,
              ...overrides,
            },
          });
          expect(bad.status, label).not.toBe(0);
          expect(existsSync(join(caseTmp, 'rust-engine-tree/tree.json')), `${label} writes no tree.json`).toBe(false);
        } finally {
          rmSync(caseTmp, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('rust-engine.yml narrowed Cargo triggers and version-only package.json scope', () => {
  test('pull_request and push triggers narrow Cargo manifests to rust/ and exclude rust-next/**', () => {
    const wf = loadRustWorkflow();
    const prPaths = wf.on.pull_request?.paths ?? [];
    const pushPaths = wf.on.push?.paths ?? [];

    for (const [label, paths] of [['pull_request', prPaths], ['push', pushPaths]] as const) {
      expect(paths, `${label} must drop wildcard **/Cargo.toml`).not.toContain('**/Cargo.toml');
      expect(paths, `${label} must drop wildcard **/Cargo.lock`).not.toContain('**/Cargo.lock');
      for (const required of ['rust/Cargo.toml', 'rust/Cargo.lock', 'rust/**/Cargo.toml', 'rust/**/Cargo.lock', 'scripts/ci-manifest-diff.sh', 'package.json', 'bun.lock', 'scripts/ci-bun-install.ts']) {
        expect(paths, `${label} includes ${required}`).toContain(required);
      }
      for (const hit of ['rust/Cargo.toml', 'rust/Cargo.lock', 'rust/bench/Cargo.toml', 'rust/crates/gbrain-store/Cargo.toml']) {
        expect(matchesAnyPath(paths, hit), `${label} matches ${hit}`).toBe(true);
      }
      for (const miss of ['rust-next/Cargo.toml', 'rust-next/Cargo.lock', 'rust-next/crates/foo/Cargo.toml', 'rust-next/src/lib.rs']) {
        expect(matchesAnyPath(paths, miss), `${label} excludes ${miss}`).toBe(false);
      }
    }
  });

  test('scope job skips pure package.json version bumps fail-closed on PR and push, narrows Cargo checks_paths, and never skips dispatch', () => {
    const wf = loadRustWorkflow();
    const scopeStep = wf.jobs.scope!.steps!.find(s => s.id === 'scope')!;
    expect(scopeStep?.run).toBeDefined();

    const baseSha = '1'.repeat(40);
    const headSha = '2'.repeat(40);
    const basePkg = { name: 'gbrain', version: '0.60.900.0', scripts: { 'rust:build': 'bun rust/scripts/build.ts' } };
    const versionOnlyPkg = { ...basePkg, version: '0.60.901.0' };
    const scriptChangedPkg = { ...basePkg, version: '0.60.901.0', scripts: { 'rust:build': 'bun rust/scripts/build.ts --release' } };

    type MockOpts = {
      event: string;
      prFiles?: Array<{ filename: string; previous_filename?: string }>;
      changedFiles?: string;
      prStateBefore?: string;
      prStateAfter?: string;
      compare?: { status: string; ahead_by: number; behind_by?: number; files: Array<{ filename: string; previous_filename?: string }> } | 'fail';
      basePkgJson?: Record<string, unknown> | 'fail';
      headPkgJson?: Record<string, unknown> | 'fail';
      baseSha?: string;
      headSha?: string;
      failingNode?: boolean;
      workflowOverride?: string | 'missing';
      refName?: string;
      macosInput?: boolean;
      labels?: string[];
    };

    const runScope = (opts: MockOpts) => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-scope-'));
      try {
        const bSha = opts.baseSha ?? baseSha;
        const hSha = opts.headSha ?? headSha;
        const prFilesPath = join(dir, 'pr-files.json');
        const comparePath = join(dir, 'compare.json');
        const basePkgPath = join(dir, 'base-pkg.json');
        const headPkgPath = join(dir, 'head-pkg.json');
        const prSeenPath = join(dir, 'pr-seen');
        writeFileSync(prFilesPath, JSON.stringify(opts.prFiles ?? []));
        writeFileSync(comparePath, opts.compare && opts.compare !== 'fail' ? JSON.stringify(opts.compare) : '');
        if (opts.basePkgJson !== 'fail') writeFileSync(basePkgPath, JSON.stringify(opts.basePkgJson ?? basePkg));
        if (opts.headPkgJson !== 'fail') writeFileSync(headPkgPath, JSON.stringify(opts.headPkgJson ?? versionOnlyPkg));
        const prBefore = opts.prStateBefore ?? `${hSha} ${bSha} master`;
        const prAfter = opts.prStateAfter ?? prBefore;
        const ghScript = [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'args="$*"',
          'if [[ "$args" == *"/pulls/"*"/files"* ]]; then',
          `  jq -r '.[] | "F \\(.filename | gsub("\\n"; " "))", (.previous_filename // empty | "P \\(gsub("\\n"; " "))")' '${prFilesPath}'`,
          '  exit 0',
          'fi',
          'if [[ "$args" == *"/pulls/"* ]]; then',
          `  if [ -e '${prSeenPath}' ]; then`,
          `    printf '%s\\n' '${prAfter}'`,
          '  else',
          `    touch '${prSeenPath}'`,
          `    printf '%s\\n' '${prBefore}'`,
          '  fi',
          '  exit 0',
          'fi',
          'if [[ "$args" == *"/compare/"* ]]; then',
          `  if [ ! -s '${comparePath}' ]; then exit 1; fi`,
          '  jq_expr=""',
          '  prev=""',
          '  for arg in "$@"; do',
          '    if [ "$prev" = "--jq" ]; then jq_expr="$arg"; break; fi',
          '    prev="$arg"',
          '  done',
          `  jq -r "$jq_expr" '${comparePath}'`,
          '  exit 0',
          'fi',
          `if [[ "$args" == *"/contents/package.json?ref=${bSha}"* ]]; then`,
          `  [ -f '${basePkgPath}' ] || exit 1`,
          `  cat '${basePkgPath}'`,
          '  exit 0',
          'fi',
          `if [[ "$args" == *"/contents/package.json?ref=${hSha}"* ]]; then`,
          `  [ -f '${headPkgPath}' ] || exit 1`,
          `  cat '${headPkgPath}'`,
          '  exit 0',
          'fi',
          'exit 1',
        ].join('\n') + '\n';
        writeFileSync(join(dir, 'gh'), ghScript);
        chmodSync(join(dir, 'gh'), 0o755);
        if (opts.failingNode) {
          writeFileSync(join(dir, 'node'), '#!/usr/bin/env bash\nexit 1\n');
          chmodSync(join(dir, 'node'), 0o755);
        }
        let runCwd = root;
        if (opts.workflowOverride !== undefined) {
          runCwd = join(dir, 'repo');
          mkdirSync(join(runCwd, 'scripts'), { recursive: true });
          copyFileSync(join(root, 'scripts/ci-manifest-diff.sh'), join(runCwd, 'scripts/ci-manifest-diff.sh'));
          if (opts.workflowOverride !== 'missing') {
            mkdirSync(join(runCwd, '.github/workflows'), { recursive: true });
            writeFileSync(join(runCwd, '.github/workflows/rust-engine.yml'), opts.workflowOverride);
          }
        }
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const res = spawnSync('bash', ['-c', scopeStep.run!], {
          cwd: runCwd,
          encoding: 'utf8',
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            EVENT: opts.event,
            REPO: 'garrytan/gbrain',
            PR: '42',
            HEAD_SHA: hSha,
            BASE_SHA: bSha,
            BASE_REF: 'master',
            CHANGED_FILES: opts.changedFiles ?? String((opts.prFiles ?? []).length),
            MACOS: String(evalGhaExpr(scopeStep.env!.MACOS!.replace('labels.*.name', "labels['*'].name"), {
              contains: (list: string[], item: string) => list.includes(item),
              startsWith: (text: string, prefix: string) => text.startsWith(prefix),
              github: { event_name: opts.event, ref_name: opts.refName ?? 'gbrain-train/u1-12345-1a2b3c4d', event: { pull_request: { labels: { '*': { name: opts.labels ?? [] } } } } },
              inputs: { macos: opts.macosInput ?? false },
            })),
            GITHUB_OUTPUT: output,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        return parseOutputs(readFileSync(output, 'utf8'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Release PR with version-only package.json + unrelated release stamps skips all Rust jobs.
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'VERSION' }, { filename: 'CHANGELOG.md' }, { filename: 'package.json' }, { filename: 'openclaw.plugin.json' }],
    })).toMatchObject({ run: 'false', rust: 'false', macos: 'false', checks: 'false' });

    // PR with ONLY version-only package.json skips cleanly (even when grep -v removes the only line).
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
    })).toMatchObject({ run: 'false', rust: 'false', macos: 'false', checks: 'false' });

    // PR with version-only package.json + rust-next/Cargo.toml skips cleanly (rust-next excluded).
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'rust-next/Cargo.toml' }, { filename: 'rust-next/Cargo.lock' }],
    })).toMatchObject({ run: 'false', rust: 'false', macos: 'false', checks: 'false' });

    // PR changing package.json scripts/deps runs in full (checks=true).
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
      headPkgJson: scriptChangedPkg,
    })).toMatchObject({ run: 'true', checks: 'true' });

    // PR with version-only package.json + src/mcp/server.ts runs addon/shadow-follow while skipping checks/macos.
    const mcpWithBump = runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'src/mcp/server.ts' }],
    });
    expect(mcpWithBump).toMatchObject({ run: 'true', rust: 'false', macos: 'false', checks: 'false' });
    expect(JSON.parse(mcpWithBump.targets!)).toEqual([{ target: 'linux-x64-glibc' }]);

    // PR with rust-next/Cargo.toml + src/mcp/server.ts does NOT match checks_paths (checks=false).
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'rust-next/Cargo.toml' }, { filename: 'src/mcp/server.ts' }],
    })).toMatchObject({ run: 'true', rust: 'false', macos: 'false', checks: 'false' });

    // PR with rust/Cargo.toml matches rust + checks; the macOS cell runs nightly.
    const realCargo = runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'rust/Cargo.toml' }],
    });
    expect(realCargo).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(JSON.parse(realCargo.targets!)).toEqual([{ target: 'linux-x64-glibc' }]);

    // Fail-closed PR cases: API failure on package.json, rename away from package.json, PR moved mid-read, >=3000 files.
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
      headPkgJson: 'fail',
    })).toMatchObject({ run: 'true', checks: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'other.json', previous_filename: 'package.json' }],
    })).toMatchObject({ run: 'true', checks: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
      prStateAfter: `${'9'.repeat(40)} ${baseSha} master`,
    })).toMatchObject({ run: 'true', checks: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
      changedFiles: '3000',
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });

    // Fail-closed trigger_path_verdict & PR guard cases: failing node, missing/malformed/commented workflows, unsupported globs, CHANGED_FILES=0.
    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'rust/crates/gbrain-store/src/lib.rs' }],
      failingNode: true,
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'docs/guide.md' }],
      failingNode: true,
    })).toMatchObject({ run: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'docs/guide.md' }],
      workflowOverride: 'missing',
    })).toMatchObject({ run: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'src/mcp/server.ts' }],
      workflowOverride: [
        'on:',
        '  pull_request:',
        '    paths:',
        "      - 'package.json'",
        '# top-level comment inside paths',
        '  # 2-space comment inside paths',
        '    # 4-space comment inside paths',
        "      - 'src/mcp/**'",
      ].join('\n'),
    })).toMatchObject({ run: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'docs/guide.md' }],
      workflowOverride: ['on:', '  pull_request:', '    paths:', '      - "!excluded/**"', "      - 'package.json'"].join('\n'),
    })).toMatchObject({ run: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }, { filename: 'docs/guide.md' }],
      workflowOverride: ['on:', '  pull_request:', '    paths:', '      not-a-list-entry'].join('\n'),
    })).toMatchObject({ run: 'true' });

    expect(runScope({
      event: 'pull_request',
      prFiles: [{ filename: 'package.json' }],
      changedFiles: '0',
    })).toMatchObject({ run: 'true', checks: 'true' });

    // Release push to master with version-only package.json skips cleanly.
    expect(runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'VERSION' }, { filename: 'package.json' }, { filename: 'CHANGELOG.md' }] },
    })).toMatchObject({ run: 'false', rust: 'false', macos: 'false', checks: 'false' });

    // Single-file version-only package.json push skips cleanly.
    expect(runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }] },
    })).toMatchObject({ run: 'false', rust: 'false', macos: 'false', checks: 'false' });

    // Push with non-version package.json edit runs in full (full push parity).
    const pushScriptEdit = runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }] },
      headPkgJson: scriptChangedPkg,
    });
    expect(pushScriptEdit).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(JSON.parse(pushScriptEdit.targets!)).toEqual([{ target: 'linux-x64-glibc' }]);

    // Push with version-only package.json + Rust-tracked path (src/mcp/server.ts) runs in full (full push parity).
    expect(runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }, { filename: 'src/mcp/server.ts' }] },
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });

    // Fail-closed push cases: compare failure, all-zero BASE_SHA, >=300 files, package.json fetch failure,
    // diverged/behind/identical/ahead_by=0/behind_by>0/empty files, push rename away from package.json, failing node.
    expect(runScope({ event: 'push', compare: 'fail' })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(runScope({
      event: 'push',
      baseSha: '0'.repeat(40),
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }] },
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(runScope({
      event: 'push',
      compare: {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        files: [{ filename: 'package.json' }, ...Array.from({ length: 299 }, (_, i) => ({ filename: `docs/f-${i}.md` }))],
      },
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }] },
      headPkgJson: 'fail',
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    for (const badCompare of [
      { status: 'diverged', ahead_by: 1, behind_by: 1, files: [{ filename: 'package.json' }] },
      { status: 'behind', ahead_by: 0, behind_by: 1, files: [{ filename: 'package.json' }] },
      { status: 'identical', ahead_by: 0, behind_by: 0, files: [{ filename: 'package.json' }] },
      { status: 'ahead', ahead_by: 0, behind_by: 0, files: [{ filename: 'package.json' }] },
      { status: 'ahead', ahead_by: 1, behind_by: 1, files: [{ filename: 'package.json' }] },
      { status: 'ahead', ahead_by: 1, behind_by: 0, files: [] },
      { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'other.json', previous_filename: 'package.json' }] },
    ]) {
      expect(runScope({ event: 'push', compare: badCompare }), JSON.stringify(badCompare)).toMatchObject({
        run: 'true',
        rust: 'true',
        macos: 'false',
        checks: 'true',
      });
    }
    expect(runScope({
      event: 'push',
      compare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'package.json' }, { filename: 'docs/a.md' }] },
      failingNode: true,
    })).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });

    // workflow_dispatch and schedule NEVER skip.
    const dispatched = runScope({ event: 'workflow_dispatch', compare: 'fail' });
    expect(dispatched).toMatchObject({ run: 'true', rust: 'true', macos: 'false', checks: 'true' });
    expect(JSON.parse(dispatched.targets!)).toEqual([{ target: 'linux-x64-glibc' }]);
    // The macOS cell: alone on the schedule, and with the Linux one for a release, the input or the label.
    const nightly = runScope({ event: 'schedule' });
    expect(nightly).toMatchObject({ run: 'true', macos: 'true', checks: 'true' });
    expect(JSON.parse(nightly.targets!)).toEqual([{ target: 'darwin-arm64' }]);
    expect(evalGhaExpr(loadRustWorkflow().jobs.addon!.if!, { github: { event_name: 'schedule' }, needs: { scope: { result: 'success', outputs: nightly }, 'reuse-join': { outputs: {} } } })).toBe(true);
    for (const asked of [
      runScope({ event: 'workflow_dispatch', refName: 'release/0.60.900.0' }),
      runScope({ event: 'workflow_dispatch', macosInput: true }),
      runScope({ event: 'pull_request', prFiles: [{ filename: 'rust/Cargo.toml' }], labels: ['macos-validation'] }),
    ]) expect(JSON.parse(asked.targets!)).toEqual([{ target: 'linux-x64-glibc' }, { target: 'darwin-arm64' }]);
  });

  test('downstream jobs skip when scope.outputs.run is false and fail closed when scope output is empty', () => {
    const wf = loadRustWorkflow();
    const skipped = { scope: { result: 'success', outputs: { run: 'false', rust: 'false', macos: 'false', checks: 'false' } } };
    const failedScope = { scope: { result: 'failure', outputs: {} } };

    for (const name of ['checks', 'linux-addon', 'addon', 'keyword-goldens', 'without-rust'] as const) {
      expect(evalGhaExpr(wf.jobs[name]!.if!, { github: { event_name: 'push' }, needs: skipped }), `${name} skips`).toBe(false);
    }
    for (const name of ['checks', 'linux-addon', 'without-rust'] as const) {
      expect(evalGhaExpr(wf.jobs[name]!.if!, { github: { event_name: 'push' }, needs: failedScope }), `${name} fails closed`).toBe(true);
    }
  });
});
