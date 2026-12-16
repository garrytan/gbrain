import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  'working-directory'?: string;
  run?: string;
  'timeout-minutes'?: number;
};

type Job = {
  name?: string;
  if?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  container?: unknown;
  steps?: Step[];
};

type Workflow = {
  name?: string;
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  jobs: Record<string, Job>;
};

const ROOT = join(import.meta.dir, '../..');
const workflowPath = join(ROOT, '.github/workflows/semgrep.yml');
const raw = readFileSync(workflowPath, 'utf8');
const workflow = load(raw) as Workflow;

describe('.github/workflows/semgrep.yml contract', () => {
  test('preserves required check identity, triggers, and permissions without Docker Hub container pulls', () => {
    expect(workflow.name).toBe('Semgrep');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.on?.pull_request).toEqual({ branches: ['master'] });
    expect(workflow.on?.schedule).toEqual([{ cron: '30 7 * * 1' }]);
    expect(Object.prototype.hasOwnProperty.call(workflow.on ?? {}, 'workflow_dispatch')).toBe(true);

    expect(workflow.env?.SEMGREP_VERSION).toBe('1.170.0');
    expect(workflow.env?.SEMGREP_WHEEL_URL).toMatch(/^https:\/\/files\.pythonhosted\.org\/.*\/semgrep-1\.170\.0-.*manylinux_2_34_x86_64\.whl$/);
    expect(workflow.env?.SEMGREP_WHEEL_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(workflow.env?.SEMGREP_EXCLUDE_NEWER).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      expect(job.container, `job ${jobId} must not pull a Docker Hub container image`).toBeUndefined();
      expect(job['runs-on'], jobId).toBe('ubuntu-latest');
      expect(job['timeout-minutes'], jobId).toBe(20);
    }
    expect(raw).not.toContain('semgrep/semgrep:');
  });

  test('installs pinned checksum-verified semgrep before checkout and isolates uv from repo config in both jobs', () => {
    for (const jobId of ['semgrep', 'semgrep-full'] as const) {
      const steps = workflow.jobs[jobId]?.steps ?? [];
      const setupUvIdx = steps.findIndex(step => step.uses?.startsWith('astral-sh/setup-uv@'));
      const installIdx = steps.findIndex(step => step.run?.includes('sha256sum -c -') && step.run?.includes('uv pip install'));
      const checkoutIdx = steps.findIndex(step => step.uses?.startsWith('actions/checkout@'));
      const scanIdx = steps.findIndex(step => step.run?.includes('semgrep scan'));

      expect(setupUvIdx, `${jobId} missing astral-sh/setup-uv`).toBeGreaterThanOrEqual(0);
      expect(installIdx, `${jobId} missing checksum-verified Semgrep install step`).toBeGreaterThanOrEqual(0);
      expect(checkoutIdx, `${jobId} missing actions/checkout`).toBeGreaterThanOrEqual(0);
      expect(scanIdx, `${jobId} missing semgrep scan`).toBeGreaterThanOrEqual(0);
      expect(setupUvIdx, `${jobId} setup-uv must precede install`).toBeLessThan(installIdx);
      expect(installIdx, `${jobId} semgrep install must precede checkout`).toBeLessThan(checkoutIdx);
      expect(checkoutIdx, `${jobId} checkout must precede semgrep scan`).toBeLessThan(scanIdx);

      const setupUv = steps[setupUvIdx]!;
      expect(setupUv.uses).toMatch(/^astral-sh\/setup-uv@[0-9a-f]{40}$/);
      expect(String(setupUv.with?.version)).toMatch(/^\d+\.\d+\.\d+$/);
      expect(setupUv.with?.['require-checksums']).toBe(true);
      expect(setupUv.with?.['enable-cache']).toBe(false);
      expect(setupUv.with?.['working-directory']).toBe('${{ runner.temp }}');
      expect(setupUv.with?.['ignore-empty-workdir']).toBe(true);

      const installStep = steps[installIdx]!;
      expect(installStep['working-directory']).toBe('${{ runner.temp }}');
      expect(installStep.env?.UV_NO_CONFIG).toBe('1');
      expect(installStep.run).toContain('uv venv --no-config');
      expect(installStep.run).toContain('uv pip install --no-config');
      expect(installStep.run).toContain('--no-build');
      expect(installStep.run).toContain('--exclude-newer');
      expect(installStep.run).toContain('SEMGREP_WHEEL_SHA256');
      expect(installStep.run).toContain('GITHUB_PATH');
    }
  });

  test('preserves PR baseline-commit SAST gate and weekly SARIF upload intact', () => {
    const prJob = workflow.jobs.semgrep!;
    expect(prJob.name).toBeUndefined();
    expect(prJob.if).toBe("github.event_name == 'pull_request'");
    const prScan = (prJob.steps ?? []).find(step => step.name === 'Semgrep scan');
    expect(prScan?.env?.BASE_SHA).toBe('${{ github.event.pull_request.base.sha }}');
    expect(prScan?.run).toContain('semgrep scan --config p/default --config p/typescript --error --baseline-commit "$BASELINE"');

    const fullJob = workflow.jobs['semgrep-full']!;
    expect(fullJob.if).toBe("github.event_name != 'pull_request'");
    expect(fullJob.permissions).toEqual({ contents: 'read', 'security-events': 'write' });
    const fullScan = (fullJob.steps ?? []).find(step => step.run?.includes('--sarif-output=semgrep.sarif'));
    expect(fullScan?.run).toContain('semgrep scan --config p/default --config p/typescript --sarif-output=semgrep.sarif || true');
    expect(fullScan?.run).toContain('test -s semgrep.sarif');
    const upload = (fullJob.steps ?? []).find(step => step.uses?.startsWith('github/codeql-action/upload-sarif@'));
    expect(upload?.uses).toMatch(/^github\/codeql-action\/upload-sarif@[0-9a-f]{40}$/);
    expect(upload?.with).toEqual({ sarif_file: 'semgrep.sarif', category: 'semgrep' });
  });
});
