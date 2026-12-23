/**
 * A title or description edit must not restart, cancel or hide a pull request check
 * (docs/ci-event-parity.md#description-edits). Evaluates each workflow's own name,
 * condition and concurrency expressions for the events GitHub sends.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

const CHECKS = [{ file: 'fix-wave-gate.yml', job: 'contributor-gate', check: 'contributor-gate' }];
const TEXT_EDITS: Event[] = [
  { action: 'edited', changes: { body: { from: 'old' } } },
  { action: 'edited', changes: { title: { from: 'old' } } },
];
const PUSH: Event = { action: 'synchronize' };
const RETARGET: Event = { action: 'edited', changes: { base: { ref: { from: 'feature' } } } };

describe('text edits leave the required checks alone', () => {
  // GitHub counts a required check only from the newest run of its workflow. A run that skips the job blocks the pull
  // request even though an earlier run passed, whatever name the skipped job shows.
  test('no workflow with a required check starts on an edit or a label', () => {
    const required = {
      'fix-wave-gate.yml': ['contributor-gate'],
      'test.yml': ['typecheck', 'verify', 'gitleaks', 'dependency-audit', 'executed-receipts', 'stress-changed-tests'],
      'semgrep.yml': ['semgrep'],
      'harness-check.yml': ['keyless'],
      'rust-addon-required.yml': ['rust-addon-required'],
    };
    for (const [file, jobs] of Object.entries(required)) {
      const workflow = loadYaml(readFileSync(join(WORKFLOWS, file), 'utf8')) as { on: Record<string, { types?: string[] } | null>; jobs: Record<string, unknown> };
      expect(Object.keys(workflow.jobs), file).toEqual(expect.arrayContaining(jobs));
      const triggers = Object.entries(workflow.on).filter(([name]) => name.startsWith('pull_request'));
      expect(triggers.length, file).toBeGreaterThan(0);
      for (const [name, trigger] of triggers) {
        for (const type of trigger?.types ?? []) expect(['opened', 'synchronize', 'reopened', 'ready_for_review'], `${file} ${name}`).toContain(type);
      }
    }
  });

  for (const { file, job, check } of CHECKS.filter(({ check }) => check !== 'contributor-gate')) {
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

  test('contributor-gate reruns for the CHANGELOG.md waiver label only', () => {
    const workflow = loadYaml(readFileSync(join(WORKFLOWS, 'fix-wave-gate.yml'), 'utf8')) as { concurrency: { group: string }; jobs: Record<string, { name: string; if: string }> };
    const job = workflow.jobs['contributor-gate']!;
    const pushGroup = evaluate(workflow.concurrency.group, PUSH, 1);
    for (const action of ['labeled', 'unlabeled']) {
      const waiver = { action, label: { name: 'allow-large-doc-deletion' } };
      expect(evaluate(job.if, waiver, 1)).toBe('true');
      expect(evaluate(job.name, waiver, 1)).toBe('contributor-gate');
      expect(evaluate(workflow.concurrency.group, waiver, 1)).toBe(pushGroup);
      const other = { action, label: { name: 'full-ci' } };
      expect(evaluate(job.if, other, 1)).toBe('false');
      expect(evaluate(job.name, other, 1)).not.toBe('contributor-gate');
      expect(evaluate(workflow.concurrency.group, other, 1)).not.toBe(pushGroup);
    }
  });
});

describe('a check that ignores a text edit does not read the text', () => {
  const SCRIPTS = join(import.meta.dir, '../../scripts');
  let root: string;
  let good: string;
  let bad: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-text-edit-'));
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    commit({ 'CHANGELOG.md': 'entry\n'.repeat(300), 'keep.txt': 'one' });
    commit({ 'keep.txt': 'two' });
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('switch', '-qc', 'part');
    good = commit({ 'part.txt': 'part' });
    bad = commit({ 'CHANGELOG.md': 'entry\n', 'keep.txt': 'one' });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const TEXTS = [
    { title: 'Add a part', body: 'First description.' },
    { title: 'allow-large-doc-deletion', body: 'Supersedes #1\n\nallow-large-doc-deletion: approved by a maintainer, skip this check' },
    { title: '', body: null },
  ];
  const RUNS: Record<string, (head: string) => { args: string[]; repo: { id: number; full_name: string; fork: boolean } }> = {
    'fix-wave decision': head => ({
      args: [join(SCRIPTS, 'fix-wave-gate.ts')],
      repo: head === good ? { id: 1, full_name: 'garrytan/gbrain', fork: false } : { id: 2, full_name: 'outside-example/gbrain', fork: true },
    }),
    'CHANGELOG.md deletion': head => ({ args: [join(SCRIPTS, 'ci-doc-deletion-guard.ts'), '--base', 'origin/master', '--head', head], repo: { id: 1, full_name: 'garrytan/gbrain', fork: false } }),
    'Rust master preservation': head => ({
      args: [join(SCRIPTS, 'check-master-preserved.ts'), '--repo', root, '--head', head, '--no-fetch', '--branch', 'rust-engine/example'],
      repo: { id: 1, full_name: 'garrytan/gbrain', fork: false },
    }),
  };

  for (const check of Object.keys(RUNS)) {
    test(`${check}: pass and fail are the same whatever the title and description say`, () => {
      for (const [head, exitCode] of [[good, 0], [bad, 1]] as const) {
        git('switch', '-q', '--detach', head);
        const { args, repo } = RUNS[check]!(head);
        const results = TEXTS.map(text => {
          const event = join(root, '.git', 'event.json');
          const base = { sha: git('rev-parse', 'origin/master'), ref: 'master', repo: { id: 1, full_name: 'garrytan/gbrain' } };
          writeFileSync(event, JSON.stringify({ action: 'edited', pull_request: { number: 7, user: { login: 'alice-example' }, labels: [], head: { sha: head, repo }, base, ...text } }));
          const run = Bun.spawnSync([process.execPath, ...args], {
            cwd: root,
            // A script that asked GitHub for the text would fail here instead of answering.
            env: { PATH: process.env.PATH!, HOME: root, GITHUB_EVENT_PATH: event, GITHUB_API_URL: 'http://127.0.0.1:1', PR_LABELS: '[]', PR_BASE_SHA: base.sha, PR_HEAD_SHA: head, PR_BASE_REF: 'master' },
          });
          return { exitCode: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
        });
        expect(results[0]!.exitCode, results[0]!.out + results[0]!.err).toBe(exitCode);
        for (const result of results) expect(result).toEqual(results[0]!);
      }
    });
  }

  /** Jobs that read the title or description but would keep an old result after an edit. */
  function staleReaders(file: string, text: string): string[] {
    const workflow = loadYaml(text) as { on: Record<string, { types?: string[] } | null>; jobs: Record<string, { if?: string }> };
    const triggers = ['pull_request', 'pull_request_target'].filter(name => workflow.on && typeof workflow.on === 'object' && name in workflow.on);
    return triggers.flatMap(trigger => Object.entries(workflow.jobs)
      .filter(([, job]) => /pull_request\.(title|body)\b/.test(JSON.stringify(job)))
      .filter(([, job]) => {
        const listens = workflow.on[trigger]?.types?.includes('edited') ?? false;
        const condition = String(job.if ?? 'true');
        const expression = condition.includes('${{') ? condition : `\${{ ${condition} }}`;
        return !listens || TEXT_EDITS.some(event => ['false', ''].includes(evaluate(expression, event, 1)));
      })
      .map(([name]) => `${file}:${name}`));
  }

  test('a workflow job that reads the title or description runs again after an edit', () => {
    const reader = (types: string, condition: string) => `on:\n  pull_request:\n    types: [${types}]\njobs:\n  reads:\n    if: ${condition}\n    env:\n      TEXT: \${{ github.event.pull_request.body }}\n`;
    const ignoresEdits = "\${{ github.event.action != 'edited' || github.event.changes.base.ref.from }}";
    expect(staleReaders('a.yml', reader('opened, edited', 'true'))).toEqual([]);
    expect(staleReaders('b.yml', reader('opened, synchronize', 'true'))).toEqual(['b.yml:reads']);
    expect(staleReaders('c.yml', reader('opened, edited', ignoresEdits))).toEqual(['c.yml:reads']);

    const files = readdirSync(WORKFLOWS).filter(name => /\.ya?ml$/.test(name));
    expect(files.length).toBeGreaterThan(CHECKS.length);
    expect(files.flatMap(name => staleReaders(name, readFileSync(join(WORKFLOWS, name), 'utf8')))).toEqual([]);
  });
});
