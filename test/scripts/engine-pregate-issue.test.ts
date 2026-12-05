/**
 * scripts/engine-pregate-issue.ts: the issue a red scheduled Engine pre-gate run files.
 *
 * 1. Protects: a run that failed ONLY on the known Rust persistence_journal refusal updates the one standing
 *    `Nightly known-red` issue (and opens it once when none is open). Regression: the known gap opens an issue a night.
 * 2. Protects: any other failure (an addon build break, a retrieval failure beside the known gap, another engine's
 *    error, a missing report, a timed-out job) opens a NEW issue every time and never touches an existing one.
 *    Regression: a new failure hidden under the standing known-red issue (a false green for that failure).
 * 3. Protects: nightly-watch does not watch this workflow and the shared known-red file has no pre-gate row, so the
 *    shared nightly-red script behaves as on master for every other nightly.
 * Existing coverage: none; the script is new.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { KNOWN_GAP, KNOWN_TITLE, fileIssue, otherFailures, type RunFacts } from '../../scripts/engine-pregate-issue.ts';
import { RUST_IMPORT_GAP } from '../../scripts/engine-pregate.ts';
import type { GitHubClient, Issue } from '../../scripts/lib/gh-issue.ts';

const ROOT = join(import.meta.dir, '../..');
const REPO = 'garrytan/gbrain';

/** The report of a run that failed only on the known gap, shaped like master's run 47457037333. */
const knownReport = () => ({
  addon: { present: true },
  rust: { status: 'fail', detail: 'the brain did not work: import refuse: engine_capability_missing: persistence_journal', expected: KNOWN_GAP },
  engines: [
    { engine: 'pglite', ran: true, lme: { errors: 0 } },
    { engine: 'postgres', ran: true, lme: { errors: 0 } },
    { engine: 'rust', ran: true, lme: { errors: 1, first_error: 'gbrain import: engine_capability_missing persistence_journal', stopped_early: 'stopped after question 1: the engine refused the import' } },
  ],
});
const knownRun = (): RunFacts => ({ result: 'failure', build: 'success', rustcheck: 'failure', report: knownReport() });

function fakeClient(issues: Issue[] = []) {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const client: GitHubClient = {
    async request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body: body as Record<string, unknown> });
      if (method === 'GET' && path.includes('/issues?labels=known-red')) return issues as T;
      if (method === 'POST' && path === 'repos/{repo}/issues') return { number: 900 + calls.length, title: (body as { title: string }).title, state: 'open' } as T;
      if (method === 'GET') throw new Error(`unexpected GET ${path}`);
      return {} as T;
    },
  };
  const created = () => calls.filter(c => c.method === 'POST' && c.path === 'repos/{repo}/issues').map(c => String(c.body!.title));
  const patched = () => calls.filter(c => c.method === 'PATCH').map(c => c.path);
  return { client, calls, created, patched };
}

const standing: Issue = { number: 41, title: KNOWN_TITLE, state: 'open', labels: [{ name: 'known-red' }], body: 'old' } as Issue;

describe('engine pre-gate issue routing', () => {
  test('the known-gap text is the one scripts/engine-pregate.ts writes', () => {
    expect(KNOWN_GAP).toBe(RUST_IMPORT_GAP);
  });

  test('a run that failed only on the known Rust refusal updates the one standing known-red issue', async () => {
    expect(otherFailures(knownRun())).toEqual([]);
    const f = fakeClient([standing]);
    const filed = await fileIssue(f.client, knownRun(), 7, REPO);
    expect(filed).toMatchObject({ action: 'update', issue: 41, title: KNOWN_TITLE });
    expect(f.created()).toEqual([]);
    expect(f.patched()).toEqual(['repos/{repo}/issues/41']);
    expect(f.calls.some(c => c.path.endsWith('/comments'))).toBe(false);
    // With no standing issue open, the known gap opens it once.
    const none = fakeClient([]);
    expect((await fileIssue(none.client, knownRun(), 7, REPO)).action).toBe('create');
    expect(none.created()).toEqual([KNOWN_TITLE]);
  });

  test('any other failure opens a new issue every time and never touches the standing one', async () => {
    const r = knownReport();
    const cases: Array<[string, RunFacts]> = [
      ['addon build break', { ...knownRun(), build: 'failure', rustcheck: 'failure', report: { ...r, addon: { present: false }, rust: { status: 'fail', detail: 'not run: the Rust addon is missing' } } }],
      ['retrieval failure beside the known gap', { ...knownRun(), report: { ...r, rust: { status: 'fail', detail: 'import refuse ...; and, besides the known gap: retrieval failed: cli_timeout' } } }],
      ['another expected text', { ...knownRun(), report: { ...r, rust: { ...r.rust, expected: `${KNOWN_GAP}.` } } }],
      ['postgres stopped', { ...knownRun(), report: { ...r, engines: [r.engines[0], { ...r.engines[1], error: 'cli_timeout: x' }, r.engines[2]] } }],
      ['pglite retrieval error', { ...knownRun(), report: { ...r, engines: [{ ...r.engines[0], lme: { errors: 1, first_error: 'x' } }, r.engines[1], r.engines[2]] } }],
      ['postgres missing', { ...knownRun(), report: { ...r, engines: [r.engines[0], r.engines[2]] } }],
      ['no report', { ...knownRun(), report: null }],
      ['a step before the final check failed', { ...knownRun(), rustcheck: 'skipped' }],
      ['timed out', { ...knownRun(), result: 'cancelled' }],
    ];
    for (const [why, facts] of cases) {
      expect({ why, n: otherFailures(facts).length > 0 }).toEqual({ why, n: true });
      // Two identical failing runs open two issues: no dedupe, no adoption, no close.
      const f = fakeClient([standing]);
      await fileIssue(f.client, facts, 7, REPO);
      await fileIssue(f.client, facts, 8, REPO);
      expect(f.created()).toEqual([`Nightly red: Engine pre-gate nightly (run 7)`, `Nightly red: Engine pre-gate nightly (run 8)`]);
      expect(f.patched()).toEqual([]);
      expect(f.calls.some(c => c.method === 'GET')).toBe(false);
      const posted = f.calls.find(c => c.method === 'POST' && c.path === 'repos/{repo}/issues')!;
      expect(String(posted.body!.body)).toContain('The nightly pre-gate opens a new issue for every non-known failure; duplicates are closed by hand.');
    }
  });

  test('the workflow runs the router after every red scheduled run, and nightly-watch does not watch the pre-gate', () => {
    const wf = loadYaml(readFileSync(join(ROOT, '.github/workflows/engine-pregate-nightly.yml'), 'utf8')) as {
      jobs: { pregate: { outputs: Record<string, string>; steps: Array<{ id?: string; name?: string }> }; issue: { if: string; needs: string; permissions: Record<string, string>; steps: Array<{ run?: string }> } };
    };
    expect(wf.jobs.issue.needs).toBe('pregate');
    expect(wf.jobs.issue.if).toBe("always() && github.event_name == 'schedule' && needs.pregate.result != 'success'");
    expect(wf.jobs.issue.permissions).toEqual({ contents: 'read', issues: 'write' });
    expect(wf.jobs.pregate.outputs).toEqual({ build: '${{ steps.rustbuild.outcome }}', rustcheck: '${{ steps.rustcheck.conclusion }}' });
    // The final check is the last pregate step, so its failure means every step before it passed.
    expect(wf.jobs.pregate.steps.at(-1)!.id).toBe('rustcheck');
    expect(wf.jobs.issue.steps.at(-1)!.run).toContain('scripts/engine-pregate-issue.ts');
    const watch = loadYaml(readFileSync(join(ROOT, '.github/workflows/nightly-watch.yml'), 'utf8')) as { on: { workflow_run: { workflows: string[] } } };
    expect(watch.on.workflow_run.workflows).not.toContain('Engine pre-gate nightly');
    expect(readFileSync(join(ROOT, '.github/nightly-known-red.tsv'), 'utf8')).not.toContain('Engine pre-gate');
  });
});
