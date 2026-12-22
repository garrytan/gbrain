import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Workflow = {
  on?: { pull_request?: { branches?: string[]; paths?: string[]; 'paths-ignore'?: string[] } };
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  jobs: { keyless: { if?: string; 'runs-on': string; steps: Step[] } };
};

const REPO = join(import.meta.dir, '../..');
const text = readFileSync(join(REPO, '.github/workflows/harness-check.yml'), 'utf8');
const wf = load(text) as Workflow;
const steps = wf.jobs.keyless.steps;

describe('harness-check workflow public base-image cache safety invariants', () => {
  test('never sets workflow-level paths/paths-ignore on required keyless check, grants pull-requests: read, and gates all heavy steps on gate + scope', () => {
    expect(wf.on?.pull_request?.['paths-ignore']).toBeUndefined();
    expect(wf.on?.pull_request?.paths).toBeUndefined();
    expect(wf.permissions?.contents).toBe('read');
    expect(wf.permissions?.['pull-requests']).toBe('read');
    expect(wf.jobs.keyless.if).toBe("github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository");
    expect(wf.jobs.keyless['runs-on']).toBe('ubuntu-latest');
    const gateIdx = steps.findIndex(s => s.id === 'gate');
    const scopeIdx = steps.findIndex(s => s.id === 'scope');
    expect(gateIdx).toBe(0);
    expect(scopeIdx).toBe(1);
    expect(steps[0]!.run).toContain('if [ "$HEAD_REPO" != "$REPO" ]');
    expect(steps[1]!.if).toBe("steps.gate.outputs.run == 'true'");
    for (let i = 2; i < steps.length; i++) {
      const cond = steps[i]!.if ?? '';
      expect(cond.includes("steps.gate.outputs.run == 'true'"), steps[i]!.name ?? String(i)).toBe(true);
      expect(cond.includes("steps.scope.outputs.run == 'true'"), steps[i]!.name ?? String(i)).toBe(true);
    }
  });

  test('non-cone sparse-checkout lists scripts/ci-bun-install.ts and every relative import it needs', () => {
    const checkouts = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(2);
    const bunInstallSrc = readFileSync(join(REPO, 'scripts/ci-bun-install.ts'), 'utf8');
    const relImports = [...bunInstallSrc.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map(m => `scripts/${m[1]}`);
    const requiredFiles = ['scripts/ci-bun-install.ts', ...relImports].sort();
    for (const step of checkouts) {
      expect(step.with?.['fetch-depth']).toBe(1);
      expect(step.with?.['sparse-checkout-cone-mode']).toBe(false);
      const entries = String(step.with?.['sparse-checkout'] ?? '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .sort();
      expect(entries).toEqual(requiredFiles);
    }
  });

  test('public base-image cache uses an exact content-hash key with zero restore-keys, runs before image build, and never caches private files or PGLite brains', () => {
    const restoreIdx = steps.findIndex(s => s.uses?.startsWith('actions/cache/restore@'));
    const saveIdx = steps.findIndex(s => s.uses?.startsWith('actions/cache/save@'));
    const buildIdx = steps.findIndex(s => /build-gbrain-image\.sh/.test(s.run ?? ''));
    expect(restoreIdx).toBeGreaterThan(0);
    expect(saveIdx).toBeGreaterThan(restoreIdx);
    expect(buildIdx).toBeGreaterThan(saveIdx);

    const restore = steps[restoreIdx]!;
    const save = steps[saveIdx]!;
    expect(restore.with?.['restore-keys']).toBeUndefined();
    expect(save.with?.['restore-keys']).toBeUndefined();
    expect(String(restore.with?.key)).toContain('harness-check-public-base-images-v1-');
    expect(String(save.with?.key)).toBe(String(restore.with?.key));
    expect(String(restore.with?.path)).toBe(String(save.with?.path));
    expect(String(restore.with?.path)).not.toMatch(/harness-evals|brain|gbrain-build|install/i);

    const prepStep = steps.find(s => /docker save/.test(s.run ?? ''));
    expect(prepStep).toBeDefined();
    expect(steps.indexOf(prepStep!)).toBeLessThan(buildIdx);
    const resolveStep = steps.find(s => s.id === 'base-images');
    expect(resolveStep).toBeDefined();
    expect(resolveStep!.run).toContain('^(oven/bun|debian):');
    expect(prepStep!.run).not.toContain('harness-eval/gbrain');
    expect(prepStep!.run).not.toContain('harness-eval/fake');
    expect(prepStep!.run).not.toContain('/brains');
  });

  test('pins HARNESS_EVALS_PIN to a post-keyword-keyless SHA and builds/checks matching -keyless image in order', () => {
    const pin = wf.env?.HARNESS_EVALS_PIN ?? '';
    expect(pin).toMatch(/^[0-9a-f]{40}$/);
    expect(pin).not.toBe('7e8d872edb6d121cc7376b1ce415bd04ad1f3bfe');

    const buildIdx = steps.findIndex(s => /build-gbrain-image\.sh/.test(s.run ?? ''));
    const checkIdx = steps.findIndex(s => /scripts\/gbrain-check\.ts/.test(s.run ?? ''));
    expect(buildIdx).toBeGreaterThan(-1);
    expect(checkIdx).toBeGreaterThan(buildIdx);

    const buildStep = steps[buildIdx]!;
    const checkStep = steps[checkIdx]!;
    expect(buildStep.env?.GBRAIN_SHA).toBeDefined();
    expect(buildStep.env?.GBRAIN_SHA).toBe(checkStep.env?.GBRAIN_SHA);

    const buildRun = buildStep.run!;
    const checkRun = checkStep.run!;
    expect(buildRun).toContain('--target keyword-keyless');
    const tag = /--tag\s+"([^"]+)"/.exec(buildRun)?.[1];
    const image = /--image\s+"([^"]+)"/.exec(checkRun)?.[1];
    expect(tag).toMatch(/:check-\$\{GBRAIN_SHA::12\}-keyless$/);
    expect(tag).not.toEndWith(':dev');
    expect(image).toBe(tag);
    expect(checkRun).toContain('--no-build');
  });

  describe('gate step fails closed on cross-scope rows, missing scoped trial/probe, and keyword-keyless missing-brain errors', () => {
    const gateStep = steps.find(s => s.name === 'Gate on the cross-scope page count')!;
    const runGate = (checkJson: Record<string, unknown>) => {
      const dir = mkdtempSync(join(tmpdir(), 'harness-gate-'));
      try {
        mkdirSync(join(dir, 'keyless'), { recursive: true });
        writeFileSync(join(dir, 'keyless', 'check.json'), JSON.stringify(checkJson));
        const script = gateStep.run!.replaceAll('/tmp/gbrain-check', dir);
        const res = spawnSync('bash', ['-e', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: { PATH: process.env.PATH! },
        });
        return { status: res.status, stdout: res.stdout, stderr: res.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const passingCheck = () => ({
      passed: ['ok starter', 'ok scoped'],
      failures: [] as string[],
      pin_diffs: [] as string[],
      evidence: {
        scoped: {
          grants: { alice: ['s1'] },
          probe: { outside: [] },
          probe_error: null as string | null,
          trial: { termination: 'ok', calls: [{ grant: 'alice', tool: 'gbrain.search', outcome: 'ok', source_ids_requested: null, sources: ['s1'] }] },
        },
      },
    });

    test('passes when scoped probe and trial are present with zero cross-scope rows and no missing-brain error', () => {
      const res = runGate(passingCheck());
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain('gate passed (cross-scope pages 0)');
    });

    test('fails closed when a missing-brain or keyword-keyless error appears in failures even with cross-scope 0', () => {
      const payload = passingCheck();
      payload.failures = ["HE-GBRAIN-008 missing brain 'heldout-member' in image: built with --target keyword-keyless"];
      const res = runGate(payload);
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain('missing-brain');
    });

    test('fails closed when scoped trial evidence is absent even if scoped probe succeeded', () => {
      const payload = passingCheck();
      (payload.evidence.scoped as Record<string, unknown>).trial = null;
      const res = runGate(payload);
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain('scoped');
    });

    test('fails closed when cross-scope rows are non-zero', () => {
      const payload = passingCheck();
      payload.evidence.scoped.probe.outside = [{ member: 'alice', source_id: 's2' }] as unknown as never[];
      const res = runGate(payload);
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain('cross-scope');
    });
  });

  describe('base-images step executes cleanly on fixture Dockerfiles and rejects non-allowlisted refs', () => {
    const resolveStep = steps.find(s => s.id === 'base-images')!;
    const runResolve = (gbrainDockerfile: string, fakeDockerfile: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'harness-base-imgs-'));
      try {
        const he = join(dir, 'harness-evals');
        mkdirSync(join(he, 'gbrain'), { recursive: true });
        mkdirSync(join(he, 'harnesses', '_fake'), { recursive: true });
        writeFileSync(join(he, 'gbrain', 'Dockerfile'), gbrainDockerfile);
        writeFileSync(join(he, 'harnesses', '_fake', 'Dockerfile'), fakeDockerfile);
        const ghOut = join(dir, 'github-output.txt');
        writeFileSync(ghOut, '');
        const res = spawnSync('bash', ['-e', '-c', resolveStep.run!], {
          cwd: dir,
          encoding: 'utf8',
          env: { PATH: process.env.PATH!, RUNNER_TEMP: dir, GITHUB_OUTPUT: ghOut },
        });
        const outputs = Object.fromEntries(
          readFileSync(ghOut, 'utf8')
            .split(/\r?\n/)
            .filter(Boolean)
            .map(line => {
              const eq = line.indexOf('=');
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
        );
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('resolves tagged public oven/bun and debian FROM refs and emits a 16-hex hash', () => {
      const res = runResolve('FROM oven/bun:1.4.4-debian AS base\nRUN echo ok\n', 'FROM debian:bookworm-slim\n');
      expect(res.status, res.stderr).toBe(0);
      expect(res.outputs.gbrain_base).toBe('oven/bun:1.4.4-debian');
      expect(res.outputs.fake_base).toBe('debian:bookworm-slim');
      expect(res.outputs.hash).toMatch(/^[0-9a-f]{16}$/);
    });

    test('resolves digest-pinned public oven/bun and debian FROM refs', () => {
      const d1 = 'a'.repeat(64);
      const d2 = 'b'.repeat(64);
      const res = runResolve(`FROM oven/bun:1.4.4-debian@sha256:${d1} AS base\n`, `FROM debian:bookworm-slim@sha256:${d2}\n`);
      expect(res.status, res.stderr).toBe(0);
      expect(res.outputs.gbrain_base).toBe(`oven/bun:1.4.4-debian@sha256:${d1}`);
      expect(res.outputs.fake_base).toBe(`debian:bookworm-slim@sha256:${d2}`);
    });

    test('rejects private or non-allowlisted registry FROM refs', () => {
      const res = runResolve('FROM ghcr.io/org/private-image:latest\n', 'FROM debian:bookworm-slim\n');
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain('unexpected public base image refs');
    });

    test('rejects malformed or missing FROM lines', () => {
      const res = runResolve('RUN echo no-from\n', 'FROM debian:bookworm-slim\n');
      expect(res.status).not.toBe(0);
    });
  });

  describe('in-job scope step skips non-runtime PRs quickly and fails open on runtime changes or API errors', () => {
    const scopeStep = steps.find(s => s.id === 'scope')!;
    const HEAD = 'a'.repeat(40);
    const BASE = 'b'.repeat(40);

    const runScope = (opts: {
      event?: string;
      changedFiles?: number;
      baseRef?: string;
      baseSha?: string;
      files?: Array<{ filename: string; previous_filename?: string }>;
      prAfter?: { headSha?: string; baseSha?: string; baseRef?: string; changedFiles?: number };
      ghFail?: boolean;
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'harness-scope-'));
      try {
        const binDir = join(dir, 'bin');
        mkdirSync(binDir, { recursive: true });
        const ghOut = join(dir, 'github-output.txt');
        const ghSummary = join(dir, 'github-summary.md');
        const counter = join(dir, 'pr-calls.txt');
        const filesJson = join(dir, 'files.json');
        const prBeforeJson = join(dir, 'pr-before.json');
        const prAfterJson = join(dir, 'pr-after.json');
        const changedFiles = opts.changedFiles ?? (opts.files ?? []).length;
        const prBeforeObj = {
          head: { sha: HEAD },
          base: { sha: opts.baseSha ?? BASE, ref: opts.baseRef ?? 'master' },
          changed_files: changedFiles,
        };
        const prAfterObj = {
          head: { sha: opts.prAfter?.headSha ?? prBeforeObj.head.sha },
          base: { sha: opts.prAfter?.baseSha ?? prBeforeObj.base.sha, ref: opts.prAfter?.baseRef ?? prBeforeObj.base.ref },
          changed_files: opts.prAfter?.changedFiles ?? prBeforeObj.changed_files,
        };
        writeFileSync(ghOut, '');
        writeFileSync(ghSummary, '');
        writeFileSync(counter, '0');
        writeFileSync(filesJson, JSON.stringify(opts.files ?? []));
        writeFileSync(prBeforeJson, JSON.stringify(prBeforeObj));
        writeFileSync(prAfterJson, JSON.stringify(prAfterObj));

        // Forward the workflow step's actual --jq filter to jq -r so any drift in the workflow filter is caught.
        const ghStub = join(binDir, 'gh');
        writeFileSync(
          ghStub,
          [
            '#!/usr/bin/env bash',
            'set -euo pipefail',
            opts.ghFail ? 'echo "simulated gh failure" >&2; exit 1' : '',
            'jq_filter=""',
            'endpoint=""',
            'shift # drop "api"',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    --jq) jq_filter="$2"; shift 2 ;;',
            '    --paginate) shift ;;',
            '    *) endpoint="$1"; shift ;;',
            '  esac',
            'done',
            'if [[ "$endpoint" == *"/files?"* ]]; then',
            `  jq -r "$jq_filter" "${filesJson}"`,
            'else',
            `  n=$(cat "${counter}")`,
            '  n=$((n + 1))',
            `  printf "%s" "$n" > "${counter}"`,
            `  if [ "$n" -eq 1 ]; then jq -r "$jq_filter" "${prBeforeJson}"; else jq -r "$jq_filter" "${prAfterJson}"; fi`,
            'fi',
          ].join('\n'),
          { mode: 0o755 },
        );

        const res = spawnSync('bash', ['-e', '-c', scopeStep.run!], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: `${binDir}:${process.env.PATH!}`,
            GH_TOKEN: 'stub-token',
            EVENT: opts.event ?? 'pull_request',
            REPO: 'garrytan/gbrain',
            PR: '12920',
            HEAD_SHA: HEAD,
            GITHUB_OUTPUT: ghOut,
            GITHUB_STEP_SUMMARY: ghSummary,
          },
        });
        const outputs = Object.fromEntries(
          readFileSync(ghOut, 'utf8')
            .split(/\r?\n/)
            .filter(Boolean)
            .map(line => {
              const eq = line.indexOf('=');
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
        );
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          outputs,
          summary: readFileSync(ghSummary, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('skips heavy build with zero stderr and literal keyless summary when PR only touches non-runtime paths', () => {
      const res = runScope({
        files: [
          { filename: 'changelog.d/sample-entry.md' },
          { filename: 'docs/ci-event-parity.md' },
          { filename: 'rust/Cargo.toml' },
          { filename: 'rust-next/src/lib.rs' },
          { filename: 'internal/notes.txt' },
          { filename: 'behavior-changes.d/item.md' },
          { filename: 'test/unit.test.ts' },
          { filename: 'tests/extra.ts' },
          { filename: 'spec/a.tla' },
          { filename: 'benchmarks/run.ts' },
          { filename: 'recipes/demo.md' },
          { filename: 'README.md' },
          { filename: 'llms.txt' },
          { filename: 'llms-full.txt' },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.outputs.run).toBe('false');
      expect(res.stdout).toContain('::notice::harness-check skipped');
      expect(res.summary).toContain('skipped (non-runtime paths only)');
      expect(res.summary).toContain('required `keyless` check satisfied.');
    });

    test('runs full build on runtime files, nested skill/template markdown, and workflow self-edits', () => {
      for (const path of [
        'src/core/ops/search.ts',
        'skills/conventions/brain-first.md',
        'templates/brain.md',
        '.github/workflows/harness-check.yml',
      ]) {
        const res = runScope({ files: [{ filename: path }] });
        expect(res.status, `${path}: ${res.stderr}`).toBe(0);
        expect(res.stderr, path).toBe('');
        expect(res.outputs.run, path).toBe('true');
        expect(res.summary, path).toBe('');
      }
    });

    test('runs full build when a runtime file is renamed into an ignored directory', () => {
      const res = runScope({
        files: [{ filename: 'docs/moved.md', previous_filename: 'src/core/moved.ts' }],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.outputs.run).toBe('true');
    });

    test('fails open (run=true) on gh API error, truncated count, concurrent push, non-master base, capped PR, or non-PR event', () => {
      const apiErr = runScope({ files: [{ filename: 'docs/a.md' }], ghFail: true });
      expect(apiErr.status).toBe(0);
      expect(apiErr.outputs.run).toBe('true');

      const truncated = runScope({ files: [{ filename: 'docs/a.md' }], changedFiles: 2 });
      expect(truncated.status).toBe(0);
      expect(truncated.outputs.run).toBe('true');

      const capped = runScope({ files: [{ filename: 'docs/a.md' }], changedFiles: 3000 });
      expect(capped.status).toBe(0);
      expect(capped.outputs.run).toBe('true');

      const raced = runScope({
        files: [{ filename: 'docs/a.md' }],
        prAfter: { headSha: 'c'.repeat(40) },
      });
      expect(raced.status).toBe(0);
      expect(raced.outputs.run).toBe('true');

      const nonMaster = runScope({ files: [{ filename: 'docs/a.md' }], baseRef: 'release/v1' });
      expect(nonMaster.status).toBe(0);
      expect(nonMaster.outputs.run).toBe('true');

      const nonPr = runScope({ event: 'workflow_dispatch', files: [{ filename: 'docs/a.md' }] });
      expect(nonPr.status).toBe(0);
      expect(nonPr.outputs.run).toBe('true');
    });
  });
});
