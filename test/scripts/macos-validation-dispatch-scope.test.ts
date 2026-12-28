/**
 * macos-validation.yml (docs/ci-event-parity.md#macos-runners): the nightly schedule, a dispatch and a pull request
 * labelled macos-validation run both macOS jobs; no push or merge train starts it. gstack-pregate asks for no macOS
 * run: .gstack/pregate.json lets its tests run on Linux, and no profile names a macOS job.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Job = { name?: string; if?: string; needs?: string | string[] };
const root = join(import.meta.dir, '../..');
const workflow = loadYaml(readFileSync(join(root, '.github/workflows/macos-validation.yml'), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, Job> };
const starts = (job: Job, event_name: string, labels: string[] = []) => runInNewContext(job.if!.replace(/labels\.\*\.name/g, "labels['*'].name"), {
  contains: (list: string[], item: string) => list.includes(item),
  github: { event_name, event: { pull_request: { labels: { '*': { name: labels } } } } },
}, { timeout: 100 }) as boolean;

describe('macos-validation.yml: which events start the macOS jobs', () => {
  test('the nightly, a dispatch and a labelled pull request run both jobs; an unlabelled pull request runs none, and no push starts the workflow', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'schedule', 'workflow_dispatch']);
    expect(Object.keys(workflow.jobs)).toEqual(['macos-26', 'typecheck']);
    for (const job of Object.values(workflow.jobs)) {
      expect(job.needs).toBeUndefined();
      for (const event of ['schedule', 'workflow_dispatch']) expect(starts(job, event), event).toBe(true);
      expect(starts(job, 'pull_request', ['full-ci', 'macos-validation'])).toBe(true);
      expect(starts(job, 'pull_request', ['full-ci'])).toBe(false);
    }
  });

  test('gstack-pregate needs no macOS run: the macOS lane\'s tests run locally and no run profile names a macOS job', () => {
    const pregate = JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { local: string[]; run_profiles: Record<string, { jobs: string[]; os?: string }> };
    expect(pregate.local).toContain('macos-validation.yml/macos-26');
    for (const [name, profile] of Object.entries(pregate.run_profiles)) {
      expect(profile.jobs.filter(job => /darwin|macos/i.test(job)), name).toEqual([]);
      expect(profile.os, name).not.toBe('macOS');
    }
  });
});
