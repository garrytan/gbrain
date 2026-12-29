import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const REPO = join(import.meta.dir, '..', '..');
type Step = { id?: string; name?: string; uses?: string; if?: string; run?: string; with?: Record<string, string>; 'continue-on-error'?: boolean };
type Job = { steps?: Step[] };
const read = <T>(path: string) => load(readFileSync(join(REPO, path), 'utf8')) as T;
const WORKFLOWS = ['test.yml', 'e2e.yml', 'persistence-validation.yml'];
const jobs = WORKFLOWS.flatMap(file => Object.entries(read<{ jobs: Record<string, Job> }>(`.github/workflows/${file}`).jobs).map(([id, job]) => ({ at: `${file}:${id}`, steps: job.steps ?? [] })));

describe('a dropped connection to the artifact service does not fail a job whose tests passed', () => {
  for (const kind of ['upload', 'download']) test(`${kind}: three tries of the same pinned action, and only the last one can fail the job`, () => {
    const action = read<{ inputs: Record<string, unknown>; runs: { steps: Step[] } }>(`.github/actions/${kind}-artifact/action.yml`);
    const tries = action.runs.steps.filter(step => step.uses);
    expect(tries.map(step => step.uses!.replace(/@[0-9a-f]{40}$/, '@pinned'))).toEqual(Array(3).fill(`actions/${kind}-artifact@pinned`));
    expect(new Set(tries.map(step => step.uses)).size).toBe(1);
    expect(tries.map(step => [step.if, step['continue-on-error'] ?? false])).toEqual([[undefined, true], ["steps.first.outcome == 'failure'", true], ["steps.second.outcome == 'failure'", false]]);
    for (const step of tries) expect(Object.keys(step.with!).sort()).toEqual(Object.keys(action.inputs).sort());
    for (const step of action.runs.steps.filter(step => step.run)) expect(step.run).toMatch(/^sleep \d+$/);
  });

  test('every transfer uses them, except in the two jobs that check nothing out', () => {
    const direct = jobs.filter(({ steps }) => steps.some(step => /^actions\/(upload|download)-artifact@/.test(step.uses ?? '')));
    expect(direct.map(job => job.at)).toEqual(['test.yml:native-only-status', 'persistence-validation.yml:prepare-pg-arms-weights']);
    for (const { at, steps } of direct) expect(steps.some(step => step.uses?.startsWith('actions/checkout@')), at).toBe(false);
  });

  test('every job that uses them has them on disk', () => {
    for (const { at, steps } of jobs) {
      const first = steps.findIndex(step => step.uses?.startsWith('./.github/actions/'));
      if (first < 0) continue;
      const checkouts = steps.filter(step => step.uses?.startsWith('actions/checkout@'));
      expect(checkouts.length, at).toBeGreaterThan(0);
      expect(steps.indexOf(checkouts[0]!), at).toBeLessThan(first);
      for (const { with: options } of checkouts) if (options?.['sparse-checkout']) expect(options['sparse-checkout'].split('\n'), at).toContain('.github/actions');
    }
  });

  test('timings only make a later run faster, so losing one fails no job but selected-e2e; the frozen weights every shard needs still do', () => {
    const uploads = jobs.flatMap(({ steps }) => steps).filter(step => step.uses === './.github/actions/upload-artifact');
    const names = (skippable: boolean) => uploads.filter(step => (step['continue-on-error'] ?? false) === skippable).map(step => step.with!.name!);
    expect(names(true).length).toBeGreaterThan(0);
    expect(names(true).filter(name => !name.startsWith('timings-'))).toEqual([]);
    // selected-e2e lets no step hide a failure (test/scripts/e2e-wiring.test.ts), so its timings get the three tries only.
    expect(names(false).filter(name => name.startsWith('timings-'))).toEqual(['timings-e2e-${{ matrix.shard }}']);
    expect(names(false)).toContain('shard-weights');
  });
});
