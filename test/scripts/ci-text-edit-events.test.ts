/**
 * A title or description edit must not restart, cancel or hide a pull request check
 * (docs/ci-event-parity.md#description-edits). Evaluates each workflow's own name,
 * condition and concurrency expressions for the events GitHub sends.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

const WORKFLOWS = join(import.meta.dir, '../../.github/workflows');
type Event = { action: string; changes?: { title?: object; body?: object; base?: { ref: { from: string } } }; label?: { name: string } };

/** GitHub's expression semantics for the operators these workflows use: a missing property is an empty value. */
function evaluate(text: string, event: Event, runId: number): string {
  const context = {
    github: { workflow: 'W', ref: 'refs/pull/7/merge', run_id: runId, event: { pull_request: { number: 7 }, ...event } },
    format: (template: string, ...args: unknown[]) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])),
  };
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) => {
    const js = expression.replace(/(?<=\w)\.(?=\w)(?=(?:[^']*'[^']*')*[^']*$)/g, '?.');
    return String(runInNewContext(js, context, { timeout: 100 }) ?? '');
  });
}

const CHECKS = [
  { file: 'fix-wave-gate.yml', job: 'contributor-gate', check: 'contributor-gate' },
  { file: 'doc-deletion-guard.yml', job: 'doc-deletion-guard', check: 'doc-deletion-guard' },
  { file: 'rust-master-preserved-base.yml', job: 'master-preserved', check: 'Rust master preserved (base)' },
];
const TEXT_EDITS: Event[] = [
  { action: 'edited', changes: { body: { from: 'old' } } },
  { action: 'edited', changes: { title: { from: 'old' } } },
];
const PUSH: Event = { action: 'synchronize' };
const RETARGET: Event = { action: 'edited', changes: { base: { ref: { from: 'feature' } } } };

describe('text edits leave the required checks alone', () => {
  for (const { file, job, check } of CHECKS) {
    const workflow = loadYaml(readFileSync(join(WORKFLOWS, file), 'utf8')) as {
      concurrency: { group: string };
      jobs: Record<string, { name: string; if: string; 'runs-on': string }>;
    };
    const at = (event: Event, runId = 1) => ({
      runs: evaluate(workflow.jobs[job]!.if, event, runId) !== 'false' && evaluate(workflow.jobs[job]!.if, event, runId) !== '',
      name: evaluate(workflow.jobs[job]!.name, event, runId),
      group: evaluate(workflow.concurrency.group, event, runId),
    });

    test(`${file}: a push and a new base branch run the check under its required name`, () => {
      for (const event of [PUSH, RETARGET, { action: 'opened' }, { action: 'reopened' }]) {
        expect(at(event), event.action).toEqual({ runs: true, name: check, group: at(PUSH).group });
      }
    });

    test(`${file}: a title or description edit runs nothing, cancels nothing and never takes the required name`, () => {
      for (const event of TEXT_EDITS) {
        const edit = at(event, 41);
        expect(edit.runs).toBe(false);
        expect(edit.name).not.toBe(check);
        expect(edit.group).not.toBe(at(PUSH).group);
        expect(edit.group).not.toBe(at(event, 42).group);
      }
    });

    test(`${file}: the skipped job's unevaluated name is not the required name either`, () => {
      expect(workflow.jobs[job]!.name).not.toBe(check);
    });
  }

  test('doc-deletion-guard reruns for its waiver label only', () => {
    const workflow = loadYaml(readFileSync(join(WORKFLOWS, 'doc-deletion-guard.yml'), 'utf8')) as { jobs: Record<string, { name: string; if: string }> };
    const job = workflow.jobs['doc-deletion-guard']!;
    for (const action of ['labeled', 'unlabeled']) {
      expect(evaluate(job.if, { action, label: { name: 'allow-large-doc-deletion' } }, 1)).toBe('true');
      expect(evaluate(job.name, { action, label: { name: 'allow-large-doc-deletion' } }, 1)).toBe('doc-deletion-guard');
      expect(evaluate(job.if, { action, label: { name: 'full-ci' } }, 1)).toBe('false');
      expect(evaluate(job.name, { action, label: { name: 'full-ci' } }, 1)).not.toBe('doc-deletion-guard');
    }
  });
});
