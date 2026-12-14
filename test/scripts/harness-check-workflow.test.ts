import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Workflow = { jobs: { keyless: { 'runs-on': string; steps: Step[] } } };

const text = readFileSync(join(import.meta.dir, '../../.github/workflows/harness-check.yml'), 'utf8');
const wf = load(text) as Workflow;
const steps = wf.jobs.keyless.steps;

describe('harness-check workflow public base-image cache safety invariants', () => {
  test('runs on ubuntu-latest and refuses fork heads before any checkout, cache, or Docker step', () => {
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

  test('sparse-checks out only scripts/ci-bun-install.ts on both primary and retry checkouts', () => {
    const checkouts = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(2);
    for (const step of checkouts) {
      expect(step.with?.['fetch-depth']).toBe(1);
      expect(step.with?.['sparse-checkout']).toBe('scripts/ci-bun-install.ts');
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
    // Allowlist ensures only public upstream Docker Hub base images can be saved.
    const resolveStep = steps.find(s => s.id === 'base-images');
    expect(resolveStep).toBeDefined();
    expect(resolveStep!.run).toContain('^(oven/bun|debian):');
    expect(prepStep!.run).not.toContain('harness-eval/gbrain');
    expect(prepStep!.run).not.toContain('harness-eval/fake');
    expect(prepStep!.run).not.toContain('/brains');
  });
});
