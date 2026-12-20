import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Workflow = { on?: { pull_request?: { branches?: string[]; 'paths-ignore'?: string[] } }; env?: Record<string, string>; jobs: { keyless: { if?: string; 'runs-on': string; steps: Step[] } } };

const REPO = join(import.meta.dir, '../..');
const text = readFileSync(join(REPO, '.github/workflows/harness-check.yml'), 'utf8');
const wf = load(text) as Workflow;
const steps = wf.jobs.keyless.steps;

describe('harness-check workflow public base-image cache safety invariants', () => {
  test('runs on ubuntu-latest, skips fork PRs cleanly via job-level if + paths-ignore, and retains in-step fork guard as defense-in-depth', () => {
    expect(wf.on?.pull_request?.['paths-ignore']).toEqual(
      expect.arrayContaining(['docs/**', 'rust/**', 'rust-next/**', 'internal/**', '*.md']),
    );
    expect(wf.jobs.keyless.if).toBe("github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository");
    expect(wf.jobs.keyless['runs-on']).toBe('ubuntu-latest');
    const gateIdx = steps.findIndex(s => s.id === 'gate');
    expect(gateIdx).toBe(0);
    expect(steps[0]!.run).toContain('if [ "$HEAD_REPO" != "$REPO" ]');
    for (let i = 1; i < steps.length; i++) {
      const cond = steps[i]!.if ?? '';
      const isCheckoutRetry = steps[i]!.uses?.startsWith('actions/checkout@') && cond === "steps.checkout.outcome == 'failure'";
      expect(cond.includes("steps.gate.outputs.run == 'true'") || isCheckoutRetry, steps[i]!.name ?? String(i)).toBe(true);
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
});
